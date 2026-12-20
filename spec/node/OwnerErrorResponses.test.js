// Owner methods whose results go straight to Util.responder must answer a failed
// CouchDB call with a fixed error code, never the Error itself: an Error carries
// its message and stack into the HTTP response (CodeQL js/stack-trace-exposure).
const test = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');

console.log = () => {};
process.env.ENVIRONMENT = 'development';
process.env.COUCHDB_USER = process.env.COUCHDB_USER || 'test';
process.env.COUCHDB_PASS = process.env.COUCHDB_PASS || 'test';

// owner.js and its dependencies open CouchDB at require time; nothing here uses it.
const fakeDb = new Proxy({}, { get: () => (...args) => { const cb = args[args.length - 1]; if (typeof cb === 'function') setImmediate(() => cb(null, {})); } });
const fakeNano = () => ({ use: () => fakeDb, db: { create: (_n, cb) => cb && cb(null), get: (_n, cb) => cb && cb(null, {}) } });
const couchPath = path.resolve(__dirname, '../../lib/thinx/couch.js');
require.cache[couchPath] = { id: couchPath, filename: couchPath, loaded: true, exports: fakeNano };

const Owner = require('../../lib/thinx/owner.js');
const AuditLog = require('../../lib/thinx/audit.js');
AuditLog.prototype.log = () => {};

const SECRET = 'stack-sentinel-7e6d5c';

function failingUserlib() {
  const fail = async () => {
    const err = new Error('couch failed for ' + SECRET);
    err.statusCode = 500;
    throw err;
  };
  return { get: fail, view: fail, atomic: fail };
}

function call(method, ...args) {
  const self = { userlib: failingUserlib() };
  return new Promise((resolve) => {
    Owner.prototype[method].call(self, ...args, (ok, msg) => resolve({ ok, msg }));
  });
}

const cases = [
  ['profile', ['owner-a'], 'profile_fetch_failed'],
  ['apply_update', ['owner-a', 'info', { first_name: 'x' }], 'profile_update_failed'],
  ['password_reset', ['owner-a', 'reset-key-a'], 'password_reset_failed'],
  ['createMesh', ['owner-a', 'mesh-a', 'alias-a'], 'mesh_create_failed'],
  ['deleteMeshes', ['owner-a', ['mesh-a']], 'mesh_delete_failed'],
  ['listMeshes', ['owner-a'], 'mesh_list_failed'],
];

for (const [method, args, code] of cases) {
  test(`${method} answers a CouchDB failure with "${code}", not the error`, async () => {
    const result = await call(method, ...args);
    assert.deepEqual(result, { ok: false, msg: code });
    assert.ok(!JSON.stringify(result).includes(SECRET));
  });
}
