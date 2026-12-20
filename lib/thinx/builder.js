/** This THiNX Device Management API module is responsible for managing builds and should be offloadable to another server. */

const Globals = require("./globals.js");
const logSafe = require("./logsafe");
const app_config = Globals.app_config();
const prefix = Globals.prefix();

const Filez = require("./files.js");
let ROOT = Filez.appRoot();

const { v1: uuidV1 } = require('uuid');
const { readdirSync } = require('fs');

const mkdirp = require("mkdirp");
const exec = require("child_process");
const fs = require("fs-extra");
const path = require("path");
const { findFilesSync } = require('./finder');
const safepath = require("./safepath");
const YAML = require('yaml');
const chmodr = require('chmodr');
const AES = require("./aes");

const Git = require("./git");
const Transit = require("./transit.js");
const { readSecret } = require("./secrets.js");

const Database = require("./database");
let db_uri = new Database().uri();
let devicelib = require("./couch")(db_uri).use(prefix + "managed_devices");
let userlib = require("./couch")(db_uri).use(prefix + "managed_users");

const APIEnv = require("./apienv");
const EnvSeal = require("./envseal.js");
const ApiKey = require("./apikey");
const Platform = require("./platform");
const JSON2H = require("./json2h");

const BuildLog = require("./buildlog"); let blog = new BuildLog();
const Sanitka = require("./sanitka"); let sanitka = new Sanitka();
const Sources = require("./sources");

const InfluxConnector = require('./influx');
const EventTaxonomy = require('./event_taxonomy.js');
const Util = require("./util.js");
const logger = require("./logger.js");

// APIKey#get_device_apikey reasons that mean "this device has no attributable own key": the build
// proceeds with THINX_API_KEY "" (Decision 2 of quick 261003-vep). Any other reason refuses it.
const DEVICE_LEVEL_APIKEY_REASONS = ["device_key_not_identified", "device_key_ambiguous", "device_key_is_owner_mqtt_key"];

// Phase 43, T-43-10: how many build_ids Builder#notify remembers as having had
// their terminal Build Status frame (oldest forgotten first).
const TERMINAL_FRAME_MEMORY = 1000;

function recordStatsEvent(owner, event, data) {
	const safeOwner = Util.isDefined(owner) ? owner : "0";
	const detail = Util.isDefined(data) ? " " + data : "";
	logger.warn(`[OID:${safeOwner}] [${event}]${detail}`);
	InfluxConnector.statsLog(safeOwner, event, data);
}

module.exports = class Builder {

	constructor(redis) {
		this.io = null;
		this.apienv = new APIEnv(redis);
		this.seal = new EnvSeal(); // opens device.environment (Transit ciphertext) per build
		this.apikey = new ApiKey(redis);
		this.sources = new Sources();
		this.git = new Git(redis);
		// Instance handles so specs can stand in for CouchDB.
		this.devicelib = devicelib;
		this.userlib = userlib;
	}

	setIo(io) {
		this.io = io;
	}

	/* Used to decrypt secure WiFi credentials */
	decrypt(cryptokey, inputHex) {

		let plain;

		if ((typeof (inputHex) === "undefined") || (inputHex === null) ||
			(typeof (cryptokey) === "undefined") || (cryptokey === null)) {
			console.log("Fatal Error - Invalid decryption data: [" + inputHex + "] [***]");
			return plain;
		}

		plain = AES.decrypt(cryptokey, inputHex);
		if (typeof (plain) === "undefined") {
			console.log("Decryption error: ciphertext could not be decrypted with the supplied key");
		}

		return plain;
	}

	buildGuards(callback, owner, git, branch) {
		if ((typeof (owner) === "undefined") || (owner === null)) {
			console.log("owner is undefined, exiting!");
			if (typeof (callback) !== "undefined") callback(false, "owner undefined");
			return false;
		}

		if ((typeof (git) === "undefined") || (git === null)) {
			console.log("git is undefined, exiting!");
			if ((typeof (callback) !== "undefined") && (callback !== null)) callback(false, "git undefined");
			return false;
		}

		if ((typeof (branch) === "undefined") || (branch === null)) {
			console.log("branch is undefined, exiting!");
			if ((typeof (callback) !== "undefined") && (callback !== null)) callback(false, "branch undefined");
			return false;
		}
		return true;
	}

	successStringFromBool(success) {
		let successString;
		if (success) {
			successString = "success"; // green
		} else {
			successString = "error"; // orange
		}
		return successString;
	}

	buildNotification(message, messageType, udid, build_id) {
		return {
			title: "Build Status",
			body: message.toString(),
			type: messageType,
			udid: udid,
			build_id: build_id
		};
	}

	// Phase 43, D-09 / F-5: the notifiers every notify of one build receives.
	// `messenger` is the app's Messenger (the route and the queue pass it in);
	// `owner` is the build request's owner, bound here by run_build. An owner
	// the caller put into `notifiers` is ignored, and the caller's object is
	// never returned, so nothing upstream can redirect a build's frames.
	consoleNotifiers(notifiers, owner) {
		let messenger = null;
		if ((typeof (notifiers) === "object") && (notifiers !== null) &&
			(typeof (notifiers.messenger) === "object") && (notifiers.messenger !== null) &&
			(typeof (notifiers.messenger.sendToOwner) === "function")) {
			messenger = notifiers.messenger;
		}
		return {
			messenger: messenger,
			owner: ((typeof (owner) === "string") && (owner.length > 0)) ? owner : null
		};
	}

	// Phase 43, F-1 / F-2: build_ids that already got their terminal frame
	// (an error, or Completed). Created lazily, so instances made with
	// Object.create(Builder.prototype) work too; insertion-ordered and bounded,
	// the oldest build_id is forgotten first (T-43-10).
	terminalFrameSent(build_id) {
		if (!(this._terminalBuildIds instanceof Map)) this._terminalBuildIds = new Map();
		const seen = this._terminalBuildIds;
		if (seen.has(build_id)) return true;
		seen.set(build_id, true);
		while (seen.size > TERMINAL_FRAME_MEMORY) {
			seen.delete(seen.keys().next().value);
		}
		return false;
	}

	// Sends a Build Status frame to the owner's subscribed console sockets
	// (Messenger#sendToOwner: owner only, non-OPEN sockets pruned, never
	// throws). An owner with no open console costs nothing. The frame is
	// never logged.
	//
	// F-1 / F-2: a build gets one terminal frame. An error frame or Completed
	// is terminal; once one was sent for a build_id, later terminal frames of
	// that build (the worker's OK after the log line's Completed, a Completed
	// after a failure, a second refusal reason) are dropped. Progress frames
	// (Pulling repository, Building..., info) are always sent.
	notify(udid, build_id, notifiers, message, success_status) {

		if ((typeof (message) === "undefined") || (message === null)) {
			console.log("[error] builder:notify - No message given in notify()");
			return;
		}

		let status = this.successStringFromBool(success_status);

		if (String(message).indexOf("build_running") !== -1) {
			status = "info"; // blue
		}

		if ((typeof (notifiers) !== "object") || (notifiers === null)) return;
		const messenger = notifiers.messenger;
		if ((typeof (messenger) !== "object") || (messenger === null) || (typeof (messenger.sendToOwner) !== "function")) return;
		if ((typeof (notifiers.owner) !== "string") || (notifiers.owner.length === 0)) return;

		const terminal = (status === "error") || (String(message) === "Completed");
		if (terminal && (typeof (build_id) === "string") && this.terminalFrameSent(build_id)) return;

		messenger.sendToOwner(notifiers.owner, {
			notification: this.buildNotification(message, status, udid, build_id)
		});
	}

	/**
	 * THINX_API_KEY for a build of `device`: the device's own credential (APIKey#get_device_apikey,
	 * chosen by device.lastkey), or "" when the device has no attributable own key (the firmware
	 * then keeps its saved or sketch key). Store-level failures call back (false, reason) and the
	 * build is refused. Never logs the value.
	 */
	getDeviceAPIKey(owner, device, callback) {
		const udid = ((typeof (device) === "object") && (device !== null)) ? device.udid : undefined;
		const lastkey = ((typeof (device) === "object") && (device !== null) && (typeof (device.lastkey) === "string")) ? device.lastkey : undefined;
		console.log(`[builder] Fetching the device API key for ${udid}`);
		this.apikey.get_device_apikey(owner, lastkey, (success, value) => {
			if (success === true) return callback(true, value);
			if (DEVICE_LEVEL_APIKEY_REASONS.indexOf(value) !== -1) {
				console.log(`⚠️ [warning] [builder] building ${udid} without THINX_API_KEY (${value})`);
				return callback(true, "");
			}
			callback(false, value);
		});
	}

	// D-12: BUILD_PATH for one build of one device, or null. owner must be
	// exactly 64 [a-z0-9], udid and build_id UUID-shaped (Sanitka.udid). Values
	// are validated, never stripped, so two inputs can never share a directory,
	// and the result must resolve strictly under data_root + build_root.
	buildPathFor(owner, udid, build_id) {
		const s_owner = Sanitka.strictOwner(owner);
		const s_udid = Sanitka.udid(udid);
		const s_build = Sanitka.udid(build_id);
		if ((s_owner === null) || (s_udid === null) || (s_build === null)) return null;
		const root = path.resolve(app_config.data_root + app_config.build_root);
		const candidate = path.resolve(root, s_owner, s_udid, s_build);
		return safepath.isInside(root, candidate) ? candidate : null;
	}

	// D-01: the legacy `cmd` string of a remote job, byte-identical to what the
	// escaping package it replaces (v0.2.0, removed in Phase 23) produced for the
	// same array (golden cases in BuilderRemoteJobSpec). Only workers built before
	// argv support read `cmd`; they split it on spaces, re-join it and run it
	// with `shell: true`. A plain space-join would let that shell strip the
	// double quotes from `--env={"KEY":"value"}` and split values containing
	// spaces, which would break every build with API env vars on an old worker.
	// Algorithm: an element matching ^[A-Za-z0-9_/-]+$ passes through; anything
	// else is single-quoted with each ' written as '\'' , then a leading run of
	// empty '' pairs is dropped and \''' collapses to \'. Remove this helper
	// together with the `cmd` field once no worker logs "legacy cmd-only job".
	legacyShellCommand(args) {
		return args.map((arg) => {
			if (/^[A-Za-z0-9_/-]+$/.test(arg)) return arg;
			return ("'" + arg.replace(/'/g, "'\\''") + "'")
				.replace(/^(?:'')+/g, "")
				.replace(/\\'''/g, "\\'");
		}).join(" ");
	}

	// T-23-13: builder arguments for a log line. --env carries the owner's
	// custom environment variables as JSON, which may hold credentials, so its
	// value never reaches the log. The worker applies the same rule.
	redactBuildArgs(args) {
		if (!Array.isArray(args)) return [];
		return args.map((arg) => ((typeof (arg) === "string") && (arg.indexOf("--env=") === 0)) ? "--env=<redacted>" : arg);
	}

	// D-01 / D-04: buildArgs are builder arguments only (every element a string
	// starting with --). The worker owns the program path, so the job never
	// names what runs; `argv` is what current workers spawn without a shell,
	// `cmd` is kept only for workers that predate argv support.
	//
	// Returns true when the job was emitted, false when it was refused. Every
	// refusal notifies here and releases the worker; run_build has already
	// answered build_started and written decrypted secrets into the checkout,
	// so on false it owns the rest of the refusal contract (build-log state,
	// cleanupSecrets). That keeps this method free of CouchDB calls.
	//
	// onRefused(details) runs when the worker itself refuses the job after
	// the emit (a job-status with status "Failed" and a details string, for
	// example "worker_busy"). The job never ran, so run_build passes the same
	// refusal contract it applies on false.
	runRemoteShell(worker, buildArgs, owner, build_id, udid, notifiers, source_id, onRefused) {

		// Review iteration 3, WR-01: a disconnected socket is a refusal. The
		// worker disconnects after every build, and build preparation (the
		// clone included) can take minutes, so the worker chosen at selection
		// time may be gone by now. A server-side emit on a disconnected socket
		// is a silent no-op: returning true lost the build.
		if ((typeof (worker) === "undefined") || (worker === null) ||
			(typeof (worker.socket) !== "object") || (worker.socket === null) ||
			(typeof (worker.socket.emit) !== "function") || (typeof (worker.socket.on) !== "function") ||
			(worker.socket.connected !== true)) {
			let message = "ERROR: worker needs a connected socket for remote builds";
			console.log(message);
			this.releaseWorker(worker, build_id);
			this.notify(udid, build_id, notifiers, message, false);
			return false;
		}

		// D-12: same contained path as run_build; an invalid identity emits no job.
		const BUILD_PATH = this.buildPathFor(owner, udid, build_id);
		if (BUILD_PATH === null) {
			console.log("☣️ [error] [builder] refusing remote build: invalid owner/udid/build_id");
			this.releaseWorker(worker, build_id);
			this.notify(udid, build_id, notifiers, "invalid_device", false);
			return false;
		}

		// The sender enforces the same wire contract the worker checks: arguments
		// only, never a program path or a bare word.
		if (!Array.isArray(buildArgs) ||
			!buildArgs.every((arg) => (typeof (arg) === "string") && arg.startsWith("--"))) {
			console.log("☣️ [error] [builder] refusing remote build: build arguments must be --flags only");
			this.releaseWorker(worker, build_id);
			this.notify(udid, build_id, notifiers, "invalid_build_arguments", false);
			return false;
		}

		// SEC-CFG-02 (D-01, D-02, D-07): the worker authenticates jobs with
		// WORKER_SECRET, read from /run/secrets first, then env. Without one
		// the job would carry `secret: null`, so no remote build is sent.
		const worker_secret = readSecret("WORKER_SECRET");
		if (!worker_secret) {
			console.log("ℹ️ [info] [builder] WORKER_SECRET not set — remote builds disabled");
			this.releaseWorker(worker, build_id);
			this.notify(udid, build_id, notifiers, "worker_secret_missing", false);
			return false;
		}

		let job = {
			mock: false,
			build_id: build_id,
			source_id: source_id,
			owner: owner,
			udid: udid,
			path: BUILD_PATH,
			argv: buildArgs.slice(),
			cmd: this.legacyShellCommand(["./builder", ...buildArgs]),
			secret: worker_secret
		};

		// Review iteration 2, WR-03: the job goes to the one worker that
		// nextAvailableWorker() selected (router.build.js or queue.runNext),
		// never to the whole socket.io server. `this.io.emit` sent it -- job
		// secret and --env payload included -- to every connected socket, and
		// every idle worker ran it against the same path and build_id.
		//
		// Review iteration 3, WR-01: targeted delivery is only as good as the
		// busy flag nextAvailableWorker reads. Both callers set
		// worker.running when they select the worker; it is set again here
		// because the emit is what makes the worker busy. The queue clears it
		// when the worker reports that it is idle again or disconnects.
		//
		// Review iteration 4, WR-01: a reservation expires (Queue
		// PREP_RESERVATION_MS), so a slow preparation can find its worker
		// reclaimed and already carrying another build's job. Sending this job
		// too would be dropped silently by a worker that predates the
		// worker_busy refusal (a2e4bfa), so it is refused here, and the worker
		// is left to the build that holds it. The emit records the build_id
		// and restarts the clock with the longer post-dispatch bound.
		if ((worker.running === true) && (typeof (worker.dispatched) === "string") && (worker.dispatched !== build_id)) {
			console.log(`☣️ [error] [builder] refusing remote build ${build_id}: the worker is running build ${worker.dispatched}`);
			this.notify(udid, build_id, notifiers, "worker_busy", false);
			return false;
		}
		const socket = worker.socket;
		worker.running = true;
		worker.running_since = Date.now();
		worker.dispatched = build_id;
		socket.emit('job', job);

		let options = {
			owner: owner,
			build_id: build_id,
			source_id: source_id,
			udid: udid,
			notifiers: notifiers
		};

		// IN-12, as far as the busy refusal needs it: these listeners are per
		// job, but they sit on a socket that outlives a refused job. A
		// job-status is handled only by the listeners of the build it names,
		// so a "worker_busy" refusal of this job cannot mark the build that is
		// still running on the worker (whose listeners are on the same socket)
		// as failed, and vice versa. Once this build has failed or been
		// refused, both listeners are removed, so later jobs on this socket do
		// not feed their log into this build. A successful result keeps them:
		// the worker still streams the rest of the build log after its
		// JOB-RESULT line, then disconnects.
		const onLog = (data) => {
			this.processShellData(options, data);
		};

		const detach = () => {
			const off = (typeof (socket.off) === "function") ? socket.off : socket.removeListener;
			if (typeof (off) !== "function") return;
			off.call(socket, 'log', onLog);
			off.call(socket, 'job-status', onStatus);
		};

		// The first build result (a JOB-RESULT job-status, completed: true) is
		// final. The listeners stay attached after it for the rest of the log,
		// so anything the worker sends later for this build is ignored: a
		// replayed JOB-RESULT, or the "Failed" fallback that workers up to
		// 1.7.182 emitted when they could not parse the replay. That fallback
		// overwrote Success with "error" in the build log (build
		// cfea00b0-d9ea-11f1-805f-ff6b6d709f9e, 2026-11-06).
		let resultRecorded = false;

		const onStatus = (data) => {
			if (!this.jobStatusIsFor(data, build_id)) return;

			if (resultRecorded) {
				console.log(`ℹ️ [info] [builder] ignoring a job-status for build ${build_id} received after its result`);
				return;
			}

			if (this.isWorkerRefusal(data)) {
				detach();
				console.log(`☣️ [error] [builder] worker refused build ${build_id}: ${data.details}`);
				this.notify(udid, build_id, notifiers, (data.details === "worker_busy") ? "worker_busy" : "Failed", false);
				if (typeof (onRefused) === "function") {
					onRefused(data.details);
				} else {
					this.processExitData(owner, build_id, udid, notifiers, data);
				}
				return;
			}

			this.processExitData(owner, build_id, udid, notifiers, data, options);

			if ((data !== null) && (typeof (data) === "object") && (data.completed === true)) resultRecorded = true;

			if (data.status == "OK") {
				this.cleanupDeviceRepositories(owner, udid, build_id);
			}

			if ((data !== null) && (typeof (data) === "object") && (data.completed !== true)) detach();
		};

		socket.on('log', onLog);
		socket.on('job-status', onStatus);
		recordStatsEvent(owner, EventTaxonomy.NAMES.BUILD_STARTED, build_id);
		return true;
	}

	// A job-status belongs to this build when it names it. Every worker
	// payload carries build_id (failJob, the busy refusal, the exit and spawn
	// failures, and the builder's JOB-RESULT annotation). A payload without
	// one keeps the old behaviour and reaches every listener, except for a
	// refusal: that is never attributed to a build it does not name.
	jobStatusIsFor(data, build_id) {
		if ((data === null) || (typeof (data) !== "object")) return false;
		if (typeof (data.build_id) === "string") return data.build_id === build_id;
		return !this.isWorkerRefusal(data);
	}

	// The worker's refusals (failJob, and "worker_busy" from a worker that is
	// running another build): status "Failed" plus a details string. The job
	// never ran. A build result (JOB-RESULT, completed: true) and an exit
	// failure (state "Failed", reason) are not refusals.
	isWorkerRefusal(data) {
		return (data !== null) && (typeof (data) === "object") &&
			(data.status === "Failed") && (typeof (data.details) === "string") &&
			(data.completed !== true);
	}

	// Hands the worker back to nextAvailableWorker when no job reached it.
	// A worker that carries another build's job (its reservation was
	// reclaimed and handed on, WR-01) is not this build's to release.
	releaseWorker(worker, build_id) {
		if ((worker === null) || (typeof (worker) !== "object")) return;
		if ((worker.running === true) && (typeof (worker.dispatched) === "string") && (worker.dispatched !== build_id)) return;
		worker.running = false;
		worker.running_since = null;
		worker.dispatched = null;
	}

	// D-10 refusal contract for a remote build the client has already been
	// told started: record the failure, set the build log to error and remove
	// the decrypted secrets written into XBUILD_PATH.
	failRemoteBuild(owner, build_id, udid, XBUILD_PATH) {
		recordStatsEvent(owner, EventTaxonomy.NAMES.BUILD_FAILED, build_id);
		blog.state(build_id, owner, udid, "error");
		this.cleanupSecrets(XBUILD_PATH);
	}

	// run_build's remote dispatch. The refusal contract runs once, whether
	// runRemoteShell refuses before the emit (false) or the worker refuses
	// the job afterwards (onRefused).
	dispatchRemoteBuild(worker, buildArgs, owner, build_id, udid, notifiers, source_id, XBUILD_PATH) {
		let refused = false;
		const refuse = () => {
			if (refused) return;
			refused = true;
			this.failRemoteBuild(owner, build_id, udid, XBUILD_PATH);
		};
		if (!this.runRemoteShell(worker, buildArgs, owner, build_id, udid, notifiers, source_id, refuse)) {
			refuse();
			return false;
		}
		return true;
	}

	getDirectories(source) {
		return readdirSync(source, { withFileTypes: true })
			.filter(dirent => dirent.isDirectory())
			.map(dirent => dirent.name);
	}

	// Should delete all previous repositories except for the latest build (on success only)
	cleanupDeviceRepositories(owner, udid, build_id) {

		let s_owner = sanitka.owner(owner);
		let s_udid = sanitka.udid(udid);
		let keep_build_id = sanitka.udid(build_id);

		if ((s_owner == null) || (s_udid == null)) {
			console.log("☣️ [error] cleanup failed for udid/owner and keep_build_id", udid, owner, build_id);
			return;
		}

		const device_path = app_config.data_root + "/repos" + "/" + s_owner + "/" + s_udid;
		const keep_path = device_path + "/" + keep_build_id;
		let all = this.getDirectories(keep_path);
		for (let index in all) {
			let directory = all[index];
			if (directory.indexOf(keep_build_id) == -1) {
				let delete_path = device_path + "/" + directory;
				fs.remove(delete_path);
			}
		}
	}

	// The end of a build: a worker job-status object, from a local build the
	// status the builder printed ({ status }), a non-zero exit code or a spawn
	// error message. F-1 / F-2: success (a status starting with OK) is
	// Completed, anything else is an error frame with the status string, or
	// Failed when there is none. Null-safe.
	// WR-02: this is the only place a build becomes a success: Completed, the
	// build log's Success state and the source's last_build. Build output is
	// never trusted for it. `opts` (optional) carries source_id and version.
	processExitData(owner, build_id, udid, notifiers, data, opts) {
		const isObject = (typeof (data) === "object") && (data !== null);
		const status = (isObject && (typeof (data.status) === "string")) ? data.status : null;
		if ((status !== null) && (status.indexOf("OK") === 0)) {
			this.cleanupDeviceRepositories(owner, udid, build_id);
			this.notify(udid, build_id, notifiers, "Completed", true);
			blog.state(build_id, owner, udid, "Success");
			this.updateLastBuild(owner, opts);
			return;
		}
		// WR-03: a successful dry run (the builder's DRY_RUN_OK, a success in
		// notifier.js too) is a green Completed. Nothing was deployed, so old
		// checkouts are kept and last_build is not touched; the build log keeps
		// the builder's status.
		if (status === "DRY_RUN_OK") {
			this.notify(udid, build_id, notifiers, "Completed", true);
			blog.state(build_id, owner, udid, status);
			return;
		}
		// WR-04: the worker's failed exit and spawn error carry state/reason and
		// no status; Buildlog#state ignores an undefined state, so those builds
		// stayed "started". Without a status string the build log gets "error".
		const failed = ((status !== null) && (status.length > 0)) ? status : null;
		this.notify(udid, build_id, notifiers, (failed !== null) ? failed : "Failed", false);
		blog.state(build_id, owner, udid, (failed !== null) ? failed : "error");
	}

	processShellError(owner, build_id, udid, data) {
		let dstring = data.toString();
		console.log("[STDERR] " + data);
		if (dstring.indexOf("fatal:") !== -1) {
			blog.state(build_id, owner, udid, "FAILED");
		}
	}

	// Records the successful build as the source's last_build (needs source_id).
	updateLastBuild(owner, opts) {
		if ((typeof (opts) !== "object") || (opts === null) || (typeof (opts.source_id) !== "string")) return;
		this.sources.update(owner, opts.source_id, "last_build", opts.version, (result) => {
			console.log("🔨 [debug] updateLastBuild result:", result);
		});
	}

	// WR-02: the status a local ./builder run printed last, from its own lines
	// "[builder] Build Stage completed with status: X" and "STATUS X". Whole
	// lines only; the last one wins, because the builder prints its own after
	// the build output (and replays the log in order at the end). Remote
	// builds do not use this: the worker's job-status is authoritative.
	lastBuilderStatus(logline) {
		const re = /^(?:\[builder\] Build Stage completed with status: |STATUS )(\S+)[ \t]*\r?$/gm;
		let status = null;
		let match;
		while ((match = re.exec(logline)) !== null) status = match[1];
		return status;
	}

	processShellData(opts, data) {

		if (typeof (data) === "object") return;
		let logline = data;
		if (logline.length > 1) { // skip empty lines in log
			logline = logline.replace("\n\n", "\n"); // strip duplicate newlines in log, ignore lint warnings here

			// One console line per chunk: every CR/LF is flattened so build output cannot forge log lines
			console.log("[" + opts.build_id + "] »»", logline.replace(/[\r\n]+/g, " ").trim());

			// WR-02 / F-2: build output never decides the outcome. It is the
			// repository's own stdout, so a "status: OK" in it once sent a green
			// Completed that suppressed the real failure. A local build only
			// remembers the builder's own status line for runShell's exit.
			if (opts.local === true) {
				const status = this.lastBuilderStatus(logline);
				if (status !== null) opts.builderStatus = status;
			}
		}
		// D-10 / F-4: log lines stay on the per-socket logtail (buildlog); they
		// are never sent to the owner's console sockets.
	}

	runShell(XBUILD_PATH, command, args, owner, build_id, udid, notifiers) {
		const opts = {
			owner: owner,
			build_id: build_id,
			udid: udid,
			notifiers: notifiers,
			local: true,
			builderStatus: null
		};
		console.log("[builder] Executing LOCAL build:", [command, ...this.redactBuildArgs(args)].join(" "));
		recordStatsEvent(owner, EventTaxonomy.NAMES.BUILD_STARTED, build_id);
		let shell = exec.spawn(command, args, { cwd: ROOT, shell: false });
		shell.on("error", (error) => {
			console.log("[builder] local build spawn failed:", error);
			recordStatsEvent(owner, EventTaxonomy.NAMES.BUILD_FAILED, build_id);
			this.processExitData(owner, build_id, udid, notifiers, error.message);
			this.cleanupSecrets(XBUILD_PATH);
		});
		shell.stdout.on("data", (data) => {
			this.processShellData(opts, data.toString());
		});
		shell.stderr.on("data", (data) => {
			this.processShellError(owner, build_id, udid, data);
		});
		shell.on("exit", (code) => {
			console.log(`[OID:${owner}] Build completed LOCAL [builder] with code ${code}`);
			// WR-02: ./builder exits 0 whether the build passed or failed, so on
			// exit 0 the status it printed last decides (none: no terminal frame).
			if (code === 0) {
				recordStatsEvent(owner, EventTaxonomy.NAMES.BUILD_SUCCESS, build_id);
				if (opts.builderStatus !== null) {
					this.processExitData(owner, build_id, udid, notifiers, { status: opts.builderStatus }, opts);
				}
			} else {
				recordStatsEvent(owner, EventTaxonomy.NAMES.BUILD_FAILED, build_id);
				this.processExitData(owner, build_id, udid, notifiers, code);
			}
			this.cleanupSecrets(XBUILD_PATH);
		});
	}

	containsNullOrUndefined(array) {
		for (let index in array) {
			const item = array[index];
			if (typeof (item) === "undefined") return false;
			if (item === null) return false;
			if (item.length === 0) return false;
		}
		return true;
	}

	// DevSec uses only 2nd part of MAC, because beginning
	// is always same for ESPs and thus easily visible.
	// Returns null for a missing or non-string MAC (review iteration 4, WR-01:
	// this threw on a device without one, after build_started).
	formatMacForDevSec(incoming) {
		if (typeof (incoming) !== "string") return null;
		let outgoing;
		let no_colons = incoming.replace(/:/g, "");
		if (no_colons.length == 12) {
			outgoing = no_colons.substr(6, 12);
		} else {
			outgoing = no_colons;
		}
		return outgoing;
	}

	// fetch last git tag in repository or return 1.0
	getTag(rpath) {
		let git_tag = null;
		try {
			git_tag = this.runGitCommand(rpath, ["describe", "--abbrev=0", "--tags"]);
		} catch (_e) {
			git_tag = "1.0";
		}
		if (git_tag === null) {
			git_tag = "1.0";
		}
		console.log(`ℹ️ [info] [builder] Tried to fetch GIT tag at ${rpath} with result ${git_tag}`);
		return git_tag;
	}

	runGitCommand(repoPath, gitArgs) {
		return exec.execFileSync("git", gitArgs, {
			cwd: repoPath,
			encoding: "utf8"
		}).trim();
	}

	// Public attempt: the shared argv clone routine without any key (D-05).
	// Resolves true/false; git runs asynchronously (WR-03).
	async prefetchPublic(buildPath, sanitized_url, sanitized_branch) {
		console.log("[builder] Attempting public git fetch...");
		const result = await this.git.cloneRepository(buildPath, sanitized_url, sanitized_branch, this.git.baseEnv());
		if (result.ok) {
			console.log("ℹ️ [info] [build] public prefetch git result OK");
		} else {
			console.log(`[builder] public git fetch failed (${result.reason})`);
		}
		return result.ok;
	}

	// One build-log line naming the repository symlinks that were checked out
	// as plain files (D-13), or null when there are none. Names are capped at
	// 20 and control characters replaced, so a hostile file name cannot add
	// lines of its own to the build log.
	symlinkWarning(names) {
		if (!Array.isArray(names) || (names.length === 0)) return null;
		const LIMIT = 20;
		const shown = names.slice(0, LIMIT).map((name) => String(name).replace(/[\u0000-\u001f\u007f]/g, "?")).join(", ");
		const more = (names.length > LIMIT) ? ` and ${names.length - LIMIT} more` : "";
		return `warning: repository symlinks were checked out as plain files (core.symlinks=false): ${shown}${more}`;
	}

	// Resolves true when BUILD_PATH holds a checkout, false otherwise; never
	// rejects. The caller owns the build-log state on failure, so this stays
	// free of CouchDB calls. When `outcome` is an object, outcome.keyUnavailable
	// is set to the reason class of a Transit key that could not be decrypted
	// (git.fetchDetailed, Phase 40 D-04), so the caller can say why in the log.
	async prefetchPrivate(br, BUILD_PATH, url, branch, outcome) {

		let build_id = br.build_id;
		let owner = br.owner;
		let udid = br.udid;
		let source_id = br.source_id;

		try {
			// this checks whether the previous (public) prefetch did succeed. if yes; skips...
			if (fs.existsSync(path.join(BUILD_PATH, "basename.json"))) return true;

			// fetch using owner keys...
			console.log("[builder] Fetching using SSH keys...");
			const result = await this.git.fetchDetailed(owner, url, branch, BUILD_PATH);
			const success = (result && result.ok === true);
			if ((outcome !== null) && (typeof (outcome) === "object")) {
				outcome.keyUnavailable = (result && result.keyUnavailable) || null;
			}
			if (success !== true) {
				console.log("☣️ [error] Git prefetchPrivate FAILED for build_id", build_id, "owner", owner, "udid", udid);
				return false;
			}
		} catch (e) {
			console.log("☣️ [error] Git prefetchPrivate threw for build_id", build_id, e.message);
			return false;
		}

		// Update the privacy status in the background. `return xuccess` used to
		// sit inside this callback, so it returned from the CALLBACK and
		// prefetchPrivate() itself fell off the end -- returning undefined on
		// every successful fetch. The caller does
		//   if (!this.prefetchPrivate(...)) return callback(false, "git_fetch_failed");
		// so the build aborted silently the moment the clone finally started
		// working: no builder container was ever started and the build log
		// stayed at "created" with no lines in it. This was masked for as long
		// as the fetch itself failed and took the `return false` path above.
		// The fetch has already succeeded here; that is what the caller needs.
		try {
			this.sources.update(owner, source_id, "is_private", true, (xuccess, error) => {
				if (xuccess) {
					console.log(`ℹ️ [info] repo privacy status updated to is_private=true; should prevent future public fetches`);
				} else {
					console.log(`[critical] updating repo privacy status failed with error ${error}`);
				}
			});
		} catch (e) {
			console.log(`[critical] updating repo privacy status threw ${e.message}`);
		}

		return true;
	}

	// Names (APIEnv#list, unchanged: they are all the worker's --env argument carries)
	// plus the { name: value } map for generate_thinx_json (APIEnv#values). Values never
	// go to the worker's command line. An apienv without values() (older stubs) and a
	// failed value read both answer an empty map, so the build is not blocked.
	// Owner environment variables that may be written into the generated thinx.h.
	// The THINX_ENV_ prefix keeps them out of the SDK's and libraries' identifier
	// space, and the character set keeps each one a valid C macro name.
	static isHeaderEnvName(name) {
		return (typeof (name) === "string") && /^THINX_ENV_[A-Z0-9_]+$/.test(name);
	}

	// Bare host name of a URL-ish config value: no scheme, path or port.
	static hostOf(value) {
		if ((typeof (value) !== "string") || (value.length === 0)) return "";
		return value.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].replace(/:\d+$/, "");
	}

	// Broker host written into firmware. Order: mqtt.public_server; else
	// mqtt.server when it is a dotted (public) name; else the host of api_url.
	// A single-label mqtt.server ("mosquitto", "localhost") only resolves on the
	// server side, so it is never written into firmware while api_url has a host.
	static publicMqttHost(config) {
		const mqtt = ((config !== null) && (typeof (config) === "object") && (config.mqtt !== null) && (typeof (config.mqtt) === "object")) ? config.mqtt : {};
		const explicit = Builder.hostOf(mqtt.public_server);
		if (explicit.length > 0) return explicit;
		const internal = Builder.hostOf(mqtt.server);
		if (internal.indexOf(".") !== -1) return internal;
		const api = Builder.hostOf((config !== null) && (typeof (config) === "object") ? config.api_url : undefined);
		return (api.length > 0) ? api : internal;
	}

	// Broker port written into firmware: mqtt.public_port when set, else mqtt.port.
	static publicMqttPort(config) {
		const mqtt = ((config !== null) && (typeof (config) === "object") && (config.mqtt !== null) && (typeof (config.mqtt) === "object")) ? config.mqtt : {};
		const port = Number(mqtt.public_port);
		if (Number.isInteger(port) && (port > 0) && (port < 65536)) return port;
		return mqtt.port;
	}

	listEnvs(owner, callback) {
		this.apienv.list(owner, (env_list_success, api_envs) => {
			if (typeof (this.apienv.values) !== "function") {
				return callback(env_list_success, api_envs, {});
			}
			this.apienv.values(owner, (values_success, env_values) => {
				// null: the sealed values could not be opened; the caller refuses the build
				if (!values_success) console.log("[builder] [APIEnv] Reading values failed:" + owner);
				callback(env_list_success, api_envs, (values_success && env_values) ? env_values : null);
			});
		});
	}

	// One WiFi header value (THINX_ENV_SSID or THINX_ENV_PASS): a non-empty string from
	// device.environment first (the console saves per-device values there), then a string
	// from the owner's env values, else "". Only own properties are read, so a value
	// can never come from Object.prototype.
	wifiCredential(name, device, env_values) {
		const device_env = ((device !== null) && (typeof (device) === "object") &&
			(device.environment !== null) && (typeof (device.environment) === "object") &&
			!Array.isArray(device.environment)) ? device.environment : null;
		if ((device_env !== null) && Object.prototype.hasOwnProperty.call(device_env, name)) {
			const value = device_env[name];
			if ((typeof (value) === "string") && (value.length > 0)) return value;
		}
		if ((env_values !== null) && (typeof (env_values) === "object") && Object.prototype.hasOwnProperty.call(env_values, name)) {
			const value = env_values[name];
			if (typeof (value) === "string") return value;
		}
		return "";
	}

	generate_thinx_json(api_envs, device, api_key, commit_id, git_tag, XBUILD_PATH) {

		// Load template
		let json = JSON.parse(
			fs.readFileSync(
				__dirname + "/../../builder.thinx.dist.json"
			)
		);

		// api_envs is the owner's { name: value } map (APIEnv#values). It used to be the
		// name list from APIEnv#list, read through `.count` (never set on an array) and a
		// for...in over indices, so no owner variable ever reached the header. Applied
		// first: the identity and version keys below still overwrite anything set here.
		// Only the count is logged; values are owner secrets such as a WiFi password.
		// Only THINX_ENV_* names are written: every key becomes a #define in the
		// generated thinx.h, so a plain name such as `A` or `DEBUG` redefines
		// identifiers in the SDK and library headers and breaks the build
		// (thinx-autoflood 3.0.3: `#define A "A"` broke BearSSL and ArduinoJson).
		const env_values = ((typeof (api_envs) === "object") && (api_envs !== null) && !Array.isArray(api_envs)) ? api_envs : {};
		const env_names = Object.keys(env_values).filter((name) => Builder.isHeaderEnvName(name));
		if (env_names.length > 0) {
			console.log("[builder] Applying " + env_names.length + " environment var(s)...");
			for (const name of env_names) {
				json[name] = env_values[name];
			}
		} else {
			console.log("[builder] No environment vars to apply...");
		}

		// Attach/replace with important data
		json.THINX_ALIAS = device.alias;
		json.THINX_API_KEY = api_key; // the device's own credential, or "" when none is attributable

		// Replace important data...
		json.THINX_COMMIT_ID = commit_id.replace("\n", "");
		json.THINX_FIRMWARE_VERSION_SHORT = git_tag.replace("\n", "");

		let REPO_NAME = XBUILD_PATH.replace(/^.*[\\\/]/, '').replace(".git", "");

		json.THINX_FIRMWARE_VERSION = REPO_NAME + ":" + git_tag.replace("\n", "");
		json.THINX_APP_VERSION = json.THINX_FIRMWARE_VERSION;

		json.THINX_OWNER = device.owner;
		json.THINX_PLATFORM = device.platform;
		json.LANGUAGE_NAME = JSON2H.languageNameForPlatform(device.platform);
		json.THINX_UDID = device.udid;

		// Attach/replace with more specific data...");
		json.THINX_CLOUD_URL = app_config.api_url.replace("https://", "").replace("http://", "");
		// The broker as the device reaches it, not as the API does: mqtt.server is
		// the API's own connection ("mqtt://mosquitto", a Docker service name), and
		// firmware built with it could never connect (thinx-autoflood 3.0.3).
		json.THINX_MQTT_URL = Builder.publicMqttHost(app_config);
		json.THINX_AUTO_UPDATE = true; // device.autoUpdate
		json.THINX_MQTT_PORT = Builder.publicMqttPort(app_config);
		json.THINX_API_PORT = app_config.port;
		// WiFi credentials: the device's own environment (DeviceDetail > Environment) wins,
		// then the owner's environment variables, else blank. They used to be blanked
		// unconditionally, so every CI build of a sketch without WiFiManager lost its
		// network after OTA and could only be recovered over serial.
		json.THINX_ENV_SSID = this.wifiCredential("THINX_ENV_SSID", device, env_values);
		json.THINX_ENV_PASS = this.wifiCredential("THINX_ENV_PASS", device, env_values);

		if (typeof (app_config.secure_port) !== "undefined") {
			json.THINX_API_PORT_SECURE = app_config.secure_port;
		}

		json.THINX_AUTO_UPDATE = device.auto_update;
		json.THINX_FORCED_UPDATE = false;

		return json;
	}

	// Reads <XBUILD_PATH>/thinx.yml through safepath (D-10). The checkout is
	// repository-controlled, so thinx.yml may be a symlink to /run/secrets, a
	// sibling build or anything else readable -- and the build later writes
	// decrypted Wi-Fi credentials back into this very path. A missing file is
	// fine (not every repo has one); a symlink or an escape is refused.
	// Returns { ok: true, present: false } | { ok: true, present: true, yml }
	//       | { ok: false, reason: "unsafe_repository_file" }.
	loadRepoYaml(XBUILD_PATH) {
		const read = safepath.readFileInside(XBUILD_PATH, "thinx.yml", "utf8");
		if (!read.ok) {
			if (read.reason === "missing") return { ok: true, present: false };
			console.log("[builder] refusing thinx.yml in " + XBUILD_PATH + ": " + read.reason);
			return { ok: false, reason: "unsafe_repository_file" };
		}
		let yml;
		try {
			yml = YAML.parse(read.data);
		} catch (parse_error) {
			// Same leniency as Platform.getPlatformFromPath: an unparseable file
			// counts as absent, the device platform is used instead.
			console.log("[builder] thinx.yml could not be parsed, ignoring it:", parse_error.message);
			return { ok: true, present: false };
		}
		// YAML.parse returns null for an empty file; Object.keys(null) would throw.
		if ((yml === null) || (typeof (yml) !== "object") || Array.isArray(yml)) {
			return { ok: true, present: false };
		}
		return { ok: true, present: true, yml: yml };
	}

	// Writes a repository file through safepath (contained, no symlink, O_NOFOLLOW).
	// Returns true on success; the caller refuses the build on false.
	writeRepoFile(root, relPath, contents) {
		const written = safepath.writeFileInside(root, relPath, contents);
		if (!written.ok) {
			console.log("[builder] refusing to write " + relPath + " in " + root + ": " + written.reason);
		}
		return written.ok;
	}

	// Single exit for a build refused before it starts (D-10). The owner sees the
	// reason (notifier + build-log state + callback), never a hang, and any
	// secrets already written into the checkout are removed.
	refuseBuild(build_id, owner, udid, notifiers, cleanupPath, callback, reason) {
		console.log("☣️ [error] [builder] build refused (" + reason + ") at " + cleanupPath);
		this.notify(udid, build_id, notifiers, reason, false);
		blog.state(build_id, owner, udid, "error");
		this.cleanupSecrets(cleanupPath);
		callback(false, reason);
	}

	createBuildPath(BUILD_PATH) {
		let mkresult = mkdirp.sync(BUILD_PATH);
		if (!mkresult) {
			console.log("[ERROR] mkdirp.sync ended with with:", mkresult);
			return;
		}
		// Synchronous: BUILD_PATH is new and empty here, and an async walk
		// would overlap the clone that fills it next (git.js cloneRepository
		// empties and repopulates this directory). Still best effort, as before.
		try {
			chmodr.sync(BUILD_PATH, 0o766);
			console.log("[builder] BUILD_PATH permission change successful.");
		} catch (cherr) {
			console.log('Failed to execute chmodr', cherr);
		}
	}

	run_build(br, notifiers, callback, transmit_key) {

		// Phase 43, D-09 / F-5: every frame of this build goes to the request's
		// owner, whatever owner the caller's notifiers carry.
		notifiers = this.consoleNotifiers(notifiers, br.owner);

		let start_timestamp = new Date().getTime();

		console.log("[builder] Build preparation started at", start_timestamp);

		let build_id = br.build_id;
		let owner = br.owner;
		let git = br.git;
		let branch = br.branch;
		let udid = br.udid;
		let source_id = br.source_id;

		if ((typeof (br.worker) === "undefined") || (typeof (br.worker.socket) === "undefined")) {
			recordStatsEvent(br.owner, EventTaxonomy.NAMES.BUILD_FAILED, br.build_id);
			if (process.env.ENVIRONMENT !== "test") {
				return callback(false, "workers_not_ready");
			}
		}

		// Review iteration 4, IN-15: buildGuards has already called back
		// false, and both release sites (router, runNext) take a false
		// callback to mean the job is never dispatched. Going on answered the
		// HTTP request a second time and prepared a checkout with secrets.
		if (!this.buildGuards(callback, owner, git, branch)) {
			recordStatsEvent(owner, EventTaxonomy.NAMES.BUILD_FAILED, build_id);
			return;
		}

		blog.log(build_id, owner, udid, "started"); // may take time to save, initial record to be edited using blog.state

		// D-12: build_id becomes the last BUILD_PATH segment; UUID-shaped only.
		// Checked first so a non-string build_id cannot throw on .length.
		if (Sanitka.udid(build_id) === null) return callback(false, "invalid_build_id");
		if ((build_id.length > 64)) return callback(false, "invalid_build_id");

		// Fetch device info to validate owner and udid
		console.log("[builder] Fetching device " + udid + " for owner " + owner);

		const buildWithDevice = (device) => {

			// D-12: device.owner/device.udid come from the device record and build a
			// filesystem path. Refuse (never strip) a malformed value before any mkdirp.
			const BUILD_PATH = this.buildPathFor(device.owner, device.udid, build_id);
			if (BUILD_PATH === null) {
				console.log("☣️ [error] [builder] refusing build: invalid device owner/udid for BUILD_PATH");
				blog.state(build_id, owner, udid, "error");
				this.notify(udid, build_id, notifiers, "invalid_device", false);
				return callback(false, "invalid_device");
			}

			// D-12: the build request's owner/udid name the paths the builder and
			// runRemoteShell use (--owner/--udid, the job path). They must be the
			// device's own identity, checked here before any mkdirp or secret
			// write -- not after the decrypted Wi-Fi credentials are on disk.
			if (this.buildPathFor(owner, udid, build_id) !== BUILD_PATH) {
				console.log("☣️ [error] [builder] refusing build: build request owner/udid do not match the device");
				blog.state(build_id, owner, udid, "error");
				this.notify(udid, build_id, notifiers, "invalid_device", false);
				return callback(false, "invalid_device");
			}

			// Embed Authentication
			this.getDeviceAPIKey(owner, device, async (success, api_key) => {

				if (!success || (typeof (api_key) !== "string")) {
					console.log("Build requires API Key.");
					blog.state(build_id, owner, udid, "error");
					return callback(false, "build_requires_api_key");
				}

				this.createBuildPath(BUILD_PATH);

				this.notify(udid, build_id, notifiers, "Pulling repository", true);

				// Error may be emutted if document does not exist here.
				// blog.state(build_id, owner, udid, "started"); // initial state from "created", seems to work...

				console.log("[builder] Build path created:", BUILD_PATH);

				//
				// Fetch GIT repository
				//

				if (!Util.isDefined(branch)) branch = "origin/main";
				let sanitized_branch = sanitka.branch(branch);
				if (branch === null) sanitized_branch = "main";
				let sanitized_url = sanitka.url(git);
				if ((sanitized_branch === null) || (sanitized_url === null)) {
					console.log("[builder] Invalid git URL or branch after sanitization.");
					blog.state(build_id, owner, udid, "error");
					return callback(false, "invalid_git_or_branch");
				}

				// Attempts to fetch GIT repo, if not marked as private
				if (!br.is_private) await this.prefetchPublic(BUILD_PATH, sanitized_url, sanitized_branch);

				// Attempts to fetch git repo as private using SSH keys, otherwise fails
				const fetchOutcome = { keyUnavailable: null };
				if (!(await this.prefetchPrivate(br, BUILD_PATH, sanitized_url, sanitized_branch, fetchOutcome))) {
					// D-04: one fixed sentence when no Transit key could be decrypted;
					// the status stays the existing error state.
					if (fetchOutcome.keyUnavailable) {
						blog.log(build_id, owner, udid, "deploy key unavailable: " + Transit.unavailableSentence(fetchOutcome.keyUnavailable));
					}
					blog.state(build_id, owner, udid, "error");
					return callback(false, "git_fetch_failed");
				}

				//
				// Cound files
				//

				let files = fs.readdirSync(BUILD_PATH);
				// Dirent.isDirectory() is false for a symlink, so a linked "project
				// directory" is never picked as XBUILD_PATH (D-11).
				let directories = this.getDirectories(BUILD_PATH);

				if ((files.length == 0) && (directories.length == 0)) {
					blog.state(build_id, owner, udid, "error");
					return callback(false, "git_fetch_failed_private");
				}

				// Adjust XBUILD_PATH (build path incl. inferred project folder, should be one.)
				let XBUILD_PATH = BUILD_PATH;

				if (directories.length > 1) {
					XBUILD_PATH = BUILD_PATH + "/" + directories[1]; // 1 is always git
					console.log("[builder] ERROR, TOO MANY DIRECTORIES!");
				}

				if (directories.length === 1) XBUILD_PATH = BUILD_PATH + "/" + directories[0];

				// D-11: the checkout directory must be a real directory inside BUILD_PATH.
				if ((XBUILD_PATH !== BUILD_PATH) && !safepath.resolveInside(BUILD_PATH, path.basename(XBUILD_PATH)).ok) {
					return this.refuseBuild(build_id, owner, udid, notifiers, BUILD_PATH, callback, "unsafe_repository_file");
				}

				console.log("[builder] XBUILD_PATH: " + XBUILD_PATH);

				// D-13: symlinks arrive as plain files (core.symlinks=false). Tell the
				// owner which ones, so a build that relied on links is explainable.
				// A warning, not a failure: the build continues.
				const symlink_warning = this.symlinkWarning(this.git.symlinkEntries(XBUILD_PATH));
				if (symlink_warning !== null) {
					console.log("[builder] " + symlink_warning);
					blog.log(build_id, owner, udid, symlink_warning);
				}

				// static, async inside
				Platform.getPlatform(XBUILD_PATH, (get_success, platform) => {

					// D-11: a symlinked or escaping thinx.yml found by getPlatform.
					if (platform === Platform.UNSAFE_REPOSITORY_FILE) {
						return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "unsafe_repository_file");
					}

					if (!get_success) {
						console.log("[builder] failed on unknown platform" + platform);
						this.notify(udid, build_id, notifiers, "error_platform_unknown", false);
						blog.state(build_id, owner, udid, "error");
						callback(false, "unknown platform: " + platform);
						return;
					}

					// feature/fix ->
					//
					// Verify firmware vs. device MCU compatibility (based on thinx.yml compiler definitions)
					//

					// Review iteration 4, WR-01: a device without a platform
					// used to throw here, and the build never called back.
					if ((typeof (device.platform) !== "string") || (device.platform.length === 0)) {
						return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "device_platform_unknown");
					}

					platform = device.platform;

					let platform_array = platform.split(":");
					let device_platform = platform_array[0]; // should work even without delimiter
					let device_mcu = platform_array[1];

					// D-10: contained, no-follow read BEFORE anything else touches thinx.yml.
					// A symlinked or escaping thinx.yml fails the build here, before the
					// read and before the credential write-back below.
					const yml_result = this.loadRepoYaml(XBUILD_PATH);
					if (!yml_result.ok) {
						return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "unsafe_repository_file");
					}
					const isYAML = yml_result.present;

					let y_platform = device_platform;

					if (isYAML) {

						const yml = yml_result.yml;

						if (typeof (yml) !== "undefined") {
							// This takes first key. It could be possible to have more keys (array allows same names)
							// and find the one with closest platform.
							y_platform = Object.keys(yml)[0];
							console.log("[builder] YAML-based platform: " + y_platform);
							const y_section = yml[y_platform];
							const y_mcu = ((typeof (y_section) === "object") && (y_section !== null)) ? y_section.arch : undefined;
							if ((typeof (y_mcu) !== "undefined") && (typeof (device_mcu) !== "undefined")) {
								if (y_mcu.indexOf(device_mcu) == -1) {
									const message = "[builder] MCU defined by thinx.yml (" + y_mcu + ") not compatible with this device MCU: " + device_mcu;
									console.log(message);
									this.notify(udid, build_id, notifiers, message, false);
									blog.state(build_id, owner, udid, "error");
									callback(false, message);
									return;
								} else {
									console.log("[builder] MCU is compatible.");
								}
							}

							// Decrypt cpass and cssid using transmit_key and overwrite in YML file
							// FROM NOW ON, ALL OPERATIONS MUST CLEAR REPO ON EXIT!
							// LIKE: this.cleanupSecrets(BUILD_PATH);
							if (typeof (transmit_key) !== "undefined" && transmit_key !== null) {
								// if there is no devsec defined, uses shared ckey...
								if ((typeof (yml.devsec) == "undefined") || (yml.devsec == null)) {
									console.log("DevSec not defined, using transmit_key as CKEY! in", { yml });
									yml.devsec = {
										ckey: transmit_key
									};
								}
								if (typeof (device.environment) !== "undefined") {
									if (typeof (device.environment.cssid) !== "undefined") {
										let d_cssid = this.decrypt(transmit_key, device.environment.cssid);
										try {
											yml.devsec.ssid = d_cssid;
										} catch (e) {
											console.log(e, "fixing...");
											yml.devsec = {};
										} finally {
											yml.devsec.ssid = d_cssid;
										}
									}
									if (typeof (device.environment.cpass) !== "undefined") {
										let d_cpass = this.decrypt(transmit_key, device.environment.cpass);
										yml.devsec.pass = d_cpass;
									}
								}
								let insecure = YAML.stringify(yml); // A bit insecure but reasonably cheap... SSID/PASS may leak in build, which WILL be fixed later (build deletion, specific secret cleanup)
								// D-10: the decrypted SSID/password go only into the contained,
								// non-symlink XBUILD_PATH/thinx.yml. A refusal aborts the build.
								if (!this.writeRepoFile(XBUILD_PATH, "thinx.yml", insecure)) {
									return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "unsafe_repository_file");
								}
							} else {
								console.log("[warning] no transmit_key; environment variables in build will not be secured until build!");
							}
						}
					} else {
						console.log("[builder] BuildCommand-Detected platform (no YAML at " + XBUILD_PATH + "/thinx.yml): " + platform);
					} // isYAML

					// <- platform_descriptor needs header (maybe only, that's OK)

					/* Export device specific env-vars to environment.json, should decrypt later as well */
					let device_specific_environment = device.environment;
					if (typeof (device_specific_environment) !== "undefined") {
						let envString = JSON.stringify(device_specific_environment);
						console.log("Saving device-specific envs to", XBUILD_PATH + "/environment.json");
						// environment.json carries device env values: contained and never
						// through a repository symlink (D-11).
						if (!this.writeRepoFile(XBUILD_PATH, "environment.json", envString)) {
							return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "unsafe_repository_file");
						}
					}

					// SEC: y_platform originates in the build repository's own thinx.yml
					// (Object.keys(yml)[0] above), so it is attacker-controlled. Accept it
					// only when it is an exact match of a directory under platforms/.
					const platforms_root = path.resolve(__dirname, "..", "..", "platforms");
					let platform_directory = JSON2H.validatedPlatformDirectory(platforms_root, y_platform);
					let d_filename = (platform_directory === null) ? null : path.join(platform_directory, "descriptor.json");

					if ((d_filename === null) || !fs.existsSync(d_filename)) {
						let d_reported = (d_filename === null) ? (platforms_root + "/<invalid platform>/descriptor.json") : d_filename;
						console.log("[builder] no descriptor found in file " + d_reported);
						blog.state(build_id, owner, udid, "error");
						this.cleanupSecrets(XBUILD_PATH);
						callback(false, "builder not found for platform in: " + d_reported);
						return;
					}

					// JSON.parse instead of require(variable): the descriptor is data, not code.
					// A malformed descriptor must not throw out of run_build (nothing catches it),
					// it takes the same path as a missing one.
					let platform_descriptor;
					try {
						platform_descriptor = JSON.parse(fs.readFileSync(d_filename, "utf8"));
					} catch (descriptor_error) {
						console.log("[builder] unreadable descriptor in file " + d_filename, descriptor_error.message);
						blog.state(build_id, owner, udid, "error");
						this.cleanupSecrets(XBUILD_PATH);
						callback(false, "builder not found for platform in: " + d_filename);
						return;
					}
					let commit_id = this.runGitCommand(XBUILD_PATH, ["rev-list", "--all", "--max-count=1"]);
					let git_revision = this.runGitCommand(XBUILD_PATH, ["rev-list", "--all", "--count"]);
					let git_tag = this.getTag(XBUILD_PATH);

					let REPO_VERSION = (git_tag + "." + git_revision).replace(/\n/g, "");
					let HEADER_FILE_NAME = platform_descriptor.header;

					console.log("[builder] REPO_VERSION (TAG+REV) [unused var]: '" + REPO_VERSION.replace(/\n/g, "") + "'");



					//
					// Fetch API Envs and create header file
					//

					this.listEnvs(owner, (env_list_success, api_envs, env_values) => {

						if (!env_list_success) {
							console.log("[builder] [APIEnv] Listing failed:" + owner);
							// must not be blocking
						}

						// Owner values are sealed; a build never runs on a partial or missing map.
						if (env_values === null) {
							return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "key_service_unavailable");
						}

						// values go into the header only; the worker still gets names (api_envs)
						let thinx_json = this.generate_thinx_json(env_values, device, api_key, commit_id, git_tag, XBUILD_PATH);

						console.log("[builder] Writing template to thinx_build.json...");

						// Contained write; a refusal now calls back (this path used to
						// return without a callback and left the build request hanging).
						if (!this.writeRepoFile(XBUILD_PATH, "thinx_build.json", JSON.stringify(thinx_json))) {
							return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "unsafe_repository_file");
						}

						let header_file = null;
						try {
							console.log("Finding", HEADER_FILE_NAME, "in", XBUILD_PATH);
							let h_file = findFilesSync(XBUILD_PATH, HEADER_FILE_NAME, true);
							if ((typeof (h_file) !== "undefined") && h_file !== null) {
								header_file = h_file[0];
							}
							console.log("[builder] found header_file: " + header_file);
						} catch (e) {
							console.log("Exception while getting header, use FINDER!: " + e);
							blog.state(build_id, owner, udid, "error");
						}

						if ((header_file === null) || (typeof (header_file) === "undefined")) {
							header_file = path.join(XBUILD_PATH, String(HEADER_FILE_NAME));
							console.log("header_file empty, assigning path:", header_file);
						}

						console.log("[builder] Final header_file:", header_file);

						if ((platform != "mongoose") || (platform != "python") || (platform != "nodejs")) {
							console.log("[builder] Generating C-headers from into", header_file);
							// Same content JSON2H.convert produced, written synchronously,
							// contained and never through a symlink (D-11).
							const header_rel = path.relative(XBUILD_PATH, header_file);
							const header_check = safepath.resolveInside(XBUILD_PATH, header_rel);
							if (header_check.reason === "missing") {
								console.log("[user-err] Should be reported: No header_file to write at", header_file, "for platform", platform);
							} else if (!header_check.ok) {
								return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "unsafe_repository_file");
							} else if (!this.writeRepoFile(XBUILD_PATH, header_rel, JSON2H.process(thinx_json, {}))) {
								return this.refuseBuild(build_id, owner, udid, notifiers, XBUILD_PATH, callback, "unsafe_repository_file");
							}
						}

						callback(true, {
							response: "build_started",
							build_id: build_id
						}); // last callback before executing

						//
						// start the build in background (device, br, udid, build_id, owner, ROOT, fcid, git, sanitized_branch, XBUILD_PATH, api_envs...)
						//

						let fcid = "000000";
						if (typeof (device.fcid) !== "undefined") {
							fcid = device.fcid;
						}

						let dry_run = (br.dryrun === true) ? " --dry-run" : "";

						if (udid === null) {
							console.log("[builder] Cannot build without udid!");
							this.releaseWorker(br.worker, build_id); // selected, but no job is sent
							this.notify(udid, build_id, notifiers, "error_starting_build", false);
							blog.state(build_id, owner, udid, "error");
							this.cleanupSecrets(XBUILD_PATH);
							return;
						}

						// Review iteration 4, WR-01: a device without a MAC used to
						// throw here, after build_started, leaving the worker
						// reserved and the decrypted secrets on disk. The client
						// already has build_started, so this is the D-10 refusal.
						const devsec_mac = this.formatMacForDevSec(device.mac);
						if (devsec_mac === null) {
							console.log("☣️ [error] [builder] refusing build " + build_id + ": the device has no MAC");
							this.releaseWorker(br.worker, build_id); // selected, but no job is sent
							this.notify(udid, build_id, notifiers, "device_mac_missing", false);
							this.failRemoteBuild(owner, build_id, udid, XBUILD_PATH);
							return;
						}

						const buildArgs = [
							"--owner=" + owner,
							"--udid=" + udid,
							"--fcid=" + fcid,
							"--mac=" + devsec_mac,
							"--git=" + git,
							"--branch=" + sanitized_branch,
							"--id=" + build_id,
							"--workdir=" + XBUILD_PATH
						];
						if (dry_run.length > 0) {
							buildArgs.push(dry_run.trim());
						}

						if (!env_list_success) {
							console.log("[builder] Custom ENV Vars not loaded.");
						} else {
							let stringVars = JSON.stringify(api_envs);
							// A count only: the payload is the owner's custom env and must
							// stay out of the log (T-23-13).
							const envCount = ((typeof (api_envs) === "object") && (api_envs !== null)) ? Object.keys(api_envs).length : 0;
							console.log("[builder] Build with Custom ENV Vars: " + envCount + " item(s)");
							buildArgs.push("--env=" + stringVars);
						}
						console.log("[builder] Building with arguments: " + this.redactBuildArgs(buildArgs).join(" "));
						this.notify(udid, build_id, notifiers, "Building...", true);

						let end_timestamp = new Date().getTime() - start_timestamp;
						let seconds = Math.ceil(end_timestamp / 1000);
						console.log("Build Preparation stage took: ", seconds, "seconds");

						if (br.worker === false) {
							console.log("[builder] Executing LOCAL build...");
							this.runShell(
								XBUILD_PATH,
								path.join(ROOT, "builder"),
								buildArgs,
								owner,
								build_id,
								udid,
								notifiers
							);
						} else {
							console.log("[builder] Requesting REMOTE build...");
							// D-10 refusal contract: the client already has build_started
							// and runRemoteShell has notified, so a refusal -- before the
							// emit, or by the worker afterwards -- records the failure and
							// removes the decrypted secrets written above.
							this.dispatchRemoteBuild(br.worker, buildArgs, owner, build_id, udid, notifiers, source_id, XBUILD_PATH);
						}
					}); // apienv.list
				}); // Platform.getPlatform(XBUILD_PATH)
			}); // this.getDeviceAPIKey
		}; // buildWithDevice

		this.devicelib.get(udid, (err, device) => {

			if (err) return callback(false, "no_such_udid");

			// device.environment is sealed at rest. Opened once here, in memory, for every
			// use below (WiFi header values, devsec cssid/cpass, environment.json). A value
			// that cannot be opened refuses the build: firmware built without the owner's
			// WiFi credentials would leave the device offline.
			if ((device === null) || (typeof (device) !== "object") || (typeof (device.environment) === "undefined")) {
				return buildWithDevice(device);
			}
			this.seal.openMap(device.environment).then((opened) => {
				device.environment = opened;
				buildWithDevice(device);
			}, () => {
				console.log("☣️ [error] [builder] refusing build: device environment could not be opened (key service)");
				blog.state(build_id, owner, udid, "error");
				this.notify(udid, build_id, notifiers, "key_service_unavailable", false);
				callback(false, "key_service_unavailable");
			});
		}); // devicelib.get
	}

	// public

	cleanupSecrets(cpath) {

		// critical files must be deleted after each build to prevent data leak;
		// must happen even on errors

		// unlinkInside never follows a symlink (it removes the link itself),
		// stays inside cpath and never throws, so cleanup cannot delete a file
		// outside the build and never aborts half-way (D-11 exception).
		let env_files = findFilesSync(cpath, "environment.json", false);
		env_files.forEach(env_file => {
			console.log("Cleaning up secrets:", env_file);
			safepath.unlinkInside(cpath, env_file);
		});

		let h_files = findFilesSync(cpath, "environment.h", false);
		h_files.forEach(h_file => {
			console.log("Cleaning up headers:", h_file);
			safepath.unlinkInside(cpath, h_file);
		});

		let yml_files = findFilesSync(cpath, "thinx.yml", false);
		yml_files.forEach(yml_file => {
			console.log("Cleaning up build-configurations:", yml_file);
			safepath.unlinkInside(cpath, yml_file);
		});
	}

	build(owner, build, notifiers, callback, worker) {

		let build_id = uuidV1();
		let udid;

		if (typeof (callback) === "undefined") {
			callback = () => {
				// nop
				console.log("This is replacement for undefined callback, that does nothing.");
			};
		}

		let dryrun = false;
		if (typeof (build.dryrun) !== "undefined") {
			dryrun = build.dryrun;
		}

		if (typeof (build.udid) !== "undefined") {
			if (build.udid === null) {
				callback(false, {
					success: false,
					response: "missing_device_udid",
					build_id: build_id
				});
				return;
			}
			udid = sanitka.udid(build.udid);
		} else {
			console.log("NOT Assigning empty build.udid! " + build.udid);
		}

		if (typeof (build.source_id) === "undefined") {
			callback(false, {
				success: false,
				response: "missing_source_id",
				build_id: build_id
			});
			return;
		}

		if (typeof (owner) === "undefined") {
			callback(false, {
				success: false,
				response: "missing_owner",
				build_id: build_id
			});
			return;
		}

		this.devicelib.view("devices", "devices_by_owner", {
			"key": owner.replace("\"", ""),
			"include_docs": true
		}, (err, body) => {

			// Review iteration 4, WR-01: every view error calls back. Only
			// "missing" used to; any other error (a timeout, a CouchDB restart)
			// left the request hanging and the selected worker reserved, and
			// "No DB shards" scheduled a call to a list() Builder never had.
			if (err) {
				console.log("[builder] /api/build: Error: " + err.toString());
				callback(false, {
					success: false,
					response: (err.toString() == "Error: missing") ? "no_devices" : "device_list_failed",
					build_id: build_id
				});
				return;
			}

			let rows = body.rows; // devices returned
			let device;

			for (let row in rows) {

				let hasDocProperty = Object.prototype.hasOwnProperty.call(rows[row], "doc");
				if (!hasDocProperty) continue;
				device = rows[row].doc;

				let hasUDIDProperty = Object.prototype.hasOwnProperty.call(device, "udid");
				if (!hasUDIDProperty) continue;
				let db_udid = device.udid;

				let device_owner = "";
				if (typeof (device.owner) !== "undefined") {
					device_owner = device.owner;
				} else {
					device_owner = owner;
				}

				if (device_owner.indexOf(owner) !== -1) {
					if (udid.indexOf(db_udid) != -1) {
						udid = device.udid; // target device ID
						break;
					}
				}
			}

			if ((typeof (device) === "undefined") || udid === null) {
				console.log(`☣️ [error] No device is currently using source ${logSafe(build.source_id)}.`);
				callback(false, {
					success: false,
					response: "device_not_found",
					build_id: build_id
				});
				return;
			}

			// 1. Converts build.git to git url by seeking in users' repos
			// 2. uses owner's transmit_key to decrypt customer's cssid and cpass
			this.userlib.get(owner, (user_get_err, doc) => {

				if (user_get_err) {
					console.log(`☣️ [error] [builder] ${user_get_err}.`);
					callback(false, {
						success: false,
						response: "device_fetch_error",
						build_id: build_id
					});
					return;
				}

				if ((typeof (doc) === "undefined") || doc === null) {
					callback(false, {
						success: false,
						response: "no_such_owner",
						build_id: build_id
					});
					return;
				}

				// 2. Transmit key should be used when encrypting device environment values...

				let transmit_key = null;

				// Allow using global custom transmit_key for on-premise installs
				if (typeof (app_config.transmit_key) !== "undefined") {
					console.log("Loading global transmit key...");
					transmit_key = app_config.transmit_key;
				}

				// Prefer custom transmit_key
				if (typeof (owner.transmit_key) !== "undefined") {
					console.log("Using owner transmit key.");
					transmit_key = owner.transmit_key;
				}

				// 1.

				let git = null;
				let branch = "origin/master";
				let source = {};

				// Finds first source with given source_id. An owner without
				// repos has no such source (this threw, review iteration 4 WR-01);
				// git stays null and the build is refused as invalid_params.
				const repos = ((typeof (doc.repos) === "object") && (doc.repos !== null)) ? doc.repos : {};
				let all_sources = Object.keys(repos);
				for (let index in all_sources) {
					let sid = all_sources[index];
					if (typeof (sid) === "undefined") {
						console.log("[builder] source_id at index " + index + "is undefined, skipping...");
						continue;
					}
					if (sid.indexOf(build.source_id) !== -1) {
						source = repos[all_sources[index]];
						git = source.url;
						branch = source.branch;
						break;
					}
				}

				if (!this.containsNullOrUndefined([udid, build, owner, git])) {
					callback(false, {
						success: false,
						response: "invalid_params",
						build_id: build_id
					});
					return;
				}

				// Saves latest build_id to device and if success, runs the build...
				this.devicelib.atomic("devices", "modify", device.udid, { build_id: build_id }, (mod_error) => {
					if (mod_error) {
						console.log(`☣️ [error] [builder] Atomic update failed: ${mod_error}.`);
						return callback(false, {
							success: false,
							response: "DEVICE MOD FAILED",
							build_id: build_id
						});
					} else {

						let buildRequest = {
							build_id: build_id,
							source_id: build.source_id,
							owner: owner,
							git: git,
							branch: branch,
							udid: udid,
							dryrun: dryrun,
							worker: worker,
							is_private: source.is_private
						};

						this.run_build(buildRequest, notifiers, callback, transmit_key);
					}
				});
			});
		});
	}

	supportedLanguages() {
		let languages_path = __dirname + "/../../languages";
		return fs.readdirSync(languages_path).filter(
			file => fs.lstatSync(path.join(languages_path, file)).isDirectory()
		);
	}

	// duplicate functionality to plugins... should be merged
	supportedExtensions() {
		let languages_path = __dirname + "/../../languages";
		let languages = this.supportedLanguages();
		let extensions = [];
		for (let lindex in languages) {
			let dpath = path.join(languages_path, languages[lindex], "descriptor.json");
			// JSON.parse instead of require(variable): descriptors are data, not code.
			let descriptor;
			try {
				descriptor = JSON.parse(fs.readFileSync(dpath, "utf8"));
			} catch (_e) {
				descriptor = undefined;
			}
			if (typeof (descriptor) !== "undefined") {
				let xts = descriptor.extensions;
				for (let eindex in xts) {
					extensions.push(xts[eindex]);
				}
			} else {
				console.log("No Language descriptor found at " + dpath);
			}
		}
		return extensions;
	}
};
