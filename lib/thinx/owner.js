/** This THiNX Device Management API module is responsible for managing userlib records. */

let Globals = require("./globals.js");
const logSafe = require("./logsafe");
let app_config = Globals.app_config();
let prefix = Globals.prefix();

const formData = require('form-data');
const Mailgun = require('mailgun.js');
const mailgun = new Mailgun(formData);
const { readSecret } = require("./secrets.js"); // #418: Docker secrets > env

// SEC-CFG-02: prefer /run/secrets/MAILGUN_API_KEY (swarm), fall back to env.
// Without a key no client is built and sendMail fails fast (D-02).
const mailgun_key = readSecret("MAILGUN_API_KEY");
let mg = null;
if (mailgun_key) {
	mg = mailgun.client({
		username: 'api',
		key: mailgun_key
	});
} else {
	console.log("ℹ️ [info] [owner] MAILGUN_API_KEY not set — Mailgun e-mail disabled");
}

const Database = require("./database.js");

const sha256 = require("sha256");
const fs = require("fs-extra");

const Auth = require('./auth'); 
const Sanitka = require('./sanitka');
const AuditLog = require("./audit"); let alog = new AuditLog();
const ApiKey = require("./apikey");
const Deployment = require("./deployment"); let deploy = new Deployment();
const ACL = require('./acl');
const Util = require("./util.js");
const { buildPasswordResetRedirectURL } = require("./password_reset_url.js");

const default_repos = {
	"7038e0500a8690a8bf70d8470f46365458798011e8f46ff012f12cbcf898b2f3": {
		"alias": "THiNX Vanilla ESP8266 Arduino",
		"url": "https://github.com/suculent/thinx-firmware-esp8266-ino.git",
		"branch": "origin/master",
		"platform": "arduino"
	},
	"7038e0500a8690a8bf70d8470f46365458798011e8f46ff012f12cbcf898b2f4": {
		"alias": "THiNX Vanilla ESP8266 Platform.io",
		"url": "https://github.com/suculent/thinx-firmware-esp8266-pio.git",
		"branch": "origin/master",
		"platform": "platformio"
	},
	"7038e0500a8690a8bf70d8470f46365458798011e8f46ff012f12cbcf898b2f5": {
		"alias": "THiNX Vanilla ESP8266 Lua",
		"url": "https://github.com/suculent/thinx-firmware-esp8266-lua.git",
		"branch": "origin/master",
		"platform": "nodemcu"
	},
	"7038e0500a8690a8bf70d8470f46365458798011e8f46ff012f12cbcf898b2f6": {
		"alias": "THiNX Vanilla ESP8266 Micropython",
		"url": "https://github.com/suculent/thinx-firmware-esp8266-upy.git",
		"branch": "origin/master",
		"platform": "micropython"
	},
	"7038e0500a8690a8bf70d8470f46365458798011e8f46ff012f12cbcf898b2f7": {
		"alias": "THiNX Vanilla ESP8266 MongooseOS",
		"url": "https://github.com/suculent/thinx-firmware-esp8266-mos.git",
		"branch": "origin/master",
		"platform": "mongoose"
	}
};

const html_mail_header = "<!DOCTYPE html><html><head></head><body>";
const html_mail_footer = "</body></html>";

const DEFAULT_APIKEY_NAME = "Default MQTT API Key";

module.exports = class Owner {

	constructor(redis) {		
		if (typeof(redis) === "undefined") throw new Error("Owner/User requires connected Redis client or Auth.");
		this.db = new Database();
		let db_uri = this.db.uri();
		this.userlib = require("./couch")(db_uri).use(prefix + "managed_users");
		this.auth = new Auth(redis);
		this.redis = redis;
		this.apikey = new ApiKey(redis);
	}

	// private function of update(...)
	stringToBoolean(val) {
		if (typeof (val) !== "string") return val;
		let a = {
			'true': true,
			'false': false
		};
		return a[(val.toLowerCase())];
	}

	sendMail(contents, type, callback) {
		if (mg === null) return callback(false, type + "_failed"); // D-02: logged once at load
		mg.messages.create(app_config.mailgun.domain, contents)
			.then((msg) => {
				console.log("[debug] mg.messages.create", msg);
				callback(true, type + "_sent");
			}) // logs response data
			.catch(err => {
				// SEC-PII-01: redact - err carries Mailgun accesstoken; emit only msg + status.
				console.log(`☣️ [error] mailgun ${type} err msg=${err && err.message} status=${err && err.status}`);
				callback(false, type + "_failed");
			}); // logs any error
	}

	sendGDPRExpirationEmail24(user, email, callback) {

		console.log("ℹ️ [info] Day before GDPR delete warning: " + user.owner);

		let deleteIn24Email = {
			from: 'THiNX API <api@' + app_config.mailgun.domain + '>',
			to: email,
			subject: "Your data will be deleted",
			text: "Hello " + user.first_name + " " + user.last_name +
				". This is a notification warning, that your data will be deleted in 24 hours due to GDPR regulations. In case you want to prevent data loss, log into your THiNX account.",
			html: html_mail_header + "<p>Hello " + user.first_name +
				" " + user.last_name +
				".</p><p>This is a notification warning, that your data will be deleted in 24 hours due to GDPR regulations. In case you want to prevent data loss, log into your THiNX account.</p><p>" +
				"</p><p>This e-mail was sent automatically. Please do not reply.</p>Sincerely your THiNX</p>" + html_mail_footer
		};

		this.sendMail(deleteIn24Email, "mail_24", callback);
	}

	sendGDPRExpirationEmail168(user, email, callback) {

		console.log("ℹ️ [info] Week before GDPR delete warning: " + user.owner);

		let deleteIn168Email = {
			from: 'THiNX API <api@' + app_config.mailgun.domain + '>',
			to: email,
			subject: "Your data will be deleted",
			text: "Hello " + user.first_name + " " + user.last_name +
				". This is a notification warning, that your data will be deleted in one week due to GDPR regulations. In case you want to prevent data loss, log into your THiNX account.",
			html: html_mail_header + "<p>Hello " + user.first_name +
				" " + user.last_name +
				".</p><p>This is a notification warning, that your data will be deleted in one week due to GDPR regulations. In case you want to prevent data loss, log into your THiNX account.</p><p>" +
				"</p><p>This e-mail was sent automatically. Please do not reply.</p>Sincerely your THiNX</p>" + html_mail_footer
		};

		this.sendMail(deleteIn168Email, "mail_168", callback);
	}

	sendResetEmail(user, email, callback) {

		let port = "";
		if (app_config.debug.allow_http_login === true) {
			port = ":" + app_config.port;
		}

		let link =
			app_config.api_url + port + "/api/user/password/reset?owner=" +
			user.owner + "&reset_key=" + user.reset_key;

		let resetEmail = {
			from: 'THiNX API <api@' + app_config.mailgun.domain + '>',
			to: email,
			subject: "Someone has requested password reset",
			text: "Hello " + user.first_name + " " + user.last_name +
				". Someone has requested to reset your THiNX password for username " + user.username + " - " + link +
				"This e-mail was sent automatically. Please do not reply. Sincerely your THiNX",
			html: html_mail_header + "<p>Hello " + user.first_name +
				" " + user.last_name +
				".</p> Someone has requested to <a href='" + link +
				"'>reset</a> your THiNX password for username <b>" + user.username +
				"</b>.<br/><p>" + link +
				"</p><p>This e-mail was sent automatically. Please do not reply.</p>Sincerely your THiNX</p>" + html_mail_footer
		};

		// Skip in test
		if ((process.env.ENVIRONMENT === "test") || (process.env.ENVIRONMENT === "development")) {
			// SEC-PII-01: log line redacted; callback VALUE stays raw - the chai-http
			// spec at ZZ-AppSessionUserSpec.js:191-198 chains through this raw value.
			console.log("[test] sending reset key directly", Util.redactToken(user.reset_key));
			return callback(true, user.reset_key);
		}

		this.sendMail(resetEmail, "reset", callback);
	}

	/**
	 * Generates new reset key and e-mail
	 * @param {Document} user User document
	 * @param {string} email User email
	 * @param {function} callback responder
	 */
	resetUserWithKey(user, email, client, callback) {
		// Backward-compatible arity: support legacy (user, email, callback) callers.
		if (typeof client === "function") { callback = client; client = undefined; }
		user.reset_key = sha256(email + new Date().toString());
		// AUTH-RESET-ORIGIN: record which console initiated the reset so the GET
		// handler (password_reset) can redirect back to the right path. Only "vue"
		// is recognised; everything else normalises to the legacy default.
		user.reset_console = (client === "vue") ? "vue" : "legacy";
		this.update(user.owner, { reset_key: user.reset_key, reset_console: user.reset_console }, (success, message) => {
			if (!success) {
				console.log("☣️ [error] resetUserWithKey update failed", message);
				callback(false, message);
			} else {
				console.log("ℹ️ [info] will send reset e-mail with key", Util.redactToken(user.reset_key));
				this.sendResetEmail(user, email, callback);
			}
		});
	}

	sendActivationEmail(object, callback) {

		let base_url = app_config.api_url;

		let port = "";
		if (app_config.debug.allow_http_login === true) {
			port = ":" + app_config.port;
		}

		let link = base_url + port + "/api/user/activate?owner=" + object.new_owner_hash +
			"&activation=" + object.new_activation_token;

		// Creates registration e-mail with activation link
		let activationEmail = {
			from: 'THiNX API <api@' + app_config.mailgun.domain + '>',
			to: object.email,
			subject: "Your new account activation",
			text: "Hello " + object.first_name + " " + object.last_name + ". Please >activate your THiNX account" + object.username + " - " + link +
				"This e-mail was sent automatically. Please do not reply. Sincerely your THiNX",
			html: html_mail_header + "<p>Hello " + object.first_name +
				" " +
				object.last_name +
				".</p><p> Please <a href='" + link +
				"'>activate</a> your THiNX account <b>" + object.username + "</b>.</p><p>" + link +
				"</p><p>This e-mail was sent automatically. Please do not reply.</p>Sincerely your THiNX</p>" + html_mail_footer
		};



		// In case of localhost installs, admin has to activate using this logline:
		if (app_config.public_url.indexOf("localhost") !== -1) {
			// SEC-PII-01: redact activation token in the LOG; callback link stays raw
			// so the admin can still click through. Operator has the raw token on disk.
			const log_link = link.replace(object.new_activation_token, Util.redactToken(object.new_activation_token));
			console.log("🚨 NOT sending activation e-mail on localhost! You need to open following URL in your browser:\n" + log_link);
			return callback(true, link);
		}

		// Normal user flows
		console.log(`ℹ️ [info] Sending activation e-mail to ${Util.redactEmail(activationEmail.to)} with token ${Util.redactToken(object.new_activation_token)}`);

		// Skip in test
		if ((process.env.ENVIRONMENT === "test") || (process.env.ENVIRONMENT === "development")) {
			return callback(true, {
				success: true,
				response: object.new_activation_token,
				note: "activation_token"
			});
		}

		this.sendMail(activationEmail, "activation", callback);
	}

	// public

	// NOTE (won't-fix, owner-transfer item 1): avatar_path is built from app_config.data_root with no
	// development-mode override. Harmless outside production file-serving (dev/test use no separate
	// data root), so left as-is by decision 2026-10-06.
	avatar_path(owner) {
		return app_config.data_root + app_config.deploy_root + "/" + owner + "/avatar.json";
	}

	avatar(owner) {
		let afile = this.avatar_path(owner);
		if (fs.existsSync(afile)) {
			return fs.readFileSync(afile).toString();
		} else {
			return "";
		}
	}

	saveAvatar(owner, avatar, callback) {
		const afile = this.avatar_path(owner);
		fs.ensureFileSync(afile);
		fs.writeFileSync(afile, avatar);
		callback(true, "avatar_saved");
	}

	// Returns Default MQTT API Key or creates one. Calls back exactly once with
	// (true, {key, hash, alias}) or (false, "default_owner_api_key_missing").
	async mqtt_key(owner_id, callback) {

		// The broker credential is read from the key store, never from the console list (quick 261003-w13).
		this.apikey.get_owner_mqtt_apikey(owner_id, (found, result) => {

			if (found === true) return callback(true, result);

			if (result !== "owner_mqtt_key_missing") {
				console.log(`☣️ [error] [owner] Default MQTT API Key of owner ${owner_id} not readable: ${result}`);
				return callback(false, "default_owner_api_key_missing");
			}

			// No Default key yet: create it; this calls back with the created entry.
			console.log("⚠️ [warning] 'Default MQTT API Key' not found, creating new one...");
			this.create_default_mqtt_apikey(owner_id, (created, entry) => {
				if ((created === true) && (entry !== null) && (typeof (entry) === "object") && (typeof (entry.key) === "string") && (entry.key.length > 0)) {
					return callback(true, entry);
				}
				console.log("☣️ [error] first API Key not found nor created!");
				callback(false, "default_owner_api_key_missing");
			});
		});
	}

	// Restores the owner's broker credential when it is missing from Redis.
	// create_mqtt_access writes it only once, when the Default MQTT API Key is
	// created, and devices re-register theirs on every boot, so an owner whose
	// `<owner_id>` Redis entry was lost (a Redis restore without it) could never
	// log in to the broker again, even though the key itself still existed.
	// Calls back exactly once with (true, "present" | "restored") or (false, reason);
	// never overwrites an existing entry and never writes when Redis errors.
	ensure_mqtt_credential(owner_id, entry, callback) {
		if ((typeof (owner_id) !== "string") || (owner_id.length === 0)) return callback(false, "invalid_owner");
		const username = Sanitka.username(owner_id);
		if (username !== owner_id) return callback(false, "invalid_owner");
		if ((entry === null) || (typeof (entry) !== "object") || (typeof (entry.key) !== "string") || (entry.key.length === 0)) return callback(false, "owner_mqtt_key_missing");
		this.redis.exists(username, (error, count) => {
			if (error) return callback(false, "redis_unavailable");
			if (Number(count) > 0) return callback(true, "present");
			console.log(`⚠️ [warning] [owner] broker credential missing for owner ${username}, restoring it from the Default MQTT API Key`);
			this.auth.add_mqtt_credentials(username, entry.key /* key, not hash! */, () => callback(true, "restored"));
		});
	}

	async profile(owner, callback) {
		try {
			const body = await this.userlib.get(owner);
			let fn = body.first_name;
			let ln = body.last_name;

			if (typeof (body.info) !== "undefined") {
				fn = body.info.first_name;
			}

			if (typeof (body.info.last_name) !== "undefined") {
				ln = body.info.last_name;
			}

			// Issue E (2026-05-26): legacy console at services/console/src/app/views/profile/account.html:55
			// binds to {{$root.profile.email}} (top-level). Without this flatten, the binding resolves
			// to undefined and the input shows the "john@doe.com" placeholder. CouchDB stores email
			// both at top-level (body.email) and under body.info.email; prefer top-level, fall back to
			// info.email for older user docs that may only have it nested. Vue console treats this as
			// additive (extra field is ignored). See parent Phase 1 SUMMARY / Issue E.
			let email = (typeof (body.email) !== "undefined") ? body.email : (body.info && body.info.email);

			callback(true, {
				first_name: fn,
				last_name: ln,
				email: email,
				username: body.username,
				owner: body.owner,
				avatar: this.avatar(body.owner),
				info: body.info,
				admin: (typeof(body.admin) === "undefined") ? false : body.admin
			});
		} catch (err) {
			console.log("☣️ [error] [owner] profile failed, status", (err && err.statusCode) || "-");
			return callback(false, "profile_fetch_failed"); // the error itself stays out of the response
		}
	}

	// Internal Update ETL
	process_update(body, callback) {

		let update_key = null;
		let update_value = null;

		/** 
		 * This is a coded white-list of supported values, that can be changed by calling POST /api/user/profile.
		 * Changes can:
		 * 1. call specific methods that must call the API response callback
		 * 2. or us the update_key and update_value to write single specific value in a call.
		 */

		// Personal Details
		if (typeof (body.info) !== "undefined") {
			update_key = "info";
			update_value = body.info;
		}

		// User's GDPR preference
		if (typeof (body.gdpr) !== "undefined") {
			update_key = "gdpr_consent";
			update_value = this.stringToBoolean(body.gdpr);
		}

		// Allows changing transmit_key for device's cssid and cpass using external API (instead of global value set by conf/config.json).
		if (typeof (body.transmit_key) !== "undefined") {
			update_key = "transmit_key";
			update_value = body.transmit_key;
		}

		if (typeof (body.transformers) !== "undefined") {
			update_key = "transformers";
			update_value = body.transformers;
		}

		if (typeof (body.repos) !== "undefined") {
			update_key = "repos";
			update_value = body.repos;
		}

		// Allows changing transmit_key for device's cssid and cpass using external API (instead of global value set by conf/config.json).
		if (typeof (body.reset_key) !== "undefined") {
			update_key = "reset_key";
			update_value = body.reset_key;
		}

		callback(update_key, update_value);
	}

	// Internal Update Writer
	async apply_update(owner, update_key, update_value, callback) {
		let changes = {};
		changes[update_key] = update_value;
		try {
			await this.userlib.get(owner);
		} catch (error) {
			alog.log(owner, "Profile update error " + error, "error");
			console.log("☣️ [error] [owner] profile update read failed, status", (error && error.statusCode) || "-");
			return callback(false, "profile_update_failed"); // the error itself stays out of the response
		}
		try {
			await this.userlib.atomic("users", "edit", owner, changes);
			alog.log(owner, "Profile updated successfully.", "info");
			callback(true, update_value);
		} catch (uerror) {
			console.log("☣️ [error] [owner] profile update failed for key " + update_key + " (status " + (uerror && uerror.statusCode) + ")");
			alog.log(owner, "Profile update failed.", "error");
			return callback(false, "profile_update_failed");
		}
	}

	// Public callers (call-graph spot-check per ROADMAP success criterion 3):
	//   - lib/router.profile.js:33  — POST /api/profile (profile editor)
	//   - lib/router.gdpr.js:135    — GDPR purge flow (reset_key-cleanup path)
	// Signature `(owner, body, callback)` MUST stay in this order — both callers
	// rely on the positional binding. Owner.update has NO `this.userlib.*` calls
	// of its own; all DB work is delegated to `apply_update` (async since 07-1)
	// via the existing callback-passthrough. The `async` keyword is added for
	// file-wide consistency with the rest of the converted owner.js surface;
	// the method does no `await`-ing itself by design.
	async update(owner, body, callback) {

		if ((typeof (owner) === "undefined") || (owner === null)) {
			return callback(false, "undefined_owner");
		}

		// User Image
		if (typeof (body.avatar) !== "undefined") {
			this.saveAvatar(owner, body.avatar, (success, err) => {
				callback(success, err);
			});
			return;
		}

		this.process_update(body, (update_key, update_value) => {
			alog.log(owner, "Attempt to update owner: " + owner + " with: " + update_key);
			if ((typeof (update_key) === "undefined") || (update_key === null)) {
				console.log("🔨 [debug] [owner] invalid_protocol_update_key_missing");
				return callback(false, "invalid_protocol_update_key_missing");
			}
			this.apply_update(owner, update_key, update_value, callback);
		});
	}

	/**
	 * Check existence of a username
	 * @param {*} username - username to be checked
	 * @param {*} callback - callback to be called with result
	 * @return {any} false if not found, otherwise returns user record
	 */
	async validate(username, callback) {
		// Search the user in DB
		try {
			const db_body = await this.userlib.view("users", "owners_by_username", {
				"key": username,
				"include_docs": false
			});
			if (typeof (db_body) === "undefined") {
				return callback(false);
			}
			if ((typeof (db_body.rows) === "undefined") || (db_body.rows.count > 1)) {
				return callback(false);
			}
			callback(db_body);
		} catch (_xerr) {
			callback(false);
		}
	}

	async password_reset(owner, reset_key, callback) {

		if (typeof (reset_key) === "undefined") {
			console.log("☣️ [error] Missing reset key.");
			return callback(false, "missing_reset_key");
		}

		// SEC-PII-01: alog.log persists to CouchDB managed_logs - redact reset_key.
		alog.log(owner, "Attempt to reset password with: " + Util.redactToken(reset_key), "warning");

		let body;
		try {
			body = await this.userlib.view("users", "owners_by_resetkey", {
				"key": reset_key,
				"include_docs": true
			});
		} catch (err) {
			console.log("☣️ [error] [owner] owners_by_resetkey failed, status", (err && err.statusCode) || "-");
			return callback(false, "password_reset_failed"); // the error itself stays out of the response
		}

		if (body.rows.length === 0) {
			return callback(false, "user_not_found");
		}

		let user = body.rows[0].doc;
		let user_reset_key = user.reset_key;

		if (typeof (user_reset_key) === "undefined") {
			user_reset_key = null;
		}

		console.log(`ℹ️ [info] Attempting to reset password with key ${Util.redactToken(reset_key)}`);

		if (reset_key !== user_reset_key) {
			console.log("☣️ [error] reset_key does not match");
			callback(false, "invalid_reset_key");
		} else {
			// AUTH-RESET-ORIGIN: the originating console is recorded as user.reset_console
			// at init time (resetUserWithKey). A vue-origin reset must land on the Vue SPA's
			// OWN origin (app_config.console_url) at the hash route `/#/password-reset` — the
			// legacy host (public_url) serves AngularJS there, not the Vue reset page. Every
			// other origin uses the legacy static `/password.html` on public_url. username is
			// carried through so the Vue page can expose a hidden autocomplete="username"
			// field. See lib/thinx/password_reset_url.js (unit-tested in spec/node).
			const url = buildPasswordResetRedirectURL({
				app_config,
				reset_console: user.reset_console,
				username: user.username,
				reset_key,
				owner
			});
			callback(true, { redirectURL: url });
		}
	}

	async password_reset_init(email, client, callback) {

		// Backward-compatible arity: support legacy (email, callback) callers.
		if (typeof client === "function") { callback = client; client = undefined; }

		let body;
		try {
			body = await this.userlib.view("users", "owners_by_email", {
				"key": email,
				"include_docs": true // might be useless
			});
		} catch (err) {
			// SEC-PII-01: scope err to err.message to avoid leaking CouchDB view envelope.
			console.log("☣️ [error] [password_reset_init]", (err && err.message) ? err.message : String(err), "Found 0 users matching this e-mail.");
			return callback(false, "user_not_found");
		}

		if (body.rows.length !== 1) {
			// SEC-PII-01: redact email; collapse {body} to row-count - the CouchDB view
			// envelope embeds the email as the view key when include_docs=true.
			console.log("☣️ [error] [password_reset_init] email %s not found in %d rows", Util.redactEmail(email), body.rows.length);
			return callback(false, "email_not_found");
		}

		let user = null;
		try {
			user = body.rows[0].doc;
		} catch (_e) {
			console.log("☣️ [error] [password_reset_init] invalid user row in users view");
		}

		if (typeof (user) === "undefined" || user === null) {
			console.log("🔨 [debug] [password_reset_init] using row value instead of doc");
			user = body.rows[0].value;
			if (typeof (user) === "undefined" || user === null) {
				console.log("☣️ [error] User not found in password reset.");
				return callback(false, "user_not_found");
			}
		}
		this.resetUserWithKey(user, email, client, callback);
	}

	async activate(ac_owner, ac_key, callback) {

		if (typeof (ac_key) === "undefined") {
			return callback(false, "activation_key_missing");
		}

		console.log("ℹ️ [info] [activation] Activation with owner", logSafe(ac_owner), "and key", Util.redactToken(ac_key));

		try {
			await this.userlib.view("users", "owners_by_activation", {
				"key": ac_key,
				"include_docs": false
			});
			const url = app_config.public_url + "/password.html?activation=" + ac_key + "&owner=" + ac_owner;
			callback(true, {
				redirectURL: url
			});
		} catch (err) {
			// SEC-PII-01: scope err to err.message - defensive against err carrying activation key.
			console.log("☣️ [error] [activation] " + ((err && err.message) ? err.message : String(err)));
			callback(false, "user_not_found");
		}
	}

	async atomic(doc, changes, action_name, callback) {
		try {
			await this.userlib.atomic("users", "edit", doc, changes);
		} catch (_in_err) {
			console.log("☣️ [error] [owner] " + action_name + " edit failed (status " + (_in_err && _in_err.statusCode) + ")");
			// conflict also seems to mean there is no change...
			return callback(false, action_name + "_failed");
		}
		console.log(`ℹ️ [info] [owner] ${action_name} successful`);
		if ((action_name === "password_reset") && (process.env.ENVIRONMENT === "test")) {
			callback(true, changes.reset_key);
		} else {
			callback(true, action_name + "_successful");
		}
	}

	async set_password_reset(rbody, callback) {
		let body;
		try {
			body = await this.userlib.view("users", "owners_by_resetkey", {
				"key": rbody.reset_key,
				"include_docs": false
			});
		} catch (err) {
			console.log("☣️ [error] " + err);
			return callback(true, "reset_key_invalid");
		}

		if (typeof (body) === "undefined") {
			console.log("☣️ [error] Reset user failing... no body returned.");
			return callback(true, "no_body");
		}

		if (body.rows.length === 0) {
			console.log("☣️ [error] User not found.");
			return callback(false, "reset_user_not_found");
		}

		let userdoc = body.rows[0].value;
		// SEC-PII-01: alog.log persists to CouchDB managed_logs - redact reset_key.
		alog.log(userdoc._id, "Attempt to set password with: " + Util.redactToken(rbody.reset_key), "warning");

		// invalidates the reset_key by setting password; reset_key cannot be used anymore since now
		let changes = {
			password: sha256(prefix + rbody.password),
			last_reset: new Date(),
			reset_key: null
		};

		console.log("ℹ️ [info] [owner] applying password reset");

		this.atomic(userdoc._id, changes, "password_reset", callback);
	}

	async set_password_activation(rbody, callback) {
		let body;
		try {
			body = await this.userlib.view("users", "owners_by_activation", {
				"key": rbody.activation,
				"include_docs": false
			});
		} catch (err) {
			console.log("☣️ [error] Activation Error: " + err);
			return callback(false, "reset_error");
		}

		if (body.rows.length === 0) {
			return callback(false, "activated_user_not_found");
		}

		let userdoc = body.rows[0].value;
		console.log("ℹ️ [info] Activating user: " + userdoc.owner);
		deploy.initWithOwner(userdoc.owner);

		let changes = {
			password: sha256(prefix + rbody.password),
			activation_date: new Date(),
			activation: null
		};

		this.atomic(userdoc._id, changes, "activation", (success, response) => {
			if (process.env.ENVIRONMENT === "test") {
				callback(success, response);
			} else {
				callback(success, "password_reset_request_accepted");
			}
		});
	}

	async set_password(rbody, callback) {

		if (
			(!Util.isDefined(rbody.password)) ||
			(!Util.isDefined(rbody.rpassword)) ||
			(rbody.password !== rbody.rpassword)
		) {
			return callback(false, "password_mismatch");
		}

		// Password Reset
		if (Util.isDefined(rbody.reset_key)) {
			console.log("ℹ️ [info] Resetting password " + Util.redactToken(rbody.reset_key) + " using set_password_reset...");
			return this.set_password_reset(rbody, callback);
		}

		// User Activation
		if (Util.isDefined(rbody.activation)) {
			console.log("ℹ️ [info] Searching " + Util.redactToken(rbody.activation) + " using set_password_activation...");
			return this.set_password_activation(rbody, callback);
		}

		return callback(false, "invalid_change_flow-" + JSON.stringify(rbody));
	}

	// Call-graph spot-check (REFACTOR-04, Phase 7 Plan 03):
	//   Public callers: lib/router.user.js:126 (via Util.responder) — sole caller.
	//   Signature is intentionally (owner, callback, res) — callback BEFORE res.
	//   That order is locked by router.user.js:126 (`user.delete(owner, Util.responder, res)`).
	//   DO NOT "fix" the parameter order; the unusual placement is the public contract.
	async delete(owner, callback, res) {
		let changes = {
			deleted: true
		};
		try {
			await this.userlib.atomic("users", "edit", owner, changes);
			alog.log(owner, "Owner state changed to deleted.", "warning");
			return callback(res, true, "deleted");
		} catch (a_error) {
			console.log("☣️ [error] " + a_error + "  deleting : " + owner);
			alog.log(owner, "Profile update failed.", "error");
			try {
				await this.userlib.destroy(owner);
				alog.log(owner, "Owner document destroyed.", "warning");
				return callback(res, true, "deleted");
			} catch (_error) {
				return callback(res, false, "delete_failed");
			}
		}
	}

	async create_default_acl(owner_id, callback) {

		console.log("ℹ️ [info] Creating default ACLs for owner", owner_id);
		// Load/create ACL file
		let acl = new ACL(this.redis, owner_id);
		acl.load(() => {
			const owner_topic = "/" + owner_id;
			const owner_subtopics = "/" + owner_id + "/#";
			const shared_topic = "/" + owner_id + "/shared/#";

			acl.addTopic(owner_id, "readwrite", owner_topic);
			acl.addTopic(owner_id, "readwrite", owner_subtopics);
			acl.addTopic(owner_id, "readwrite", shared_topic);

			// Owner can see meshes automatically bsaed on owner_subtopics ACL permission
			acl.commit(() => {
				if (typeof (callback) !== "undefined") callback(true);
			});
		});
	}

	async create_mqtt_access(owner_id, DEFAULT_APIKEY_NAME, callback) {
		this.apikey.create(owner_id, DEFAULT_APIKEY_NAME, (success, object) => {
			if (!success) {
				// Propagate Redis-unavailable / breaker-open signals up so the
				// upstream user-create flow surfaces "creating_mqtt_api_key_failed"
				// instead of orphaning a Mosquitto credential. The 2026-05-31 OOM
				// incident root cause was the previous fall-through path here.
				if (object === "redis_unavailable" || object === "redis_unavailable_backoff") {
					console.log(`☣️ [error] [owner] Default API Key not created — ${object}; skipping add_mqtt_credentials (no orphan will be left).`);
					return callback(false, object);
				}
				console.log("🚫  [critical] Default API Key creation failed!");
				return callback(false);
			}

			// create() answers the whole store with the new key LAST; register that one.
			const created = Array.isArray(object) ? object[object.length - 1] : null;
			if ((created === null) || (typeof (created) !== "object") || (typeof (created.key) !== "string") || (created.key.length === 0)) {
				console.log("🚫  [critical] Default API Key creation failed!");
				return callback(false);
			}

			console.log(`ℹ️ [info] Adding MQTT credential for owner ${owner_id}`);

			// Compensation guard: if add_mqtt_credentials throws synchronously,
			// rejects, or never invokes its callback within 5s, revoke the
			// (possibly half-written) credential so no orphan Mosquitto user
			// is left behind. A once-fired flag prevents double-revoke.
			let settled = false;
			const finish = (cb_success, payload) => {
				if (settled) return;
				settled = true;
				cb_success ? callback(true, payload) : callback(false, payload);
			};
			const timeoutMs = 5000;
			const timer = setTimeout(() => {
				if (settled) return;
				console.log(`☣️ [error] [owner] add_mqtt_credentials timed out after ${timeoutMs}ms for ${owner_id} — revoking partial credential`);
				try { this.auth.revoke_mqtt_credentials(owner_id); } catch (_e) { /* best-effort */ }
				finish(false, "mqtt_add_timeout");
			}, timeoutMs);

			try {
				this.auth.add_mqtt_credentials(owner_id, created.key /* key, not hash! */, () => {
					clearTimeout(timer);
					if (settled) return; // timeout already fired
					this.create_default_acl(owner_id, () => {
						finish(true, created);
					});
				});
			} catch (e) {
				clearTimeout(timer);
				console.log(`☣️ [error] [owner] add_mqtt_credentials threw for ${owner_id} — revoking partial credential:`, e && e.message ? e.message : e);
				try { this.auth.revoke_mqtt_credentials(owner_id); } catch (_e) { /* best-effort */ }
				finish(false, "mqtt_add_threw");
			}
		});
	}

	async create_default_mqtt_apikey(owner_id, callback) {

		if ((typeof (owner_id) !== "string") || (owner_id === "")) {
			console.log("☣️ [error] Cannot create MQTT apikey with invalid owner_id.");
			return callback(false);
		}

		// Reads the key store (quick 261003-w13; it used to misread APIKey#list's single
		// argument and never saw an existing Default key). Creates only when the store
		// positively has no Default key: never over an unreadable or malformed store, and
		// never against a Redis that is down (the 2026-05-31 OOM path).
		this.apikey.get_owner_mqtt_apikey(owner_id, (found, result) => {

			if (found === true) {
				console.log(`ℹ️ [info] ${DEFAULT_APIKEY_NAME} already exists, skipping create...`);
				return callback(true, result);
			}

			if (result === "owner_mqtt_key_missing") {
				return this.create_mqtt_access(owner_id, DEFAULT_APIKEY_NAME, callback);
			}

			console.log(`⚠️ [warning] [owner] not creating ${DEFAULT_APIKEY_NAME} for owner ${owner_id}: ${result}`);
			callback(false, result);
		});
	}

	/**
	 * Create user with wrapper and optional activation (TODO: elaborate)
	 * - may fail if user exists
	 * - res is only passed back to callback
	 */
	async create(body, send_activation, res, callback) {

		// Legacy Create
		const first_name = body.first_name;
		const last_name = body.last_name;
		const email = body.email;

		let username = body.username;

		// AUTH-USERNAME-FIELD: the legacy register form posts the chosen login name in
		// the `owner` field (input name="owner", labelled "Username (use for login!)"),
		// not `username`. Accept it so the chosen name lands in doc.username and the
		// account is findable at login (Owner.validate -> owners_by_username). A genuinely
		// empty value still falls through to the email-hash default below (OAuth accounts).
		if ((typeof (username) === "undefined") || (username === null) || (username === "")) {
			let ownerField = (typeof (body.owner) === "string") ? body.owner.trim() : "";
			if (ownerField !== "") username = ownerField;
		}

		// password will be set on successful e-mail activation

		if ((typeof (email) === "undefined") || (email === null)) {
			return callback(res, false, "email_required");
		}

		let new_owner_hash = sha256(prefix + email.toLowerCase());

		// OAuth Create
		if (typeof (username) === "undefined") {
			username = new_owner_hash;
		}

		try {

			// Step A: existence check — userlib.get the hash.
			let user_get_error = null;
			try {
				await this.userlib.get(new_owner_hash);
			} catch (e) {
				user_get_error = e;
			}

			// test username, must mirror ../../spec/_envi.json:test_info.username; should not exist in production
			if ((process.env.ENVIRONMENT === "test") || (process.env.ENVIRONMENT === "development")) {
				console.log("[DEBUG] running in test env");
				if (!user_get_error && (username !== "cimrman")) {
					console.log("⚠️ [warning] User already exists", logSafe(username), logSafe(new_owner_hash));
					if (typeof (callback) === "undefined") {
						throw new Error("DEVELOPER ERROR: create callback missing in test, e-mail already exists");
					} else {
						callback(res, false, "email_already_exists");
					}
					return;
				}
			}

			// ouath username to search by, otherwise returns everything
			if (username === "" || username === null) {
				username = new_owner_hash;
			}

			// The username here is the OAuth owner hash for OAuth-created accounts, i.e. identifying
			// data; log the breadcrumb without its value (resolves legacy debt marker, owner-transfer item 2).
			console.log("[DEBUG] [create] checking owner by username");

			// Step B: Check for existing username, should return error.
			let user_view_body;
			try {
				user_view_body = await this.userlib.view("users", "owners_by_username", {
					"key": username,
					"include_docs": true
				});
			} catch (err) {
				// Should be missing
				if (err && err.toString().indexOf("Error: missing") === -1) {
					console.log("☣️ [error] Is the DB created? New user should not cause: " + err);
				}
				// Synthesize an empty result so the row-count check below proceeds correctly.
				user_view_body = { rows: [] };
			}

			if (user_view_body && user_view_body.rows && user_view_body.rows.length > 0) {
				// https://rollbar.com/thinx-dev/THiNX/items/1041/
				// causes headers to be re-set on login
				console.log("☣️ [error] Username already exists: " + logSafe(username));
				return callback(res, false, "username_already_exists");
			}

			let new_activation_date = new Date().toString();
			let new_activation_token = sha256(new_owner_hash + new_activation_date);

			let default_info = {
				"first_name": first_name,
				"last_name": last_name,
				"mobile_phone": " ",
				"security": {
					"important_notifications": false,
					"unique_api_keys": false,
					"global_push": false
				},
				"goals": [],
				"username": username,
				"owner": new_owner_hash,
				"email": email,
				"transformers": [],
				"gdpr_consent": false
			};

			console.log("[DEBUG] will create_default_mqtt_apikey");

			// Step C: create_default_mqtt_apikey is callback-style (signature preserved per Plan 07-1);
			// wrap in a Promise so we can await it linearly. should not throw.
			const mqtt_success = await new Promise(resolve => this.create_default_mqtt_apikey(new_owner_hash, (success) => resolve(success)));

			if (!mqtt_success) {
				console.log(`☣️ [error] Creating Default MQTT API Key Failed for ${new_owner_hash}`);
				return callback(res, false, "creating_mqtt_api_key_failed");
			}

			let activation_email_descriptor = {
				new_owner_hash: new_owner_hash,
				new_activation_token: new_activation_token,
				email: email,
				first_name: first_name,
				last_name: last_name,
				username: username
			};

			console.log(`🔨 [debug] Created Default MQTT API Key for new_owner_hash ${new_owner_hash}`);

			// Create user document
			let new_user = {
				owner: new_owner_hash,
				username: username,
				email: email,
				api_keys: [],
				rsa_keys: {},
				first_name: first_name,
				last_name: last_name,
				activation: (send_activation) ? new_activation_token : false, // OAuth logins without e-mail confirmation
				activation_date: new_activation_date,
				repos: default_repos,
				info: default_info
			};

			// Step D: userlib.insert the new user.
			let insert_err = null;
			try {
				await this.userlib.insert(new_user, new_owner_hash);
			} catch (e) {
				insert_err = e;
			}
			if (insert_err) {
				if (insert_err.statusCode === 409) {
					return callback(res, false, "email_already_exists");
				} else {
					console.log("☣️ [error] owner_error", insert_err);
					return callback(res, false, "owner_error");
				}
			}

			// Skip e-mail dance in test, return token immediately instead.
			if (process.env.ENVIRONMENT === "test") {
				return callback(res, true, new_activation_token);
			}

			if (!send_activation) {
				return callback(res, true, "account_created");
			}

			// Step E: if this fails, should not insert the user (but may be optional in tests or local!).
			// sendActivationEmail is callback-style (NOT converted by Phase 7); wrap in Promise for linear flow.
			const { send_success, result } = await new Promise(resolve =>
				this.sendActivationEmail(activation_email_descriptor, (s, r) => resolve({ send_success: s, result: r }))
			);

			// This can fail with GitHub/Google where no mail should be sent at all!
			// This can fail in test but user will not be activated
			if (process.env.ENVIRONMENT !== "test") {
				if (!send_success) {
					if (send_activation) {
						console.log("[user create] Exiting...");
						return callback(res, false, result);
					}
				}
				console.log("activation_email_descriptor", activation_email_descriptor, "send_activation", send_activation);
			}

			callback(res, true, "email_sent");

		} catch (err) {
			// Defense-in-depth: any unexpected throw inside the create flow funnels to owner_error.
			// The per-step try/catches above handle the expected error cases explicitly.
			console.log("☣️ [error] owner_error", err);
			return callback(res, false, "owner_error");
		}

	}

	//
	// Mesh Support
	//

	async createMesh(owner, mesh_id, mesh_alias, callback) {

		let body;
		try {
			body = await this.userlib.get(owner);
		} catch (err) {
			console.log("☣️ [error] [owner] createMesh read failed, status", (err && err.statusCode) || "-");
			return callback(false, "mesh_create_failed"); // the error itself stays out of the response
		}

		// Make required changes
		const newMesh = {
			mesh_id: mesh_id,
			alias: mesh_alias
		};

		// Get current user's meshes or create empty array
		let meshes = [];
		if (typeof (body.mesh_ids) !== "undefined" && body.mesh_ids !== null) {
			meshes = Array.from(body.mesh_ids);
		}

		// Update if exists
		let found = false;
		for (let mindex in meshes) {
			let mesh = meshes[mindex];
			if (mesh === null) continue;
			// Update only aliases on same mesh id
			if (mesh.mesh_id === newMesh.mesh_id) {
				meshes[mindex].alias = newMesh.alias;
				found = true;
			}
		}

		// Add only if not found/updated
		if (!found) {
			meshes.push(newMesh);
		}

		// Atomically update
		try {
			await this.userlib.atomic("users", "edit", owner, { mesh_ids: meshes });
		} catch (a_error) {
			console.log("☣️ [error] [owner] creating mesh failed: %s", (a_error && a_error.message) ? a_error.message : "unknown error"); // never the request body or owner; alog below records the owner
			alog.log(body.owner, "Mesh creation failed.", "error");
			return callback(false, "create_mesh_failed");
		}
		alog.log(body.owner, "Owner Mesh Created.", "info");
		callback(true, newMesh);
	}

	async deleteMeshes(owner, mesh_ids, callback) {

		let body;
		try {
			body = await this.userlib.get(owner);
		} catch (err) {
			console.log("☣️ [error] [owner] deleteMeshes read failed, status", (err && err.statusCode) || "-");
			return callback(false, "mesh_delete_failed"); // the error itself stays out of the response
		}

		let meshes = []; // current user meshes or empty array
		if (typeof (body.mesh_ids) !== "undefined") {
			meshes = body.mesh_ids;
		}

		let meshes_out = [];

		let acl = new ACL(this.redis, owner);

		acl.load(async () => {

			let deleted = false;
			let deleted_ids = [];

			// Parse all user meshes
			for (let index in meshes) {
				let mesh_deleted;
				let mesh_id = meshes[index].mesh_id;
				// Check all ids requested to be deleted
				for (let delete_index in mesh_ids) {
					let delete_id = mesh_ids[delete_index];
					if (mesh_id.indexOf(delete_id) === 0) {
						deleted_ids.push(delete_id);
						mesh_deleted = true;
					}
				}
				if (!mesh_deleted) {
					meshes_out.push(meshes[index]);
				} else {
					deleted = true;
					acl.prune(mesh_id);
				}
			}

			let mout = Array.from(meshes_out);

			// Atomically update
			try {
				await this.userlib.atomic("users", "edit", owner, { mesh_ids: mout });
			} catch (a_error) {
				console.log("ERR: " + a_error + "  deleting mesh in : " + JSON.stringify(body));
				alog.log(body.owner, "Mesh deletion failed.", "error");
				return callback(false, "delete_mesh_failed");
			}
			if (deleted) {
				alog.log(body.owner, "Owner Mesh(es) deleted.", "info");
			} else {
				alog.log(body.owner, "Owner Mesh(es) delete not successful.", "warning");
			}
			callback(deleted, deleted_ids);
		});
	}

	/* Returns all mesh_ids with respective aliases per owner */
	async listMeshes(owner, callback) {
		let body;
		try {
			body = await this.userlib.get(owner);
		} catch (err) {
			console.log("☣️ [error] [owner] listMeshes read failed, status", (err && err.statusCode) || "-");
			return callback(false, "mesh_list_failed"); // the error itself stays out of the response
		}
		if (typeof (body.mesh_ids) === "undefined") {
			return callback(true, []);
		}
		// Strip null objects
		let meshes = [];
		for (let index in body.mesh_ids) {
			let mesh = body.mesh_ids[index];
			if (mesh !== null) {
				meshes.push(mesh);
			}
		}
		callback(true, meshes);
	}

	//
	// Login Tracking
	//

	async trackUserLogin(owner_id) {
		try {
			await this.userlib.atomic("users", "checkin", owner_id, {
				last_seen: new Date()
			});
		} catch (error) {
			console.log("☣️ [error] [trackUserLogin] Last-seen atomic update failed: " + error);
		}

		alog.log(owner_id, "OAuth2 User logged in...");
	}

	async updateLastSeen(doc, repeated = false) {
		let response;
		let error = null;
		try {
			response = await this.userlib.atomic("users", "checkin", doc._id, {
				last_seen: new Date()
			});
		} catch (e) {
			error = e;
		}
		if (error !== null) {
			console.log(`[warning] Last-seen update error: ${error}`);
		}
		if ((error !== null) && (error.toString().indexOf("conflict") !== -1)) {
			console.log("[warning] [conflict] Last-seen update retry...");
			delete doc._rev;
			if (!repeated) this.updateLastSeen(doc, true);
		} else {
			if (error !== null) {
				console.log("☣️ [error] Last-seen update failed (1): ", error, response);
			}
		}
	}

	//
	// GitHub Support
	//

	async addGitHubAccessToken(owner, token, callback) {
		try {
			await this.userlib.atomic("users", "edit", owner, { gitHubAccessToken: token });
		} catch (a_error) {
			console.log("ERR: " + a_error + "  adding GitHub Access Token");
			alog.log(owner, "GitHub Access Token creation failed.", "error");
			return callback(false, "add_github_token_failed");
		}
		alog.log(owner, "GitHub Token Added.", "info");
		callback(true);
	}
};
