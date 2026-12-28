import test from "node:test";
import assert from "node:assert/strict";
import { recordJob, finish, resumeCandidate, inspect } from "../plugins/antigravity/scripts/lib/history.mjs";
import { directoryIdentity } from "../plugins/antigravity/scripts/lib/fs.mjs";
import { makeTempDir } from "./helpers.mjs";

test("history evicts the oldest completion even if the first job finished last", async () => {
  const workspace = directoryIdentity(makeTempDir());
  function launch(jobId) {
    const job = { jobId, workspace, kind: "task", status: "running", result: { conversationId: jobId } };
    recordJob(job);
    return job;
  }
  const first = launch("long");
  for (let i = 0; i < 63; i++) finish(launch("short-" + i), "completed");
  finish(first, "completed");
  launch("next");
  assert.equal(resumeCandidate(workspace).jobId, first.jobId);
  const poll = args => inspect("antigravity_result", { cwd: workspace.root, ...args }, new AbortController().signal);
  assert.equal((await poll({})).jobId, first.jobId);
  await assert.rejects(poll({ jobId: "short-0" }), /Unknown job/);
});

test("named lookups cannot switch workspaces during connection", async () => {
  const expected = directoryIdentity(makeTempDir());
  const args = { cwd: makeTempDir(), sessionId: "shared" };
  for (const name of ["antigravity_cancel", "antigravity_status", "antigravity_result"]) {
    await assert.rejects(inspect(name, args, new AbortController().signal, expected), /changed during lookup/);
  }
});

test("a consumed approval cannot survive re-enabling the gate during review", async () => {
  const { reviewGate, armGate, prepareGate, takeDecision, digest } = await import("../plugins/antigravity/scripts/lib/gate.mjs");
  const prior = process.env.CODEX_HOME;
  process.env.CODEX_HOME = makeTempDir();
  try {
    const {initGitRepo} = await import("./helpers.mjs");
    const cwd = makeTempDir();
    initGitRepo(cwd);
    const root = directoryIdentity(cwd);
    const turn = digest("turn");
    reviewGate(root, "enable");
    armGate(root, turn);
    prepareGate(root, turn, digest("approved"));
    const decision = takeDecision(root, turn);
    decision.verify();
    reviewGate(root, "disable");
    reviewGate(root, "enable");
    assert.throws(decision.verify, /authorization changed/);
  } finally {
    if (prior === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prior;
  }
});

test("job references prefer exact IDs, then unambiguous prefixes in the same session", async () => {
  const workspace = directoryIdentity(makeTempDir());
  const args = {cwd:workspace.root, sessionId:"target"};
  for (const [jobId, sessionId] of [["abc","target"], ["abcdef","target"], ["abcd123","other"]]) {
    const job = { jobId, workspace, sessionId, kind:"task", status:"running", result:{response:"ok"} };
    recordJob(job);
    finish(job, "completed");
  }
  for (const name of ["antigravity_status", "antigravity_result", "antigravity_cancel"]) {
    const lookup = jobId => inspect(name, {...args, jobId}, new AbortController().signal);
    assert.equal((await lookup("abc")).jobId, "abc");
    assert.equal((await lookup("abcd")).jobId, "abcdef");
    await assert.rejects(lookup("ab"), /Ambiguous/);
  }
});
