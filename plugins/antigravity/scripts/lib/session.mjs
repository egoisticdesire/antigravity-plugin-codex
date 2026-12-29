import { historyScope, survivingLocation } from "./journal.mjs";
import { sessionDirectory } from "./notice.mjs";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { profileHome } from "./gate.mjs";
import { checkoutBoundary, directoryIdentity } from "./fs.mjs";
import { runTool } from "./jobs.mjs";

// Private Unix IPC keeps active jobs reachable across stdio restarts.
// The journal separately stores the results of named jobs in the Codex profile.
const startupMs = 5000;
const retryMs = 50;
const maxAttempts = 8;
const digest = value => createHash("sha256").update(value).digest("hex").slice(0, 32);

function endpoint() {
  // A named worker inherits the first client's CLI and Git environment.
  // Codex assigns a new call ID to every shell invocation in the same thread.
  const environment = Object.keys(process.env).sort()
    .filter(key => !["_", "SHLVL", "OLDPWD", "PWD", "CODEX_TOOL_CALL_ID"].includes(key))
    .map(key => [key, process.env[key]]);
  const profile = digest(JSON.stringify([profileHome(), import.meta.url, process.execPath, environment]));
  const dir = sessionDirectory();
  return path.join(dir, profile + ".sock");
}

function connect(address, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: address, signal });
    socket.once("error", reject);
    socket.once("connect", () => resolve(socket));
  });
}

// Coalesce only the cold start. Keep connections, abort signals and job
// submissions independent even when multiple calls first see ENOENT.
const starting = new Map();
function start(address) {
  if (!starting.has(address)) {
    const launch = startWorker(address).finally(() => starting.delete(address));
    starting.set(address,launch);
  }
  return starting.get(address);
}

function startWorker(address) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL("./session-worker.mjs", import.meta.url), [address], {
      detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: []
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Antigravity session startup timed out."));
    }, startupMs);
    child.once("error", reject);
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Antigravity session startup failed."));
    });
    child.once("message", status => {
      clearTimeout(timer);
      child.unref();
      if (status === "ready" || status === "busy") resolve(status);
      else {
        const code = status && typeof status === "object" && "code" in status && status.code;
        const detail = typeof code === "string" && /^E[A-Z0-9_]+$/.test(code) ? " (" + code + ")" : "";
        reject(new Error("Cannot start Antigravity session" + detail + "."));
      }
    });
  });
}

async function open(signal) {
  const base = endpoint();
  // Only inspect the most recent socket. Crashed generations must not
  // consume the connection retry budget or displace a live successor.
  const dir = path.dirname(base);
  const prefix = path.basename(base) + ".";
  let generation = 0;
  for (const filename of fs.readdirSync(dir)) {
    if (!filename.startsWith(prefix)) continue;
    const match = /^(\d+)$/.exec(filename.slice(prefix.length));
    if (match) generation = Math.max(generation, Number(match[1]));
  }
  let file = generation ? base + "." + generation : base;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal.throwIfAborted();
    try {
      return await connect(file, signal);
    } catch (error) {
      if (error.code === "ECONNREFUSED") {
        // A crashed worker can leave a socket behind. Use its identity to
        // agree on a successor without unlinking a competing worker's socket.
        const stale = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        await delay(retryMs, undefined, { signal });
        if (!stale) continue;
        if (!stale.isSocket()) throw new Error("Invalid session socket.");
        try {
          return await connect(file, signal);
        } catch (retry) {
          if (retry.code === "ENOENT") continue;
          if (retry.code !== "ECONNREFUSED") throw retry;
          const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
          if (current?.ino === stale.ino && current.ctimeNs === stale.ctimeNs) {
            file = base + "." + ++generation;
          }
        }
      } else if (error.code === "ENOENT") {
        await start(file);
      } else throw error;
    }
  }
  throw new Error("Antigravity session unavailable. Check the private socket at " + file + ". No request was retried.");
}

// Pin the requested scope before reading a prompt or starting a cold worker.
export function pinRequestScope(name, args) {
  if (!path.isAbsolute(args.cwd)) throw new Error("Expected an absolute workspace directory.");
  let expected;
  try {
    expected = directoryIdentity(args.cwd);
    expected.scope = historyScope(expected);
  } catch (error) {
    if (!args.jobId || !["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    expected = { missing:true, parentScope:survivingLocation(args.cwd).scope };
  }
  if (name === "antigravity_review" || name === "antigravity_adversarial_review" ||
      (name === "antigravity_task" && args.readWorkspace)) {
    return { ...expected, boundary: checkoutBoundary(expected.root) };
  }
  return expected;
}

export function dispatchStop(route, root, sessionId, turnId, signal) {
  return exchange({stop: {root, sessionId, turnId}}, signal, path.join(sessionDirectory(false), route));
}

async function exchange(envelope, signal, address = undefined) {
  const socket = address ? await connect(address, signal) : await open(signal);
  let cancel;
  try {
    signal.throwIfAborted();
    socket.write(JSON.stringify(envelope) + "\n");
    // A successful write by the worker is not a receipt. Acknowledge only
    // after the full reply arrives, or the worker cancels an orphaned launch.
    socket.setEncoding("utf8");
    let data = "";
    let response;
    for await (const chunk of socket) {
      data += chunk;
      if (!response && data.endsWith("\n")) {
        response = JSON.parse(data);
        signal.throwIfAborted();
        // A private receipt can revoke this launch even if the original
        // workspace has been replaced while the batch awaits delivery.
        const revoke = response.receipt;
        if (revoke) {
          let sent = false;
          cancel = () => {
            if (sent) return;
            sent = true;
            void exchange({ revoke }, AbortSignal.timeout(startupMs)).catch(() => {});
          };
          signal.addEventListener("abort", cancel, { once: true });
        }
        socket.write("ack\n");
      }
    }
    if (!response) throw new Error("Antigravity session disconnected. Check status before retrying.");
    if (response.error) throw new Error(response.error);
    return response.value;
  } catch (error) {
    cancel?.();
    throw error;
  } finally {
    socket.destroy();
  }
}

export async function dispatch(name, args, signal, expected = undefined) {
  const approval = name === "antigravity_setup" && args.reviewGate === "approve";
  if (process.platform === "win32" || (!args.sessionId && !approval) || process.env.ANTIGRAVITY_AUDIT_ACTIVE) {
    return runTool(name, args, signal, expected);
  }
  return exchange({ name, args, expected:expected ?? pinRequestScope(name,args) }, signal);
}
