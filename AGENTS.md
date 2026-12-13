# THiNX Device API Session Notes

## Deployment
- Two consoles, two hosts (do not mix them up):
  - **Vue console** (the current one): `https://console.thinx.cloud/`
  - **Legacy AngularJS console** (under deprecation): `https://rtm.thinx.cloud/`; the API is served from the same host (`https://rtm.thinx.cloud/api`)
- Swarmpit URL used for task monitoring: `https://swarmpit.thinx.cloud/#/tasks`
- When Codex makes source changes that should be validated in CI, push the commit to the current branch to trigger CircleCI instead of waiting for the user to do it manually.
- Deployment flow:
  - Push `services/console` to `thinx-staging`
  - Update parent repo submodule pointer and push parent `thinx-device-api` repo to `thinx-staging`
  - CircleCI builds and pushes images
  - Swarmpit rolls out the new service task
- User-provided server access:
  - `ssh root@188.166.23.244 -i ~/.ssh/DOKey2 -p2020`
  - Swarm path: `/mnt/gluster/deployment/swarm`
- Edge (Traefik) changes: docker service update only (args / labels / configs) — never restart.sh or docker stack deploy; see "Traefik dashboard/API access" below.

## Legacy plaintext device port — keep 7442

The plaintext HTTP device port **7442** (next to HTTPS 7443) and plain (non-TLS) MQTT are
**required**: legacy devices that cannot do HTTPS/MQTTS (`__DISABLE_HTTPS__` THiNXLib builds) check
in, redeem OTT tokens and download firmware over them. Operator decision 2026-10-04. Do not close,
redirect or TLS-enforce them as a "hardening" fix; any hardening on these paths must keep plaintext
clients working.

MQTT over TLS is `thinx_mosquitto` **:8883** (cert `thinx.cloud`, TLS 1.2+ AEAD-only, same go-auth as :1883); the
websockets listener :1884 is gone (2026-10-09). The cert is synced from Traefik's acme.json by
`/etc/cron.d/mosquitto-cert-renew` on micro (thinx-swarm `scripts/mosquitto-cert-renew.sh`, restarts mosquitto only
on change). Probe ports against the public IP `188.166.23.244` from the laptop — micro's loopback reports :8883 open
even with no listener. See `.planning/runbooks/swarm.md` § MQTT / MQTTS.

## Traefik dashboard/API access — ssh plane only (Phase 33)

There is **no public Traefik dashboard or API route** on any hostname and **no basic-auth credential on any
dashboard/API route** (Phase 33, EDGE-API-01/02; operator decision 2026-10-08; the only edge basic-auth is
`couch-auth` / `influx-auth` on db/influx, below). `api@internal` is served by the
`traefik-mgmt` router only on the loopback `mgmt` entrypoint `127.0.0.1:8080` **inside the Traefik task**
— not on the overlay, not on the host, not on the internet. The only path is ssh to micro + `docker exec`:

- JSON API gate (used by every edge verification):
  `ssh root@188.166.23.244 -i ~/.ssh/DOKey2 -p2020 "C=\$(docker ps -q -f label=com.docker.swarm.service.name=traefik_traefik | head -1); docker exec \$C wget -qO- http://127.0.0.1:8080/api/overview"`
  (the image has `wget` and `nc`, no `curl`; `/api/http/routers | jq -r '.[] | select(.status!="enabled") | .name'` must print nothing).
- Browser dashboard — laptop bridge, nothing installed on micro:
  `C=$(ssh root@188.166.23.244 -i ~/.ssh/DOKey2 -p2020 "docker ps -q -f label=com.docker.swarm.service.name=traefik_traefik | head -1"); socat TCP-LISTEN:8080,bind=127.0.0.1,reuseaddr,fork EXEC:"ssh root@188.166.23.244 -i $HOME/.ssh/DOKey2 -p2020 docker exec -i $C nc 127.0.0.1 8080"`
  then open `http://127.0.0.1:8080/dashboard/`; Ctrl-C the socat to close the bridge (it binds the laptop loopback only).
  `/dashboard` without the trailing slash returns 404 from `api@internal`; use `/dashboard/` or open `http://127.0.0.1:8080/` which redirects.
- Never `--api.insecure`, never publish 8080, never `docker stack deploy` / `restart.sh` for edge changes
  (they drop the live-only secret mounts) — every live edge change is one `docker service update`
  (`--args` / `--label-*` / `--config-*` / `--force`), repo-first in `thinx-swarm`, with a 600-root backup on micro.
- TLS options live in `thinx-swarm/traefik/tls.toml`, mounted as the immutable docker config `tls-config-<N>`
  (`tls-config-3` today since Phase 34; AEAD-only TLS 1.2+, no curve list = Go default incl. X25519MLKEM768; `tls-config-2`
  was removed, recreate path in the runbook): to change them bump `CONFIG`, `docker config create tls-config-<N>` FROM
  micro's fast-forwarded checkout, then
  `docker service update --config-rm tls-config-<N-1> --config-add source=tls-config-<N>,target=/traefik/tls.toml,mode=0444`.
- HSTS / security headers come from `security-headers@file`, the `[http.middlewares.security-headers.headers]` block in
  `traefik/tls.toml` (tls-config-3), set as the `https` entrypoint default. There is no swarm-label copy any more (removed
  in Phase 34, WR-03); never point the entrypoint default back at `@swarm` — a missing middleware 404s every `:443` router.
- Traefik reads the Docker API **only** via `traefik_socket-proxy` (`--providers.swarm.endpoint=tcp://traefik_socket-proxy:2375`
  — the full, cluster-unique service name, never the bare `socket-proxy`, which any `traefik-public` service could
  claim as an alias (34-REVIEW WR-02); `wollomatic/socket-proxy`, GET-only allow-list, internal `traefik-socket` overlay
  `10.234.34.0/24`). Never re-add a Docker socket mount to `traefik_traefik`, never attach `traefik-socket` to anything
  else, and check `traefik_socket-proxy` is 1/1 **and `(healthy)`** before any Traefik restart (it has an exec-form
  `/healthcheck` and updates start-first since the review fixes): a Traefik restart while the proxy is down starts with
  **no swarm routers**. Health check,
  restart and rollback: `.planning/runbooks/swarm.md` § Traefik Docker API socket-proxy.
- Log level is **WARN** (8 start-up WRN lines per task are normal). The access log is **JSON with `RequestPath`,
  `RequestLine` and `ClientUsername` dropped**: query strings carry OTTs, OAuth codes and reset keys, and the username is
  half of a basic-auth pair. Never re-enable those fields or switch back to the common log format. `ServiceAddr`,
  `RouterName`, `DownstreamStatus` and `StartUTC` are kept (the SLA marker uses them).
- The static command has **24 flags** (Phase 34 end state; the mirror `docker-compose.traefik.yml` has 24 `- --` lines).
  `docker service logs` hangs on micro: read Traefik logs with `timeout 30 docker logs --since … <container>` instead.
- The `couch-auth` / `influx-auth` edge basic-auth credential was rotated on 2026-10-09 (Phase 34, D-18); both
  middlewares strip the header before the backend (`basicauth.removeheader=true` — couch-auth since 16:29Z, influx-auth
  since the review fixes, WR-03), so Fauxton's and InfluxDB's own logins work behind them and neither backend receives
  the edge password. Since 2026-10-11 (WR-06) its hash is **bcrypt `$2y$` (cost 12)** and is the `HASHED_PASSWORD` line
  of **`/mnt/gluster/deployment/secrets/edge-basicauth`** (dir `700`, file `600 root:root`). No container binds that path,
  and it is outside the `swarm` git checkout. `/mnt/gluster/thinx/.env` no longer carries it: `thinx_worker` (root) binds
  that whole tree, and a `HASHED_PASSWORD` line there is ignored. `restart.sh` / `thinx.sh` read both files
  **literally** (no `export $(cat …)`, no sourcing; an inherited `HASHED_PASSWORD` is dropped). They fail closed on a
  missing/unreadable/empty file or a group/other-readable hash file, and refuse anything but a bare `$2y$` hash with
  cost 10–31 (apr1 is refused), all before `docker stack rm` (WR-01/WR-06). Keep it 600, never print it, never commit
  it. **Still readable by** root on the nodes, and by anything with Docker API access, because the hash is a service
  label: `thinx_worker` and `thinx_api` mount `docker.sock` read-write (host-root-equivalent), and Traefik reads
  `/services` through the socket-proxy. bcrypt is what makes a leaked hash expensive. The password itself was not
  changed by WR-06 (same plaintext as the 2026-10-09 rotation, re-hashed); its apr1 hash was readable by the worker
  2026-10-09…11. Rotate the password if that window matters. Rotation recipe: runbook `### P34 WR-06 bcrypt + move record`.
- thinx-swarm **has** a CircleCI project (`.circleci/config.yml`): every `master` push builds and pushes `thinx/error-page`
  and `thinx/downtime-page`, which Swarmpit then autoredeploys (`errorpage_errorpage` restarts → a few transient
  `errorpage@swarm does not exist` ERR lines in Traefik). It does not deploy the edge; edge changes stay manual.
- See `.planning/runbooks/traefik-edge-hardening.md` (gate recipes, mechanism table, stage records, the ordered revert set).

## Standing rules (moved here from session memory, 2026-10-21)

Durable rules from earlier sessions, kept in the repo so they follow you to another computer. The details are in
`.planning/runbooks/` and `.planning/MILESTONES.md`. This file is public: credentials, incident write-ups and
operator-specific data stay out of it.

**Private staging deployment details are in the private repo `suculent/thinx-swarm`**, under `docs/ops-notes/`
(clone at `~/Repositories/thinx-swarm`, index in `docs/ops-notes/README.md`). That is where the node topology,
allow-lists, backup state, monitoring setup, registry and stack-deploy write-ups, the log-retention job and the ssh
habits live. Read them before touching the swarm; never copy their contents into this public repo.

### Branches, releases, deploys
- Push parent commits to `thinx-staging` only. `main` changes through a PR. A direct push to `main` is not actually
  blocked ("bypassed rule violations"), so never do it unless asked. `services/console` keeps `main` and
  `thinx-staging` at the same commit.
- A `thinx-staging` push **is** the production deploy: CircleCI `api-registry` publishes
  `registry.thinx.cloud:5000/thinx/api:swarm` and `thinx_api` pulls that. `api-hub` (from `main`) publishes
  `thinxcloud/api:latest` to Docker Hub for distribution only. If a staging push does not land, check the service's
  image source first (on 2026-09-20 it was pinned to a Hub digest). Verify a deploy by grepping a new symbol inside the
  running container, not by trusting a changed digest.
- Release convention: `chore(release): bump version to <version>` (package.json + lock), PR `thinx-staging` → `main`,
  tag and GitHub release. `main` requires signed commits; two unsigned commits from 2026-10-09 (`58027c18`,
  `3152af99`) are still on `thinx-staging`, so release PRs need an admin squash (v1.18.4749 was merged that way).
  Check with `git log --format='%G? %h' origin/main..HEAD | grep -v '^G'`. CodeQL counts every alert on a line a PR
  touches, so old alerts can fail the check.
- DHI base images: bump CVE fixes with `apk policy <pkg>`, `apk add --no-cache '<pkg>>=X'` and `apk list -I` in the
  built image. The DHI repo can lag upstream Alpine, and the package is `libexpat`, not `expat`. `base/` image labels
  are `2.0.<parent commit count>`.

### Swarm and edge
- Service placement floats between the two nodes: query where a task runs, `docker exec` is node-local, and
  `docker service ls` is unreliable under load.
- The operator treats the swarm as staging-grade (2026-10-19), so swarm writes need no fresh approval each time. The
  hard rules still stand: keep 7442 and plain MQTT, never push to `main`, never print secrets, and change the edge with
  `docker service update` only.
- Swarm ingress NAT hides client IPs: Traefik and the API see `10.0.0.2` for everyone. Do not propose IP allowlists,
  rate limits or trust-proxy tuning until publishing is host-mode or PROXY protocol.
- Probe ports from the public IP, never from micro's loopback (Docker accepts anything there).
- Pin DHI images (`dhi.io/influxdb`, `dhi.io/couchdb`) by tag, never `@sha256` (operator decision 2026-10-04).
- A full `restart.sh` / `docker stack deploy thinx` prompts for a new edge basic-auth password and drops live-only
  secret mounts (for example `INFLUXDB_TOKEN` on `thinx_api`; stats go dormant). For one service use
  `docker service update --with-registry-auth --image … thinx_<svc>` and edit the yml to match. Read
  `docker service logs` by the new task ID: the old task's shutdown noise looks like a failure.
- Traefik v3 skips a service that carries both `traefik.docker.*` and `traefik.swarm.*` labels, so label migrations are
  single-step.
- `/mnt/gluster/deployment/swarm` on micro is a git checkout of `thinx-swarm` and micro cannot reach GitHub. Edit in
  the workstation repo, push to origin, push over ssh into micro's checkout and `git merge --ff-only`; never edit in
  place. A `master` push to `thinx-swarm` rebuilds the error/downtime images.
- Production flags on `thinx_api` and in the gluster `thinx.yml`: `CORS_ENFORCE=true` (since 2026-10-03),
  `CSRF_ENFORCE`, `THINX_MQTT_DEVICE_WRITES=1` (since 2026-10-04). A new console hostname goes into
  `CORS_ALLOWED_ORIGINS` (console.thinx.cloud, rtm.thinx.cloud); do not drop `CORS_ENFORCE`. To roll MQTT writes back,
  `--env-rm THINX_MQTT_DEVICE_WRITES` live and remove the yml line.
- Registry: keep `registry_registry` at 0.25 CPU or more (a 0.05 cap caused TLS-handshake timeouts and a deploy outage
  on 2026-09-21). `blob unknown to registry` 404s in its log are the normal push-time check. `registry:2` ignores
  `_FILE` env vars, so its secret is read from `/run/secrets` by a wrapper.
- After a dockerd bounce (for example unattended-upgrades) a stale overlay entry can make redis unreachable from the
  other node; `docker service update --force thinx_thinx-redis` fixed the 2026-09-22 outage.

### Logging and secrets
- Request-derived values in logs go through `lib/thinx/logsafe.js`. Never log tokens, API keys, owner ids, OAuth codes
  or request bodies. `Util.redactToken` and `Util.redactEmail` return single-line text.
- Secrets are injected at runtime (compose `environment:` / `env_file`, Docker secrets through `readSecret()`), never
  baked into an image with `ARG` + `ENV`.
- `npm run setup:secret-hook` installs `.githooks/pre-commit` (gitleaks on the staged changes, redacted). Configuration
  is `.gitleaks.toml`; allowlist entries need a comment. GitHub push protection is enabled on the repo.
- Subagent prompts must forbid commands that dump the environment (`export`, `env`, `set`, `printenv` with no
  arguments, or scripts whose failure path does so). Test such paths with `env -i` and a scratch `HOME`.

### Consoles
- Vue console `https://console.thinx.cloud/`, legacy console and API `https://rtm.thinx.cloud/` (see Deployment).
- The Vue console has no Google Maps (removed 2026-10-21; the demo map was dropped because devices rarely report
  correct locations). A device map is a planned feature built on reported or IP-inferred locations; IP inference needs
  real client IPs first (see the ingress NAT rule above). A new map must add its CSP origin on purpose. The legacy
  console keeps `GOOGLE_MAPS_APIKEY` for its static map image.
- The Vue console is **ESM-only** (D-08-04): no `nomodule`/legacy fallback bundle, so the supported target is modern
  evergreen browsers (Vite 8 default baseline: Chrome/Edge 111, Firefox 114, Safari 16.4). `csp.cjs` forbids a
  `nomodule` shim, so do not add one without a CSP change. See `services/console/README.md` § Supported browsers.

### GSD / Claude workflow
- In auto mode the classifier blocks executor spawns for production ssh writes and denies one Bash call that both
  commits and pushes. For edge phases ask the operator to switch to default mode, and keep commit and push in separate
  calls. Do not write `autoMode` rules for yourself (denied as self-modification); have the operator add them through
  `/permissions`.
- Pass `--ws <name>` on every gsd call in a workstream, except `audit-open acknowledge --category debug_sessions`,
  which must run without it. A workstream ROADMAP needs a versioned `## vX.Y — Name` H2 above its phase headings, or
  `milestone.complete` finds no phases; put inserted decimal phases inside it. Closing a milestone writes the workstream
  `MILESTONES.md`; add the root `.planning/MILESTONES.md` entry by hand.
- Run `dispatch-isolation --force-isolation none` as the last gsd-tools call before spawning an executor.
- Per-session GSD state (`milestone.lock`, `state.json`, workstream `config.json`) is gitignored. Everything else in
  `.planning/` is tracked, so code comments that cite review or plan IDs resolve on any clone.

## Local Verification
- Build command:
  - `npm run build:test`
- Current test env used by build:
  - `LANDING_HOSTNAME=https://thinx.cloud`
  - `API_BASEURL=https://rtm.thinx.cloud`
  - `API_HOSTNAME=https://rtm.thinx.cloud/api`
  - `WEB_HOSTNAME=https://rtm.thinx.cloud`
- Generated local build artifacts to inspect:
  - `services/console/src/html/app/js/controllers/LogviewController.js`
  - `services/console/src/html/app/js/main.js`
  - `services/console/src/html/app/views/devices.html`

## Dependency Version Locks

### chai-http — hold at ^4.3.0, do NOT bump to v5

`chai-http` v5.x is **ESM-only** and removes the `chai.request(app)` API.
Upgrading would require:
- Converting all 16 ZZ-\* spec files from CommonJS (`require`) to ESM (`import`)
- Renaming ~200 `chai.request(thx.app)` call sites to `request.execute(thx.app)`
- Renaming 14 `chai.request.agent(app)` calls to `request.agent(app)`
- Potentially converting `thinx-core.js` and all lib modules to ESM

**Trigger to reconsider:** only if Snyk/Dependabot flags a CVE in `superagent` v3 (the underlying transitive dep).

### ws — the worker's override is a HARDCODED pin; bump it by hand on every ws security update

`ws` is bumped across **three** repos together (root API, `base`, `services/worker`). The API and
`base` both carry a **direct** `ws` dependency plus `"overrides": { "ws": "$ws" }`, so bumping the
one direct `"ws": "<version>"` line auto-propagates to every transitive `ws` (including the one
`socket.io` → `engine.io` pulls in). The **worker has no direct `ws` dependency** — `socket.io`
pulls it transitively — so the `"$ws"` follow-trick has nothing to follow. Its override is therefore
a **literal version string**: `services/worker/package.json` → `"overrides": { "ws": "8.23.1", … }`
(current pin, set 2026-12-09, resolving the ws many-headers memory-exhaustion / unhandled-upgrade /
unbounded auto-pong DoS advisories).

**Consequence / trigger:** the next `ws` security bump updates the API and `base` by editing one line
each, but the **worker will silently stay on its hardcoded pin** unless you also edit that literal.
On every `ws` bump: (1) bump the API + `base` direct `"ws"` lines, (2) **edit `services/worker`'s
`overrides.ws` literal to the same version**, (3) regenerate each lockfile
(`npm install --package-lock-only`) and confirm a single deduped `ws` resolves everywhere
(`node -e` over `package-lock.json`, or `npm ls ws`), (4) commit each submodule on its deploy branch
(worker/base deploy from **`main`**, API from `thinx-staging`) and bump the parent submodule pointers.
(JSON can't hold an inline comment, which is why this lives here and not next to the line.) See also
`.planning/runbooks/cross-project-dependency-coordination.md`.

### Builder base images — 22.04 is the ceiling, do NOT bump past it

Current state (check the `FROM` line before trusting this list):

| builder | base image |
|---|---|
| `builders/nodemcu-docker-build` | `ubuntu:22.04` — verified building 2026-09-20 |
| `builders/micropython-docker-build` | `ubuntu:22.04` |
| `builders/mongoose-docker-build` | `mgos/esp32-build:4.4.1-r7` (Ubuntu 22.04) + esp8266 toolchain from `mgos/esp8266-build:3.0.6_1391d154-r1` — local builds since 2026-10-08 |

A bump to `ubuntu:26.04` was attempted and rolled back on 2026-06-28 — all three break, each for a
different, non-trivial reason (verified by local `docker build` of each on `ubuntu:26.04`):

- **micropython** — 26.04 dropped `python2` / `python2-dev` from the archive. The esp-open-sdk
  fork (`pfalcon/esp-open-sdk`) is Python 2-only, so there is no in-place fix. 22.04 still ships
  `python2` in universe, which is why 22.04 is fine. **Since 2026-10-04 (quick 261004-on2)** the
  image uses `ChrisMacGregor/esp-open-sdk` (the fork nodemcu uses, newlib pre-seeded), builds the
  toolchain and `mpy-cross` at image build time, and adds python3/esptool for current MicroPython;
  before that the published image never had a built toolchain and could not produce firmware. The
  22.04 ceiling still applies (the SDK's crosstool-NG still needs python2-era host tooling).
- **mongoose** — no longer applies: the `ppa:mongoose-os/mos` dependency (which publishes focal
  only, hence the 26.04 `404 … resolute Release`) is gone — `mos` is compiled from source. The
  base is now the upstream SDK image, whose tag is dictated by `cesanta/mongoose-os`, so there is
  no `FROM` line of ours to bump at all. See *mongoose builder — mos is built from source* and
  *mongoose builder — builds locally* below.
- **nodemcu** — esp-open-sdk's bundled crosstool-NG toolchain fails to build against the 26.04
  host GCC/glibc: `configure: error: could not find a working compiler`. It builds clean on 22.04.

**Trigger to reconsider:** only when the upstream esp-open-sdk toolchain gains a
modern-Ubuntu-compatible release. Bumping past 22.04 requires replacing those toolchains, not just
the `FROM` line. (This ceiling is about the two esp-open-sdk builders; arduino is on Debian 13
DHI and mongoose is on the upstream `mgos/*-build` SDK images.)

### mongoose builder — `mos` is built from source, not installed from the PPA

`builders/mongoose-docker-build` compiles **`github.com/suculent/mos`** — our fork — at pinned
commit `f612a4c` (branch `thinx/deps-2026-09`) and copies the binary into the runtime stage.
Do not "simplify" this back to `apt-get install mos-latest`, and do not point it at upstream
`mongoose-os/mos`.

**The build stage is the SDK image plus a Go tarball, not `golang:1.27.1`** (since 2026-10-08).
`mos` is cgo-linked, so it must be linked against the runtime's glibc: a binary built in
`golang:1.27.1` (Debian 13) dies on Ubuntu 22.04 with `version GLIBC_2.3x not found`. Keep
`GO_VERSION`/`GO_SHA256` in the Dockerfile on the same line as the other builders' `golang:` tag.

The fork exists because upstream's tree still carries its 2021 dependency set (x/crypto, go-git
v5.4.2, grpc v1.40, x/net), which grype scores at **77 findings, 11 critical**, and upstream has
shipped nothing since 2023-03-13. The fork branch bumps nine modules to current, raises the `go`
directive to 1.24+ (required by modern x/crypto), fixes three latent non-constant-format-string
bugs that vet then exposes, and adds `common/ourgit`'s first test — go-git's only first-party
consumer — which passes identically on v5.4.2 and v5.19.2. Image findings after the bump: **2**,
both non-applicable (a gRPC xDS *server* DoS fixed only in an unreleased `1.85.0-dev`, and the
standing "x/crypto/openpgp is unmaintained" advisory reached via go-git).

**Always repin `MOS_REF` by SHA after a fork change — never track the branch name**, or the image
stops being reproducible. Rebasing the fork on upstream is a no-op while upstream stays dormant.

The PPA `.deb` is a **go1.13.8** binary frozen since 2023-03-14. Grype reports **287 Go stdlib CVEs
against it, 18 of them critical**, and none of them are fixable by apt: the stdlib is linked into
that binary, not provided by the distro. Upstream has published nothing since, so re-linking the
same tree is the only lever. After the rebuild, grype reports **zero** stdlib hits. The image's remaining ~960 Debian findings
are **all** `not-fixed` or `wont-fix` upstream — zero are actionable, so do not spend time on them.

**Pin the Go stage to a supported line.** It was `golang:1.25.13` for a day; Go backports security
fixes to the two most recent majors only, so with 1.27 released the 1.25 line is already done
receiving them. arduino tracks `golang:1.27.1`; mongoose pins the same version as a tarball
(`GO_VERSION`/`GO_SHA256` args). Bump both when Go 1.29 ships, not before — and rerun the
build-chain tests, since the toolchain is what links these binaries.

Build-stage requirements: `python3` (the Makefile generates `version/version.go` via
`tools/fw_meta.py`), plus `pkg-config libusb-1.0-0-dev libftdi1-dev libudev-dev` — `mos` links
libusb/libftdi through cgo (`gousb`, `cesanta/hid`, `cesanta/go-serial`). The runtime image
therefore needs `libusb-1.0-0` and `libftdi1-2`, which the PPA package used to pull in as `Depends`.

Verified 2026-09-22: the image builds and `mos build --arch=esp8266` produces `fw.zip` through
`build.mongoose-os.com`. Since 2026-10-08 the entrypoint builds locally instead — see the next
section.

### mongoose builder — builds locally, no `build.mongoose-os.com`, no Docker-in-Docker

`cmd.sh` runs `mos build --local --platform=<arch>`. `mos --local` has two modes: outside an SDK
container it runs `docker run docker.io/mgos/<platform>-build:<tag>` and `make` inside it, which
cannot work here — THiNX build containers deliberately get no `docker.sock`
(`services/worker/builder-lib.sh`, keep it that way) and the image has no `docker` binary.
Inside an SDK container, signalled by **`MGOS_SDK_REVISION` being set in the environment**, `mos`
calls `make` directly against `/opt/Espressif`. So the runtime stage *is*
`docker.io/mgos/esp32-build:4.4.1-r7` (Ubuntu 22.04, sets that variable), with the esp8266 side
copied in from `docker.io/mgos/esp8266-build:3.0.6_1391d154-r1`: `/opt/Espressif/xtensa-lx106-elf`
**and** `/opt/Espressif/esp-open-sdk` plus the `ESP8266_NONOS_SDK -> esp-open-sdk/sdk` symlink.
The toolchain alone links fine but fails at the final link with
`cannot open linker script file ../ld/eagle.rom.addr.v6.ld` — the NONOS SDK lives in esp-open-sdk.
That direction (esp32 base, esp8266 copied in) is forced: the esp8266 image is Ubuntu 18.04 and
cannot run a `mos` linked on anything newer, while 22.04 runs 18.04's prebuilt gcc fine.

The SDK tags are what `platforms/<arch>/sdk.version` in `cesanta/mongoose-os` names (fetched
from `raw.githubusercontent.com/cesanta/mongoose-os/master/platforms/<arch>/sdk.version`; the
`mongoose-os/mongoose-os` org name 404s). Bump them only together with the mongoose-os
version the projects build against. Both images are frozen since 2022, so grype will report far
more against this image than the 2 findings of the Debian 13 era; that base cannot move.

Costs accepted with this: image is ~2.5 GB (was ~450 MB); lib sources and prebuilt `.a` archives
are still fetched from `github.com/mongoose-os-libs` at build time, so the container needs
outbound HTTPS — "local" removes the cloud builder, not the network.

Verified 2026-10-08 against `mongoose-os-apps/demo-js` mounted at `/opt/workspace`, through the
entrypoint: esp8266 (no `platform:` key, the default) and esp32 (`platform: esp32`) both report
`THiNX BUILD SUCCESSFUL.` and write `build/fw.zip`.

**Fixed alongside (2026-10-08), in `services/worker`:** the mongoose branch of `builder` ran
`"$DCMD"` *quoted*, so bash looked for one executable literally named
`docker run --cpus=1.0 …` and no non-swarm mongoose build ever started — and its output was not
`tee`d into the log that the `THiNX BUILD SUCCESSFUL` grep reads. It also mounted the repository
at `/opt/mongoose-builder` while `swarmbuild` mounts `/opt/workspace` like every other image, so
swarm builds ran in an empty directory. The image's `WORKDIR` is now `/opt/workspace`, same as
all builders; `builder.test.js` has a wiring test for both.

**Fixed alongside the base move (2026-09-22):** `cmd.sh` used to call `/root/.mos/bin/mos update`
under `set -e`, and `/root/.mos` has never existed in the published image — the entrypoint died
there before it built anything. `mos update` is dead upstream too (`404` on
`mongoose-os.com/downloads/mos-latest/version.json`; the PPA build shelled out to `sudo apt-get`,
which is not installed). It now calls `mos` from `PATH` with no update step; running the entrypoint
against `mongoose-os-apps/demo-js` reports `THiNX BUILD SUCCESSFUL.` and writes `build/fw.zip`.

Two further pre-existing bugs in that script, **not** fixed: the arch probe is inverted
(`if [[ -z $(cat ./mos.yml | grep "esp32") ]]; then ARCH='esp32'` — a project that *mentions* esp32
builds as esp8266, and vice versa), and `RESULT=$?` after the build is unreachable under `set -e`,
so `THiNX BUILD FAILED` can never print.

### arduino builder — the JRE and `arduino-builder` are re-linked in builder stages

The Arduino 1.8.19 tarball ships two prebuilt runtimes that scanners flag and that no base bump can
reach: `arduino-builder` linked against **go1.14.4**, and an **Oracle JRE 1.8.0_191**
(`BUILD_TYPE="commercial"`). All three Dockerfiles now rebuild the first with Go 1.27.1 and replace
the second with **Temurin 8u462** — Oracle's own 8u461 is licence-gated, Temurin 8u462 is the
redistributable build at the same CPU level, and Debian 13 ships no openjdk-8 at all (21 and 25
only). The IDE is still Java (`cmd.sh` runs `arduino --verify` and `--install-library`), so the JRE
cannot be dropped; `arduino-cli` would remove both findings at once but is a rewrite of `cmd.sh`.

Two traps, both recorded in `arduino-docker-build/CHANGELOG.md` 0.8.217: `arduino-builder` must be
built from commit `99ac98e`, not `master` (master pulls a 2022 `arduino-cli` that rejects
`/opt/workspace/<name>.ino` with `main file missing from sketch`), and `go.zipexe` must be replaced
with v1.0.2 (v1.0.0 nil-derefs in `debug/elf` on a modern-linker binary, so `go.rice` panics in
`init()`).

### nodemcu builder — newlib tarball pre-seeded on purpose

`builders/nodemcu-docker-build/Dockerfile` downloads `newlib-2.0.0.tar.gz` into
`/home/nodemcu/tarballs` and appends `CT_LOCAL_TARBALLS_DIR` + `CT_CONNECT_TIMEOUT=60` to
esp-open-sdk's `crosstool-config-overrides` before running `make`. Do not "simplify" this away.

crosstool-NG 1.22 lists three newlib mirrors in `scripts/build/libc/newlib.sh`, but two are dead on
arrival: the `{a,b}` mirror list lives in a shell variable, and bash does brace expansion *before*
parameter expansion, so those two expand to the literal words `{http://mirrors.kernel.org/…,` and
`ftp://sourceware.org/pub/newlib}`. Only `http://mirrors.kernel.org/sources.redhat.com/newlib`
survives — a single mirror, fetched for a 15 MB file under a 10s timeout.

**Symptom when it flakes:** the Docker build dies in `RUN cd /home/nodemcu/esp-open-sdk/ && make`
with `Build failed in step 'Retrieving needed toolchain components' tarballs'` /
`do_libc_get[scripts/build/libc/newlib.sh@26]`. This looks like a base-image/compiler problem and
is not one — everything before it (autoconf, `./configure`, kconfig, `ct-ng xtensa-lx106-elf`) has
already succeeded. Seen on CircleCI 2026-09-17 (run `aa3f2ead`) while the identical image built
clean locally minutes earlier.

The pinned version tracks `CT_LIBC_NEWLIB_V_2_0_0` in the upstream sample config
`crosstool-NG/samples/xtensa-lx106-elf/crosstool.config` — bump the URL, the sha256 and that
setting together.

### Builder CI checkout — HTTPS, not SSH

The builder repos' CircleCI `deploy-docker-build` job clones the (public) repo over anonymous HTTPS
instead of the orb's default SSH `checkout`. The SSH checkout/deploy key is not provisioned on these
repos, so the built-in `checkout` fails with `git@github.com: Permission denied (publickey)`. Keep
the explicit `git clone https://github.com/suculent/<repo>.git .` step.

---
