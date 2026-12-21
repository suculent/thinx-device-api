#!/usr/bin/env node
/*
 * scripts/seal-env-values.js
 *
 * Seals legacy plaintext environment values with OpenBao Transit (key thinx-owner-env,
 * lib/thinx/envseal.js): owner variables in Redis `env:<owner>` and per-device
 * variables in `device.environment` of the managed_devices CouchDB database.
 *
 * Modes (exactly one; none means --report):
 *   --report   Read-only (DEFAULT). Counts owners and devices with an environment and
 *              their values by kind: sealed, plaintext, empty.
 *   --apply    WRITES. Seals every plaintext value. Each new ciphertext is opened again
 *              and must give back the same text before anything is written. A Redis
 *              key is replaced only if it still holds what was read (WATCH/MULTI); a
 *              device document only at the revision that was read. A key or document
 *              changed meanwhile counts as `conflict`; run --apply again.
 *
 * Flags:
 *   --json      One compact JSON line, always the last line on stdout.
 *   --help, -h  Print usage and exit 0.
 *
 * A Transit failure of class unreachable, sealed, tls, not_configured or denied aborts
 * --apply: nothing more is written. Idempotent: sealed values are never touched again.
 * Exit 0 = success, 1 = failed or conflict > 0 or aborted, 2 = usage.
 *
 * Output rule: counts and reason classes only. Never a value, a ciphertext, a name,
 * an owner id or a udid.
 *
 * Usage (inside the API container, which has BAO_ADDR, BAO_CACERT and the AppRole):
 *   node scripts/seal-env-values.js --report
 *   node scripts/seal-env-values.js --apply --json
 */

'use strict';

const MODES = ['--report', '--apply'];
const FLAGS = ['--json'];
const ABORT_CLASSES = new Set(['unreachable', 'sealed', 'tls', 'not_configured', 'denied', 'key_missing']);

// lib/thinx/envseal.js, loaded in main() so --help and usage errors need no config
let EnvSealRef = null;

function usage() {
	return [
		'usage: node scripts/seal-env-values.js [--report | --apply] [--json]',
		'  --report   Read-only (default): counts sealed, plaintext and empty values.',
		'  --apply    Seals every plaintext value (Redis env:<owner>, device.environment).',
		'  --json     One compact JSON line as the last line on stdout.'
	].join('\n');
}

function parseArgs(argv) {
	if (argv.includes('--help') || argv.includes('-h')) return { help: true };
	const modes = argv.filter((a) => MODES.includes(a));
	const unknown = argv.filter((a) => !MODES.includes(a) && !FLAGS.includes(a));
	if (modes.length > 1 || unknown.length > 0) return { error: true };
	return { mode: modes[0] || '--report', json: argv.includes('--json') };
}

function newCounts() {
	return { holders: 0, sealed: 0, plaintext: 0, empty: 0, written: 0, conflict: 0, failed: 0 };
}

// kind of one stored value
function kindOf(EnvSeal, value) {
	if (EnvSeal.isSealed(value)) return 'sealed';
	const text = EnvSeal.scalar(value);
	return ((text === null) || (text.length === 0)) ? 'empty' : 'plaintext';
}

function countValues(EnvSeal, counts, values) {
	let plain = 0;
	for (const v of values) {
		const k = kindOf(EnvSeal, v);
		counts[k]++;
		if (k === 'plaintext') plain++;
	}
	return plain;
}

// Seals one value and proves the ciphertext opens to the same text.
async function sealChecked(seal, value) {
	const text = EnvSealRef.scalar(value);
	const ct = await seal.seal(text);
	const back = await seal.open(ct);
	if (back !== text) {
		const e = new Error('roundtrip');
		e.reason = 'roundtrip_mismatch';
		throw e;
	}
	return ct;
}


function reasonOf(e) {
	return (e && typeof e.reason === 'string') ? e.reason : 'server_error';
}

async function owners(redis, seal, apply, counts, state) {
	for await (const batch of redis.scanIterator({ MATCH: 'env:*', COUNT: 200 })) {
		for (const key of (Array.isArray(batch) ? batch : [batch])) {
			if (state.aborted) return;
			if (apply) await redis.watch(key);
			const raw = await redis.get(key);
			let list;
			try { list = JSON.parse(raw); } catch (_e) { list = null; }
			if (!Array.isArray(list)) {
				if (apply) await redis.unwatch();
				continue;
			}
			counts.holders++;
			const values = [];
			for (const entry of list) {
				if ((entry !== null) && (typeof entry === 'object')) values.push(entry[Object.keys(entry)[0]]);
			}
			const plain = countValues(EnvSealRef, counts, values);
			if (!apply || plain === 0) {
				if (apply) await redis.unwatch();
				continue;
			}
			try {
				const next = [];
				for (const entry of list) {
					if ((entry === null) || (typeof entry !== 'object')) { next.push(entry); continue; }
					const name = Object.keys(entry)[0];
					const value = entry[name];
					next.push((kindOf(EnvSealRef, value) === 'plaintext') ? Object.fromEntries([[name, await sealChecked(seal, value)]]) : entry);
				}
				let result;
				try {
					result = await redis.multi().set(key, JSON.stringify(next)).exec();
				} catch (e) {
					if (e && e.name === 'WatchError') result = null; else throw e;
				}
				if (result === null) counts.conflict++; else counts.written++;
			} catch (e) {
				await redis.unwatch().catch(() => { /* ignore */ });
				counts.failed++;
				state.reasons[reasonOf(e)] = (state.reasons[reasonOf(e)] || 0) + 1;
				if (ABORT_CLASSES.has(reasonOf(e))) state.aborted = true;
			}
		}
	}
}

async function devices(devicelib, seal, apply, counts, state) {
	const body = await devicelib.list({ include_docs: true });
	const rows = (body && Array.isArray(body.rows)) ? body.rows : [];
	for (const row of rows) {
		if (state.aborted) return;
		const doc = row && row.doc;
		if (!doc || (typeof doc._id !== 'string') || doc._id.startsWith('_design/')) continue;
		const env = doc.environment;
		if ((env === null) || (typeof env !== 'object') || Array.isArray(env)) continue;
		counts.holders++;
		const names = Object.keys(env).filter((n) => EnvSealRef.isValidName(n));
		const plain = countValues(EnvSealRef, counts, names.map((n) => env[n]));
		if (!apply || plain === 0) continue;
		try {
			const next = {};
			for (const name of names) {
				next[name] = (kindOf(EnvSealRef, env[name]) === 'plaintext') ? await sealChecked(seal, env[name]) : env[name];
			}
			doc.environment = next;
			try {
				await devicelib.insert(doc); // carries the _rev that was read
				counts.written++;
			} catch (e) {
				if (e && e.statusCode === 409) counts.conflict++; else throw e;
			}
		} catch (e) {
			counts.failed++;
			state.reasons[reasonOf(e)] = (state.reasons[reasonOf(e)] || 0) + 1;
			if (ABORT_CLASSES.has(reasonOf(e))) state.aborted = true;
		}
	}
}

async function main(argv) {
	const args = parseArgs(argv);
	if (args.help) { console.log(usage()); return 0; }
	if (args.error) { console.error(usage()); return 2; }
	const apply = (args.mode === '--apply');

	const Globals = require('../lib/thinx/globals.js');
	const Database = require('../lib/thinx/database.js');
	EnvSealRef = require('../lib/thinx/envseal.js');
	const seal = new EnvSealRef();
	const redisLib = require('redis');

	const redis = redisLib.createClient(Globals.redis_options());
	redis.on('error', () => { /* reported through the failing command */ });
	await redis.connect();
	const devicelib = require('../lib/thinx/couch.js')(new Database().uri()).use(Globals.prefix() + 'managed_devices');

	const state = { aborted: false, reasons: {} };
	const result = { mode: args.mode.slice(2), owners: newCounts(), devices: newCounts() };
	try {
		await owners(redis, seal, apply, result.owners, state);
		await devices(devicelib, seal, apply, result.devices, state);
	} finally {
		await redis.quit().catch(() => { /* ignore */ });
	}
	result.aborted = state.aborted;
	result.reasons = state.reasons;

	for (const scope of ['owners', 'devices']) {
		const c = result[scope];
		console.log(`[seal-env-values] ${scope}: holders=${c.holders} sealed=${c.sealed} plaintext=${c.plaintext} empty=${c.empty}` +
			(apply ? ` written=${c.written} conflict=${c.conflict} failed=${c.failed}` : ''));
	}
	if (state.aborted) console.log('[seal-env-values] aborted: key service unavailable');
	if (args.json) console.log(JSON.stringify(result));
	const bad = result.owners.failed + result.owners.conflict + result.devices.failed + result.devices.conflict;
	return (state.aborted || bad > 0) ? 1 : 0;
}

module.exports = { main, parseArgs, kindOf };

if (require.main === module) {
	main(process.argv.slice(2)).then(
		(code) => { process.exitCode = code; },
		() => { console.error('[seal-env-values] failed'); process.exitCode = 1; }
	);
}
