import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { directoryDigest } from "../src/core.mjs";
import { rehomeSmoke } from "../src/container.mjs";
import { remoteHost, shellCommand } from "../src/remote.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));
const bin = path.join(repository, "bin/web-harness.mjs");

test("the remote is an SSH destination, never an option or a command", () => {
  assert.equal(remoteHost({}), null);
  assert.equal(remoteHost({ WEB_HARNESS_REMOTE: "" }), null);
  for (const host of ["box", "me@box", "me@box.example.net", "me@[fe80::1%eth0]"])
    assert.equal(remoteHost({ WEB_HARNESS_REMOTE: host }), host);
  for (const host of ["-oProxyCommand=x", "me@box; rm -rf /", "a b", "$(x)", "me@box\nx"])
    assert.throws(() => remoteHost({ WEB_HARNESS_REMOTE: host }), /SSH destination/, host);
});

test("words reach the remote command unchanged through its shell", () => {
  const words = ["a b", "it's", "$HOME", "*", "=ls", "~", "", 'x"y', "line\nbreak", "--grep", "a|b", "k=v", "/work:rw"];
  for (const shell of ["sh", "bash"])
    assert.deepEqual(
      execFileSync(shell, ["-c", shellCommand(["printf", "%s\\0", ...words])]).toString().split("\0").slice(0, -1),
      words,
      shell,
    );
});

test("a smoke report from a container names the checkout and its commit", () => {
  const report = rehomeSmoke(
    { dist: "/work/dist", digest: "d", source: { commit: null }, screenshot: "/work/.web-harness/smoke/failure.png", evidence: { network: "/work/.web-harness/smoke/network.jsonl" } },
    "/home/me/app",
    { commit: "abc" },
  );
  assert.deepEqual(report, {
    dist: "/home/me/app/dist",
    digest: "d",
    source: { commit: "abc" },
    screenshot: "/home/me/app/.web-harness/smoke/failure.png",
    evidence: { network: "/home/me/app/.web-harness/smoke/network.jsonl" },
  });
});

// The rest runs the real command against stand-ins on PATH: `ssh` runs its command here, and
// `podman` keeps its containers as folders and runs `suite` in place of the container's command.
const linux = process.platform === "linux" ? false : "the remote needs Linux";
let base;
let count = 0;
before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "wh-remote-"));
});
after(() => rm(base, { recursive: true, force: true }));

const PODMAN = `#!/bin/bash
echo "podman $*" | head -1 >> "$STATE/calls"
case "$1" in
  info) echo '{"host":{"cpus":16,"cgroupManager":"systemd","cgroupControllers":['"$CONTROLLERS"'],"security":{"rootless":true}},"version":{"Version":"6.0.0"}}' ;;
  ps) [[ "$*" != *label=web-harness.remote* ]] || cat "$STATE/stale" 2>/dev/null || true ;;
  image) exit 0 ;;
  create) shift; printf '%s\\n' "$@" > "$STATE/create"
    while [ "$1" != --name ]; do shift; done; mkdir -p "$STATE/containers/$2" ;;
  cp) if [ "$2" = - ]; then [ -z "$NO_COPY" ] && [ -d "$STATE/containers/\${3%%:*}\${3#*:}" ] || { echo "Error: no such directory" >&2; exit 125; }
      tar -xf - -C "$STATE/containers/\${3%%:*}\${3#*:}"
    else file="$STATE/containers/\${2%%:*}\${2#*:}"; [ -e "$file" ] || exit 125; tar -cf - -C "\${file%/*}" "\${file##*/}"; fi ;;
  start) cd "$STATE/containers/$3/work" && exec bash "$STATE/suite" ;;
  rm) for name; do [ ! -d "$STATE/containers/$name" ] || rm -r "$STATE/containers/$name"; done ;;
esac`;
const SSH = `#!/bin/bash
while [ "$1" = -o ]; do shift 2; done
[ -z "$UNREACHABLE" ] || { echo "ssh: connect to host $1: No route to host" >&2; exit 255; }
shift; exec bash -c "$*"`;
const SUITE = `
mkdir -p .web-harness/smoke playwright-report
echo '{"ok":true,"status":"passed","dist":"/work/dist","digest":"DIGEST","source":{"commit":null}}' > .web-harness/smoke/report.json
echo '{"config":{"rootDir":"/work/tests/e2e","projects":[]},"suites":[],"stats":{}}' > e2e-results.json
echo report > playwright-report/index.html`;

async function project({ suite = SUITE } = {}) {
  const root = path.join(base, `run-${++count}`);
  const state = path.join(root, "state");
  const app = path.join(root, "app");
  await mkdir(path.join(root, "bin"), { recursive: true });
  await mkdir(state);
  await mkdir(path.join(app, "dist"), { recursive: true });
  for (const [name, text] of [["podman", PODMAN], ["ssh", SSH], ["docker", '#!/bin/sh\necho docker >> "$STATE/calls"']])
    await writeFile(path.join(root, "bin", name), text, { mode: 0o755 });
  await writeFile(path.join(app, "dist/index.html"), "built");
  await writeFile(path.join(app, ".gitignore"), "dist\n.web-harness\ne2e-results.json\nplaywright-report\n");
  await writeFile(path.join(app, "pnpm-lock.yaml"), "");
  await writeFile(
    path.join(app, "harness.config.mjs"),
    `export default { name: "demo", playwrightFrom: ${JSON.stringify(repository)}, dev: { command: (port) => ["vite", "--port", String(port)] } };`,
  );
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: app, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "x", "--no-gpg-sign");
  const digest = await directoryDigest(path.join(app, "dist"));
  await writeFile(path.join(state, "suite"), suite.replaceAll("DIGEST", digest));
  const env = {
    ...process.env,
    PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
    STATE: state,
    XDG_RUNTIME_DIR: state,
    XDG_CACHE_HOME: path.join(root, "cache"),
    CONTROLLERS: '"cpu","memory","pids"',
    WEB_HARNESS_REMOTE: "me@box",
    WEB_HARNESS_E2E_MEMORY: "64m",
    WEB_HARNESS_MEMORY_MARGIN: "1m",
  };
  return {
    app,
    env,
    digest,
    commit: git("rev-parse", "HEAD"),
    read: (file) => readFile(path.join(root, file), "utf8").catch(() => ""),
    containers: () => readdir(path.join(state, "containers")).catch(() => []),
    run: (args, extra) =>
      new Promise((resolve) =>
        execFile(process.execPath, [bin, ...args], { cwd: app, env: { ...env, ...extra }, timeout: 30_000 }, (error, stdout, stderr) =>
          resolve({ code: error ? (error.code ?? error.signal) : 0, stdout, stderr }),
        ),
      ),
  };
}

const E2E = ["e2e", "--prebuilt", "dist", "--with-smoke", "--workers=6", "--grep", "it's a|b"];

test("a remote run copies the project in, caps the container and brings both reports home", { skip: linux }, async () => {
  const demo = await project();
  const { code, stderr } = await demo.run(E2E, { WEB_HARNESS_E2E_CPUS: "8" });
  assert.equal(code, 0, stderr);
  const create = (await demo.read("state/create")).split("\n");
  const value = (flag) => create[create.indexOf(flag) + 1];
  assert.deepEqual(
    ["--memory", "--memory-swap", "--cpus", "--cgroup-parent", "--timeout", "-v", "-w"].map(value),
    ["64m", "64m", "8", "background.slice", "3600", "web-harness-pnpm:/tmp/pnpm-store", "/work"],
  );
  assert.ok(create.includes("pnpm_config_store_dir=/tmp/pnpm-store"), "pnpm is told where its packages stay");
  assert.ok(!create.includes("--user") && !create.some((word) => word.includes(demo.app)), "no path or user of this machine");
  assert.deepEqual(create.slice(-5), ["web-harness-e2e", "--workers=6", "--grep", "it's a|b", ""]);
  const script = create.join("\n");
  assert.ok(script.indexOf('web-harness smoke --dist "dist"') < script.indexOf("playwright test"), "smoke goes first");

  const results = JSON.parse(await demo.read("app/e2e-results.json"));
  assert.equal(results.config.rootDir, path.join(demo.app, "tests/e2e"));
  assert.equal(results.webHarness.buildDigest, demo.digest);
  const smoke = JSON.parse(await demo.read("app/.web-harness/smoke/report.json"));
  assert.deepEqual([smoke.dist, smoke.digest, smoke.source.commit], [path.join(demo.app, "dist"), demo.digest, demo.commit]);
  assert.equal(await demo.read("app/playwright-report/index.html"), "report\n");
  assert.deepEqual(await demo.containers(), []);
  assert.doesNotMatch(await demo.read("state/calls"), /^docker/m);
});

test("smoke --container runs only the smoke, and drops an earlier report first", { skip: linux }, async () => {
  const demo = await project({ suite: "exit 1" });
  await mkdir(path.join(demo.app, ".web-harness/smoke"), { recursive: true });
  await writeFile(path.join(demo.app, ".web-harness/smoke/report.json"), '{"ok":true}');
  const { code } = await demo.run(["smoke", "--container", "--dist", "dist"]);
  assert.equal(code, 1);
  assert.equal(await demo.read("app/.web-harness/smoke/report.json"), "", "the old pass is gone");
  assert.doesNotMatch(await demo.read("state/create"), /playwright test/);
  assert.equal((await demo.run(["smoke", "--container", "--headed"])).code, 1);
});

test("a failing suite keeps its status and still brings its reports back", { skip: linux }, async () => {
  const demo = await project({ suite: `${SUITE}\nexit 3` });
  assert.equal((await demo.run(E2E)).code, 3);
  assert.ok(await demo.read("app/e2e-results.json"));
  assert.deepEqual(await demo.containers(), []);
});

test("a run that passes without leaving its reports fails", { skip: linux }, async () => {
  const demo = await project({ suite: "exit 0" });
  const { code, stderr } = await demo.run(E2E);
  assert.equal(code, 1);
  assert.match(stderr, /e2e-results\.json.* did not come back from me@box/);
});

test("a workspace that cannot be copied fails the run instead of hanging it", { skip: linux }, async () => {
  const demo = await project();
  // More than a pipe holds, so the archive is still being written when the remote gives up.
  await writeFile(path.join(demo.app, "dist/large.bin"), Buffer.alloc(4 * 1024 ** 2));
  const { code, stderr } = await demo.run(E2E, { NO_COPY: "1" });
  assert.equal(code, 125);
  assert.match(stderr, /Cannot copy the workspace to me@box/);
  assert.deepEqual(await demo.containers(), []);
});

test("an interrupted run removes its container and frees the remote", { skip: linux }, async () => {
  const demo = await project({ suite: 'touch "$STATE/started"; exec sleep 20' });
  const child = spawn(process.execPath, [bin, ...E2E], { cwd: demo.app, env: demo.env, stdio: "ignore" });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const deadline = Date.now() + 15_000;
  while (!(await readdir(demo.env.STATE)).includes("started")) {
    assert.ok(Date.now() < deadline && child.exitCode === null, "the suite never started");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill("SIGTERM");
  assert.equal(await closed, 143);
  assert.deepEqual(await demo.containers(), []);
  assert.match((await demo.run(["e2e", "--check"])).stdout, /; free\.$/m);
});

test("runs take turns, and the next one clears a container left behind", { skip: linux }, async () => {
  const demo = await project({ suite: `echo start >> "$STATE/order"; sleep 1; echo end >> "$STATE/order"\n${SUITE}` });
  await writeFile(path.join(demo.env.STATE, "stale"), "left-behind\n");
  await mkdir(path.join(demo.env.STATE, "containers/left-behind"), { recursive: true });
  const runs = await Promise.all([demo.run(E2E), demo.run(E2E)]);
  assert.deepEqual(runs.map((run) => run.code), [0, 0], runs.map((run) => run.stderr).join("\n"));
  assert.equal(await demo.read("state/order"), "start\nend\nstart\nend\n");
  assert.match(runs.map((run) => run.stderr).join(""), /Another container run holds me@box; waiting/);
  assert.deepEqual(await demo.containers(), []);
});

test("--check answers in one line, and says why a remote cannot be used", { skip: linux }, async () => {
  const demo = await project();
  const ready = await demo.run(["e2e", "--check"]);
  assert.equal(ready.code, 0, ready.stderr);
  assert.match(ready.stdout, /^me@box: Podman 6\.0\.0, 16 CPUs; [\d.]+ GiB usable; image present; free\.\n$/);
  assert.doesNotMatch(await demo.read("state/calls"), /create|start/);

  const away = await demo.run(["e2e", "--check"], { UNREACHABLE: "1" });
  assert.equal(away.code, 1);
  assert.match(away.stderr, /^Cannot reach me@box over SSH: .*No route to host/);
  assert.equal((await demo.run(E2E, { UNREACHABLE: "1" })).code, 1);

  const uncapped = await demo.run(["e2e", "--check"], { CONTROLLERS: '"pids"' });
  assert.equal(uncapped.code, 1);
  assert.match(uncapped.stderr, /cannot limit a container's cpu and memory/);
});
