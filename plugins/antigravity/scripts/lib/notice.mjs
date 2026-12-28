import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { digest, profileHome } from "./gate.mjs";
import { checkoutIdentity } from "./fs.mjs";

export function sessionDirectory(create = true) {
  const uid = process.getuid();
  const parent = "/tmp";
  const stat = fs.statSync(parent);
  if (!(stat.mode & 0o1000) || stat.uid !== 0) throw new Error("Expected a sticky system temporary directory.");
  const dir = path.join(parent, "antigravity-" + uid);
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const owner = fs.lstatSync(dir);
  if (!owner.isDirectory() || owner.uid !== uid || (owner.mode & 0o077)) {
    throw new Error("Expected a private Antigravity session directory.");
  }
  return dir;
}

// Keep the socket path below the macOS byte limit, including the UUID.
const prefixLength = 28;
const probeTimeoutMs = 500;

function prefix(root, sessionId, keys = checkoutIdentity(root).keys) {
  const key = digest(JSON.stringify([profileHome(), root.root, root.key, sessionId, keys]));
  return "active-" + key.slice(0, prefixLength) + ".";
}

// A per-job listener proves liveness without ps or PID reuse. It accepts
// no instructions and closes automatically when the job finishes.
export async function advertise(job) {
  const server = net.createServer(socket => socket.destroy());
  try {
    const file = path.join(sessionDirectory(), prefix(job.workspace, job.sessionId, job.origin.keys) + job.jobId);
    await new Promise((resolve, reject) => {
      server.on("error", reject);
      server.listen(file, () => resolve(undefined));
    });
    void job.done.finally(() => server.close());
  } catch { /* A notice failure must not affect the launch. */ }
}

function reachable(file) {
  return new Promise(resolve => {
    const socket = net.createConnection(file);
    const finish = live => {
      socket.destroy();
      resolve(live);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(probeTimeoutMs, () => finish(false));
  });
}

export async function runningNotice(root, sessionId) {
  if (!sessionId || process.platform === "win32") return {};
  try {
    const start = prefix(root, sessionId);
    const dir = sessionDirectory(false);
    for (const file of fs.readdirSync(dir)) {
      if (!file.startsWith(start)) continue;
      const id = file.slice(start.length);
      if (!/^[a-f0-9-]{36}$/.test(id) || !await reachable(path.join(dir, file))) continue;
      if (prefix(root, sessionId) !== start) return {};
      return { systemMessage: "Antigravity job " + id + " is running. Check $antigravity:status or use $antigravity:cancel " + id + "." };
    }
  } catch { /* No discoverable worker. */ }
  return {};
}
