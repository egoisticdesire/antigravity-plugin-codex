import { directoryIdentity } from "./fs.mjs";
import { defaultWaitMs } from "./requests.mjs";
import { reviewGate } from "./gate.mjs";

const jobs = new Map();
const maxJobs = 64;
const recentLimit = 10;
let finishOrder = 0;

export function activeJobs() {
  return [...jobs.values()].filter(job => job.status === "running");
}

export function recordJob(job) {
  // The concurrency cap is lower than the history cap, so a terminal job exists.
  if (jobs.size >= maxJobs) {
    const oldest = [...jobs.values()].filter(item => item.order).sort((a, b) => a.order - b.order)[0];
    jobs.delete(oldest.jobId);
  }
  jobs.set(job.jobId, job);
}

export function finish(job, status) {
  job.status = status;
  job.finishedAt = new Date().toISOString();
  job.order = ++finishOrder;
}

function matches(job, root, sessionId) {
  return job.sessionId === sessionId && job.workspace.root === root.root && job.workspace.key === root.key;
}

function latestFinished(items) {
  return items.filter(job => job.order).sort((a, b) => b.order - a.order)[0];
}

export function resumeCandidate(root, sessionId, id = undefined) {
  return latestFinished([...jobs.values()].filter(job =>
    matches(job, root, sessionId) && job.kind !== "stop_review" && job.status === "completed" &&
    (id === undefined ? job.kind === "task" && !job.excerptReview : job.result.conversationId === id)));
}

export function activeTask(root, sessionId) {
  return activeJobs().find(job => matches(job, root, sessionId) && job.kind === "task" && !job.excerptReview);
}

export function candidateInfo(root, sessionId) {
  const running = activeTask(root, sessionId);
  if (running) return { busy: true, jobId: running.jobId };
  const candidate = resumeCandidate(root, sessionId);
  if (!candidate) return null;
  const { conversationId } = candidate.result;
  return {
    jobId: candidate.jobId, conversationId, ...candidate.profile,
    busy: activeJobs().some(job => job.conversationId === conversationId)
  };
}

export function report(job, includeResult = false) {
  const { jobId, status, digest, profile, error, kind, purpose, startedAt, finishedAt } = job;
  const elapsedMs = Math.max(0, (finishedAt ? Date.parse(finishedAt) : Date.now()) - Date.parse(startedAt));
  const running = status === "running";
  const phase = running ? job.phase : status;
  const summary = job.summary;
  const next = running ? ["status", "result", "cancel"] : ["result"];
  const suffix = job.sessionId && /^[a-zA-Z0-9_.:-]+$/.test(job.sessionId) ? " --session-id " + job.sessionId : "";
  const cwd = job.originalCwd;
  const location = cwd && /^[a-zA-Z0-9_./:-]+$/.test(cwd) ? " --cwd " + cwd : "";
  const followUps = next.map(command => "$antigravity:" + command + " " + jobId + location + suffix);
  const conversationId = status === "completed" && kind !== "stop_review" ? job.result?.conversationId : undefined;
  return { jobId, cwd, sessionId: job.sessionId, conversationId, status, kind, purpose, phase, summary, followUps, startedAt, finishedAt, elapsedMs, digest, ...profile, error,
    ...(includeResult ? job.result : {}) };
}

async function waitFor(items, timeout, signal) {
  const running = items.filter(job => job.status === "running");
  if (!timeout || !running.length) return;
  signal.throwIfAborted();
  let timer;
  let abort;
  const deadline = new Promise(resolve => {
    timer = setTimeout(resolve, timeout);
    abort = () => resolve(undefined);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([Promise.all(running.map(job => job.done)), deadline]);
    signal.throwIfAborted();
  } finally {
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
  try {
    root = directoryIdentity(args.cwd);
  } catch (error) {
    // Only a known ID and the original spelling can address a vanished workspace.
    if (!job || !["ENOENT", "ENOTDIR"].includes(error.code) || args.cwd !== job.originalCwd) throw error;
    root = job.workspace;
    if (expected?.missing) expected = undefined;
  }
  if (expected && (expected.root !== root.root || expected.key !== root.key)) {
    throw new Error("Workspace directory changed during lookup.");
  }
  const list = () => [...jobs.values()].reverse().filter(item => matches(item, root, args.sessionId));
  let scoped = list();
  const timeout = args.timeoutMs ?? defaultWaitMs;
  if (args.jobId) {
    if (!job) {
      const candidates = scoped.filter(item => item.jobId.startsWith(args.jobId));
      if (candidates.length > 1) throw new Error("Ambiguous job ID. Supply a longer prefix.");
      job = candidates[0];
    }
    if (!job || !scoped.includes(job)) throw new Error("Unknown job in this workspace.");
  } else if (status) {
    if (args.wait) {
      await waitFor(scoped, timeout, signal);
      scoped = list();
    }
    const running = scoped.filter(item => item.status === "running");
    const finished = scoped.filter(item => item.status !== "running").sort((a,b) => b.order - a.order);
    return {
      reviewGate: reviewGate(root), active: running.length, total: scoped.length,
      resumeCandidate: candidateInfo(root, args.sessionId),
      jobs: [...running, ...(args.all ? finished : finished.slice(0, recentLimit))].map(item => report(item))
    };
  } else if (cancel) {
    const running = scoped.filter(item => item.status === "running");
    if (!running.length) throw new Error("No active job in this workspace.");
    if (running.length !== 1) throw new Error("Multiple active jobs. Specify a job ID.");
    job = running[0];
  } else {
    job = latestFinished(scoped);
    if (!job) throw new Error("No finished job. Use status to find a running job ID.");
  }
  if (cancel && job.status === "running") {
    job.controller.abort();
    await job.done;
  } else if (!cancel && (!status || args.wait)) {
    await waitFor([job], timeout, signal);
  }
  return report(job, name === "antigravity_result");
}
