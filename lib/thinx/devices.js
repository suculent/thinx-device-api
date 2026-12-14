/** This THiNX Device Management API module is responsible for managing userlib records. */

const Globals = require("./globals.js");
const logSafe = require("./logsafe");
const prefix = Globals.prefix();

const fs = require("fs-extra");
const mkdirp = require("mkdirp");
const chmodr = require('chmodr');

const ACL = require('./acl');
const AuditLog = require("./audit"); let alog = new AuditLog();
const Auth = require('./auth');
const Deployment = require("./deployment"); let deploy = new Deployment();
const Device = require("./device");
const Git = require("./git"); let git = new Git();
const Platform = require("./platform");
const Sanitka = require("./sanitka"); let sanitka = new Sanitka();
const Sources = require("./sources");

const Database = require("./database.js"); // potential problem with this... asks too fast in tests without waiting for DB to be created; could be solved by DI(!) - seems to be only a refactoring fix
let db_uri = new Database().uri();
let devicelib = require("./couch")(db_uri).use(prefix + "managed_devices");

const InfluxConnector = require('./influx');
const EventTaxonomy = require('./event_taxonomy.js');
const Util = require("./util.js");
const Filez = require("./files.js");
module.exports = class Devices {

	constructor(messenger, redis) {
		if (typeof (redis) === "undefined") {
			throw new Error("Devices require valid Redis for Auth");
		}
		this.sources = new Sources();
		this.messenger = messenger;
		this.auth = new Auth(redis);
		this.device = new Device(redis);
		this.redis = redis;
	}

	// used on Device: Attach Repository, otherwise responsibility of sources which we already depend on
	prefetch_repository(repo_path, source_id, owner_id) {

		fs.ensureDirSync(repo_path);

		this.sources.list(owner_id, (success, response) => {

			if (success !== true) {
				console.log("☣️ [error] Unexpected 'Source List' in 'Device Attach'");
				return false;
			}

			let source = response[source_id];

			let branch = source.branch;
			if (typeof (branch) === "undefined" || branch === null) {
				branch = "origin/master";
			}

			// Sanitka.branch() returns NULL (never false) when it rejects the
			// input. Comparing against false let a rejected branch through and
			// then threw on .replace() below.
			const sanitized_branch = sanitka.branch(branch);
			if (sanitized_branch === null) {
				console.log("☣️ [error] Invalid branch name", branch);
				return false;
			}

			let sanitized_url = sanitka.url(source.url);
			if (sanitized_url === null) {
				console.log("☣️ [error] Invalid repository URL for source", source_id);
				return false;
			}

			// url and branch go to git as argv data through the shared clone
			// routine (git.js cloneRepository). It also runs `pull --rebase
			// --recurse-submodules`, sets 0o777/0o766 modes (dirs/files) before it
			// reports success, and writes basename.json;
			// the old script here used `pull --ff-only`, chmod 776 and wrote no
			// basename.json. Right after a fresh clone both pulls are no-ops.
			git.fetch(owner_id, sanitized_url, sanitized_branch, repo_path).then((fetched) => {
				if (fetched) {
					// sources.update() and sources.updatePlatform() both read the
					// owner document, mutate its `repos` map and write it back. Fired
					// concurrently they raced on one document, and the loser reported
					// "Document update conflict" / atomic_update_failed -- which is
					// how the platform update kept getting dropped. Chain them.
					this.sources.update(owner_id, source_id, "is_private", true, (xuccess, error) => {
						if (xuccess) {
							console.log(`ℹ️ [info] [prefetch] repo privacy status updated to is_private=true; should prevent future public fetches`);
						} else {
							console.log(`[critical] [prefetch] updating repo privacy status failed with error ${error}`);
						}
						this.updatePlatform(repo_path, source_id, owner_id);
					});
				} else {
					// Without a usable checkout there is nothing to infer a platform
					// from, and guessing would only overwrite the stored one.
					console.log(`[critical] [prefetch] failed with private keys after trying public fetch. This issue should be stored in audit log.`);
				}
			}).catch((e) => {
				console.log(`[critical] [prefetch] continuation failed: ${e.message}`);
			});
		});
	}

	updatePlatform(repo_path, source_id, owner_id) {
		Platform.getPlatform(repo_path, (ok, watcher_platform) => {
			if (!ok) {
				// On failure getPlatform's second argument is an error string
				// ("unknown", "local_path not defined"), not a platform. Writing
				// it would replace a correct stored platform with a guess.
				console.log(`⚠️ [warning] Platform could not be inferred for ${logSafe(source_id)}; keeping the stored platform`);
				return;
			}
			this.sources.updatePlatform(owner_id, source_id, watcher_platform, (updated, error) => {
				if (!updated) {
					console.log(`[error] failed updating platform ${logSafe(watcher_platform)} for ${logSafe(source_id)} with error ${logSafe(error)}`);
				} else {
					console.log(`ℹ️ [info] updated platform ${logSafe(watcher_platform)} for ${logSafe(source_id)}`);
				}
			});
		});
	}

	// private implementation
	destroy_device(id, rev, owner, destroy_callback) {
		let logmessage = "Revoking device: " + JSON.stringify(id);
		alog.log(owner, logmessage);
		devicelib.destroy(id, rev, (err) => {
			if (err) {
				console.log(err);
				if (typeof (destroy_callback) !== "undefined" && (destroy_callback != null)) {
					destroy_callback(false, "revocation_failed");
				}
			} else {
				this.auth.revoke_mqtt_credentials(id); // only call to auth in this class on destroy_device required with (id) only... from this class
				InfluxConnector.statsLog(owner, EventTaxonomy.NAMES.DEVICE_REVOCATION, id);
				alog.log(owner, logmessage);
				if ((typeof (destroy_callback) !== "undefined") && (destroy_callback != null)) {
					destroy_callback(true, id);
				}
			}
		});
	}

	revoke_devices(owner, udids, body, destroy_callback, res) {

		let doc;
		let devices = body.rows;
		let devices_for_revocation = [];

		// Every named device, matched by exact udid (quick 261004-l7q): it used to keep only
		// the last match, found by a substring search over udids.toString().
		const wanted = (Array.isArray(udids) ? udids : [udids]).filter((u) => (typeof (u) === "string") && (u.length > 0));
		for (let dindex in body.rows) {
			let a_device = body.rows[dindex].value;
			if ((typeof (a_device) !== "object") || (a_device === null)) continue;
			if ((wanted.indexOf(a_device.udid) !== -1) && (devices_for_revocation.indexOf(a_device) === -1)) {
				devices_for_revocation.push(a_device);
			}
		}

		// Simple/Group delete
		if (devices_for_revocation.length === 0) {
			return destroy_callback(res, false, "devices_not_found");

		} else if (devices_for_revocation.length == 1) {
			doc = devices_for_revocation[0];
			if (typeof (doc) !== "undefined") {
				this.destroy_device(doc._id, doc._rev, owner, (/* success, status */) => {
					if ((typeof (destroy_callback) !== "undefined") && (destroy_callback != null)) {
						destroy_callback(res, true, doc._id);
					}
				});
			} else {
				if ((typeof (destroy_callback) !== "undefined") && (destroy_callback != null)) {
					destroy_callback(res, false, { devices_for_revocation });
				}
			}
			return;

		} else {

			let d_index = 0;
			for (let gindex in devices_for_revocation) {
				doc = devices_for_revocation[gindex];
				console.log("Destroying multiple devices at " + gindex + ": " +
					JSON.stringify(doc.udid));
				if (d_index < devices.length) {
					this.destroy_device(doc.udid, doc._rev, owner);
				} else {
					console.log("Destroying last device: " + doc.udid);
					if ((typeof (destroy_callback) !== "undefined") && (destroy_callback != null)) {
						destroy_callback(res, true, doc.udid);
					}
				}
				d_index++;
			}
		}

		if (typeof destroy_callback === "function") {
			destroy_callback(res, true, "async_progress");
		}
	}

	// public

	udidsWithSource(owner, source_id, callback) {
		this.list(owner, (success, resultat) => {
			let udids = [];
			if ((typeof (resultat) !== "object") || (resultat === null) || !resultat.success || !Array.isArray(resultat.response)) {
				console.log("listing failed");
				return callback(udids);
			}
			for (const a_device of resultat.response) {
				if ((a_device.auto_update === true) && (a_device.source == source_id)) {
					udids.push(a_device.udid);
				}
			}
			console.log("udidsWithSource returns udids", udids);
			callback(udids);
		});
	}

	// WiFi credentials in a device's environment are masked in the device list.
	// Matches `ssid`/`pass` and any key ending in SSID, PASS or PASSWORD (any case,
	// with or without a prefix such as THINX_ENV_). Returns a copy; the device
	// document itself is never modified.
	static isWifiCredentialKey(key) {
		return /(^|_)(ssid|pass|password)$/i.test(key);
	}

	// Keeps the first two characters so the owner can still recognise the value;
	// values of four characters or fewer are masked completely.
	static maskValue(value) {
		if (typeof (value) !== "string") return "*****";
		if (value.length <= 4) return "*****";
		return value.substring(0, 2) + "*****";
	}

	maskedEnvironment(dvc) {
		const env = (dvc !== null) && (typeof (dvc) === "object") ? dvc.environment : undefined;
		if ((env === null) || (typeof (env) !== "object") || Array.isArray(env)) {
			return {};
		}
		const masked = {};
		for (const key of Object.keys(env)) {
			if ((key === "__proto__") || (key === "constructor") || (key === "prototype")) continue;
			masked[key] = Devices.isWifiCredentialKey(key) ? Devices.maskValue(env[key]) : env[key];
		}
		return masked;
	}

	list(in_owner, callback) {

		// prevent listing all devices with empty owner, should be validated
		let owner = sanitka.owner(in_owner);
		if (!Util.isDefined(owner) || (owner === "")) {
			return callback(false, {
				success: false,
				response: []
			});
		}

		console.log("ℹ️ [info] [devices] list for owner '%s'", owner);

		devicelib.view("devices", "devices_by_owner", {
			"key": owner.replace(/"/g, ""),
			"include_docs": true
		}, (err, body) => {

			if (err) {
				console.log("☣️ [error] /api/user/devices: Error: ", {err}); // no db shards could be opened?
				
				if (err.toString().indexOf("Error: missing") !== -1) {
					if (typeof (callback) !== "undefined") return callback(false, "none");
				}

				if (err.toString().indexOf("No DB shards could be opened") !== -1) {
					let that = this;
					console.log("Will retry in 5s...");
					setTimeout(() => {
						that.list(owner, callback);
					}, 5000);
				}

				return;
			}

			let rows = body.rows; // devices returned

			let devices = [];
			for (let row in rows) {
				let rowData = rows[row];
				let dvc = rowData.value;

				if (typeof (dvc.source) === "undefined") {
					dvc.source = null;
				}

				let platform = "unknown";
				if (typeof (dvc.platform) !== "undefined") {
					platform = dvc.platform;
				}

				if (typeof (dvc.tags) === "undefined") {
					dvc.tags = [];
				}

				let deviceDescriptor = {
					alias: dvc.alias,
					artifact: dvc.artifact,
					auto_update: dvc.auto_update,
					category: dvc.category || "grey-mint",
					checksum: dvc.checksum,
					commit: dvc.commit || "Unknown",
					description: dvc.description,
					environment: this.maskedEnvironment(dvc),
					env_hash: dvc.env_hash,
					firmware: dvc.firmware,
					icon: dvc.icon,
					keyhash: dvc.keyhash,
					last_build_date: dvc.last_build_date,
					last_build_id: dvc.last_build_id,
					lastupdate: dvc.lastupdate,
					lat: dvc.lat,
					lon: dvc.lon,
					mac: this.device.normalizedMAC(dvc.mac), // feature envy, adds Redis DI!
					mesh_ids: dvc.mesh_ids || [],
					owner: dvc.owner,
					platform: platform,
					rssi: dvc.rssi,
					snr: dvc.snr,
					source: dvc.source,
					station: dvc.station,
					status: dvc.status,
					tags: dvc.tags,
					timezone_abbr: dvc.timezone_abbr,
					// Derived, not stored: a persisted offset goes stale at every DST
					// boundary. Falls back to the stored value for devices that have
					// no timezone_utc yet (pre-migration, or never set by the owner).
					timezone_offset: Util.timezoneOffsetFor(dvc.timezone_utc) ?? dvc.timezone_offset,
					timezone_utc: dvc.timezone_utc,
					transformer_error: dvc.status_error,
					transformers: dvc.transformers,
					udid: dvc.udid,
					version: dvc.version
				};

				devices.push(deviceDescriptor);
			}
			if (callback)
				callback(true, {
					success: true,
					response: devices
				});
		});
	}

	attach(owner, body, callback, res) {

		// optimized guards, reuse this style everywhere
		if (!body.source_id) return callback(res, false, "missing_source_id");
		if (!body.udid) return callback(res, false, "missing_udid");

		let source_id = body.source_id;
		let udid = sanitka.udid(body.udid);

		alog.log(
			owner,
			"Attempt to attach repository: " + source_id + " to device: " + udid
		);

		console.log(`[OID:${owner}] [DEVICE_ATTACH] ${udid}`);

		devicelib.get(udid, (pre_attach_err, pre_attach_body) => {

			if (pre_attach_err) {
				console.log("find error: " + pre_attach_err);
				return callback(res, false, "pre_attach_err");
			}

			if (!Util.isDefined(pre_attach_body)) {
				alog.log(owner, "Attempt to attach repository to non-existent device: " + udid);
				return callback(res, false, "udid_not_found:" + udid);
			}

			let doc = pre_attach_body;

			deploy.initWithOwner(doc.owner);
			let device_path = Filez.deployPathForDevice(doc.owner, doc.udid);

			try {
				mkdirp.sync(device_path);
			} catch (erro) {
				if (erro) console.error(erro);
				else console.log("[ATTACH] Device path " + device_path + " created.");
			}

			// allow write access for remote builder
			chmodr(device_path, 0o776, (cherr) => {
				if (cherr) console.log('☣️ [error] Failed to execute chmodr', cherr);
			});

			doc.source = source_id;
			delete doc._rev;

			devicelib.atomic("devices", "modify", doc._id, doc, (reinsert_err) => {
				if (reinsert_err) {
					console.log("☣️ [error] /api/device/attach ERROR:" + reinsert_err);
					return callback(res, false, "attach_failed");
				} else {
					callback(res, true, source_id);
				}
				this.prefetch_repository(device_path, source_id, owner);
			});
		});
	}

	detach(body, callback, res) {

		if (typeof (body) === "undefined") {
			return callback(res, false, "missing_body");
		}

		if (typeof (body.udid) === "undefined") {
			return callback(res, false, "missing_udid");
		}

		let udid = sanitka.udid(body.udid);

		devicelib.view("devices", "devices_by_udid", {
			"key": udid,
			"include_docs": true
		}, (err, detach_body) => {

			if (err) {
				console.log("ERRO:" + err);
				return callback(res, false, err);
			}

			if (detach_body.rows.length == 0) return callback(res, false, "no_such_device");
			let rows = detach_body.rows[0];

			if (!Util.isDefined(rows)) return callback(res, false, "udid_not_found");
			if (!Util.isDefined(detach_body.rows[0])) return callback(res, false, "device_not_found");

			let doc = detach_body.rows[0].value;

			alog.log(doc.owner, "Attempt to detach repository from device: " + udid);

			console.log(`ℹ️ [info] Detaching repository ${doc.udid} from device ${doc._id} (rev ${doc.rev})`);

			devicelib.atomic("devices", "modify", doc._id, { source: null }, (detach_reinsert_err) => {
				if (detach_reinsert_err) {
					console.log("☣️ [error] /api/device/detach ERROR:" + detach_reinsert_err);
					callback(res, false, "detach_failed");
				} else {
					callback(res, true, "detached");
				}
			});
		});
	}

	attachMesh(owner, body, callback, res) {

		if (!Util.isDefined(body)) return callback(res, false, "missing_body");
		if (!Util.isDefined(body.mesh_id)) return callback(res, false, "missing_mesh_id");
		if (!Util.isDefined(body.udid)) return callback(res, false, "missing_udid");

		let attached_mesh_id = body.mesh_id;
		let udid = sanitka.udid(body.udid);

		if (!udid) return callback(res, false, "invalid_udid");

		devicelib.get(udid, (pre_attach_err, pre_attach_body) => {

			if (pre_attach_err) {
				console.log("☣️ [error] cannot attach to non-existing device: ", udid);
				return callback(res, false, "udid_not_found");
			}

			if (typeof (pre_attach_body) === "undefined") {
				alog.log(owner, "Attempt to attach repository to non-existent device: " + udid);
				const message = "udid_not_found:" + udid;
				console.log("[DEBUG] attachMesh callback (5): res, false, message:", message);
				return callback(res, false, message);
			}

			let acl = new ACL(this.redis, udid);
			acl.load(() => {
				let mesh_topic = "/" + owner + "/" + attached_mesh_id;
				acl.addTopic(udid, "readwrite", mesh_topic);
				acl.commit();
			});

			let doc = pre_attach_body;

			let mesh_ids = new Set();

			// Add attached
			mesh_ids.add(attached_mesh_id);

			// Merge with existing
			if (typeof (doc.mesh_ids) !== "undefined") {
				doc.mesh_ids.forEach(element => {
					mesh_ids.add(element);
				});
			}

			// Add mesh_id to existing meshes if does not exist there already.
			doc.mesh_ids = Array.from(mesh_ids);
			delete doc._rev;

			devicelib.atomic("devices", "modify", doc._id, doc, (reinsert_err) => {
				if (reinsert_err) {
					console.log("☣️ [error] /api/device/mesh/attach ERROR:" + reinsert_err);
					alog.log(owner, "Attempt to attach mesh: " + attached_mesh_id + " to device: " + udid + "failed.");
					console.log("[DEBUG] attachMesh callback (6): res, false, attach_mesh_failed", res, false, "attach_mesh_failed");
					return callback(res, false, "attach_mesh_failed");
				}
				console.log("[OID:%s] [MESH_ATTACH] %s", owner, JSON.stringify(Array.from(mesh_ids)));
				alog.log(owner, "Attempt to attach mesh: " + attached_mesh_id + " to device: " + udid + "succeeded.");
				const outObject = Array.from(mesh_ids);
				console.log("[DEBUG] attachMesh callback (7): res, true, outObject", res, false, {outObject});
				callback(res, true, outObject);
			});
		});
	}

	detachMesh(owner, body, callback, res) {

		if (!Util.isDefined(body)) return callback(res, false, "missing_body");
		if (!Util.isDefined(body.mesh_id)) return callback(res, false, "missing_mesh_id");
		if (!Util.isDefined(body.udid)) return callback(res, false, "missing_udid");

		let udid = sanitka.udid(body.udid);
		let detached_mesh_id = sanitka.udid(body.mesh_id);

		devicelib.view("devices", "devices_by_udid", {
			"key": udid,
			"include_docs": true
		}, (err, detach_body) => {

			if (err) {
				console.log("ERRO:" + err);
				return callback(res, false, "general error");
			}

			if (detach_body.rows.length == 0) return callback(res, false, "no_such_device");

			let rows = detach_body.rows[0];
			if (typeof (rows) === "undefined") return callback(res, false, "mesh_not_found");

			let doc = detach_body.rows[0].value;

			console.log(`ℹ️ [info] Detaching mesh ${detached_mesh_id} from device ${doc.udid}`);


			delete doc._rev;

			let success = false;
			let mesh_ids = new Set(doc.mesh_ids);
			if (mesh_ids.has(detached_mesh_id)) {
				mesh_ids.delete(detached_mesh_id);
				success = true;
			}

			if (!success) return callback(res, false, "mesh_not_found");

			let acl = new ACL(this.redis, udid);
			acl.load(() => {
				console.log(`ℹ️ [info] Detaching mesh from one device only using acl.removeTopic()`);
				let topic_suffix = "/" + detached_mesh_id;
				acl.removeTopic(udid, topic_suffix /* removeTopic uses indexOf */);
				acl.commit();
			});

			// Add mesh_id to existing meshes if does not exist there already.
			doc.mesh_ids = Array.from(mesh_ids);

			devicelib.atomic("devices", "modify", doc._id, doc, (detach_reinsert_err) => {
				if (detach_reinsert_err) {
					console.log("☣️ [error] /api/device/mesh/detach ERROR:" + detach_reinsert_err);
					alog.log(owner, "Attempt to detach mesh from device: " + udid + "failed.");
					return callback(res, false, "detach_mesh_failed");
				}
				console.log("[OID:%s] [MESH_ATTACH] %s", owner, JSON.stringify(Array.from(mesh_ids)));
				alog.log(owner, "Attempt to detach mesh from device: " + udid + "successful.");
				callback(res, success, Array.from(mesh_ids));
			});

		});
	}

	revoke(owner, body, destroy_callback, res) {

		let udids;

		if (typeof (body.udid) === "undefined") {
			if (typeof (body.udids) === "undefined") {
				return destroy_callback(res, false, "missing_udids");
			} else {
				udids = body.udids;
			}
		} else {
			udids = [body.udid];
		}

		alog.log(owner, "Attempt to revoke devices: " + JSON.stringify(udids), "warning");

		devicelib.view("devices", "devices_by_owner", {
			"key": owner.replace(/"/g, ""),
			"include_docs": true
		}, (err, view_body) => {

			if (err) {
				console.log(err);
				return destroy_callback(res, false, err);
			}

			if (view_body.rows.length === 0) {
				alog.log(owner, "No devices for owner.");
				return destroy_callback(res, false, "no_device_for_owner");
			}

			if (typeof (view_body.rows[0]) === "undefined") {
				return destroy_callback(res, false, "devices_not_found:" + JSON.stringify(udids));
			}

			this.revoke_devices(owner, udids, view_body, destroy_callback, res);
		});
	}

	push(owner, body, callback) {
		if ((typeof (this.messenger) === "undefined") || (this.messenger == null)) return callback(false, "no_messenger");
		this.messenger.push(owner, body, callback);
	}
};
