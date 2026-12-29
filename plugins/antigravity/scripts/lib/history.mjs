import { directoryIdentity } from "./fs.mjs";
import { defaultWaitMs } from "./requests.mjs";
import { reviewGate } from "./gate.mjs";
import { claimConversation, conversationBusy, fullResult, historyScope, jobOrigin, observedOrder, recoverJob, savedJobs, saveJob } from "./journal.mjs";

const jobs = new Map();
const finishedIds = new Set();
const maxFinishedJobs = 64;
const recentLimit = 10;
let finishOrder = 0;

export function activeJobs() {
  return [...jobs.values()].filter(job => job.status === "running");
}

export function recordJob(job, previous = undefined, requestedId = undefined) {
  job.origin = jobOrigin(job.workspace);
  job.scope ??= job.origin.scope;
  if (job.scope !== job.origin.scope) throw new Error("Checkout or CLI changed before launch.");
  // Preserve the ordering seen at launch even if the archive goes offline.
  if (job.sessionId) {
    try { finishOrder = observedOrder(job,jobs,finishOrder); }
    catch { /* A temporary outage must not prevent a new local task. */ }
  }
  job.claim = claimConversation(job);
  if (previous) {
    try {
      // A different worker can finish and release the discussion while
      // this worker is loading the previous result or choosing a profile.
      const latest = resumeCandidate(job.workspace, job.sessionId, requestedId, job.originalCwd);
      if (latest?.jobId !== previous.jobId) throw new Error("Conversation changed. Check status before resuming.");
      finishOrder = Math.max(finishOrder, latest.order);
    } catch (error) {
      job.claim?.release();
      throw error;
    }
  }
  jobs.set(job.jobId, job);
}

export function finish(job, status) {
  job.status = status;
  job.finishedAt = new Date().toISOString();
  job.order = ++finishOrder;
  try { saveJob(job,jobs); }
  catch { job.historyWarning = "Could not save job history. Keep this session open."; }
  finishOrder = job.order;
  try { job.claim?.release(); }
  catch { job.historyWarning = "Could not release the saved conversation claim."; }
  // Only terminal jobs consume history capacity, in actual completion order.
  finishedIds.add(job.jobId);
  if (finishedIds.size > maxFinishedJobs) {
    const oldest = finishedIds.values().next().value;
    finishedIds.delete(oldest);
    jobs.delete(oldest);
  }
}

function visible(job, root, cwd) {
  // Scope pins the checkout root (the directory itself outside Git).
  // A recreated subfolder is valid. A redirected launch path is not.
  return job.originalCwd !== cwd || job.workspace.root === root.root;
}

function scopedJobs(scope, sessionId, reference = "", localOnly = false) {
  const local = [...jobs.values()].reverse().filter(job => job.sessionId === sessionId && job.scope === scope);
  return localOnly ? local : [...local, ...savedJobs(scope, sessionId, jobs, reference)];
}

function newest(a, b) {
  // Concurrent workers may publish the same order before either sees the other.
  return b.order - a.order || b.finishedAt.localeCompare(a.finishedAt) || b.jobId.localeCompare(a.jobId);
}

function latestFinished(items) {
  return items.filter(job => job.order).sort(newest)[0];
}

export function resumeCandidate(root, sessionId, id = undefined, cwd = root.root, items = undefined) {
  // Select the latest turn before checking its launch path. A hidden turn
  // cannot roll back the profile or suppress a later, visible continuation.
  const all = items ?? scopedJobs(historyScope(root), sessionId);
  // A redirected launch must neither expose its ID nor fall back to an
  // older discussion while a newer consultation is still running.
  if (id === undefined && all.some(job => runningTask(job) && !visible(job, root, cwd))) return;
  const completed = all.filter(job => job.kind !== "stop_review" && job.resumable !== false && job.status === "completed");
  const target = id ?? latestFinished(completed.filter(job => job.kind === "task" && !job.excerptReview))?.result.conversationId;
  if (!target) return;
  const latest = latestFinished(completed.filter(job => job.result.conversationId === target));
  if (latest && visible(latest, root, cwd)) return latest;
}

function runningTask(job) {
  // One-off tasks still block implicit routing until they finish.
  return job.status === "running" && job.kind === "task" && !job.excerptReview;
}

export function activeTask(root, sessionId, cwd = root.root, items = undefined) {
  const local = items ?? scopedJobs(historyScope(root), sessionId, "", true);
  return local.find(job => runningTask(job) && visible(job, root, cwd));
}

function continuation(conversationId) {
  if (!conversationId) return {};
  // Never turn arbitrary CLI output into a shell command.
  const safe = typeof conversationId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(conversationId);
  return { threadId: conversationId, ...(safe ? { resumeCommand: "agy --conversation " + conversationId } : {}) };
}

export function candidateInfo(root, sessionId, cwd = root.root, items = undefined) {
  const running = activeTask(root, sessionId, cwd, items);
  if (running) return { busy: true, jobId: running.jobId };
  const candidate = resumeCandidate(root, sessionId, undefined, cwd, items);
  if (!candidate) return null;
  const { conversationId } = candidate.result;
  return {
    jobId: candidate.jobId, conversationId, ...continuation(conversationId), ...candidate.profile,
    busy: activeJobs().some(job => job.conversationId === conversationId) || conversationBusy(candidate)
  };
}

export function report(job, includeResult = false, lookupCwd = job.originalCwd) {
  const { jobId, status, digest, profile, error, kind, purpose, startedAt, finishedAt } = job;
  const elapsedMs = Math.max(0, (finishedAt ? Date.parse(finishedAt) : Date.now()) - Date.parse(startedAt));
  const running = status === "running";
  const phase = running ? job.phase : status;
  const summary = job.summary;
  const next = running ? ["status", "result", "cancel"] : ["result"];
  const suffix = job.sessionId && /^[a-zA-Z0-9_.:-]+$/.test(job.sessionId) ? " --session-id " + job.sessionId : "";
  const cwd = job.originalCwd;
  const location = lookupCwd && /^[a-zA-Z0-9_./:-]+$/.test(lookupCwd) ? " --cwd " + lookupCwd : "";
  const followUps = lookupCwd === null ? [] : next.map(command => "$antigravity:" + command + " " + jobId + location + suffix);
  const conversationId = status === "completed" && kind !== "stop_review" ? job.result?.conversationId : undefined;
  return { jobId, cwd, followUpCwd:lookupCwd, sessionId: job.sessionId, conversationId, status, kind, purpose, phase, summary, followUps, startedAt, finishedAt, elapsedMs, digest, ...profile, error,
    ...(job.resumable === false ? { resumable: false } : continuation(conversationId)),
    ...(running && job.activity ? { activity: job.activity } : {}),
    ...(job.cleanupWarning ? {cleanupWarning:job.cleanupWarning} : {}),
    ...(job.historyWarning ? {historyWarning:job.historyWarning} : {}),
    ...(includeResult ? fullResult(job) : {}) };
}

/** A completed launch or cancellation cannot be undone when its path changes. */
export function settledReport(job, includeResult, lookupCwd = job.originalCwd) {
  const paths = new Set([lookupCwd, job.originalCwd, job.origin.checkout, job.workspace.root]);
  let missing = false;
  for (const cwd of paths) {
    if (!cwd) continue;
    try {
      const root = directoryIdentity(cwd);
      if (historyScope(root) === job.scope && visible(job,root,cwd)) return report(job,includeResult,cwd);
    } catch (error) {
      if (cwd === job.originalCwd && ["ENOENT","ENOTDIR"].includes(error.code)) missing = true;
    }
  }
  const {jobId,sessionId,originalCwd:cwd} = job;
  try {
    if (missing && recoverJob({jobId,sessionId,cwd},undefined,jobs) === job) {
      return report(job,includeResult,cwd);
    }
  } catch { /* A missing launch path may no longer be recoverable. */ }
  return report(job,includeResult,null);
}

// A promise cannot unsubscribe a timed-out poll. Attach once to each job
// and keep only callers that are still waiting for its completion.
const subscribers = new WeakMap();
function completionListeners(done) {
  let listeners = subscribers.get(done);
  if (!listeners) {
    listeners = new Set();
    subscribers.set(done, listeners);
    const notify = error => {
      subscribers.delete(done);
      for (const listener of listeners) listener(error);
      listeners.clear();
    };
    done.then(() => notify(undefined), notify);
  }
  return listeners;
}

async function waitFor(items, timeout, signal) {
  const running = items.filter(job => job.status === "running");
  if (!timeout || !running.length) return;
  signal.throwIfAborted();
  const subscriptions = running.map(job => completionListeners(job.done));
  let timer;
  let abort;
  let complete;
  try {
    await new Promise((resolve, reject) => {
      let remaining = subscriptions.length;
      complete = error => {
        if (error) reject(error);
        else if (--remaining === 0) resolve(undefined);
      };
      for (const listeners of subscriptions) listeners.add(complete);
      abort = () => resolve(undefined);
      timer = setTimeout(abort, timeout);
      signal.addEventListener("abort", abort, { once:true });
    });
    signal.throwIfAborted();
  } finally {
    for (const listeners of subscriptions) listeners.delete(complete);
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

/** Cancelling a poll leaves its background jobs running. */
export async function inspect(name, args, signal, expected = undefined) {
  const status = name === "antigravity_status";
  const cancel = name === "antigravity_cancel";
  if (args.all && args.jobId) throw new Error("Choose all or a specific job ID.");
  if (status && args.timeoutMs !== undefined && !args.wait) throw new Error("Set wait to use timeoutMs with status.");
  let job = jobs.get(args.jobId);
  let root;
  let scope;
  try {
    root = directoryIdentity(args.cwd);
  } catch (error) {
    // Only a known ID and the original spelling can address a vanished workspace.
    if (!args.jobId || !["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    job = recoverJob(args, expected, jobs);
    if (!job) throw new Error("Unknown job in this workspace.");
    root = job.workspace;
    scope = job.scope;
    if (expected?.missing) expected = undefined;
  }
  if (expected && (expected.root !== root.root || expected.key !== root.key)) {
    throw new Error("Workspace directory changed during lookup.");
  }
  scope ??= historyScope(root);
  if (expected?.scope && scope !== expected.scope) throw new Error("Git checkout boundary changed during lookup.");
  function verifyAfterWait() {
    let current;
    try { current = directoryIdentity(args.cwd); }
    catch (error) {
      if (!["ENOENT","ENOTDIR"].includes(error.code)) throw error;
      // An exact ID can still use its original launch path after removal.
      if (job && job.jobId === args.jobId && recoverJob(args,expected,jobs)?.scope === scope) return;
    }
    if (!current || current.root !== root.root || current.key !== root.key || historyScope(current) !== scope) {
      throw new Error("Workspace or CLI changed while waiting for the job.");
    }
  }
  // A damaged or unavailable archive must not prevent cancelling live work.
  const list = () => scopedJobs(scope, args.sessionId, args.jobId, cancel && !args.jobId);
  const accessible = item => visible(item, root, args.cwd);
  let all = job ? [job].filter(item => item.sessionId === args.sessionId && item.scope === scope) : list();
  let scoped = all.filter(accessible);
  const timeout = args.timeoutMs ?? defaultWaitMs;
  if (args.jobId) {
    // A redirected alias cannot make an ambiguous reference unique.
    job ??= all.find(item => item.jobId === args.jobId);
    if (!job) {
      const candidates = all.filter(item => item.jobId.startsWith(args.jobId));
      if (candidates.length > 1) throw new Error("Ambiguous job ID. Supply a longer prefix.");
      job = candidates[0];
    }
    if (!job || !scoped.includes(job)) throw new Error("Unknown job in this workspace.");
  } else if (status) {
    if (args.wait) {
      await waitFor(scoped, timeout, signal);
      verifyAfterWait();
      all = list();
      scoped = all.filter(accessible);
    }
    const running = scoped.filter(item => item.status === "running");
    const finished = scoped.filter(item => item.status !== "running").sort(newest);
    return {
      reviewGate: reviewGate(root), active: running.length, total: scoped.length,
      resumeCandidate: candidateInfo(root, args.sessionId, args.cwd, all),
      jobs: [...running, ...(args.all ? finished : finished.slice(0, recentLimit))].map(item => report(item, false, args.cwd))
    };
  } else if (cancel) {
    const running = all.filter(item => item.status === "running");
    if (running.length > 1) throw new Error("Multiple active jobs. Specify a job ID.");
    if (!running.length || !accessible(running[0])) throw new Error("No active job in this workspace.");
    job = running[0];
  } else {
    job = latestFinished(all);
    if (job && !accessible(job)) throw new Error("The latest job path changed. Select a visible job by ID.");
    if (!job) throw new Error("No finished job. Use status to find a running job ID.");
  }
  if (cancel && job.status === "running") {
    job.controller.abort();
    await job.done;
    return settledReport(job,false,args.cwd);
  } else if (!cancel && job.status === "running" && (!status || args.wait)) {
    await waitFor([job], timeout, signal);
    verifyAfterWait();
  }
  return report(job, name === "antigravity_result", args.cwd);
}
