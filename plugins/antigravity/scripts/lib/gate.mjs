import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { checkoutBoundary, directoryIdentity } from "./fs.mjs";

// Codex can strip CODEX_HOME from the MCP environment while passing it to
// hooks. Resolve installed copies against the same cache path in both cases.
export function profileHome() {
  const plugin = fileURLToPath(new URL("../../", import.meta.url));
  const cache = path.resolve(plugin, "../../..");
  if (path.basename(cache) === "cache" && path.basename(path.dirname(cache)) === "plugins") {
    return path.resolve(cache, "../..");
  }
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

// Never store permission in the checkout or in the replaceable plugin cache.
// Use the exact workspace and its checkout identity, including linked worktrees.
export function reviewGate(workspace, action = "status") {
  return Boolean(gateMarker(workspace, action));
}

function gateMarker(workspace, action = "status") {
  const home = profileHome();
  if (!path.isAbsolute(home)) throw new Error("CODEX_HOME must be absolute.");
  const dir = path.join(home, "antigravity-review-gates");
  let boundary;
  try {
    boundary = checkoutBoundary(workspace.root);
  } catch (error) {
    if (action === "status") return false;
    throw error;
  }
  const repo = directoryIdentity(boundary.root);
  const key = createHash("sha256").update(JSON.stringify([workspace.root, workspace.key, repo.root, repo.key, boundary.key])).digest("hex");
  const flag = path.join(dir, key);
  if (action === "enable") fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!parent) return false;
  if (!parent.isDirectory() || (process.getuid && (parent.uid !== process.getuid() || (parent.mode & 0o022)))) {
    throw new Error("Expected a private review gate directory.");
  }
  // Empty marker directories avoid following links or parsing untrusted settings.
  if (action === "enable") {
    try { fs.mkdirSync(flag, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  } else if (action === "disable") {
    try {
      const generation = key + "." + digest(directoryIdentity(flag).key) + ".";
      fs.rmdirSync(flag);
      for (const file of fs.readdirSync(dir)) {
        if (!file.startsWith(generation) || !/^[a-f0-9]{64}(?:\.pending)?$/.test(file.slice(generation.length))) continue;
        try { fs.unlinkSync(path.join(dir, file)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const marker = fs.lstatSync(flag, { throwIfNoEntry: false });
  if (marker && !marker.isDirectory()) throw new Error("Invalid review gate marker.");
  return marker ? flag : null;
}

export const digest = text => createHash("sha256").update(text).digest("hex");

// Never expose the hook payload to the model. Only a hash of the host IDs
// can cross from a trusted prompt hook to setup and back to Stop.
export function gateTurn(input) {
  const ids = [input.session_id, input.turn_id];
  return ids.every(id => typeof id === "string" && id.trim()) ? digest(JSON.stringify(ids)) : null;
}

// Bind one decision to this gate generation. Re-enabling must invalidate
// outstanding approvals. Persist only a digest, never the reviewed material.
function decisionPath(workspace, turn) {
  if (!/^[a-f0-9]{64}$/.test(turn)) throw new Error("Missing review gate turn ID.");
  const flag = gateMarker(workspace);
  if (!flag) throw new Error("Review gate is disabled.");
  const marker = directoryIdentity(flag);
  return flag + "." + digest(marker.key) + "." + turn;
}

// Arm only turns that began with the gate enabled. A setup-only turn
// cannot require a decision that its prompt hook had no chance to request.
export function armGate(workspace, turn) {
  const pending = decisionPath(workspace, turn) + ".pending";
  try { fs.writeFileSync(pending, "", {flag:"wx", mode:0o600}); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
}

const routePattern = /^[a-f0-9]{32}\.sock(?:\.\d+)?$/;
// Socket names are reused after idle exit. An approval belongs only to
// the process that issued it, even if the next worker has the same path.
const generation = randomUUID();
const maxDecisionBytes = 192;

// Only route to the same private worker that handled the MCP approval.
// The hook can have a different launch environment from the MCP server.
export function gateRoute(workspace, turn) {
  const file = decisionPath(workspace, turn);
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile() || stat.size > maxDecisionBytes) throw new Error("Invalid gate decision.");
  const [, route] = fs.readFileSync(file, "utf8").split(":");
  if (route && !routePattern.test(route)) throw new Error("Invalid gate route.");
  return route;
}

export function prepareGate(workspace, turn, decision, worker = "") {
  if (decision !== "skip" && !/^[a-f0-9]{64}$/.test(decision)) throw new Error("Expected a snapshot digest.");
  const file = decisionPath(workspace, turn);
  if (!fs.existsSync(file + ".pending")) throw new Error("Gate turn is not active.");
  fs.writeFileSync(file, worker ? [decision, path.basename(worker), generation].join(":") : decision, { flag: "wx", mode: 0o600 });
}

export function takeDecision(workspace, turn) {
  const file = decisionPath(workspace, turn);
  try { fs.unlinkSync(file + ".pending"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {value: "missing", verify() {}};
  if (!stat.isFile() || stat.size > maxDecisionBytes) throw new Error("Invalid gate decision.");
  const [value, route, issuer] = fs.readFileSync(file, "utf8").split(":");
  fs.unlinkSync(file);
  return { value, issuer, route, verify() {
    if (route && issuer !== generation) throw new Error("Gate approval expired.");
    if (decisionPath(workspace, turn) !== file) throw new Error("Gate authorization changed.");
  } };
}
