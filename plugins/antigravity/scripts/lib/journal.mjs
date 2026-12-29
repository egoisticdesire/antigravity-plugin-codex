import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { checkoutBoundary, checkoutIdentity, directoryIdentity } from "./fs.mjs";
import { digest, profileHome } from "./gate.mjs";
import { getProcessIdentity, isProcessAlive } from "./process.mjs";
import { cliPath } from "./profiles.mjs";
import { sessionDirectory } from "./notice.mjs";

const jobName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const privateDirectory = 0o700;
const privateFile = 0o600;
const terminal = new Set(["completed", "failed", "cancelled"]);

/** Share jobs within one checkout, never across replacement or linked worktrees. */
export function historyLocation(workspace, executable = cliPath(false)) {
  const identity = [os.homedir(), executable];
  const {checkout,keys} = checkoutIdentity(workspace);
  return {executable, checkout, keys, scope:digest(JSON.stringify([...identity,...keys]))};
}

export function historyScope(workspace, executable = cliPath(false)) {
  return historyLocation(workspace, executable).scope;
}

/** Only the original worker may recover a vanished checkout inside another one. */
export function jobOrigin(workspace) {
  const origin = historyLocation(workspace);
  if (origin.checkout) {
    try {
      const parent = directoryIdentity(path.dirname(origin.checkout));
      const enclosing = historyLocation(parent,origin.executable);
      if (enclosing.checkout) return {...origin, enclosingScope:enclosing.scope};
    } catch {
      // An inaccessible outer repository disables this fallback only.
    }
  }
  return origin;
}

/** Pin the nearest surviving directory for exact-ID recovery during IPC. */
export function survivingLocation(cwd) {
  let current = path.dirname(cwd);
  for (;;) {
    let parentDirectory;
    try { parentDirectory = directoryIdentity(current); }
    catch (error) {
      const parent = path.dirname(current);
      if (parent === current || !["ENOENT","ENOTDIR"].includes(error.code)) throw error;
      current = parent;
      continue;
    }
    // Missing Git metadata must not expose the enclosing repository.
    return historyLocation(parentDirectory);
  }
}

export function recoverJob(args, expected, known) {
  const {cwd, jobId, sessionId} = args;
  const location = survivingLocation(cwd);
  if (expected?.missing && location.scope !== expected.parentScope) return;
  const job = known.get(jobId);
  if (!job) {
    if (!location.checkout || !sessionId || !jobName.test(jobId)) return;
    const [saved] = savedJobs(location.scope, sessionId, known, jobId);
    return saved?.originalCwd === cwd ? saved : undefined;
  }
  if (job.sessionId !== sessionId || job.originalCwd !== cwd || location.executable !== job.origin.executable) return;
  if (location.checkout) {
    if (location.scope === job.scope) return job;
    if (location.scope !== job.origin.enclosingScope) return;
  }
  // The entire checkout may have vanished. A remaining root with a
  // removed Git marker or a replacement directory is a different scope.
  if (!job.origin.checkout || !fs.lstatSync(job.origin.checkout,{throwIfNoEntry:false})) return job;
}

function checkPrivate(file, directory = false) {
  const stat = fs.lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile()) ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Expected private Antigravity history storage.");
  }
}

function outsideCheckout(home) {
  let current = home;
  while (!fs.lstatSync(current, {throwIfNoEntry:false})) {
    const parent = path.dirname(current);
    if (current === parent) throw new Error("Codex profile volume is unavailable.");
    current = parent;
  }
  try {
    checkoutBoundary(fs.realpathSync.native(current));
    throw new Error("Keep Codex history outside Git checkouts.");
  } catch (error) {
    if (error.code !== "NO_CHECKOUT") throw error;
  }
}

// Version changes must not break lookup. Never serialize the launch environment.
function storage(scope, sessionId, create = false) {
  if (!sessionId) return;
  const home = profileHome();
  if (!path.isAbsolute(home)) throw new Error("Expected an absolute Codex profile path.");
  const partition = digest(JSON.stringify([scope, sessionId]));
  // A Codex profile inside a checkout must not add feedback to the next Git snapshot.
  if (create) {
    outsideCheckout(home);
    fs.mkdirSync(home, {recursive:true, mode:privateDirectory});
    outsideCheckout(home);
  }
  if (!fs.lstatSync(home, {throwIfNoEntry:false})) return;
  // Resolve symlink/.. with filesystem semantics before path.join normalizes it.
  const base = path.join(fs.realpathSync.native(home), "antigravity-history");
  const directory = path.join(base, partition);
  for (const item of [base, directory]) {
    if (create) {
      try { fs.mkdirSync(item, {mode:privateDirectory}); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    if (!fs.lstatSync(item, {throwIfNoEntry:false})) return;
    checkPrivate(item, true);
    outsideCheckout(item);
  }
  return directory;
}

// Completions already in this worker's memory have advanced its counter.
// Include earlier workers' orders without trusting the wall clock.
export function observedOrder(job, known, order, directory = storage(job.scope,job.sessionId)) {
  if (!directory) return order;
  for (const id of fs.readdirSync(directory)) {
    if (!jobName.test(id) || known?.has(id)) continue;
    try {
      const prior = read(path.join(directory,id),"metadata");
      if (prior.jobId === id && prior.scope === job.scope && prior.sessionId === job.sessionId &&
          Number.isSafeInteger(prior.order) && prior.order > order && prior.order < Number.MAX_SAFE_INTEGER) {
        order = prior.order;
      }
    } catch {
      // Damage to another job must not prevent publication of this one.
    }
  }
  return order;
}

/** Publish immutable per-job files together. Status only reads the small metadata file. */
export function saveJob(job, known = undefined) {
  if (!job.sessionId || !jobName.test(job.jobId)) return;
  const directory = storage(job.scope, job.sessionId, true);
  job.order = observedOrder(job,known,job.order - 1,directory) + 1;
  const temporary = path.join(directory, "." + randomUUID());
  const { jobId, workspace, scope, originalCwd, sessionId, profile, kind, purpose, excerptReview, resumable,
    startedAt, finishedAt, order, status, digest, summary, error, result } = job;
  const metadata = { jobId, workspace, scope, originalCwd, sessionId, profile, kind, purpose, excerptReview, resumable,
    startedAt, finishedAt, order, status, digest, summary, error, cleanupWarning:job.cleanupWarning,
    result:result && {conversationId:result.conversationId, projectId:result.projectId, titleApplied:result.titleApplied} };
  fs.mkdirSync(temporary, {mode:privateDirectory});
  try {
    for (const [name, value] of [["metadata",metadata],["result",result ?? null]]) {
      fs.writeFileSync(path.join(temporary,name), JSON.stringify(value), {mode:privateFile, flag:"wx"});
    }
    fs.renameSync(temporary, path.join(directory, jobId));
  } finally {
    fs.rmSync(temporary, {recursive:true,force:true});
  }
}

function read(directory, name) {
  checkPrivate(directory, true);
  const file = path.join(directory, name);
  checkPrivate(file);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function savedJobs(scope, sessionId, known, reference = "") {
  const directory = storage(scope, sessionId);
  const jobs = [];
  if (!directory) return jobs;
  const exact = jobName.test(reference);
  for (const id of exact ? [reference] : fs.readdirSync(directory)) {
    if (!jobName.test(id) || !id.startsWith(reference) || known.has(id)) continue;
    const folder = path.join(directory, id);
    if (exact && !fs.lstatSync(folder, {throwIfNoEntry:false})) continue;
    const job = read(folder, "metadata");
    if (job.jobId !== id || job.scope !== scope || job.sessionId !== sessionId ||
        !terminal.has(job.status) || !job.workspace?.key || !job.finishedAt ||
        (job.status === "completed" && !job.result?.conversationId)) {
      throw new Error("Invalid saved Antigravity job.");
    }
    jobs.push({...job, folder});
  }
  return jobs;
}

export function fullResult(job) {
  if (!job.folder) return job.result;
  const result = read(job.folder, "result");
  if (result?.conversationId !== job.result?.conversationId) throw new Error("Saved conversation ID changed.");
  return result;
}

function processToken(pid) {
  const start = getProcessIdentity(pid, {env:{PATH:"/bin:/usr/bin"}});
  return start ? digest(start) : "unknown";
}

// One namespace per user, independent of the worker and journal availability.
function claimsDirectory() {
  if (process.platform !== "win32") return sessionDirectory();
  const folder = path.join(os.homedir(),"AppData","Local","antigravity-plugin-codex");
  outsideCheckout(folder);
  fs.mkdirSync(folder,{recursive:true,mode:privateDirectory});
  checkPrivate(folder,true);
  return folder;
}

function claimPath(scope, sessionId, conversationId) {
  const key = digest(JSON.stringify([scope, sessionId, conversationId]));
  return path.join(claimsDirectory(), ".claim-" + key);
}

function removeMarker(directory, name) {
  if (name) fs.rmSync(path.join(directory,name),{force:true});
  // A successor may have already published its own nonempty directory.
  try { fs.rmdirSync(directory); }
  catch (error) {
    if (!["ENOENT","ENOTEMPTY","EEXIST"].includes(error.code)) throw error;
  }
}

function ownerAlive(owner, token) {
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid < 1 || !token) throw new Error("Invalid conversation owner.");
  if (!isProcessAlive(pid)) return false;
  const current = processToken(pid);
  return current === "unknown" || token === "unknown" || current === token;
}

function occupied(directory, clean) {
  let entries;
  try {
    checkPrivate(directory,true);
    entries = fs.readdirSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  const [name] = entries;
  if (name) {
    const [owner, token, jobId, cli, cliToken] = name.split(".");
    if (entries.length !== 1 || !jobName.test(jobId)) {
      throw new Error("Invalid conversation claim.");
    }
    if (ownerAlive(owner,token) || (cli && ownerAlive(cli,cliToken))) return true;
  }
  if (clean) removeMarker(directory,name);
  return false;
}

export function conversationBusy(job) {
  return Boolean(job.sessionId && occupied(claimPath(job.scope,job.sessionId,job.result.conversationId),false));
}

const claimAttempts = 3;

/** Atomic publication selects one owner even if two workers resume simultaneously. */
export function claimConversation(job) {
  if (!job.sessionId || !job.conversationId) return;
  const directory = claimPath(job.scope,job.sessionId,job.conversationId);
  let name = process.pid + "." + processToken(process.pid) + "." + job.jobId;
  const prepared = fs.mkdtempSync(directory + "-");
  try {
    fs.writeFileSync(path.join(prepared,name), "", {flag:"wx",mode:privateFile});
    for (let attempt = 0; attempt < claimAttempts; attempt++) {
      try {
        fs.renameSync(prepared,directory);
        return {
          // Publish both process identities before the CLI receives a prompt.
          track(pid) {
            const submitted = name + "." + pid + "." + processToken(pid);
            fs.renameSync(path.join(directory,name),path.join(directory,submitted));
            name = submitted;
          },
          release() { removeMarker(directory,name); }
        };
      } catch (error) {
        if (!["EEXIST","ENOTEMPTY","EPERM","EACCES"].includes(error.code)) throw error;
        if (occupied(directory,true)) break;
      }
    }
    throw new Error("Conversation is busy.");
  } finally {
    fs.rmSync(prepared,{recursive:true,force:true});
  }
}
