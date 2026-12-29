import test from "node:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { recordJob, finish, resumeCandidate, inspect } from "../plugins/antigravity/scripts/lib/history.mjs";
import { directoryIdentity } from "../plugins/antigravity/scripts/lib/fs.mjs";
import { makeTempDir, initGitRepo } from "./helpers.mjs";

process.env.CODEX_HOME = makeTempDir();
if (process.platform === "win32") process.env.USERPROFILE = makeTempDir();

test("history evicts the oldest completion even if the first job finished last", async () => {
  const workspace = directoryIdentity(makeTempDir());
  function launch(jobId) {
    const job = { jobId, workspace, kind: "task", status: "running", result: { conversationId: jobId } };
    recordJob(job);
    return job;
  }
  const first = launch("long");
  for (let i = 0; i < 64; i++) finish(launch("short-" + i), "completed");
  finish(first, "completed");
  launch("next");
  assert.equal(resumeCandidate(workspace).jobId, first.jobId);
  const poll = args => inspect("antigravity_result", { cwd: workspace.root, ...args }, new AbortController().signal);
  assert.equal((await poll({})).jobId, first.jobId);
  await assert.rejects(poll({ jobId: "short-0" }), /Unknown job/);
});

test("active jobs never evict each other or the first result of a large batch", async () => {
  const workspace = directoryIdentity(makeTempDir());
  const batch = Array.from({length:66}, () => ({
    jobId:randomUUID(),workspace,originalCwd:workspace.root,kind:"task",status:"running"
  }));
  for (const job of batch) recordJob(job);
  finish(batch[0],"completed");
  const args = {cwd:workspace.root};
  const status = await inspect("antigravity_status",args,new AbortController().signal);
  assert.equal(status.active,batch.length-1);
  assert.equal(status.total,batch.length);
  assert.equal(status.jobs.at(-1).jobId,batch[0].jobId);
  for (const job of batch.slice(1)) finish(job,"cancelled");
  const retained = await inspect("antigravity_status",{...args,all:true},new AbortController().signal);
  assert.equal(retained.total,64);
});

test("timed out and aborted polls share one subscription to an unfinished job", async t => {
  const workspace = directoryIdentity(makeTempDir());
  let complete;
  const done = new Promise(resolve => { complete = resolve; });
  const then = t.mock.method(done, "then");
  const job = {jobId:randomUUID(),workspace,originalCwd:workspace.root,kind:"task",status:"running",done};
  recordJob(job);
  const poll = (signal, timeoutMs) => inspect("antigravity_status",
    {cwd:workspace.root,jobId:job.jobId,wait:true,timeoutMs},signal);
  const signal = new AbortController().signal;
  const stop = new AbortController();
  const cancelled = poll(stop.signal,1000);
  stop.abort();
  await assert.rejects(cancelled,{name:"AbortError"});
  for (let i = 0; i < 5; i++) assert.equal((await poll(signal,1)).status,"running");
  const waiting = [poll(signal,1000),poll(signal,1000)];
  finish(job,"cancelled");
  complete();
  for (const result of await Promise.all(waiting)) assert.equal(result.status,"cancelled");
  assert.ok(then.mock.callCount() <= 1, "one completion listener per job");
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

test("saved results outlive memory eviction without reviving Stop conversations", async () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const workspace = directoryIdentity(cwd);
  const sessionId = "durable";
  const save = kind => {
    const job = {workspace, sessionId, kind, originalCwd:cwd, startedAt:new Date().toISOString(),
      jobId:randomUUID(), status:"running", result:{conversationId:randomUUID(),response:"saved"}};
    recordJob(job);
    finish(job,"completed");
    return job;
  };
  const first = save("task");
  const stop = save("stop_review");
  for (let i=0; i<64; i++) save("review");
  assert.equal(resumeCandidate(workspace,sessionId).jobId,first.jobId);
  assert.equal(resumeCandidate(workspace,sessionId,stop.result.conversationId),undefined);
  const result = await inspect("antigravity_result",{cwd,sessionId,jobId:first.jobId},new AbortController().signal);
  assert.equal(result.response,"saved");
  assert.equal(result.conversationId,first.result.conversationId);
  fs.renameSync(path.join(cwd,".git"),path.join(cwd,"original"));
  initGitRepo(cwd);
  assert.equal(resumeCandidate(workspace,sessionId),undefined);
});

test("private history cannot spill into a checkout or through a symbolic link", {skip:process.platform==="win32"}, t => {
  const previous = process.env.CODEX_HOME;
  t.after(() => { process.env.CODEX_HOME = previous; });
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const external = makeTempDir();
  for (const home of [cwd,makeTempDir()]) {
    process.env.CODEX_HOME = home;
    const journal = path.join(home,"antigravity-history");
    if (home !== cwd) fs.symlinkSync(external,journal);
    const job = {workspace:directoryIdentity(cwd),sessionId:"named",kind:"task",jobId:randomUUID(),status:"running",
      originalCwd:cwd,result:{conversationId:randomUUID(),response:"sensitive"}};
    recordJob(job);
    finish(job,"completed");
    assert.match(job.historyWarning,/Could not save/);
    if (home === cwd) assert.equal(fs.existsSync(journal),false);
    assert.deepEqual(fs.readdirSync(external),[]);
  }
});

test("a stale selection cannot pass a released claim and does not retain that claim", () => {
  const workspace = directoryIdentity(makeTempDir());
  const sessionId = randomUUID();
  const conversationId = randomUUID();
  const turn = () => ({workspace,sessionId,kind:"task",originalCwd:workspace.root,
    jobId:randomUUID(),status:"running",result:{conversationId}});
  const first = turn();
  recordJob(first);
  finish(first,"completed");
  const winner = {...turn(),conversationId};
  recordJob(winner,first,conversationId);
  finish(winner,"completed");
  const next = {...turn(),conversationId};
  assert.throws(() => recordJob(next,first,conversationId),/Conversation changed/);
  recordJob(next,winner,conversationId);
  finish(next,"completed");
  assert.equal(resumeCandidate(workspace,sessionId).jobId,next.jobId);
});

test("dead process markers are removed before the conversation is continued", {skip:process.platform==="win32"}, async () => {
  const {sessionDirectory} = await import("../plugins/antigravity/scripts/lib/notice.mjs");
  const {claimConversation,historyScope} = await import("../plugins/antigravity/scripts/lib/journal.mjs");
  const scope = historyScope(directoryIdentity(makeTempDir()));
  const job = {jobId:randomUUID(),sessionId:randomUUID(),conversationId:randomUUID(),scope};
  const claim = claimConversation(job);
  const {digest} = await import("../plugins/antigravity/scripts/lib/gate.mjs");
  const directory = path.join(sessionDirectory(),".claim-" + digest(JSON.stringify([scope,job.sessionId,job.conversationId])));
  const [marker] = fs.readdirSync(directory);
  claim.release();
  fs.mkdirSync(directory,{mode:0o700});
  const stale = path.join(directory,marker.replace(String(process.pid) + ".", "2147483647."));
  fs.writeFileSync(stale,"",{mode:0o600,flag:"wx"});
  try {
    const done = claimConversation({...job,jobId:randomUUID()});
    done.release();
    assert.equal(fs.existsSync(stale),false);
  } finally {
    fs.rmSync(stale,{force:true});
  }
});

test("completion is saved for the launch CLI even if it leaves PATH", {skip:process.platform==="win32"}, async t => {
  const {historyScope,savedJobs} = await import("../plugins/antigravity/scripts/lib/journal.mjs");
  const previous = process.env.PATH;
  t.after(() => { process.env.PATH = previous; });
  const bins = [makeTempDir(),makeTempDir()];
  for (const bin of bins) fs.writeFileSync(path.join(bin,"agy"),"#!/bin/sh\nexit 1\n",{mode:0o700});
  process.env.PATH = bins.join(path.delimiter);
  const workspace = directoryIdentity(makeTempDir());
  const sessionId = randomUUID();
  const job = {workspace,sessionId,jobId:randomUUID(),kind:"task",status:"running",result:{conversationId:randomUUID()}};
  recordJob(job);
  fs.renameSync(path.join(bins[0],"agy"),path.join(bins[0],"old"));
  finish(job,"completed");
  assert.notEqual(job.scope,historyScope(workspace));
  assert.equal(savedJobs(historyScope(workspace),sessionId,new Map()).length,0);
  assert.equal(savedJobs(job.scope,sessionId,new Map())[0].jobId,job.jobId);
  assert.equal(resumeCandidate(workspace,sessionId),undefined);
});

test("clock rollback cannot revive an earlier profile across worker restarts", async t => {
  const home = makeTempDir();
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { process.env.CODEX_HOME = previous; });
  const workspace = directoryIdentity(makeTempDir());
  const sessionId = randomUUID();
  const conversationId = randomUUID();
  const turn = effort => ({workspace,sessionId,originalCwd:workspace.root,jobId:randomUUID(),
    profile:{effort},kind:"task",status:"running",result:{conversationId}});
  const initial = turn("low");
  recordJob(initial);
  finish(initial,"completed");
  // Simulate a clock correction after the first completion.
  initial.finishedAt = "2099-01-01T00:00:00.000Z";
  const base = path.join(home,"antigravity-history");
  const file = path.join(base,fs.readdirSync(base)[0],initial.jobId,"metadata");
  const saved = JSON.parse(fs.readFileSync(file,"utf8"));
  fs.writeFileSync(file,JSON.stringify({...saved,finishedAt:initial.finishedAt}));
  const other = await import("../plugins/antigravity/scripts/lib/history.mjs?after-clock-change");
  const latest = {...turn("high"),conversationId};
  other.recordJob(latest,initial,conversationId);
  other.finish(latest,"completed");
  assert.ok(latest.finishedAt < initial.finishedAt);
  for (const reader of [{resumeCandidate,inspect},other]) {
    assert.equal(reader.resumeCandidate(workspace,sessionId).profile.effort,"high");
    const args = {cwd:workspace.root,sessionId};
    const result = await reader.inspect("antigravity_result",args,new AbortController().signal);
    assert.equal(result.jobId,latest.jobId);
  }
});

test("a restarted worker retains the latest profile after a temporary history outage", async t => {
  const home = makeTempDir();
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { process.env.CODEX_HOME = previous; });
  const workspace = directoryIdentity(makeTempDir());
  const sessionId = randomUUID();
  const conversationId = randomUUID();
  const turn = effort => ({workspace,sessionId,originalCwd:workspace.root,jobId:randomUUID(),
    profile:{effort},kind:"task",status:"running",result:{conversationId}});
  const earlier = turn("low");
  const saved = turn("medium");
  for (const job of [earlier,saved]) {
    recordJob(job);
    finish(job,"completed");
  }
  const worker = await import("../plugins/antigravity/scripts/lib/history.mjs?temporary-outage");
  const latest = {...turn("high"),conversationId};
  worker.recordJob(latest,saved,conversationId);
  const folder = path.join(home,"antigravity-history");
  fs.renameSync(folder,folder+".saved");
  fs.writeFileSync(folder,"unavailable");
  worker.finish(latest,"completed");
  assert.match(latest.historyWarning,/Could not save/);
  fs.unlinkSync(folder);
  fs.renameSync(folder+".saved",folder);
  assert.equal(worker.resumeCandidate(workspace,sessionId,conversationId).profile.effort,"high");
  const args = {cwd:workspace.root,sessionId};
  const result = await worker.inspect("antigravity_result",args,new AbortController().signal);
  assert.equal(result.jobId,latest.jobId);
});

test("workers select the same conversation when completion time and order tie", () => {
  const root = directoryIdentity(makeTempDir());
  const completed = jobId => ({jobId,workspace:root,originalCwd:root.root,kind:"task",status:"completed",
    result:{conversationId:randomUUID()},finishedAt:"2026-01-01T00:00:00.000Z",order:1});
  const left = completed(randomUUID());
  const right = completed(randomUUID());
  const latest = items => resumeCandidate(root,"shared",undefined,root.root,items);
  assert.equal(latest([left,right]).jobId,latest([right,left]).jobId);
});

test("history never writes into a Git checkout inside the profile or across a normalized alias", {skip:process.platform==="win32"}, async t => {
  const {saveJob,historyScope} = await import("../plugins/antigravity/scripts/lib/journal.mjs");
  const previous = process.env.CODEX_HOME;
  t.after(() => { process.env.CODEX_HOME = previous; });
  const workspace = directoryIdentity(makeTempDir());
  const scope = historyScope(workspace);
  const job = {workspace,scope,sessionId:randomUUID(),jobId:randomUUID(),result:{response:"private"}};
  const home = makeTempDir();
  const base = path.join(home,"antigravity-history");
  fs.mkdirSync(base,{mode:0o700});
  initGitRepo(base);
  process.env.CODEX_HOME = home;
  assert.throws(() => saveJob(job),/outside Git/);
  const target = makeTempDir();
  const nested = path.join(target,"nested");
  fs.mkdirSync(nested);
  const repo = makeTempDir();
  initGitRepo(repo);
  const link = path.join(repo,"link");
  fs.symlinkSync(nested,link);
  process.env.CODEX_HOME = link + "/..";
  saveJob(job);
  assert.equal(fs.existsSync(path.join(repo,"antigravity-history")),false);
  assert.equal(fs.existsSync(path.join(target,"antigravity-history")),true);
});

test("changing the target of a CLI symlink isolates the new installation", {skip:process.platform==="win32"}, async t => {
  const {historyScope} = await import("../plugins/antigravity/scripts/lib/journal.mjs");
  const {cliPath} = await import("../plugins/antigravity/scripts/lib/profiles.mjs");
  const previous = process.env.PATH;
  t.after(() => { process.env.PATH = previous; });
  const bin = makeTempDir();
  process.env.PATH = bin;
  const executable = path.join(bin,"agy");
  const workspace = directoryIdentity(makeTempDir());
  for (const name of ["one","two"]) fs.writeFileSync(path.join(bin,name),"#!/bin/sh\nexit 1\n",{mode:0o700});
  fs.symlinkSync("one",executable);
  const first = historyScope(workspace);
  const pinned = cliPath();
  fs.unlinkSync(executable);
  fs.symlinkSync("two",executable);
  assert.notEqual(first,historyScope(workspace));
  assert.equal(pinned,fs.realpathSync.native(path.join(bin,"one")));
});

test("replacing an external Git directory invalidates a checkout with an unchanged pointer", async () => {
  const {historyScope} = await import("../plugins/antigravity/scripts/lib/journal.mjs");
  const {runGitSetup} = await import("./helpers.mjs");
  const root = makeTempDir();
  const metadata = path.join(makeTempDir(),"metadata");
  runGitSetup(["init","--separate-git-dir",metadata],root);
  const workspace = directoryIdentity(root);
  const first = historyScope(workspace);
  fs.renameSync(metadata,metadata+"-old");
  runGitSetup(["init","--bare",metadata],root);
  assert.notEqual(first,historyScope(workspace));
});

for (const lookup of ["sole active", "shared prefix"]) {
  test("redirecting a launch alias cannot disambiguate a " + lookup + " lookup", {skip:process.platform==="win32"}, async t => {
    const cwd = makeTempDir();
    initGitRepo(cwd);
    const alias = path.join(cwd,"link");
    const nested = path.join(cwd,"sub");
    fs.mkdirSync(nested);
    fs.symlinkSync(cwd,alias);
    const sessionId = randomUUID();
    function launch(originalCwd, jobId) {
      const job = {originalCwd,jobId,sessionId,workspace:directoryIdentity(originalCwd),kind:"task",
        controller:new AbortController(),status:"running",done:Promise.resolve()};
      recordJob(job);
      t.after(() => finish(job,"cancelled"));
      return job;
    }
    const hidden = launch(alias,"pair-hidden");
    const current = launch(cwd,"pair-visible");
    fs.unlinkSync(alias);
    fs.symlinkSync(nested,alias);
    const signal = new AbortController().signal;
    const args = {cwd:alias,sessionId};
    if (lookup === "sole active") {
      await assert.rejects(inspect("antigravity_cancel",args,signal),/Multiple active jobs/);
    } else {
      for (const tool of ["antigravity_result","antigravity_status","antigravity_cancel"]) {
        await assert.rejects(inspect(tool,{...args,jobId:"pair-",timeoutMs:0,wait:true},signal),/Ambiguous/);
      }
    }
    assert.equal(current.controller.signal.aborted,false);
    await assert.rejects(inspect("antigravity_cancel",{...args,jobId:hidden.jobId},signal),/Unknown/);
    await inspect("antigravity_cancel",{...args,jobId:current.jobId},signal);
    assert.equal(current.controller.signal.aborted,true);
    assert.equal(hidden.controller.signal.aborted,false);
  });
}

test("a single-job wait cannot return a deleted lookup folder as the next command path", async t => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const workspace = directoryIdentity(cwd);
  const job = {workspace, originalCwd:cwd, jobId:randomUUID(), kind:"task", status:"running"};
  recordJob(job);
  t.after(() => finish(job,"cancelled"));
  const sub = path.join(cwd,"empty");
  for (const name of ["antigravity_status","antigravity_result"]) {
    fs.mkdirSync(sub);
    let complete;
    job.done = new Promise(resolve => { complete = resolve; });
    const poll = inspect(name,{cwd:sub,jobId:job.jobId,wait:true},new AbortController().signal);
    fs.rmdirSync(sub);
    complete();
    await assert.rejects(poll,/changed while waiting/);
    const fallback = await inspect(name,{cwd,jobId:job.jobId,timeoutMs:0,wait:true},new AbortController().signal);
    assert.equal(fallback.followUpCwd,cwd);
  }
});

test("cancellation retains its outcome and uses a surviving checkout for the next command", async () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const sub = path.join(cwd,"poll");
  fs.mkdirSync(sub);
  let complete;
  const job = {workspace:directoryIdentity(cwd),originalCwd:cwd,jobId:randomUUID(),kind:"task",
    status:"running",controller:new AbortController(),done:new Promise(resolve => {complete=resolve;})};
  recordJob(job);
  const pending = inspect("antigravity_cancel",{cwd:sub,jobId:job.jobId},new AbortController().signal);
  assert.equal(job.controller.signal.aborted,true);
  fs.rmdirSync(sub);
  finish(job,"cancelled");
  complete();
  const result = await pending;
  assert.equal(result.status,"cancelled");
  assert.equal(result.followUpCwd,cwd);
});

test("a replaced checkout cannot receive follow-ups for a completed job", async () => {
  const {settledReport} = await import("../plugins/antigravity/scripts/lib/history.mjs");
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const job = {workspace:directoryIdentity(cwd),originalCwd:cwd,jobId:randomUUID(),kind:"task",
    status:"running",result:{response:"saved",conversationId:randomUUID()}};
  recordJob(job);
  fs.renameSync(path.join(cwd,".git"),path.join(cwd,"previous"));
  initGitRepo(cwd);
  finish(job,"completed");
  const result = settledReport(job,true);
  assert.equal(result.response,"saved");
  assert.equal(result.followUpCwd,null);
  assert.deepEqual(result.followUps,[]);
});
