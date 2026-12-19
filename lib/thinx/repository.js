/*
 * This THiNX Device Management API module is responsible for managing repositories.
 */

var Globals = require("./globals.js");
const logSafe = require("./logsafe");
var app_config = Globals.app_config();
const { findDirsSync } = require('./finder');

var Devices = require("./devices"); 
var Sources = require("./sources"); var sources = new Sources();
var Platform = require("./platform");

let fs = require("fs-extra");
const path = require("path");
var crypto = require('crypto');
module.exports = class Repository {

	constructor(messenger, redis, queue) {
		if ((typeof(redis) === "undefined") || (redis === null)) {
            console.log(app);
            throw new Error("Redis client missing in Repository.js:17");
        }
		this.queue = queue;
		this.platform = new Platform();
		this.devices = new Devices(messenger, redis); // we need Devices but without messenger, only the DB access for udids with source...
	}

	static findAllRepositories() {
		var repositories_path = app_config.data_root + app_config.build_root;
		var repo_gits = findDirsSync(repositories_path, ".git", true, true);
		console.log(`ℹ️ [info] [findAllRepositories] Search completed with ${repo_gits.length} repos: ${repositories_path}`);
		return repo_gits;
	}

	// Accepts "owner/name" (GitHub's repository.full_name) or a bare "name" and
	// returns the checkout folders (…/repos/<owner>/<udid>/<build>/<name>) whose
	// folder name is exactly that repository name.
	static repoNameOf(full_name) {
		if ((typeof (full_name) !== "string") || (full_name.length === 0)) return null;
		let parts = full_name.split("/").filter((p) => p.length > 0);
		if (parts.length === 0) return null;
		return parts[parts.length - 1].replace(/\.git$/, "");
	}

	static findAllRepositoriesWithFullname(full_name) {
		const repo_name = Repository.repoNameOf(full_name);
		if (repo_name === null) return [];
		var repo_gits = Repository.findAllRepositories();
		var repositories = [];
		console.log(`ℹ️ [info] [findAllRepositoriesWithFullname] Searching repos with fullname '${logSafe(full_name)}'`);
		const suffix = "/" + repo_name + "/.git";
		for (const repo of repo_gits) {
			if ((typeof (repo) !== "string") || !repo.endsWith(suffix)) continue;
			repositories.push(repo.slice(0, repo.length - "/.git".length));
		}
		console.log(`ℹ️ [info] [findAllRepositoriesWithFullname] Searching repos completed with ${repositories.length} repos.`);
		return repositories;
	}

	// Checkouts sit at a fixed depth: <data_root><build_root>/<owner>/<udid>/<build_id>/<repo>.
	// The hook looks only there, without blocking: walking every checkout's tree
	// (findAllRepositories) with synchronous I/O stalled the API for minutes on a push.
	static async findCheckouts(full_name, root = app_config.data_root + app_config.build_root) {
		const repo_name = Repository.repoNameOf(full_name);
		if (repo_name === null) return [];
		const subdirs = async (dir) => {
			try {
				const entries = await fs.promises.readdir(dir, { withFileTypes: true });
				return entries.filter((e) => e.isDirectory()).map((e) => dir + "/" + e.name);
			} catch {
				return [];
			}
		};
		const checkouts = [];
		for (const owner_dir of await subdirs(root)) {
			for (const device_dir of await subdirs(owner_dir)) {
				for (const build_dir of await subdirs(device_dir)) {
					const candidate = build_dir + "/" + repo_name;
					try {
						const st = await fs.promises.lstat(candidate + "/.git");
						if (st.isDirectory()) checkouts.push(candidate);
					} catch {
						// no checkout of this repository in this build
					}
				}
			}
		}
		console.log(`ℹ️ [info] [findCheckouts] ${checkouts.length} checkouts of '${logSafe(full_name)}'`);
		return checkouts;
	}

	// if the folder in device is not latest, cal be deleted
	isNotLatest(path, latest) {
		return (path.indexOf("/" + latest) == -1);
	}

	// Deletes the older build folders of each device that has a checkout of `name`,
	// keeping the newest one, so the hook still finds a checkout to queue from.
	// repositories are <root>/<owner>/<udid>/<build>/<name> paths from findCheckouts.
	// All I/O is asynchronous: a synchronous delete of a build folder (tens of MB,
	// .pio included) blocked the API for ~10 s, long enough for GitHub to time out
	// a webhook that arrived meanwhile.
	async purge_old_repos_with_full_name(repositories, name) {
		if (!Array.isArray(repositories) || (typeof (name) !== "string") || (name.length === 0)) return;
		const device_folders = [...new Set(repositories
			.filter((repo) => typeof (repo) === "string")
			.map((repo) => path.dirname(path.dirname(repo))))];
		for (const device_folder of device_folders) {
			let builds;
			try {
				builds = (await fs.promises.readdir(device_folder, { withFileTypes: true })) // lgtm [js/path-injection]
					.filter((dirent) => dirent.isDirectory())
					.map((dirent) => path.join(device_folder, dirent.name));
			} catch {
				continue;
			}
			const dated = [];
			for (const build of builds) {
				try {
					dated.push({ build, mtime: (await fs.promises.lstat(build)).mtimeMs });
				} catch {
					// vanished meanwhile
				}
			}
			dated.sort((a, b) => b.mtime - a.mtime);
			for (const { build } of dated.slice(1)) {
				try {
					await fs.promises.access(path.join(build, name));
				} catch {
					continue; // another repository's build
				}
				console.log(`ℹ️ [info] Purging old repo folder ${logSafe(build)}`);
				try {
					await fs.promises.rm(build, { recursive: true, force: true });
				} catch (e) {
					console.log(`⚠️ [warning] Could not purge ${logSafe(build)}: ${logSafe(e.code || "error")}`);
				}
			}
		}
	}

	// GitHub signs the raw request body: X-Hub-Signature-256 is "sha256=" and the
	// hex HMAC-SHA256 of it. A source without a secret accepts unsigned hooks; a
	// source with one accepts only a matching signature.
	validateSignature(signature, body, secret) {
		if ((typeof (secret) === "undefined") || (secret === null) || (secret === "")) return true;
		if ((typeof (signature) !== "string") || (signature.indexOf("sha256=") !== 0)) return false;
		if ((typeof (body) !== "string") && !Buffer.isBuffer(body)) return false;
		const expected = Buffer.from(crypto.createHmac('sha256', secret).update(body).digest("hex"), "utf8");
		const received = Buffer.from(signature.slice("sha256=".length), "utf8");
		if (expected.length !== received.length) return false;
		return crypto.timingSafeEqual(expected, received);
	}

	static header(req, name) {
		const headers = req.headers;
		if ((typeof (headers) !== "object") || (headers === null) || Array.isArray(headers)) return undefined;
		const value = headers[name];
		return Array.isArray(value) ? value[0] : value;
	}

	// Resolves to true when matching checkouts were found and their sources are being queued.
	async process_hook(req) {

		let info = req.body;
		if ((typeof (info) !== "object") || (info === null)) {
			console.log("🔆 [audit] Exiting, webhook request without a JSON body.");
			return false;
		}

		// Only pushes build. GitHub also sends ping (on hook creation) and other events,
		// which carry a repository too.
		const event = Repository.header(req, "x-github-event");
		if ((typeof (event) === "string") && (event !== "push")) {
			console.log(`ℹ️ [info] [process_hook] Ignoring '${logSafe(event)}' event.`);
			return false;
		}

		let repository = info.repository;

		if ((typeof (repository) !== "object") || (repository === null)) {
			console.log("🔆 [audit] Exiting, unknown webhook request.");
			return false;
		}

		if (info.deleted === true) {
			console.log("ℹ️ [info] [process_hook] Ignoring a push that deletes a ref.");
			return false;
		}

		var name = repository.name;
		var full_name = repository.full_name || name;

		console.log(`ℹ️ [info] [process_hook] Repository ${logSafe(full_name)}, ref ${logSafe(info.ref)}`);

		var repositories = await Repository.findCheckouts(full_name);
		if (repositories.length == 0) {
			console.log(`⚠️ [warning] No repositories found with filter ${logSafe(full_name)}`);
			return false;
		}

		const repo_name = Repository.repoNameOf(full_name);
		// Cleaning up old checkouts must never stop the build from being queued.
		try {
			await this.purge_old_repos_with_full_name(repositories, repo_name);
		} catch (e) {
			console.log(`⚠️ [warning] [process_hook] Purging old checkouts failed: ${logSafe(e.code || "error")}`);
		}

		repositories = await Repository.findCheckouts(full_name);
		const signature = Repository.header(req, "x-hub-signature-256") || null;
		const raw_body = (typeof (req.rawBody) !== "undefined") ? req.rawBody : null;
		this.queue_updated_repos(repositories, info, signature, raw_body);
		return true;
	}

	// One owner can have many checkouts of the same repository (one per device and
	// build), so owners are collected first and each owner's sources are queued once.
	queue_updated_repos(repositories, info, signature, raw_body) {
		const owner_paths = new Map();
		for (let local_path of repositories) {
			let owner_id = sources.ownerIdFromPath(local_path);
			if ((typeof (owner_id) !== "string") || (owner_id.length === 0)) continue;
			if (!owner_paths.has(owner_id)) owner_paths.set(owner_id, local_path);
		}
		for (const [owner_id, local_path] of owner_paths) {
			// If no source.secret is set in repository, ignore github secret
			sources.withRepository(info, local_path, (source_ids) => {
				if ((typeof (source_ids) === "undefined" || source_ids.length == 0)) {
					console.log(`[info] No sources to be queued for owner path ${logSafe(local_path)}`);
					return;
				}
				sources.list(owner_id, (success, repos) => {
					if (!success || (typeof (repos) !== "object") || (repos === null)) {
						console.log("☣️ [error] [process_hook] Owner's sources could not be listed.");
						return;
					}
					for (let source_id of source_ids) {
						let repo = repos[source_id];
						if ((typeof (repo) !== "object") || (repo === null)) continue;
						if (!this.validateSignature(signature, raw_body, repo.secret)) {
							console.log(`☣️ [error] GitHub signature validation failed for source ${logSafe(source_id)}`);
							continue; // next source_id, this one is signed but the signature does not compute
						}
						console.log(`ℹ️ [info] Fetching matching devices for changed source_id ${logSafe(source_id)}`);
						this.devices.udidsWithSource(owner_id, source_id, (udids) => {
							for (let udid of udids) {
								console.log(`ℹ️ [info] Adding device ${logSafe(udid)} with this source.`);
								if (typeof(this.queue) !== "undefined") {
									this.queue.add(udid, source_id, owner_id);
								} else {
									console.log(`[warning] no queue defined in ${process.env.ENVIRONMENT} environment`);
								}
							}
						});
					}
				});
			});
		}
	}
};
