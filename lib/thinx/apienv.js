/** This THiNX Device Management API module is responsible for managing Environment variables securely. */

// Values are stored as OpenBao Transit ciphertext (lib/thinx/envseal.js); names stay
// plain so list() needs no key service. Only values() opens them, for the build header.
const EnvSeal = require("./envseal.js");

module.exports = class APIEnv {

	// seal: an EnvSeal (specs pass one with a fake Transit client)
	constructor(redis, seal) {
		if (typeof (redis) === "undefined") throw new Error("APIEnv now requires connected redis.");
		this.redis = redis;
		this.seal = seal || new EnvSeal();
	}

	/**
	 * Store new Environment variable for owner
	 * @param {string} owner - owner_id
	 * @param {string} key - requested variable name
	 * @param {string} value - requested value
	 * @param {function} callback (err, response) - async return callback, should confirm creation...
	 */

	create(owner, key, value, callback) {

		// key is request data: never let it name a prototype property
		if (key === "__proto__" || key === "constructor" || key === "prototype") {
			return callback(false, "invalid_key");
		}

		// the property name the new entry is stored under (a number key becomes "5")
		const stored_name = String(key);
		if (!EnvSeal.isValidName(stored_name)) return callback(false, "invalid_key");

		// Sealed before anything is read or written: a refused value stores nothing.
		this.seal.seal(value).then((sealed) => {
			// one entry, built without a dynamic property write on a plain object
			this.store(owner, stored_name, Object.fromEntries([[stored_name, sealed]]), key, callback);
		}, (e) => {
			const reason = (e instanceof EnvSeal.EnvSealError) ? e.reason : "key_service_unavailable";
			callback(false, reason);
		});
	}

	store(owner, stored_name, env_var_object, key, callback) {

		this.redis.get("env:" + owner, (error, existing) => {

			var env_vars = JSON.parse(existing);
			if (env_vars === null) {
				env_vars = [];
			}

			// D-02: skip only the entry with exactly this name, so it is replaced by the new
			// value; a name that merely contains the key stays (editing WIFI keeps WIFI_SSID)
			var new_vars = [];
			for (var dindex in env_vars) {
				var obj = env_vars[dindex];
				if (Object.keys(obj)[0] === stored_name) {
					continue;
				}
				new_vars.push(env_vars[dindex]);
			}
			new_vars.push(env_var_object);

			this.redis.set("env:" + owner, JSON.stringify(new_vars));

			callback(true, key);

		});

	}

	/**
	 * Fetch Environment variable (internal method only)
	 * @param {string} owner - owner_id (may be optional but speeds things up... will be owner id!)
	 * @param {string} name - API key name
	 * @param {function} callback (result, apikey) - async return callback, returns true or false and error
	 */

	fetch(owner, name, callback) {
		this.redis.get("env:" + owner, (error, json_keys) => {
			if (!json_keys) {
				return callback(false, "key_not_found");
			}
			const keys = JSON.parse(json_keys);
			for (var key in keys) {
				if (Object.keys(keys[key])[0] == name) {
					return callback(true, keys[key]);
				}
			}
		});
	}

	/**
	 * Revoke Environment variable
	 * @param {string} owner - owner_id
	 * @param {string} name - name of the variable
	 * @param {function} callback - async return callback, returns true or false and error
	 */

	revoke(owner, changes, callback) {

		// Fetch owner keys from redis
		this.redis.get("env:" + owner, (error, json_keys) => {

			// Check Environment variables against stored objects
			if ((json_keys == []) || (typeof (json_keys) === "undefined") || (json_keys === null)) {
				console.log("[ENVVar:revoke:error]:", error);
				callback(false, "owner_not_found");
				return;
			}

			// Parse all env vars and list of changes for each
			var new_vars = [];
			var deleted_vars = {};
			var deletes = 0;
			var vars = JSON.parse(json_keys);
			for (var ki in vars) {
				var env_name = "" + Object.keys(vars[ki])[0];
				var deleted = false;
				for (var nindex in changes) {
					var name = changes[nindex];
					if (env_name == name) {
						if (typeof (deleted_vars[name]) === "undefined") {
							deleted_vars[name] = "deleted";
							deletes++;
							deleted = true;
						}
					}
				}
				if (deleted === false) {
					new_vars.push(vars[ki]);
				}
			}

			if (deletes == 0 || deleted_vars.count == 0) {
				callback(false, "nothing_to_revoke");
				return;
			}

			this.redis.set("env:" + owner, JSON.stringify(new_vars));
			callback(true, deleted_vars);
		});
	}

	/**
	 * List Environment variables for owner
	 * @param {string} owner - 'owner' id
	 * @param {function} callback (err, body) - async return callback
	 */

	list(owner, callback) {
		this.redis.get("env:" + owner, (error, json_keys) => {
			if ((typeof (json_keys) !== "undefined") && (json_keys !== null)) {
				var env_keys = JSON.parse(json_keys);
				if (env_keys === null) {
					env_keys = [];
				}
				var exportedKeys = [];
				for (var index in env_keys) {
					exportedKeys.push(Object.keys(env_keys[index])[0]);
				}
				callback(true, exportedKeys);
			} else {
				callback(true, []);
			}
		});
	}

	/**
	 * Environment variable values for owner, for the build header only.
	 * list() answers names alone (the console shows them; values stay server-side),
	 * so the builder had no way to read a value such as THINX_ENV_SSID.
	 * Sealed values are opened through OpenBao Transit; if any one cannot be opened
	 * the callback gets (false, {}) and the build must not run on a partial map.
	 * @param {string} owner - 'owner' id
	 * @param {function} callback (success, values) - values is a { name: value } map
	 *   without a prototype; prototype-naming entries and non-string names are skipped
	 */

	values(owner, callback) {
		this.redis.get("env:" + owner, (error, json_keys) => {
			const values = Object.create(null);
			if ((typeof (json_keys) === "undefined") || (json_keys === null)) {
				return callback(true, values);
			}
			let env_vars;
			try {
				env_vars = JSON.parse(json_keys);
			} catch (_e) {
				return callback(false, values);
			}
			if (!Array.isArray(env_vars)) return callback(true, values);
			const stored = Object.create(null);
			for (const entry of env_vars) {
				if ((entry === null) || (typeof (entry) !== "object")) continue;
				const name = Object.keys(entry)[0];
				if ((typeof (name) !== "string") || (name === "__proto__") || (name === "constructor") || (name === "prototype")) continue;
				stored[name] = entry[name];
			}
			this.seal.openMap(stored).then(
				(opened) => callback(true, opened),
				() => callback(false, Object.create(null))
			);
		});
	}
};
