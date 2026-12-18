/** This THiNX Device Management API module is responsible for managing Sources. */

const Globals = require("./globals.js");
const logSafe = require("./logsafe");

// keys that would reach Object.prototype when used as a property name on a plain object
function isPrototypeKey(key) {
	return key === "__proto__" || key === "constructor" || key === "prototype";
}
const app_config = Globals.app_config();
const prefix = Globals.prefix();

let fs = require("fs-extra");

let mkdirp = require("mkdirp");
let sha256 = require("sha256");
let path = require("path");

let Sanitka = require("./sanitka"); let sanitka = new Sanitka();
let AuditLog = require("./audit"); let alog = new AuditLog();
let Platform = require("./platform");

let Git = require("./git"); let git = new Git();

const { v1: uuidV1 } = require('uuid');

module.exports = class Sources {

	constructor() {
		const Database = require("./database.js");
		let db_uri = new Database().uri();
		this.devicelib = require("./couch")(db_uri).use(prefix + "managed_devices");
		this.userlib = require("./couch")(db_uri).use(prefix + "managed_users");
	}

	detachDevice(device, removed_source_id) {
		console.log(`[debug] repo_revoke alias equal: Will upsert device: ${device.source} to ${removed_source_id}`);
		device.source = null;

		delete device._rev;
		this.devicelib.atomic("devices", "modify", device._id, device)
			.catch((mod_error) => {
				if (mod_error) console.log(`[debug] device modify error ${mod_error}`);
			});
	}

	removeSourcesFromOwner(owner, removed_sources) {
		this.devicelib.view("devices", "devices_by_owner", {
			key: owner,
			include_docs: true
		}, (err, body) => {

			if (err) return console.log(err);

			for (let rindex in body.rows) {
				let device;
				if (typeof (body.rows[rindex]) === "undefined") continue;
				if (body.rows[rindex].value !== null) device = body.rows[rindex].value;
				if ((typeof (device) === "undefined") || (device === null) || (device.source === null)) continue;
				for (let sindex in removed_sources) {
					let removed_source_id = removed_sources[sindex];
					if (device.source == removed_source_id) {
						this.detachDevice(device, removed_source_id);
					}
				}
			}
		});
	}

	upsertOwnerDocumentRepos(doc, callback) {
		let changes = { repos: doc.repos };
		// can be done using this.updateUser(owner, changes, callback); just needs better auditing
		this.userlib.get(doc._id, (error, /* body */) => {
			if (error) {
				alog.log(doc._id, "Profile update error " + error, "error");
				return callback(true, error);
			}
			this.userlib.atomic("users", "edit", doc._id, changes, (eerror, upsert_body) => {
				if (eerror === null) {
					alog.log(doc._id, "Profile updated successfully.");
					return callback(null, "source_added");
				}
				console.log("☣️ [error] [owner] upsert repo failed", { eerror }, { upsert_body });
				alog.log(doc._id, "upsertOwnerDocumentRepos.", "error");

				callback(eerror || true, upsert_body);
			});
		});
	}

	addSourceToOwner(owner, source, temporary_source_path, source_callback) {
		this.userlib.get(owner, (err, doc) => {
			if (err) {
				console.log(err);
				return source_callback(false, err);
			}
			if (!doc) {
				console.log("Owner " + owner + " not found.");
				return source_callback(false, "user_not_found");
			}
			let sid = sha256(JSON.stringify(source) + new Date().toString());
			doc.repos[sid] = source;
			this.upsertOwnerDocumentRepos(doc, (upsert_err) => {
				if (upsert_err !== null) {
					console.log("/api/user/source upsertOwnerDocumentRepos ERROR:" + upsert_err);
					return source_callback(false, "source_not_added"); // why is this not same response as below? what about UI?
				}
				fs.removeSync(temporary_source_path);
				source_callback(true, {
					success: true,
					source_id: sid
				});
			});
		});
	}

	// Removing sources writes the owner document just read back whole, with its
	// _rev. The users/edit update handler merges `repos` key by key, so it can
	// add a source but never drop one: a removal sent through it reported
	// success and changed nothing. A concurrent change to the document makes
	// this write fail with a conflict instead of undoing that change.
	updateUserWithSources(doc, sources, really_removed_repos, callback) {
		doc.repos = sources;
		this.userlib.insert(doc, (err) => {
			if (err) {
				console.log(`☣️ [error] [owner] removing sources failed: ${err.statusCode || err.error || "unknown"}`);
				alog.log(doc._id, "Removing sources failed.", "error");
				if (typeof (callback) !== "undefined") callback(false, (err.statusCode === 409) ? "source_remove_conflict" : "source_remove_failed");
				return;
			}
			alog.log(doc._id, "Sources removed.");
			if (typeof (callback) !== "undefined") callback(true, {
				success: true,
				source_ids: really_removed_repos
			});
		});
	}

	cleanupDirectory(cleanup_path) {
		try {
			console.log("Will cleanup directoy at", cleanup_path);
			fs.emptyDirSync(cleanup_path);
		} catch (e) {
			console.log(e);
		}
	}

	// Public

	/**
	* List all owner's sources
	*/

	list(owner, callback) {
		this.userlib.get(owner, (err, doc) => {
			if (err) {
				callback(false, err);
				return;
			}
			if (doc) {
				callback(true, doc.repos);
			} else {
				callback(false, "user_not_found");
			}
		});
	}

	/**
	* List limited to repository/branch
	*/

	ownerIdFromPath(local_path) {
		let owner_path = local_path.replace(app_config.build_root, "");
		owner_path = owner_path.replace(app_config.data_root, "");
		owner_path = owner_path.replace("/", ""); // drop only first leading slash
		let owner_path_array = owner_path.split("/");
		let owner_id = owner_path_array[0];
		if (owner_id.indexOf("repos") === 0) {
			owner_id = owner_path_array[1];
			console.log("overriding path array position, because /repos/ is first...");
		}
		return owner_id;
	}

	// "origin/main", "refs/heads/main" and "main" all name the branch "main".
	static bareBranch(branch) {
		if (typeof (branch) !== "string") return null;
		return branch.trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");
	}

	// "git@github.com:owner/name.git", "https://github.com/owner/name" -> "owner/name"
	static urlEndsWithRepo(url, full_name) {
		if ((typeof (url) !== "string") || (typeof (full_name) !== "string") || (full_name.length === 0)) return false;
		const u = url.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
		const f = full_name.trim().toLowerCase().replace(/\.git$/, "");
		if (u === f) return true;
		return u.endsWith("/" + f) || u.endsWith(":" + f);
	}

	// required by githook: the owner's sources that the pushed ref should rebuild.
	// A branch push matches sources on that branch; a tag push matches every source
	// of the repository, because THiNX builds a source's branch and versions the
	// build from its latest tag.
	withRepository(info, local_path, callback) {

		const repository = ((typeof (info) === "object") && (info !== null)) ? info.repository : null;
		if ((typeof (repository) !== "object") || (repository === null)) return callback([]);
		const full_name = repository.full_name || repository.name;

		const ref = (typeof (info.ref) === "string") ? info.ref : "refs/heads/main";
		const is_tag = ref.indexOf("refs/tags/") === 0;
		const repo_branch = is_tag ? null : Sources.bareBranch(ref);

		let owner_id = this.ownerIdFromPath(local_path);
		if ((typeof (owner_id) !== "string") || (owner_id.length === 0)) {
			console.log("☣️ [error] Webhook's owner not found!");
			return callback([]);
		}
		this.userlib.get(owner_id, (err, doc) => {
			if ((err != null) || (typeof (doc) !== "object") || (doc === null)) {
				console.log("☣️ [error] doc is undefined in withRepository() for owner");
				return callback([]);
			}
			let source_ids = [];
			let sources = ((typeof (doc.repos) === "object") && (doc.repos !== null)) ? doc.repos : {};
			for (let key of Object.keys(sources)) {
				let source = sources[key];
				if ((typeof (source) !== "object") || (source === null)) continue;
				if ((typeof (source.owner) !== "string") || (source.owner.indexOf(owner_id) == -1)) continue;
				if (!Sources.urlEndsWithRepo(source.url, full_name)) continue;
				if (!is_tag && (Sources.bareBranch(source.branch || "main") !== repo_branch)) continue;
				source_ids.push(key);
			}
			callback(source_ids);
		});

	}

	/**
	* Add (do not break, works)
	*/

	get_inner_path(temp_path) {
		let directories = fs.readdirSync(temp_path).filter(
			file => fs.lstatSync(temp_path + "/" + path.basename(file)).isDirectory()
		);
		let inner_path = temp_path + "/";
		if (typeof (directories[0]) !== "undefined" && directories[0] !== null)
			inner_path = temp_path + "/" + directories[0];
		return inner_path;
	}

	getTempPath(owner, source_id) {
		const OWNER_ROOT = app_config.data_root + app_config.build_root + "/" + owner;
		let TEMP_PATH = OWNER_ROOT + "/" + source_id;
		mkdirp.sync(TEMP_PATH);
		return TEMP_PATH;
	}

	// incoming can be origin/main, origin/master or whatever
	normalizedBranch(source, error_callback) {
		if (typeof (source.branch) === "undefined") source.branch = "main";
		let sanitized_branch = sanitka.branch(source.branch);
		if (sanitized_branch === null) {
			error_callback(true, "invalid_branch_name"); return false;
		}
		return sanitized_branch.replace("origin/", "");
	}

	validateURL(source, error_callback) {
		let sanitized_url = sanitka.url(source.url);
		if (sanitized_url !== null) {
			if (sanitized_url != source.url) {
				console.log("Invalid Git URL: '", logSafe(sanitized_url), "', '", logSafe(source.url), "'");
				error_callback(false, "Invalid Git URL");
				return false;
			}
		}
		return sanitized_url;
	}

	// Performs pre-fetch to temporary directory, required for inferring target platform and verification.
	add(source, callback) {

		source.source_id = uuidV1();

		let sanitized_owner = sanitka.owner(source.owner);
		if (sanitized_owner === null) {
			console.log("source add rejected: source_owner_insane", source.owner); // remove
			return callback(false, "source_owner_insane");
		}
		source.owner = sanitized_owner;

		let TEMP_PATH = this.getTempPath(source.owner, source.source_id);

		let sanitized_branch = this.normalizedBranch(source, callback);
		if ((sanitized_branch === false) || (sanitized_branch === null)) {
			console.log("⚠️ [warning] source add rejected: source_branch_insane"); // the rejected value is not logged
			return callback(false, "source_branch_insane");
		}

		let sanitized_url = this.validateURL(source, callback);
		if ((sanitized_url === false) || (sanitized_url === null)) {
			console.log("⚠️ [warning] source add rejected: source_url_insane"); // the rejected value is not logged
			return callback(false, "source_url_insane");
		}

		console.log(`ℹ️ [info] Prefetch with sanitized url ${sanitized_url} and branch ${sanitized_branch}`);

		// Same order as the build path (D-05): a public attempt first, then the
		// owner's keys, both through the shared argv clone routine. A source the
		// user marked private skips the public attempt: it can only fail, and it
		// costs one SSH round trip before the keys. is_private is stored as true
		// whenever a key was needed. Both attempts run git asynchronously (WR-03),
		// so a slow remote does not stall the API while this source is added.
		const marked_private = Sources.markedPrivate(source.is_private);
		const keyed = () => git.fetch(source.owner, sanitized_url, sanitized_branch, TEMP_PATH).then((fetched) => {
			if (!fetched) return callback(false, "Git fetch failed.");
			this.inferAndAddSource(source, TEMP_PATH, true, callback);
		});
		const attempt = marked_private
			? keyed()
			: git.cloneRepository(TEMP_PATH, sanitized_url, sanitized_branch, git.baseEnv()).then((public_fetch) => {
				if (public_fetch.ok) return this.inferAndAddSource(source, TEMP_PATH, false, callback);
				return keyed();
			});
		attempt.catch((e) => {
			console.log(`[sources add] prefetch continuation failed: ${e.message}`);
		});
	}

	// The console sends is_private as a boolean; a form post may send "true".
	static markedPrivate(value) {
		return (value === true) || (value === "true");
	}

	// Infers the platform from the fetched checkout and stores the source.
	inferAndAddSource(source, TEMP_PATH, is_private, callback) {

		let inner_path = this.get_inner_path(TEMP_PATH);

		Platform.getPlatform(inner_path, (success, platform) => {
			switch (success) {
				case true: {
					source.is_private = is_private;
					source.platform = platform;
					source.initial_platform = platform; // should happen only on add
					this.addSourceToOwner(source.owner, source, TEMP_PATH, callback); // returns success, response
					// this.cleanupDirectory(TEMP_PATH);
				} break;
				case false: {
					console.log("[sources add] getPlatform failed! Platform: " + platform);
				} break;
			}
		});
	}

	/**
	* Revoke Source for owner
	* @param {string} owner - owner._id
	* @param {string} sources - array of source_ids to be revoked
	* @param {function} callback(success, message) - operation result callback
	*/

	remove(owner, removed_sources, callback) {

		this.userlib.get(owner, (err, doc) => {
			if (err || !doc) {
				console.log("Owner " + owner + " not found.");
				return callback(false, "user_not_found");
			}

			let sources = doc.repos || {};
			let really_removed_repos = [];
			for (const removed_source_id of removed_sources) {
				if (!Object.prototype.hasOwnProperty.call(sources, removed_source_id)) continue;
				if (sources[removed_source_id] === null) continue;
				really_removed_repos.push(removed_source_id);
				delete sources[removed_source_id];
			}
			if (really_removed_repos.length === 0) return callback(true, { success: true, source_ids: [] });
			this.updateUserWithSources(doc, sources, really_removed_repos, (success, response) => {
				if (success) this.removeSourcesFromOwner(owner, really_removed_repos);
				callback(success, response);
			});
		});
	}

	updateUser(owner, changes, complete_callback) {
		this.userlib.atomic("users", "edit", owner, changes, (uerror/* , abody */) => {
			if (uerror) {
				console.log(`☣️ [error] ${uerror} in atomic changes ${JSON.stringify(changes)}`);
				alog.log(owner, "Atomic update failed.", "error");
				return complete_callback(false, "atomic_update_failed");
			}
			alog.log(owner, "Atomic tag updated successfully.", "info");
			complete_callback(true);
		});
	}

	updatePlatform(owner, source_id, platform, complete_callback) {
		if (typeof (platform) !== "string") {
			console.log("Invalid platform type submitted on update. Should have been a string.");
			return complete_callback(false);
		}
		this.userlib.get(owner, (err, doc) => {
			if (err || !doc) {
				console.log(`[error] Owner ${owner} not found.`);
				return complete_callback(false, "user_not_found");
			}
			let changes = doc.repos;
			if (isPrototypeKey(source_id) || (typeof (changes[source_id]) === "undefined")) {
				console.log(`[error] Source ID ${logSafe(source_id)} not found in owner ${logSafe(owner)}`);
				return complete_callback(false, "source_not_found");
			}
			changes[source_id].platform = platform;
			if (typeof (complete_callback) === "undefined") throw new Error("updatePlatform missing callback");
			this.updateUser(owner, { repos: changes }, complete_callback);
		});
	}

	update(owner, source_id, tag, value, complete_callback) {
		this.userlib.get(owner, (err, doc) => {
			if (err || !doc) {
				console.log(`[error] Owner ${owner} not found.`);
				return complete_callback(false);
			}

			let changes = doc.repos;
			if (isPrototypeKey(source_id) || (typeof (changes[source_id]) === "undefined")) {
				console.log(`[error] Source ID ${logSafe(source_id)} not found in owner ${logSafe(owner)}`);
				return complete_callback(false, "source_not_found");
			}

			if (isPrototypeKey(tag)) {
				console.log(`[error] Source tag ${logSafe(tag)} refused`);
				return complete_callback(false, "invalid_tag");
			}

			changes[source_id][tag] = value;

			this.updateUser(owner, { repos: changes }, complete_callback);
		});
	}
};
