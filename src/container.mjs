import { spawn } from "node:child_process";
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import path from "node:path";
import { makeWorkspaceRoot } from "./hostenv.mjs";
import { directoryDigest, imageFor, run } from "./core.mjs";
import { loadConfig } from "./config.mjs";
import { sourceIdentity } from "./provenance.mjs";
import { RemoteFailure, remoteEngine, remoteHost } from "./remote.mjs";
import { checkBudget, describeBudget, parseSize } from "./resources.mjs";

export const usage = `Usage: web-harness e2e [--update-snapshots] [--prebuilt DIR [--with-smoke]] [--force-resources]
                       [--timezone IANA] [--locale TAG] [playwright args...]
       web-harness e2e --check
Run the project's Playwright suite in the pinned Playwright image (Docker), on a throwaway copy of
the working tree installed from the lockfile, with bounded memory and CPU and one worker unless
-j/--workers is given. Writes e2e-results.json and the HTML report into the checkout.
  --update-snapshots  Copy the container's PNG baselines back into the checkout
  --prebuilt DIR      Test this already-built output (inside the repository) instead of rebuilding
  --with-smoke        First run \`web-harness smoke\` on that output in the same container; a smoke
                      that fails ends the run, and its report comes back to .web-harness/smoke
  --force-resources   Run although the memory budget refuses; recorded
  --timezone IANA     Run the whole suite in this timezone
  --locale TAG        Run the whole suite in this locale
  --check             Only report whether the machine that runs the container is ready for one
Every other argument goes to \`playwright test\` (its own options: npx playwright test --help).
Environment: WEB_HARNESS_E2E_MEMORY, WEB_HARNESS_E2E_CPUS, WEB_HARNESS_E2E_NETWORK=host|bridge.
WEB_HARNESS_REMOTE=user@host runs the container in that machine's Podman, over SSH, one run at a
time; WEB_HARNESS_E2E_TIMEOUT (seconds, default 3600) ends it there whatever happens here.`;

// The authoritative browser run: the working tree (tracked, modified and untracked-but-not-ignored
// files) copied into a throwaway workspace, installed from the lockfile inside the Playwright image
// that matches the project's Playwright version, and run with bounded memory and CPU. Pixel
// baselines therefore come from one canonical environment — the one CI uses — instead of whichever
// host last ran --update-snapshots. The host checkout is never written except for the report and,
// with --update-snapshots, the PNG baselines.
class DockerFailure extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Where the throwaway workspace is mounted inside the container.
export const CONTAINER_WORKSPACE = "/work";

// Where `web-harness smoke` writes its report, on both sides.
export const SMOKE_OUTPUT = ".web-harness/smoke";

const E2E_MEMORY_FLOOR = 3 * 1024 ** 3;
const E2E_MEMORY_CEILING = 6 * 1024 ** 3;

// Playwright's JSON report names paths as the container saw them (/work/...). Brought back to the
// host they must name the checkout, or everything keyed on them — the scenario join above all —
// finds nothing ("did not run" for every test that did).
const rehomed = (root) => (value) =>
  typeof value === "string" &&
  (value === CONTAINER_WORKSPACE || value.startsWith(`${CONTAINER_WORKSPACE}/`))
    ? path.join(root, path.relative(CONTAINER_WORKSPACE, value))
    : value;

export function rehomeResults(report, root) {
  const rehome = rehomed(root);
  if (report.config) {
    report.config.rootDir = rehome(report.config.rootDir);
    report.config.configFile = rehome(report.config.configFile);
    for (const project of report.config.projects ?? []) {
      project.testDir = rehome(project.testDir);
      project.outputDir = rehome(project.outputDir);
    }
  }
  return report;
}

// The smoke report the same way, with the commit it is about: the workspace is a copy of the files,
// without the repository, so only the host can say.
export function rehomeSmoke(report, root, source) {
  const rehome = rehomed(root);
  const evidence = report.evidence && Object.fromEntries(Object.entries(report.evidence).map(([name, file]) => [name, rehome(file)]));
  return {
    ...report,
    dist: rehome(report.dist),
    source,
    ...(report.screenshot ? { screenshot: rehome(report.screenshot) } : {}),
    ...(evidence ? { evidence } : {}),
  };
}

function installCommand(config) {
  return config.e2e?.install ??
    (config.packageManager === "npm" ? "npm ci --no-audit --no-fund" : "pnpm install --frozen-lockfile");
}

// The runner's own flags, and everything else passed through to `playwright test` untouched.
export function e2eArguments(argv) {
  // --prebuilt DIR: copy an already-built output (CI's checked artifact) into the workspace and
  // tell the suite not to rebuild it, so the container tests the bytes that ship.
  const prebuiltIndex = argv.indexOf("--prebuilt");
  const prebuilt = prebuiltIndex >= 0 ? argv[prebuiltIndex + 1] : null;
  // --timezone / --locale: the whole suite in another environment (harnessPlaywright reads them).
  const valued = new Map();
  for (const name of ["--prebuilt", "--timezone", "--locale"]) {
    const index = argv.indexOf(name);
    if (index < 0) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} needs a ${name === "--prebuilt" ? "directory" : "value"}.`);
    valued.set(index, name).set(index + 1, name);
  }
  const withSmoke = argv.includes("--with-smoke");
  if (withSmoke && !prebuilt) throw new Error("--with-smoke checks a build: name it with --prebuilt DIR.");
  return {
    check: argv.includes("--check"),
    withSmoke,
    updateSnapshots: argv.includes("--update-snapshots"),
    forceResources: argv.includes("--force-resources"),
    prebuilt,
    timezone: argv.includes("--timezone") ? argv[argv.indexOf("--timezone") + 1] : null,
    locale: argv.includes("--locale") ? argv[argv.indexOf("--locale") + 1] : null,
    playwrightArgs: argv.filter(
      (arg, index) => !["--update-snapshots", "--force-resources", "--with-smoke", "--check"].includes(arg) && !valued.has(index),
    ),
  };
}

// `web-harness e2e --check`: is the machine that runs the container ready? Seconds, so a gate can
// ask before it spends minutes on anything else.
async function readiness({ remote, docker, image, need }) {
  const host = remote ? await remote.inspect() : null;
  if (!remote) await docker(["info", "--format", "{{.ServerVersion}}"]);
  const present = await (remote ? remote.podman : docker)(["image", "inspect", "--format", "{{.Id}}", image]).then(() => true, () => false);
  const budget = await checkBudget({ docker: remote?.podman ?? docker, need, label: "Container E2E", image, memory: host?.memory });
  console.log(
    [
      remote ? `${remote.host}: Podman ${host.version}, ${host.cpus} CPUs` : "This machine's Docker answers",
      `${(budget.usable / 1024 ** 3).toFixed(1)} GiB usable`,
      present ? "image present" : `image to be pulled (${image})`,
      ...(remote ? [host.busy ? "another container run holds it, so a run would wait" : "free"] : []),
    ].join("; ") + ".",
  );
}

// `web-harness smoke --container` comes here with `smokeOnly`: the same container, without the suite.
export async function main(argv, { smokeOnly = false, smokeOutput = SMOKE_OUTPUT } = {}) {
  const host = remoteHost();
  const remote = host ? remoteEngine(host) : null;
  try {
    await containerRun(argv, { remote, smokeOnly, smokeOutput });
  } catch (error) {
    if (!(error instanceof RemoteFailure)) throw error;
    console.error(error.message);
    process.exitCode = error.status;
  } finally {
    await remote?.release();
  }
}

async function containerRun(argv, { remote, smokeOnly, smokeOutput }) {
  const config = await loadConfig();
  const root = config.root;
  const e2e = {
    config: "playwright.config.ts",
    prepare: [],
    snapshots: ["tests/e2e"],
    report: "playwright-report",
    ...config.e2e,
  };
  const { check, withSmoke, updateSnapshots, prebuilt, forceResources, timezone, locale, playwrightArgs } = e2eArguments(argv);
  const smoke = smokeOnly || withSmoke;
  const label = smokeOnly ? "Container smoke" : "Container E2E";
  const buildDigest = prebuilt ? await directoryDigest(path.resolve(root, prebuilt)) : null;
  const dockerOutput = (args) => run("docker", args, { cwd: root });
  const require = createRequire(path.join(config.playwrightFrom, "package.json"));
  const playwrightVersion = require("playwright/package.json").version;
  const image = imageFor(playwrightVersion);
  const dockerNetwork = process.env.WEB_HARNESS_E2E_NETWORK;
  if (dockerNetwork && !["host", "bridge"].includes(dockerNetwork))
    throw new Error("WEB_HARNESS_E2E_NETWORK must be host or bridge.");
  // A container overrun must kill the container, not the host. By default the bound is what the
  // host can spare right now (at most 6 GiB, at least 3 GiB), after running harness containers'
  // possible growth and a margin; an explicit WEB_HARNESS_E2E_MEMORY is still checked against it.
  // Playwright otherwise defaults to half the logical cores.
  const requested = process.env.WEB_HARNESS_E2E_MEMORY;
  const need = requested ? parseSize(requested) : E2E_MEMORY_FLOOR;
  if (check) return readiness({ remote, docker: dockerOutput, image, need });
  const timeout = Number(process.env.WEB_HARNESS_E2E_TIMEOUT ?? 3600);
  if (!Number.isInteger(timeout) || timeout < 1) throw new Error("WEB_HARNESS_E2E_TIMEOUT is a number of seconds.");
  // Reports of an earlier run must not pass for this one's if it dies early.
  if (smoke) await rm(path.join(root, smokeOutput, "report.json"), { force: true });
  let lost;
  await remote?.acquire((message) => {
    lost = message;
    remote.kill("SIGTERM");
  });
  const far = await remote?.inspect();
  const probe = await checkBudget({
    docker: remote?.podman ?? dockerOutput,
    need,
    label,
    force: forceResources,
    image,
    memory: far?.memory,
  });
  const dockerMemory =
    requested ??
    `${Math.floor(Math.min(E2E_MEMORY_CEILING, Math.max(E2E_MEMORY_FLOOR, probe.usable - probe.margin)) / 1024 ** 2)}m`;
  if (probe.forced) console.error(describeBudget(probe, `${label} (forced)`));
  // Docker refuses --cpus above the host's core count, and CI runners vary: a private repo's
  // GitHub-hosted runner has 2 cores where a public one has 4. Clamp the default to what exists.
  const dockerCpus = process.env.WEB_HARNESS_E2E_CPUS ?? String(Math.min(4, far?.cpus ?? availableParallelism()));
  const callerSetWorkers = playwrightArgs.some(
    (arg) => arg === "--workers" || arg === "-j" || /^(--workers|-j)=/.test(arg),
  );
  const temporaryRoot = await makeWorkspaceRoot(`wh-e2e-${config.name}-`);
  const workspace = path.join(temporaryRoot, path.basename(CONTAINER_WORKSPACE));
  const containerName = `wh-e2e-${config.name}-${process.pid}`;
  let activeDocker;
  let testStarted = false;
  let interruptedBy;
  let exitStatus = 0;
  const interruptionStatus = () => (interruptedBy === "SIGINT" ? 130 : 143);
  const assertNotInterrupted = () => {
    if (interruptedBy)
      throw new DockerFailure(`Container run interrupted by ${interruptedBy}.`, interruptionStatus());
  };

  function docker(args, message, { cleanup = false } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn("docker", args, { cwd: root, stdio: cleanup ? "ignore" : "inherit" });
      activeDocker = child;
      child.on("error", (error) => {
        activeDocker = undefined;
        reject(new DockerFailure(`Docker is required for container E2E: ${error.message}`, 1));
      });
      child.on("close", (status) => {
        activeDocker = undefined;
        if (status === 0) resolve();
        else reject(new DockerFailure(message, status || 1));
      });
    });
  }
  const handleSignal = (signal) => {
    if (interruptedBy) return;
    interruptedBy = signal;
    activeDocker?.kill(signal);
    remote?.kill(signal);
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));

  function gitWorkingTreeFiles() {
    return new Promise((resolve, reject) => {
      const child = spawn(
        "git",
        ["ls-files", "--cached", "--modified", "--others", "--exclude-standard", "-z"],
        { cwd: root, stdio: ["ignore", "pipe", "inherit"] },
      );
      const chunks = [];
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.on("error", reject);
      child.on("close", (status) => {
        if (status !== 0) return reject(new Error("Unable to enumerate the Git working tree."));
        resolve(Buffer.concat(chunks).toString("utf8").split("\0").filter(Boolean));
      });
    });
  }

  async function copyWorkingTree() {
    for (const relative of new Set(await gitWorkingTreeFiles())) {
      const source = path.resolve(root, relative);
      const destination = path.resolve(workspace, relative);
      if (
        !source.startsWith(`${root}${path.sep}`) ||
        !destination.startsWith(`${workspace}${path.sep}`)
      )
        throw new Error(`Refusing to copy a path outside the working tree: ${relative}`);
      try {
        await access(source);
      } catch {
        continue; // deleted in the working tree
      }
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(source, destination, { force: true });
    }
  }

  async function pngSnapshots(base) {
    const snapshots = new Set();
    for (const directory of e2e.snapshots) {
      const parent = path.join(base, directory);
      let entries;
      try {
        entries = await readdir(parent, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.endsWith("-snapshots")) continue;
        for (const file of await readdir(path.join(parent, entry.name), { withFileTypes: true }))
          if (file.isFile() && file.name.endsWith(".png"))
            snapshots.add(path.join(directory, entry.name, file.name));
      }
    }
    return snapshots;
  }

  async function syncSnapshots() {
    const [updated, existing] = await Promise.all([pngSnapshots(workspace), pngSnapshots(root)]);
    for (const relative of existing)
      if (!updated.has(relative)) await rm(path.join(root, relative), { force: true });
    for (const relative of updated) {
      await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await cp(path.join(workspace, relative), path.join(root, relative), { force: true });
    }
  }

  // A remote container has no bind mount: fetch what it wrote before it is removed. A run that
  // passed without leaving its report did not prove anything.
  async function collect(paths) {
    const reports = [...(smoke ? [SMOKE_OUTPUT] : []), ...(smokeOnly ? [] : ["e2e-results.json", e2e.report])];
    const missing = await remote.collect({
      name: containerName,
      workspace,
      directory: CONTAINER_WORKSPACE,
      paths: paths ?? reports,
    });
    if (!exitStatus && missing.length) throw new Error(`${missing.join(", ")} did not come back from ${remote.host}.`);
  }

  async function copySmoke() {
    const source = path.join(workspace, SMOKE_OUTPUT);
    const report = await readFile(path.join(source, "report.json"), "utf8").then(JSON.parse, () => null);
    if (!report) return; // it never got as far as the smoke
    const destination = path.join(root, smokeOutput);
    await rm(destination, { recursive: true, force: true });
    await cp(source, destination, { recursive: true });
    const text = JSON.stringify(rehomeSmoke(report, root, await sourceIdentity(root)), null, 2)
      .replaceAll(path.join(root, SMOKE_OUTPUT), destination);
    await writeFile(path.join(destination, "report.json"), `${text}\n`);
  }

  async function copyReport() {
    try {
      const report = JSON.parse(await readFile(path.join(workspace, "e2e-results.json"), "utf8"));
      // Which bytes these results are about: the prebuilt artifact's digest, when there was one.
      report.webHarness = { buildDigest, prebuilt, timezone, locale };
      await writeFile(
        path.join(root, "e2e-results.json"),
        JSON.stringify(rehomeResults(report, root), null, 2) + "\n",
      );
    } catch (error) {
      // The run died before the reporter wrote anything: say so rather than leave stale results.
      if (error.code !== "ENOENT") throw error;
      await rm(path.join(root, "e2e-results.json"), { force: true });
    }
    const source = path.join(workspace, e2e.report);
    try {
      await access(source);
    } catch {
      return;
    }
    const destination = path.join(root, e2e.report);
    await rm(destination, { recursive: true, force: true });
    await cp(source, destination, { recursive: true, force: true });
  }

  try {
    console.log(
      `Playwright ${playwrightVersion}; image ${image}; ${remote ? `on ${remote.host}; ` : ""}memory ${dockerMemory}; cpus ${dockerCpus}` +
        (smokeOnly ? "" : `; workers ${callerSetWorkers ? "caller-set" : 1}`),
    );
    if (remote) await remote.pull(image);
    else await docker(["pull", image], `Required Playwright image is unavailable: ${image}`);
    assertNotInterrupted();
    await copyWorkingTree();
    if (prebuilt) {
      const relative = path.relative(root, path.resolve(root, prebuilt));
      if (relative.startsWith("..") || path.isAbsolute(relative))
        throw new Error("--prebuilt must be inside the repository.");
      await cp(path.join(root, relative), path.join(workspace, relative), { recursive: true });
    }
    assertNotInterrupted();
    const command = [
      "set -eu",
      // A pnpm shim through corepack keeps the lockfile's pnpm major. Images with Node 25 or later
      // (v1.64.1-noble as republished on 2026-11-01) no longer ship corepack, so it is installed
      // under /tmp: the container runs as the caller, who cannot write Node's global prefix.
      "if ! command -v corepack >/dev/null 2>&1; then",
      "  npm install --silent --no-audit --no-fund --prefix /tmp/corepack corepack",
      "  export PATH=/tmp/corepack/node_modules/.bin:$PATH",
      "fi",
      "mkdir -p /tmp/pnpm-bin",
      String.raw`printf '%s\n' '#!/bin/sh' 'exec corepack pnpm "$@"' > /tmp/pnpm-bin/pnpm`,
      "chmod +x /tmp/pnpm-bin/pnpm",
      "export PATH=/tmp/pnpm-bin:$PATH",
      installCommand(config),
      ...(smoke ? [`npx --no-install web-harness smoke --dist ${JSON.stringify(path.relative(root, path.resolve(root, prebuilt)))}`] : []),
      ...(smokeOnly ? [] : e2e.prepare),
      ...(smokeOnly ? [] : [`npx --no-install playwright test --config ${JSON.stringify(e2e.config)} --reporter=list,html,json${updateSnapshots ? " --update-snapshots" : ""}${callerSetWorkers ? "" : " --workers=1"} "$@"`]),
    ].join("\n");
    const environment = {
      CI: "1",
      // The canonical environment: suites gate pixel baselines on this, so screenshots are
      // only ever compared where they were taken.
      WEB_HARNESS_CONTAINER: "1",
      // JSON results come back beside the HTML report, for `web-harness scenarios --results`.
      PLAYWRIGHT_JSON_OUTPUT_NAME: `${CONTAINER_WORKSPACE}/e2e-results.json`,
      ...(prebuilt ? { WEB_HARNESS_PREBUILT: "1" } : {}),
      ...(timezone ? { WEB_HARNESS_TIMEZONE: timezone } : {}),
      ...(locale ? { WEB_HARNESS_LOCALE: locale } : {}),
      HOME: "/tmp",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    };
    const argumentsInside = ["bash", "-lc", command, "web-harness-e2e", ...playwrightArgs];
    testStarted = true;
    if (remote)
      await remote.run({
        name: containerName,
        project: config.name,
        packageManager: config.packageManager,
        workspace,
        directory: CONTAINER_WORKSPACE,
        image,
        memory: dockerMemory,
        cpus: dockerCpus,
        network: dockerNetwork,
        slice: far.slice,
        timeout,
        env: environment,
        command: argumentsInside,
        message: `${label} failed.`,
      });
    else
    await docker(
      [
        "run",
        "--rm",
        "--init",
        "--ipc=host",
        "--memory",
        dockerMemory,
        // Equal swap disables swap for the container: Docker otherwise grants twice the bound.
        "--memory-swap",
        dockerMemory,
        "--cpus",
        dockerCpus,
        ...(dockerNetwork ? ["--network", dockerNetwork] : []),
        "--name",
        containerName,
        "--user",
        `${process.getuid()}:${process.getgid()}`,
        ...Object.entries(environment).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
        "-v",
        `${workspace}:${CONTAINER_WORKSPACE}`,
        "-w",
        CONTAINER_WORKSPACE,
        image,
        ...argumentsInside,
      ],
      `${label} failed.`,
    );
    assertNotInterrupted();
    if (updateSnapshots) {
      if (remote) await collect(e2e.snapshots);
      await syncSnapshots();
      console.log("Updated PNG baselines copied from the canonical container.");
    }
  } catch (error) {
    if (!(error instanceof DockerFailure || error instanceof RemoteFailure)) throw error;
    console.error(lost ?? error.message);
    exitStatus = error.status;
  } finally {
    if (testStarted) {
      try {
        if (remote) await collect();
        if (smoke) await copySmoke();
        if (!smokeOnly) await copyReport();
      } catch (error) {
        console.error(`Unable to copy Playwright report: ${error.message}`);
        exitStatus ||= 1;
      }
    }
    if (remote)
      await remote.remove(containerName).catch((error) => {
        console.error(`Unable to remove the container on ${remote.host}: ${error.message}`);
      });
    else
      await docker(["rm", "--force", containerName], "Unable to remove container.", {
        cleanup: true,
      }).catch(() => {});
    await rm(temporaryRoot, { recursive: true, force: true });
    if (interruptedBy) exitStatus = interruptionStatus();
  }
  if (exitStatus) process.exitCode = exitStatus;
}
