// Queue.findNext against the legacy (callback) Redis client thinx-core hands the queue.
// That client returns undefined to a promise-style call, so `await redis.keys()` used to
// see no keys and the cron never started a queued webhook build. The fake below behaves
// the same way: it answers only through a callback.
const test = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');

console.log = () => {};
process.env.ENVIRONMENT = 'development';
process.env.COUCHDB_USER = process.env.COUCHDB_USER || 'test';
process.env.COUCHDB_PASS = process.env.COUCHDB_PASS || 'test';

// The queue loads the notifier, which opens CouchDB at require time; nothing here uses it.
const fakeDb = new Proxy({}, { get: () => (...args) => { const cb = args[args.length - 1]; if (typeof cb === 'function') setImmediate(() => cb(null, {})); } });
const fakeNano = () => ({ use: () => fakeDb, db: { create: (_n, cb) => cb && cb(null), get: (_n, cb) => cb && cb(null, {}) } });
const couchPath = path.resolve(__dirname, '../../lib/thinx/couch.js');
require.cache[couchPath] = { id: couchPath, filename: couchPath, loaded: true, exports: fakeNano };

const Queue = require('../../lib/thinx/queue');

function legacyRedis(entries) {
  const store = new Map(Object.entries(entries));
  return {
    store,
    keys(pattern, cb) {
      const prefix = pattern.replace(/\*$/, '');
      setImmediate(() => cb(null, [...store.keys()].filter((k) => k.startsWith(prefix))));
      return undefined;
    },
    get(key, cb) { setImmediate(() => cb(null, store.has(key) ? store.get(key) : null)); return undefined; },
    set(key, value, cb) { store.set(key, value); if (typeof cb === 'function') setImmediate(() => cb(null, 'OK')); return undefined; },
    del(key, cb) { store.delete(key); if (typeof cb === 'function') setImmediate(() => cb(null, 1)); return undefined; },
    expire(_key, _s, cb) { if (typeof cb === 'function') setImmediate(() => cb(null, 1)); return undefined; },
  };
}

const action = (udid, status) => JSON.stringify({ udid, status, build_id: `b-${udid}`, source: 's', owner_id: 'o' });

function queueWith(redis, limit = 2) {
  const q = Object.create(Queue.prototype);
  q.redis = redis;
  q.maxRunningBuilds = limit;
  return q;
}

test('findNext returns a waiting action from a callback-only Redis client', async () => {
  const redis = legacyRedis({ 'queue:dev-1': action('dev-1', 'waiting') });
  const next = await queueWith(redis).findNext();
  assert.ok(next, 'a waiting action must be found');
  assert.equal(next.action.udid, 'dev-1');
  assert.equal(next.action.status, 'waiting');
});

test('findNext skips running, error and unreadable entries and still finds the waiting one', async () => {
  const redis = legacyRedis({
    'queue:dev-run': action('dev-run', 'running'),
    'queue:dev-err': action('dev-err', 'error'),
    'queue:dev-bad': '{not json',
    'queue:dev-wait': action('dev-wait', 'waiting'),
  });
  const next = await queueWith(redis, 2).findNext();
  assert.ok(next);
  assert.equal(next.action.udid, 'dev-wait');
  assert.equal(redis.store.has('queue:dev-err'), false, 'a completed (error) action is pruned');
});

test('findNext leaves waiting actions alone while the running limit is used up', async () => {
  const redis = legacyRedis({
    'queue:dev-run': action('dev-run', 'running'),
    'queue:dev-wait': action('dev-wait', 'waiting'),
  });
  assert.equal(await queueWith(redis, 1).findNext(), false);
});

test('findNext returns false on an empty queue', async () => {
  assert.equal(await queueWith(legacyRedis({})).findNext(), false);
});

test('redisCall also accepts a client that answers with a promise', async () => {
  const promiseClient = { keys: (pattern) => Promise.resolve([`${pattern}-x`]) };
  assert.deepEqual(await Queue.redisCall(promiseClient, 'keys', 'queue:*'), ['queue:*-x']);
});

test('cron() schedules the queue loop every 5 minutes and can be stopped', () => {
  const q = queueWith(legacyRedis({}));
  q.cron();
  try {
    const next = q.schedule.nextRun();
    assert.ok(next instanceof Date);
    assert.equal(next.getMinutes() % 5, 0);
    assert.equal(next.getSeconds(), 0);
  } finally {
    q.schedule.stop();
  }
  assert.equal(q.schedule.isRunning(), false);
});
