// Git webhook matching (Repository / Sources / Devices) and the CouchDB 409 retry for
// device writes (Device.modifyWithRetry). CouchDB is replaced by an in-memory fake
// before any lib/ module loads, so nothing here needs a database.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

// The modules log every step; under the node:test runner that output shares the
// child's stdout with the runner's own framing and breaks it, so it is muted here.
console.log = () => {};
process.env.ENVIRONMENT = 'development';
process.env.COUCHDB_USER = process.env.COUCHDB_USER || 'test';
process.env.COUCHDB_PASS = process.env.COUCHDB_PASS || 'test';

const fakeDb = {
  atomicCalls: [],
  atomicResults: [],
  users: {},
  atomic(ddoc, handler, id, body, cb) {
    this.atomicCalls.push({ ddoc, handler, id, body });
    const next = this.atomicResults.length ? this.atomicResults.shift() : null;
    setImmediate(() => cb(next, next ? undefined : { ok: true }));
  },
  get(id, cb) {
    const doc = this.users[id];
    setImmediate(() => (doc ? cb(null, doc) : cb({ statusCode: 404 })));
  },
  view(...args) { const cb = args[args.length - 1]; if (typeof cb === 'function') setImmediate(() => cb(null, { rows: [] })); },
  insert(...args) { const cb = args[args.length - 1]; if (typeof cb === 'function') setImmediate(() => cb(null, { ok: true })); },
};
const fakeNano = () => ({ use: () => fakeDb, db: { create: (_n, cb) => cb && cb(null), get: (_n, cb) => cb && cb(null, {}) } });
const couchPath = path.resolve(__dirname, '../../lib/thinx/couch.js');
require.cache[couchPath] = { id: couchPath, filename: couchPath, loaded: true, exports: fakeNano };

const Repository = require('../../lib/thinx/repository');
const Sources = require('../../lib/thinx/sources');
const Devices = require('../../lib/thinx/devices');
const Device = require('../../lib/thinx/device');

const OWNER = 'a'.repeat(64);
const SOURCE_ID = 'f'.repeat(64);

// ---------- Repository.findAllRepositoriesWithFullname ----------

test('a full_name "owner/name" finds checkouts named exactly "name"', (t) => {
  t.mock.method(Repository, 'findAllRepositories', () => [
    `/mnt/data/repos/${OWNER}/udid1/build1/thinx-autoflood/.git`,
    `/mnt/data/repos/${OWNER}/udid1/build1/thinx-autoflood-old/.git`,
    `/mnt/data/repos/${OWNER}/udid2/build2/other/.git`,
  ]);
  assert.deepEqual(Repository.findAllRepositoriesWithFullname('suculent/thinx-autoflood'),
    [`/mnt/data/repos/${OWNER}/udid1/build1/thinx-autoflood`]);
  assert.deepEqual(Repository.findAllRepositoriesWithFullname('thinx-autoflood'),
    [`/mnt/data/repos/${OWNER}/udid1/build1/thinx-autoflood`]);
  assert.deepEqual(Repository.findAllRepositoriesWithFullname(undefined), []);
});

// ---------- Sources.withRepository ----------

function sourcesWith(repos) {
  fakeDb.users[OWNER] = { repos };
  const s = new Sources();
  return s;
}

function withRepository(s, info) {
  return new Promise((resolve) => s.withRepository(info, `/mnt/data/repos/${OWNER}/udid1/build1/thinx-autoflood`, resolve));
}

const autoflood = { owner: OWNER, url: 'git@github.com:suculent/thinx-autoflood.git', branch: 'main' };

test('a push to the source branch matches; the URL is matched by owner/name', async () => {
  const s = sourcesWith({ [SOURCE_ID]: autoflood, other: { owner: OWNER, url: 'git@github.com:suculent/thinx-autoflood-old.git', branch: 'main' } });
  const ids = await withRepository(s, { ref: 'refs/heads/main', repository: { name: 'thinx-autoflood', full_name: 'suculent/thinx-autoflood' } });
  assert.deepEqual(ids, [SOURCE_ID]);
});

test('a push to another branch does not match; "origin/main" equals "main"', async () => {
  const s = sourcesWith({ [SOURCE_ID]: { ...autoflood, branch: 'origin/main' } });
  assert.deepEqual(await withRepository(s, { ref: 'refs/heads/dev', repository: { full_name: 'suculent/thinx-autoflood' } }), []);
  assert.deepEqual(await withRepository(s, { ref: 'refs/heads/main', repository: { full_name: 'suculent/thinx-autoflood' } }), [SOURCE_ID]);
});

test('a tag push matches every source of the repository', async () => {
  const s = sourcesWith({ [SOURCE_ID]: autoflood });
  const ids = await withRepository(s, { ref: 'refs/tags/3.0.12', repository: { full_name: 'suculent/thinx-autoflood' } });
  assert.deepEqual(ids, [SOURCE_ID]);
});

test('https URLs match too', () => {
  assert.equal(Sources.urlEndsWithRepo('https://github.com/suculent/thinx-autoflood', 'suculent/thinx-autoflood'), true);
  assert.equal(Sources.urlEndsWithRepo('https://github.com/suculent/thinx-autoflood.git/', 'Suculent/Thinx-Autoflood'), true);
  assert.equal(Sources.urlEndsWithRepo('https://github.com/evil/suculent-thinx-autoflood', 'suculent/thinx-autoflood'), false);
});

// ---------- Repository.validateSignature ----------

test('GitHub sha256 signatures over the raw body are checked when the source has a secret', () => {
  const repo = Object.create(Repository.prototype);
  const body = Buffer.from('{"ref":"refs/heads/main"}');
  const good = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
  assert.equal(repo.validateSignature(good, body, 's3cret'), true);
  assert.equal(repo.validateSignature('sha256=' + '0'.repeat(64), body, 's3cret'), false);
  assert.equal(repo.validateSignature(null, body, 's3cret'), false);
  assert.equal(repo.validateSignature(null, null, undefined), true);
});

// ---------- Repository.process_hook ----------

test('ping and other non-push events are ignored', async () => {
  const repo = Object.create(Repository.prototype);
  const r = await repo.process_hook({ headers: { 'x-github-event': 'ping' }, body: { repository: { full_name: 'suculent/thinx-autoflood' } } });
  assert.equal(r, false);
});

test('findCheckouts looks only at <owner>/<udid>/<build>/<repo>/.git, asynchronously', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thinx-repos-'));
  try {
    fs.mkdirSync(path.join(root, OWNER, 'udid1', 'build1', 'thinx-autoflood', '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, OWNER, 'udid1', 'build1', 'thinx-autoflood-old', '.git'), { recursive: true });
    // deeper copies (a submodule, a nested clone) are not checkouts and are not walked
    fs.mkdirSync(path.join(root, OWNER, 'udid1', 'build1', 'thinx-autoflood', 'lib', 'thinx-autoflood', '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, OWNER, 'udid2', 'build2', 'thinx-autoflood'), { recursive: true }); // no .git
    const found = await Repository.findCheckouts('suculent/thinx-autoflood', root);
    assert.deepEqual(found, [path.join(root, OWNER, 'udid1', 'build1', 'thinx-autoflood')]);
    assert.deepEqual(await Repository.findCheckouts('suculent/thinx-autoflood', path.join(root, 'missing')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a push queues each device of the source once, even with many checkouts', async (t) => {
  t.mock.method(Repository, 'findCheckouts', async () => [
    `/mnt/data/repos/${OWNER}/udid1/build1/thinx-autoflood`,
    `/mnt/data/repos/${OWNER}/udid1/build2/thinx-autoflood`,
  ]);
  fakeDb.users[OWNER] = { repos: { [SOURCE_ID]: autoflood } };
  const queued = [];
  const repo = Object.create(Repository.prototype);
  repo.queue = { add: (udid, source_id, owner_id) => queued.push([udid, source_id, owner_id]) };
  repo.devices = { udidsWithSource: (_o, _s, cb) => cb(['udid1']) };
  repo.purge_old_repos_with_full_name = () => {};
  // sources.list reads the same owner doc
  t.mock.method(Sources.prototype, 'list', (owner, cb) => cb(true, fakeDb.users[owner].repos));
  const ok = await repo.process_hook({
    headers: { 'x-github-event': 'push' },
    body: { ref: 'refs/heads/main', repository: { name: 'thinx-autoflood', full_name: 'suculent/thinx-autoflood' } },
  });
  assert.equal(ok, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(queued, [['udid1', SOURCE_ID, OWNER]]);
});

test('a push to a device with several builds purges the old ones and still queues (real purge)', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thinx-repos-'));
  try {
    const oldBuild = path.join(root, OWNER, 'udid1', 'build-old');
    const newBuild = path.join(root, OWNER, 'udid1', 'build-new');
    fs.mkdirSync(path.join(oldBuild, 'thinx-autoflood', '.git'), { recursive: true });
    fs.mkdirSync(path.join(newBuild, 'thinx-autoflood', '.git'), { recursive: true });
    const past = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(oldBuild, past, past);
    const findCheckouts = Repository.findCheckouts;
    t.mock.method(Repository, 'findCheckouts', (full_name) => findCheckouts(full_name, root));
    // ownerIdFromPath expects /mnt/data/repos/<owner>/...; here the owner is the first folder under root
    t.mock.method(Sources.prototype, 'ownerIdFromPath', (p) => path.relative(root, p).split(path.sep)[0]);
    fakeDb.users[OWNER] = { repos: { [SOURCE_ID]: autoflood } };
    t.mock.method(Sources.prototype, 'list', (owner, cb) => cb(true, fakeDb.users[owner].repos));
    const queued = [];
    const repo = Object.create(Repository.prototype);
    repo.queue = { add: (udid, source_id, owner_id) => queued.push([udid, source_id, owner_id]) };
    repo.devices = { udidsWithSource: (_o, _s, cb) => cb(['udid1']) };
    const ok = await repo.process_hook({
      headers: { 'x-github-event': 'push' },
      body: { ref: 'refs/tags/3.0.16', repository: { name: 'thinx-autoflood', full_name: 'suculent/thinx-autoflood' } },
    });
    assert.equal(ok, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(queued, [['udid1', SOURCE_ID, OWNER]]);
    assert.equal(fs.existsSync(oldBuild), false, 'the older build folder is purged');
    assert.equal(fs.existsSync(newBuild), true, 'the latest build folder is kept');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------- Devices.udidsWithSource ----------

test('udidsWithSource reads the device list response (was misspelled "reseponse")', async () => {
  const devices = Object.create(Devices.prototype);
  devices.list = (_owner, cb) => cb(true, { success: true, response: [
    { udid: 'u1', source: SOURCE_ID, auto_update: true },
    { udid: 'u2', source: SOURCE_ID, auto_update: false },
    { udid: 'u3', source: 'other', auto_update: true },
  ] });
  const udids = await new Promise((r) => devices.udidsWithSource(OWNER, SOURCE_ID, r));
  assert.deepEqual(udids, ['u1']);
});

// ---------- Device.modifyWithRetry ----------

test('a 409 on a device write is retried until it succeeds', async () => {
  fakeDb.atomicCalls = [];
  fakeDb.atomicResults = [{ statusCode: 409, error: 'conflict' }, { statusCode: 409, error: 'conflict' }];
  const err = await new Promise((r) => Device.modifyWithRetry('udid1', { status: 'x' }, r));
  assert.equal(err, null);
  assert.equal(fakeDb.atomicCalls.length, 3);
});

test('a 409 that persists gives up after 4 retries; other errors are not retried', async () => {
  fakeDb.atomicCalls = [];
  fakeDb.atomicResults = Array(10).fill({ statusCode: 409 });
  const err = await new Promise((r) => Device.modifyWithRetry('udid1', {}, r));
  assert.equal(err.statusCode, 409);
  assert.equal(fakeDb.atomicCalls.length, 5);

  fakeDb.atomicCalls = [];
  fakeDb.atomicResults = [{ statusCode: 500 }];
  const err2 = await new Promise((r) => Device.modifyWithRetry('udid1', {}, r));
  assert.equal(err2.statusCode, 500);
  assert.equal(fakeDb.atomicCalls.length, 1);
  fakeDb.atomicResults = [];
});
