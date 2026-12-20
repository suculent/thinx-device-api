/*
 * Environment values sealed with OpenBao Transit, like the owner's deploy keys.
 *
 * Owner variables (Redis env:<owner>) and per-device variables (device.environment
 * in CouchDB) are stored as `vault:vN:` ciphertext under the Transit key
 * thinx-owner-env; nothing else about a value is kept at rest. Only the builder
 * opens them, at build time. The API answers names with MASK in place of values.
 *
 * Writing back MASK for a name keeps the value stored under that name, so an
 * editor seeded from the masked map changes only what the owner retyped.
 *
 * A value that is not ciphertext is a legacy plaintext value written before
 * this module existed: open() answers it as-is so builds keep working until
 * scripts/seal-env-values.js has sealed it, and every write seals it.
 *
 * Output discipline: never log or attach a value, plaintext or ciphertext.
 * Failures are Transit's TransitError (its own one log line) or an EnvSealError
 * whose message is "envseal_" + reason.
 */

const Transit = require("./transit.js");

const ENV_KEY = "thinx-owner-env";
const MASK = "*****";
const CIPHERTEXT = /^vault:v[1-9][0-9]*:/;
const FORBIDDEN_NAMES = new Set(["__proto__", "constructor", "prototype"]);

class EnvSealError extends Error {
	constructor(reason) {
		super("envseal_" + reason);
		this.name = "EnvSealError";
		this.reason = reason;
	}
}

class EnvSeal {

	// opts.transit: a Transit-like client (specs); else the process-wide client
	// for thinx-owner-env.
	constructor(opts) {
		opts = opts || {};
		this.transit = opts.transit || null;
	}

	static get MASK() { return MASK; }
	static get ENV_KEY() { return ENV_KEY; }
	static get EnvSealError() { return EnvSealError; }

	client() {
		if (!this.transit) this.transit = Transit.sharedFor(ENV_KEY);
		return this.transit;
	}

	static isSealed(value) {
		return (typeof (value) === "string") && CIPHERTEXT.test(value);
	}

	// A name that may be a map key: a non-empty string that names no prototype property.
	static isValidName(name) {
		return (typeof (name) === "string") && (name.trim().length > 0) && !FORBIDDEN_NAMES.has(name);
	}

	// The stored form of a scalar: strings as-is, finite numbers and booleans as
	// text (the console accepts them; the build header and environment.json carry
	// text). Anything else is refused.
	static scalar(value) {
		if (typeof (value) === "string") return value;
		if ((typeof (value) === "number") && Number.isFinite(value)) return String(value);
		if (typeof (value) === "boolean") return String(value);
		return null;
	}

	// The names of a stored map with MASK in place of every value.
	static masked(map) {
		const out = {};
		if ((map === null) || (typeof (map) !== "object") || Array.isArray(map)) return out;
		for (const name of Object.keys(map)) {
			if (!EnvSeal.isValidName(name)) continue;
			out[name] = MASK;
		}
		return out;
	}

	// Resolves the ciphertext of one value. The empty string has no secret and is
	// stored as "" (Transit refuses an empty plaintext).
	async seal(value) {
		const text = EnvSeal.scalar(value);
		if (text === null) throw new EnvSealError("invalid_value");
		if (text.length === 0) return "";
		if (EnvSeal.isSealed(text)) throw new EnvSealError("invalid_value"); // never store client-made ciphertext
		const buf = Buffer.from(text, "utf8");
		try {
			return await this.client().encryptKey(buf);
		} finally {
			buf.fill(0);
		}
	}

	// Resolves the plaintext of one stored value (legacy plaintext as-is).
	async open(stored) {
		if (!EnvSeal.isSealed(stored)) {
			const text = EnvSeal.scalar(stored);
			return (text === null) ? "" : text;
		}
		const buf = await this.client().decryptKey(stored);
		try {
			return buf.toString("utf8");
		} finally {
			buf.fill(0);
		}
	}

	// Resolves a prototype-free { name: plaintext } map of a stored map. One
	// failed value rejects the whole map: a build never runs on part of it.
	async openMap(stored) {
		const out = Object.create(null);
		if ((stored === null) || (typeof (stored) !== "object") || Array.isArray(stored)) return out;
		for (const name of Object.keys(stored)) {
			if (!EnvSeal.isValidName(name)) continue;
			out[name] = await this.open(stored[name]);
		}
		return out;
	}

	// Resolves the map to store for an edit: `next` is what the owner sent,
	// `current` what is stored. A name sent as MASK keeps its stored value (a
	// legacy plaintext one is sealed now); MASK for a name with nothing stored is
	// refused, as is any invalid name or value. A name not sent is dropped.
	async sealMap(next, current) {
		if ((next === null) || (typeof (next) !== "object") || Array.isArray(next)) throw new EnvSealError("invalid_environment");
		const stored = ((current !== null) && (typeof (current) === "object") && !Array.isArray(current)) ? current : {};
		const out = {};
		for (const name of Object.keys(next)) {
			if (!EnvSeal.isValidName(name)) throw new EnvSealError("invalid_name");
			const value = next[name];
			if (value === MASK) {
				if (!Object.prototype.hasOwnProperty.call(stored, name)) throw new EnvSealError("masked_value_not_stored");
				const kept = stored[name];
				out[name] = EnvSeal.isSealed(kept) ? kept : await this.seal(EnvSeal.scalar(kept) === null ? "" : kept);
				continue;
			}
			out[name] = await this.seal(value);
		}
		return out;
	}
}

module.exports = EnvSeal;
