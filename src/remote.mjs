import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { parseMeminfo } from "./resources.mjs";

// Container runs on another machine: WEB_HARNESS_REMOTE names an SSH destination whose Podman runs
// the container instead of this machine's Docker. The app, its tests and the browser all travel in
// that one container, so the page is still served from 127.0.0.1 (service workers and cross-origin
// isolation need that) and no test waits on the network between the machines.
//
// The remote needs Linux, bash, flock and Podman; nothing of the harness is installed there. Its
// containers get no bind mount (the paths are this machine's): the workspace is copied in, and the
// results are copied out. Every command is its own SSH connection, so an interrupted run leaves no
// tunnel behind.

const LABEL = "web-harness.remote";
// Packages stay on the remote between runs, in a volume; everything else is thrown away with the
// container. pnpm has to be told: it moves its store off a file system the project is not on. It
// reads pnpm_config_*, and npm_config_* before v11.
const STORES = {
  pnpm: { directory: "/tmp/pnpm-store", settings: ["pnpm_config_store_dir", "npm_config_store_dir"] },
  npm: { directory: "/tmp/.npm", settings: ["npm_config_cache"] },
};
const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
const HEARTBEAT = 15_000;

export class RemoteFailure extends Error {
  constructor(message, status = 1) {
    super(message);
    this.status = status;
  }
}

export function remoteHost(env = process.env) {
  const host = env.WEB_HARNESS_REMOTE;
  if (!host) return null;
  if (!/^[\w[][\w.@:%[\]-]*$/.test(host))
    throw new Error("WEB_HARNESS_REMOTE must be an SSH destination, such as user@host.");
  return host;
}

// ssh hands the remote login shell one string, whatever shell that is.
export const shellCommand = (words) =>
  words
    .map((word) => (/^[\w@%:,./-][\w@%:,./=+-]*$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`))
    .join(" ");

const LOCK_FILE = 'lock=${XDG_RUNTIME_DIR:-/tmp}/web-harness-container.lock';
// One run at a time on the remote, whichever machine or project asks. The lock lasts as long as
// this machine keeps writing to it: when the connection closes, or stays silent for a minute
// because this machine died, the remote lets go.
const HOLD = `${LOCK_FILE}
exec 9>"$lock" || exit 1
flock -n 9 || { echo waiting; flock 9; }
echo locked
while read -r -t 60 _; do :; done`;
const PROBE = `command -v flock >/dev/null || { echo "flock is not installed" >&2; exit 1; }
${LOCK_FILE}
if flock -n "$lock" true; then echo free; else echo busy; fi
cat /proc/meminfo`;

export function remoteEngine(host, { stdio = "inherit" } = {}) {
  let active;
  let lock;

  const ssh = (words, options) => spawn("ssh", [...SSH, host, shellCommand(words)], options);
  const settled = (child) =>
    new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });

  // A command's output. ssh itself exits 255: that is the connection, not the command.
  async function output(words) {
    const child = ssh(words, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const status = await settled(child);
    if (status === 255) throw new RemoteFailure(`Cannot reach ${host} over SSH: ${stderr.trim() || "no answer"}`);
    if (status !== 0) throw new RemoteFailure(`${host}: ${words.slice(0, 2).join(" ")} failed (${status}): ${stderr.trim()}`);
    return stdout.trim();
  }
  const podman = (args) => output(["podman", ...args]);

  // A command whose output is the user's to read; an interrupt reaches it through kill().
  async function stream(words, message, { input } = {}) {
    const child = ssh(words, { stdio: [input ? "pipe" : "ignore", stdio, stdio] });
    active = child;
    try {
      if (input) {
        input.stdout.on("error", () => {});
        child.stdin.on("error", () => {});
        input.stdout.pipe(child.stdin);
      }
      // Once the remote side has gone, nothing reads what the local side still has to say.
      const sent = settled(child).finally(() => input?.kill());
      const [status, fed] = await Promise.all([sent, input ? settled(input) : 0]);
      if (status === 255) throw new RemoteFailure(`${message} The connection to ${host} failed.`);
      if (status || fed) throw new RemoteFailure(message, status || fed);
    } finally {
      active = undefined;
    }
  }

  // What the remote can give a container. Limits it cannot enforce would leave a runaway suite
  // free to take the machine down, so that is a refusal.
  async function inspect() {
    const [info, probe] = await Promise.all([
      podman(["info", "--format", "json"]).then(JSON.parse),
      output(["bash", "-c", PROBE]),
    ]);
    const missing = ["cpu", "memory"].filter((name) => !info.host.cgroupControllers?.includes(name));
    if (missing.length)
      throw new RemoteFailure(`${host} cannot limit a container's ${missing.join(" and ")}: its Podman user has no such cgroup controller.`);
    const [state, ...meminfo] = probe.split("\n");
    return {
      version: info.version.Version,
      cpus: info.host.cpus,
      memory: parseMeminfo(meminfo.join("\n")),
      busy: state === "busy",
      // The user services of a systemd host run in app.slice; background.slice has under a third
      // of its CPU weight, so whatever else the machine does goes first.
      slice: info.host.cgroupManager === "systemd" && info.host.security?.rootless ? "background.slice" : null,
    };
  }

  async function acquire(onLost) {
    const child = ssh(["bash", "-c", HOLD], { stdio: ["pipe", "pipe", "inherit"] });
    child.stdin.on("error", () => {});
    const beat = setInterval(() => child.stdin.write("\n"), HEARTBEAT);
    lock = { child, beat, released: false };
    const held = lock;
    await new Promise((resolve, reject) => {
      let seen = "";
      child.stdout.on("data", (chunk) => {
        seen += chunk;
        if (seen.startsWith("waiting") && !held.told) {
          held.told = true;
          console.error(`Another container run holds ${host}; waiting for it.`);
        }
        if (/^locked$/m.test(seen)) {
          held.held = true;
          resolve();
        }
      });
      child.once("error", reject);
      child.once("close", () => {
        clearInterval(beat);
        if (!held.held) reject(new RemoteFailure(`Cannot take the container lock on ${host}.`));
        else if (!held.released) onLost?.(`The connection holding the lock on ${host} was lost.`);
      });
    });
    // Whoever left a container here has let go of the lock, so nothing is still using it.
    const stale = (await podman(["ps", "-aq", "--filter", `label=${LABEL}`])).split("\n").filter(Boolean);
    if (stale.length) await podman(["rm", "--force", "--time", "2", ...stale]);
  }

  async function release() {
    if (!lock) return;
    const { child, beat } = lock;
    lock.released = true;
    lock = undefined;
    clearInterval(beat);
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) await settled(child).catch(() => {});
  }

  return {
    host,
    podman,
    inspect,
    acquire,
    release,
    kill: (signal) => active?.kill(signal),

    async pull(image) {
      if (await podman(["image", "exists", image]).then(() => true, (error) => (error.message.startsWith("Cannot reach") ? Promise.reject(error) : false)))
        return;
      await stream(["podman", "pull", image], `Required Playwright image is unavailable on ${host}: ${image}.`);
    },

    // Copy the workspace in and run the command, attached. The workspace folder is named like
    // `directory`, where it goes. `timeout` ends the container on the
    // remote even when this machine is no longer there to do it.
    async run({ name, project, packageManager, workspace, directory, image, memory, cpus, network, slice, timeout, env, command, message }) {
      const store = STORES[packageManager];
      await podman([
        "create",
        "--name", name,
        "--label", `${LABEL}=${project}`,
        "--init",
        "--shm-size", "1g",
        "--memory", memory,
        "--memory-swap", memory,
        "--cpus", cpus,
        "--pids-limit", "4096",
        "--timeout", String(timeout),
        ...(slice ? ["--cgroup-parent", slice] : []),
        ...(network ? ["--network", network] : []),
        ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        ...(store
          ? ["-v", `web-harness-${packageManager}:${store.directory}`, ...store.settings.flatMap((key) => ["-e", `${key}=${store.directory}`])]
          : []),
        "-w", directory,
        image,
        ...command,
      ]);
      // COPYFILE_DISABLE: macOS's tar otherwise adds an AppleDouble file beside each file.
      // The archive carries the directory itself: Podman unpacks only into one that exists, and the
      // container's working directory does not before its first start.
      const pack = spawn("tar", ["-cf", "-", "-C", path.dirname(workspace), path.basename(workspace)], {
        stdio: ["ignore", "pipe", "inherit"],
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      await stream(["podman", "cp", "-", `${name}:${path.posix.dirname(directory)}`], `Cannot copy the workspace to ${host}.`, { input: pack });
      await stream(["podman", "start", "--attach", name], message);
    },

    // Bring paths (relative to the container's directory) back into the workspace, replacing what
    // is there. Returns the ones the container does not have.
    async collect({ name, workspace, directory, paths }) {
      const missing = [];
      for (const relative of paths) {
        const target = path.join(workspace, relative);
        await rm(target, { recursive: true, force: true });
        await mkdir(path.dirname(target), { recursive: true });
        const child = ssh(["podman", "cp", `${name}:${path.posix.join(directory, relative)}`, "-"], {
          stdio: ["ignore", "pipe", "ignore"],
        });
        const unpack = spawn("tar", ["-xf", "-", "-C", path.dirname(target)], { stdio: ["pipe", "ignore", "ignore"] });
        unpack.stdin.on("error", () => {});
        child.stdout.pipe(unpack.stdin);
        const [sent, unpacked] = await Promise.all([settled(child), settled(unpack)]);
        if (sent || unpacked) {
          await rm(target, { recursive: true, force: true });
          missing.push(relative);
        }
      }
      return missing;
    },

    remove: (name) => podman(["rm", "--force", "--time", "2", "--ignore", name]),
  };
}
