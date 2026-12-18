// v1.18 Phase 42 (CI-04, CI-05): offline checks of the parent CircleCI gates in .circleci/config.yml
// and of the rules in scripts/check-ci-gates.js. Phase 48: CI-06 restored the legacy console builds
// (build_legacy_console defaults to true and stays as a kill switch, D-08) and CI-07 gates both Vue
// image jobs on the test-vue-console suite (D-01). The live compiler run is
// `node scripts/check-ci-gates.js compile`; this spec needs no network.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const YAML = require("yaml");

const gates = require(path.join(__dirname, "../../scripts/check-ci-gates.js"));
const { selectJobs, evaluateJobs, evaluateCompiled, PARAM, LEGACY_WORKFLOW, LEGACY_JOBS } = gates;

const CONFIG_FILE = path.join(__dirname, "../../.circleci/config.yml");
const config = YAML.parse(fs.readFileSync(CONFIG_FILE, "utf8"));

const BRANCHES = ["thinx-staging", "main", "thinx-console", "base"];
const VALUES = [false, true];
const GATE_WHEN = "<< pipeline.parameters." + PARAM + " >>";

function names(branch, value) {
    return selectJobs(config, branch, { [PARAM]: value }).map((job) => job.name);
}

function workflowEntries() {
    return Object.entries(config.workflows || {}).filter(([, w]) => w && typeof w === "object" && !Array.isArray(w));
}

function jobsOf(workflow) {
    return (workflow.jobs || []).map((entry) => {
        if (typeof entry === "string") return { jobKey: entry, name: entry, cfg: {} };
        const jobKey = Object.keys(entry)[0];
        const cfg = entry[jobKey] || {};
        return { jobKey, name: cfg.name || jobKey, cfg };
    });
}

// What CircleCI's compiler returns: gated-off workflows dropped, `when` resolved, job entries
// keyed by their final name.
function simulateCompile(value) {
    const workflows = { version: 2 };
    for (const [name, workflow] of workflowEntries()) {
        if (workflow.when !== undefined && !(workflow.when === GATE_WHEN && value === true)) continue;
        workflows[name] = {
            jobs: jobsOf(workflow).map((job) => {
                const cfg = Object.assign({}, job.cfg);
                delete cfg.name;
                return { [job.name]: cfg };
            })
        };
    }
    return { valid: true, errors: null, "output-yaml": YAML.stringify({ version: 2, workflows }) };
}

test("build_legacy_console is a boolean pipeline parameter whose default is true (CI-06, D-08)", () => {
    const param = config.parameters && config.parameters[PARAM];
    assert.ok(param, "parameters." + PARAM + " is declared");
    assert.equal(param.type, "boolean");
    // D-08: Phase 48 restored the legacy builds by flipping the default, not by deleting the
    // parameter; it stays as the kill switch, and a normal push runs the legacy jobs.
    assert.equal(param.default, true);
});

test("a default pipeline runs the legacy jobs; an explicit false is the kill switch (CI-06, D-08)", () => {
    const staging = selectJobs(config, "thinx-staging", {}).map((job) => job.name);
    for (const job of ["console-classic-registry", "test", "test-vue-console", "api-registry", "vue-console-registry"]) {
        assert.ok(staging.includes(job), job + " runs on a default thinx-staging pipeline");
    }
    const main = selectJobs(config, "main", {}).map((job) => job.name);
    for (const job of ["console-classic-hub", "snyk-monitor-console-classic"]) {
        assert.ok(main.includes(job), job + " runs on a default main pipeline");
    }
    for (const branch of BRANCHES) {
        const ran = selectJobs(config, branch, { [PARAM]: false }).map((job) => job.name);
        for (const job of LEGACY_JOBS) assert.ok(!ran.includes(job), job + " runs on " + branch + " with the kill switch off");
    }
    assert.deepEqual(evaluateJobs(staging, { branch: "thinx-staging", legacy: true }), []);
    assert.deepEqual(evaluateJobs(main, { branch: "main", legacy: true }), []);
});

test("exactly one workflow, legacy-console, is gated on build_legacy_console and holds exactly the legacy jobs", () => {
    const gated = workflowEntries().filter(([, w]) => typeof w.when === "string" && w.when.includes("pipeline.parameters." + PARAM));
    assert.deepEqual(gated.map(([name]) => name), [LEGACY_WORKFLOW]);
    assert.equal(gated[0][1].when, GATE_WHEN);
    assert.deepEqual(jobsOf(gated[0][1]).map((job) => job.name).sort(), LEGACY_JOBS.slice().sort());
});

test("no workflow other than legacy-console builds or monitors the legacy console image", () => {
    for (const [name, workflow] of workflowEntries()) {
        if (name === LEGACY_WORKFLOW) continue;
        for (const job of jobsOf(workflow)) {
            assert.notEqual(job.jobKey, "build-console-classic", name + " contains build-console-classic");
            assert.ok(!job.name.startsWith("console-classic-"), name + " contains " + job.name);
            assert.notEqual(job.name, "snyk-monitor-console-classic", name + " contains snyk-monitor-console-classic");
        }
    }
});

test("thinx-staging with the gate closed runs test, api-registry, vue-console-registry and no legacy job", () => {
    const ran = names("thinx-staging", false);
    for (const job of ["test", "test-vue-console", "api-registry", "vue-console-registry"]) assert.ok(ran.includes(job), job + " runs");
    assert.deepEqual(ran.filter((job) => job.startsWith("console-classic-")), []);
});

test("thinx-staging with the gate open also runs console-classic-registry", () => {
    const ran = names("thinx-staging", true);
    assert.ok(ran.includes("console-classic-registry"));
    for (const job of ["test", "test-vue-console", "api-registry", "vue-console-registry"]) assert.ok(ran.includes(job), job + " runs");
});

test("main runs no legacy job with the gate closed, console-classic-hub with it open", () => {
    const closed = names("main", false);
    assert.ok(!closed.includes("console-classic-hub"));
    assert.ok(!closed.includes("snyk-monitor-console-classic"));
    assert.ok(names("main", true).includes("console-classic-hub"));
});

test("with the gate closed no branch runs any legacy job; with it open snyk-monitor-console-classic runs somewhere", () => {
    for (const branch of BRANCHES) {
        const ran = names(branch, false);
        for (const job of LEGACY_JOBS) assert.ok(!ran.includes(job), job + " runs on " + branch + " with the gate closed");
    }
    assert.ok(BRANCHES.some((branch) => names(branch, true).includes("snyk-monitor-console-classic")));
});

test("every requires entry names a job selected in the same workflow on every branch where its dependant runs", () => {
    for (const branch of BRANCHES) {
        for (const value of VALUES) {
            const selected = selectJobs(config, branch, { [PARAM]: value });
            for (const job of selected) {
                for (const needed of job.cfg.requires || []) {
                    const found = selected.some((other) => other.workflow === job.workflow && other.name === needed);
                    assert.ok(found, branch + "/" + value + ": " + job.workflow + "/" + job.name + " requires " + needed + ", which is not selected there");
                }
            }
        }
    }
});

test("evaluateJobs flags a legacy build on thinx-staging with the gate closed", () => {
    const problems = evaluateJobs(["test", "test-vue-console", "api-registry", "vue-console-registry", "console-classic-registry"], { branch: "thinx-staging", legacy: false });
    assert.ok(problems.some((p) => p.includes("console-classic-registry") && p.includes("CI-05")), problems.join("\n"));
});

test("evaluateJobs requires the production deploy jobs on thinx-staging", () => {
    const problems = evaluateJobs(["test", "test-vue-console", "vue-console-registry"], { branch: "thinx-staging", legacy: false });
    assert.ok(problems.some((p) => p.includes("api-registry")), problems.join("\n"));
});

test("selectJobs: regex and ignore filters, explicit names, and unsupported when shapes", () => {
    const synthetic = {
        parameters: { flag: { type: "boolean", default: false } },
        workflows: {
            version: 2,
            a: {
                jobs: [
                    "plain",
                    { build: { name: "regex-job", filters: { branches: { only: ["/thinx-.*/"] } } } },
                    { build: { name: "ignored", filters: { branches: { ignore: "thinx-staging" } } } }
                ]
            },
            b: { when: "<< pipeline.parameters.flag >>", jobs: ["gated"] }
        }
    };
    assert.deepEqual(selectJobs(synthetic, "thinx-staging", {}).map((j) => j.name), ["plain", "regex-job"]);
    assert.deepEqual(selectJobs(synthetic, "main", {}).map((j) => j.name), ["plain", "ignored"]);
    assert.deepEqual(selectJobs(synthetic, "main", { flag: true }).map((j) => j.name), ["plain", "ignored", "gated"]);
    synthetic.workflows.b.when = { equal: ["x", "y"] };
    assert.throws(() => selectJobs(synthetic, "main", {}), /unsupported when/);
});

test("compile evaluation: legacy-console appears only in the compile with the parameter true", () => {
    const off = evaluateCompiled(false, simulateCompile(false));
    assert.deepEqual(off.problems, []);
    const on = evaluateCompiled(true, simulateCompile(true));
    assert.deepEqual(on.problems, []);
    // An invalid compile or a gate that leaks into the false compile is a problem.
    assert.ok(evaluateCompiled(false, { valid: false, errors: [{ message: "boom" }] }).problems.some((p) => p.includes("boom")));
    assert.ok(evaluateCompiled(false, simulateCompile(true)).problems.some((p) => p.includes("compiled workflows")));
});

// ---------------------------------------------------------------------------
// CI-04: Snyk monitors on main only, console monitors on the Docker Hub images
// ---------------------------------------------------------------------------

function findJob(name) {
    const found = [];
    for (const [workflowName, workflow] of workflowEntries()) {
        for (const job of jobsOf(workflow)) if (job.name === name) found.push(Object.assign({ workflow: workflowName }, job));
    }
    assert.equal(found.length, 1, name + " is defined exactly once");
    return found[0];
}

test("every snyk-* job except snyk-monitor-base filters main only; snyk-monitor-base stays on base", () => {
    let count = 0;
    for (const [, workflow] of workflowEntries()) {
        for (const job of jobsOf(workflow)) {
            if (!job.name.startsWith("snyk-")) continue;
            count++;
            const only = job.cfg.filters && job.cfg.filters.branches && job.cfg.filters.branches.only;
            if (job.name === "snyk-monitor-base") {
                assert.deepEqual(only, ["base"]);
                assert.deepEqual(job.cfg.requires, ["build-base"]);
            } else {
                assert.deepEqual(only, ["main"], job.name + " filters main only");
            }
        }
    }
    assert.equal(count, 6, "six Snyk monitors stay defined");
});

function assertHubMonitor(name, expected) {
    const job = findJob(name);
    assert.equal(job.workflow, expected.workflow, name + " workflow");
    assert.equal(job.jobKey, "snyk-container-monitor");
    assert.equal(job.cfg.image, "thinxcloud/console");
    assert.equal(job.cfg.tag, expected.tag);
    assert.ok(!Object.prototype.hasOwnProperty.call(job.cfg, "registry"), name + " pulls from docker.io (no registry key)");
    assert.deepEqual(job.cfg.requires, [expected.requires]);
    assert.deepEqual(job.cfg.filters, { branches: { only: ["main"] } });
    assert.ok(job.cfg.context.includes("dockerhub"), name + " keeps dockerhub (SNYK_TOKEN, docker.io login)");
    assert.ok(!job.cfg.context.includes("thinx-docker-repo"), name + " drops thinx-docker-repo");
    assert.equal(job.cfg.dockerfile, expected.dockerfile);
    assert.equal(job.cfg.submodules, true);
}

test("snyk-monitor-console-vue scans thinxcloud/console:vue after vue-console-hub (D-06)", () => {
    assertHubMonitor("snyk-monitor-console-vue", {
        workflow: "main",
        tag: "vue",
        requires: "vue-console-hub",
        dockerfile: "services/console/vue/Dockerfile"
    });
});

test("snyk-monitor-console-classic scans thinxcloud/console:latest after console-classic-hub, inside the gate (D-07)", () => {
    assertHubMonitor("snyk-monitor-console-classic", {
        workflow: LEGACY_WORKFLOW,
        tag: "latest",
        requires: "console-classic-hub",
        dockerfile: "services/console/src/Dockerfile"
    });
});

test("thinx-staging and thinx-console run no snyk-* job with the gate closed or open", () => {
    for (const branch of ["thinx-staging", "thinx-console"]) {
        for (const value of VALUES) {
            assert.deepEqual(names(branch, value).filter((job) => job.startsWith("snyk-")), [], branch + "/" + value);
        }
    }
});

test("main runs every monitor; the gate adds the legacy hub build and its monitor", () => {
    const closed = names("main", false);
    for (const job of ["test", "test-vue-console", "api-hub", "vue-console-hub", "snyk-code-monitor", "snyk-oss-monitor", "snyk-monitor-api", "snyk-monitor-console-vue"]) {
        assert.ok(closed.includes(job), job + " runs on main");
    }
    const open = names("main", true);
    for (const job of closed) assert.ok(open.includes(job), job + " still runs on main with the gate open");
    assert.ok(open.includes("console-classic-hub"));
    assert.ok(open.includes("snyk-monitor-console-classic"));
    assert.deepEqual(evaluateJobs(closed, { branch: "main", legacy: false }), []);
    assert.deepEqual(evaluateJobs(open, { branch: "main", legacy: true }), []);
});

test("evaluateJobs flags a Snyk job on thinx-staging", () => {
    const problems = evaluateJobs(["test", "test-vue-console", "api-registry", "vue-console-registry", "snyk-code-monitor"], { branch: "thinx-staging", legacy: false });
    assert.ok(problems.some((p) => p.includes("snyk-code-monitor") && p.includes("CI-04")), problems.join("\n"));
});

test("evaluateJobs requires the main monitors", () => {
    const problems = evaluateJobs(["test", "test-vue-console", "api-hub", "vue-console-hub", "snyk-code-monitor", "snyk-oss-monitor", "snyk-monitor-api"], { branch: "main", legacy: false });
    assert.ok(problems.some((p) => p.includes("snyk-monitor-console-vue") && p.includes("CI-04")), problems.join("\n"));
});

// ---------------------------------------------------------------------------
// CI-07 (Phase 48, D-01): the Vue image jobs wait for the green Vue suite
// ---------------------------------------------------------------------------

const VUE_GATE = "test-vue-console";

function runCommands(job) {
    return (job.steps || [])
        .filter((step) => step && typeof step === "object" && step.run)
        .map((step) => (typeof step.run === "string" ? step.run : step.run.command || ""));
}

test("test-vue-console is defined with the console build image and no context (CI-07, D-01)", () => {
    const job = config.jobs && config.jobs[VUE_GATE];
    assert.ok(job, "jobs." + VUE_GATE + " is defined");
    assert.equal(job.docker[0].image, "thinxcloud/console-build-env:vue");
    assert.ok(!Object.prototype.hasOwnProperty.call(job.docker[0], "auth"), "the public image is pulled anonymously");
    const commands = runCommands(job).join("\n");
    // 08-04: Vue 2 retired. The collapsed single Vue 3 gate runs the unit suite, the
    // production build and the contract tests from the promoted services/console/vue tree,
    // plus the Legacy close-out checks. The Vue-2-only `yarn test:ci` (Cypress here) and
    // `yarn build:perf` are gone; the authoritative Cypress oracle runs in its own stage.
    for (const needle of ["yarn test:unit", "yarn build", "yarn test:contract", "node ../src/test/deploykey.cjs", "node ../src/test/legacy-close-out.cjs"]) {
        assert.ok(commands.includes(needle), VUE_GATE + " runs " + needle);
    }
    assert.ok(!commands.includes("yarn test:ci") && !commands.includes("yarn build:perf"), "the retired Vue 2 commands are gone");
    assert.ok(runCommands(job).some((command) => command.includes("git submodule") && command.includes("services/console")), "the submodule step names services/console");
});

test("test-vue-console runs where the Vue image jobs run and they require it (CI-07)", () => {
    const gate = findJob(VUE_GATE);
    assert.equal(gate.workflow, "main");
    assert.ok(!Object.prototype.hasOwnProperty.call(gate.cfg, "context"), VUE_GATE + " has no context");
    assert.deepEqual(gate.cfg.filters.branches.only.slice().sort(), ["main", "thinx-console", "thinx-staging"]);
    for (const dependant of ["vue-console-registry", "vue-console-hub"]) {
        assert.ok((findJob(dependant).cfg.requires || []).includes(VUE_GATE), dependant + " requires " + VUE_GATE);
    }
    for (const branch of ["thinx-staging", "thinx-console", "main"]) {
        for (const value of VALUES) assert.ok(names(branch, value).includes(VUE_GATE), VUE_GATE + " runs on " + branch + "/" + value);
    }
});

test("evaluateJobs requires test-vue-console on thinx-staging and main (CI-07)", () => {
    const staging = evaluateJobs(["test", "api-registry", "vue-console-registry"], { branch: "thinx-staging", legacy: false });
    assert.ok(staging.some((p) => p.includes(VUE_GATE)), staging.join("\n"));
    const main = evaluateJobs(["test", "api-hub", "vue-console-hub", "snyk-code-monitor", "snyk-oss-monitor", "snyk-monitor-api", "snyk-monitor-console-vue"], { branch: "main", legacy: false });
    assert.ok(main.some((p) => p.includes(VUE_GATE)), main.join("\n"));
});

// ---------------------------------------------------------------------------
// 48-REVIEW WR-02: the Legacy image jobs wait for the green Legacy unit tests
// ---------------------------------------------------------------------------

const { LEGACY_GATE_JOB } = gates;

test("test-console-classic runs the Legacy unit tests with the console build image and no context (WR-02)", () => {
    assert.equal(LEGACY_GATE_JOB, "test-console-classic");
    const job = config.jobs && config.jobs[LEGACY_GATE_JOB];
    assert.ok(job, "jobs." + LEGACY_GATE_JOB + " is defined");
    assert.equal(job.docker[0].image, "thinxcloud/console-build-env:vue");
    assert.ok(!Object.prototype.hasOwnProperty.call(job.docker[0], "auth"), "the public image is pulled anonymously");
    const commands = runCommands(job).join("\n");
    for (const needle of ["node src/test/deploykey.cjs", "node src/test/legacy-close-out.cjs"]) {
        assert.ok(commands.includes(needle), LEGACY_GATE_JOB + " runs " + needle);
    }
    assert.ok(runCommands(job).some((command) => command.includes("git submodule") && command.includes("services/console")), "the submodule step names services/console");
});

test("both Legacy image builds require test-console-classic inside legacy-console, which runs wherever they do (WR-02)", () => {
    const gate = findJob(LEGACY_GATE_JOB);
    assert.equal(gate.workflow, LEGACY_WORKFLOW);
    assert.ok(!Object.prototype.hasOwnProperty.call(gate.cfg, "context"), LEGACY_GATE_JOB + " has no context");
    assert.deepEqual(gate.cfg.filters.branches.only.slice().sort(), ["main", "thinx-staging"]);
    for (const dependant of ["console-classic-registry", "console-classic-hub"]) {
        const job = findJob(dependant);
        assert.equal(job.workflow, LEGACY_WORKFLOW);
        assert.ok((job.cfg.requires || []).includes(LEGACY_GATE_JOB), dependant + " requires " + LEGACY_GATE_JOB);
    }
    for (const branch of ["thinx-staging", "main"]) {
        assert.ok(names(branch, true).includes(LEGACY_GATE_JOB), LEGACY_GATE_JOB + " runs on " + branch + " with the switch on");
        assert.ok(!names(branch, false).includes(LEGACY_GATE_JOB), LEGACY_GATE_JOB + " does not run on " + branch + " with the switch off");
    }
});

test("evaluateJobs requires test-console-classic on main with the gate open (WR-02)", () => {
    const main = ["test", "test-vue-console", "api-hub", "vue-console-hub", "snyk-code-monitor", "snyk-oss-monitor", "snyk-monitor-api", "snyk-monitor-console-vue", "console-classic-hub", "snyk-monitor-console-classic"];
    const problems = evaluateJobs(main, { branch: "main", legacy: true });
    assert.ok(problems.some((p) => p.includes(LEGACY_GATE_JOB) && p.includes("CI-07")), problems.join("\n"));
    assert.deepEqual(evaluateJobs(main.concat(LEGACY_GATE_JOB), { branch: "main", legacy: true }), []);
    assert.deepEqual(evaluateJobs(main.slice(0, 8), { branch: "main", legacy: false }), [], "no Legacy gate with the switch off");
});

// ---------------------------------------------------------------------------
// Task 3: live pipeline checker arguments and the legacy-on rules (offline)
// ---------------------------------------------------------------------------

const { parseArgs, UsageError } = gates;

test("evaluateJobs with the gate open accepts a thinx-staging legacy build and requires it", () => {
    assert.deepEqual(evaluateJobs(["test", "test-vue-console", "api-registry", "vue-console-registry", "test-console-classic", "console-classic-registry"], { branch: "thinx-staging", legacy: true }), []);
    const problems = evaluateJobs(["test", "test-vue-console", "api-registry", "vue-console-registry"], { branch: "thinx-staging", legacy: true });
    assert.ok(problems.some((p) => p.includes("console-classic-registry")), problems.join("\n"));
    assert.ok(problems.some((p) => p.includes("test-console-classic")), problems.join("\n"));
});

test("parseArgs: pipeline needs exactly one of --revision or --pipeline-id", () => {
    assert.throws(() => parseArgs(["pipeline", "--revision", "abc1234", "--pipeline-id", "x"]), UsageError);
    assert.throws(() => parseArgs(["pipeline"]), UsageError);
    assert.throws(() => parseArgs(["pipeline", "--revision", "abc12"]), UsageError, "short revision");
    assert.throws(() => parseArgs(["pipeline", "--pipeline-id", "not-a-uuid"]), UsageError);
    assert.throws(() => parseArgs(["pipeline", "--revision", "abc1234", "--expect", "maybe"]), UsageError);
    assert.throws(() => parseArgs(["pipeline", "--revision", "abc1234", "--bogus"]), UsageError);
    assert.throws(() => parseArgs(["nope"]), UsageError);
    assert.throws(() => parseArgs(["compile", "--wait"]), UsageError);
});

test("parseArgs: pipeline defaults and flag forms", () => {
    assert.deepEqual(parseArgs(["pipeline", "--revision", "ABC1234"]), {
        command: "pipeline", revision: "abc1234", branch: "thinx-staging", pipelineId: undefined, expect: "legacy-on", wait: false, timeoutMin: 30
    });
    const byId = parseArgs(["pipeline", "--pipeline-id=27d73a7d-4afd-4fbb-932f-e853ebef5eb4", "--expect", "legacy-off", "--wait", "--timeout-min", "5"]);
    assert.equal(byId.pipelineId, "27d73a7d-4afd-4fbb-932f-e853ebef5eb4");
    assert.equal(byId.branch, undefined);
    assert.equal(byId.expect, "legacy-off");
    assert.equal(byId.wait, true);
    assert.equal(byId.timeoutMin, 5);
    assert.throws(() => parseArgs(["pipeline", "--pipeline-id", "27d73a7d-4afd-4fbb-932f-e853ebef5eb4", "--branch", "main"]), UsageError);
});

test("parseArgs: --timeout-min accepts only plain positive decimals (Codacy detect-unsafe-regex)", () => {
    const withTimeout = (value) => parseArgs(["pipeline", "--revision", "abc1234", "--timeout-min=" + value]);
    for (const [text, expected] of [["1", 1], ["2.5", 2.5], ["0.5", 0.5], ["007", 7], ["30", 30]]) {
        assert.equal(withTimeout(text).timeoutMin, expected, JSON.stringify(text));
    }
    assert.equal(parseArgs(["pipeline", "--revision", "abc1234"]).timeoutMin, 30, "default");
    assert.equal(parseArgs(["pipeline", "--revision", "abc1234", "--timeout-min", "5"]).timeoutMin, 5, "separate-argument form");
    for (const text of ["", "0", "0.0", "00", "-1", "+1", "1e3", "0x10", "1.", ".5", " 5", "5 ", "1.2.3", "Infinity", "NaN", "1,5", "\u0661"]) {
        assert.throws(() => withTimeout(text), UsageError, JSON.stringify(text));
    }
});
