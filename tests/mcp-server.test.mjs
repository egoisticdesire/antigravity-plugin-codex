import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { resolveTrustedCommand } from "../plugins/antigravity/scripts/lib/process.mjs";
import { initGitRepo, makeTempDir, run, runGitSetup, writeExecutable } from "./helpers.mjs";

const fixtureGit = resolveTrustedCommand("git");

function client(t, env = {}, existingBin = undefined) {
  assert.ok(fixtureGit, "Git is required for MCP tests.");
  const cwd = makeTempDir();
  const bin = existingBin ?? makeTempDir();
  initGitRepo(cwd);
  if (!existingBin) {
    fs.writeFileSync(path.join(bin, "package.json"), JSON.stringify({type:"module"}));
    writeExecutable(path.join(bin, "agy"), fs.readFileSync(new URL("./fake-agy.mjs", import.meta.url)));
  }
  const fixtureEnv = {
    HOME:bin, ANTIGRAVITY_SESSION_IDLE_MS:"1000", ...env, FIXTURE_GIT:fixtureGit,
    PATH:[bin, env.PATH, path.dirname(fixtureGit), path.dirname(process.execPath), "/usr/bin", "/bin"].filter(Boolean).join(path.delimiter),
    GIT_ATTR_NOSYSTEM:"1", XDG_CONFIG_HOME:bin, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:process.env.GIT_CONFIG_GLOBAL
  };
  assert.equal(resolveTrustedCommand("agy", fixtureEnv), path.join(bin,"agy"), "The fake CLI must be executable.");
  const child = spawn(process.execPath, ["plugins/antigravity/scripts/mcp-server.mjs"], {
    env: fixtureEnv,
    stdio: ["pipe", "pipe", "inherit"]
  });
  const pending = new Map();
  let serial = 0;
  const closed = new Promise(resolve => child.once("close", resolve));
  t.after(async () => {
    child.stdin.end();
    await closed;
    for (const dir of [cwd, bin]) fs.rmSync(dir, {recursive:true, force:true});
  });
  createInterface({input:child.stdout}).on("line", line => {
    const {id, result, error} = JSON.parse(line);
    pending.get(id)?.(result ?? error);
    pending.delete(id);
  });
  function request(method, params) {
    const id = ++serial;
    return new Promise(resolve => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({jsonrpc:"2.0", id, method, params}) + "\n");
    });
  }
  async function call(name, args = {}, failed = false) {
    const result = await request("tools/call", {name:"antigravity_" + name, arguments:args});
    assert.equal(Boolean(result.isError), failed, JSON.stringify(result));
    return failed ? result.content[0].text : JSON.parse(result.content[0].text);
  }
  return {cwd, request, call, child, closed, bin};
}

const integration = { skip: process.platform === "win32", timeout: 15_000 };
test("MCP checks the profile before submitting data and rejects unsupported pairs", integration, async t => {
  const {request, call, cwd} = client(t);
  assert.deepEqual((await request("tools/list", {})).tools.map(tool => tool.name).sort(),
    ["adversarial_review", "cancel", "result", "resume_candidate", "review", "setup", "status", "task"]
      .map(name => "antigravity_" + name));
  const {profiles, profile} = await call("setup");
  assert.equal(profiles.length, 23);
  assert.deepEqual(profile, {model:null, effort:null});
  assert.match(await call("setup", {model:"gemini-4-carbon-high", effort:"xhigh"}, true), /match/);
  assert.match(await call("setup", {effort:"max"}, true), /one of/);
  assert.match(await call("task", {cwd, prompt:"hi", shell:true}, true), /Unknown argument/);
  const wrong = client(t, {WRONG_MODEL:"other"});
  assert.match(await wrong.call("setup", {model:"gemini-4-neon-low"}, true), /Unexpected/);
});

test("setup checks login and version without printing private metadata or consuming a model turn", integration, async t => {
  const receipt = path.join(makeTempDir(),"receipt");
  const signedIn = await client(t,{RECEIPT:receipt}).call("setup");
  assert.equal(signedIn.authStatus,"signed-in");
  assert.equal(signedIn.cliVersion,"1.6.4");
  assert.equal(signedIn.nodeVersion,process.versions.node);
  const out = client(t,{RECEIPT:receipt,LOGIN_STATUS:"1"});
  const failed = await out.call("setup",{},true);
  assert.match(failed,/agy login/);
  const key = await client(t,{RECEIPT:receipt,LOGIN_STATUS:"1",GEMINI_API_KEY:"fake-credential"}).call("setup");
  assert.equal(key.authStatus,"key-configured");
  const unknown = await client(t,{RECEIPT:receipt,LOGIN_STATUS:"2",FAKE_VERSION:"private diagnostic"}).call("setup");
  assert.equal(unknown.authStatus,"unknown");
  assert.equal(unknown.cliVersion,null);
  assert.doesNotMatch(JSON.stringify([signedIn,failed,key,unknown]),/private|fake-credential/);
  assert.equal(fs.existsSync(receipt),false);
});

test("working tree, branch, and explicit follow-up stay scoped to the selected workspace", integration, async t => {
  const {cwd,call} = client(t);
  const file = path.join(cwd,"app.js");
  fs.writeFileSync(file,"initial\n");
  runGitSetup(["add","."],cwd);
  runGitSetup(["commit","-m","initial"],cwd);
  fs.writeFileSync(file,"committed\n");
  runGitSetup(["commit","-am","change"],cwd);
  fs.writeFileSync(file,"local\n");
  fs.writeFileSync(path.join(cwd,"new.js"),"untracked text");
  const job = await call("review",{cwd});
  const result = await call("result",{cwd,jobId:job.jobId});
  assert.match(result.summary, /staged.*unstaged.*untracked/);
  assert.match(result.response,/\+local/);
  assert.match(result.response,/untracked text/);
  const branch = await call("adversarial_review",{cwd,base:"HEAD~1",background:false});
  assert.match(branch.response,/\+committed/);
  assert.doesNotMatch(branch.response,/\+local|untracked text/);
  assert.notEqual(result.conversationId,branch.conversationId);
  const history = await call("status", {cwd, all:true});
  assert.deepEqual(history.jobs.map(job => job.conversationId), [branch.conversationId, result.conversationId]);
  const detail = await call("status", {cwd, jobId:result.jobId});
  assert.equal(detail.conversationId, result.conversationId);
  assert.equal(detail.response, undefined);
  const follow = {prompt:"explain",conversationId:result.conversationId,background:false};
  assert.equal((await call("task",{cwd,...follow})).conversationId,result.conversationId);
  assert.match(await call("task",{cwd:path.dirname(cwd),...follow},true),/Unknown conversation/);
  assert.match(await call("status",{cwd:path.dirname(cwd),jobId:job.jobId},true),/Unknown job/);
  fs.writeFileSync(path.join(cwd,"large"),Buffer.alloc(30000));
  assert.match(await call("review",{cwd},true),/Incomplete/);
});

test("cancellation leaves parallel jobs intact and failures never return a clean audit", integration, async t => {
  const {cwd,call} = client(t);
  const {jobId} = await call("task",{cwd,prompt:"STALL"});
  assert.equal((await call("status",{cwd,jobId})).status,"running");
  const done = await call("task",{cwd,prompt:"other",model:"gemini-pro-orchestrator",background:false});
  assert.equal(done.status,"completed");
  assert.equal(done.effort,null);
  assert.equal((await call("cancel",{cwd,jobId})).status,"cancelled");
  for (const prompt of ["TOOL_CALL","BAD_JSON","EXIT_ERROR"]) {
    assert.match(await call("task",{cwd,prompt,background:false},true),/failed/);
  }
});

for (const selection of [{}, {effort:"low"}, {model:"gemini-4-neon-low"}, {model:"gemini-4-neon-xhigh", effort:"xhigh"}]) {
  test("agy receives only requested overrides " + JSON.stringify(selection), integration, async t => {
    const {cwd, call} = client(t, {EXPECT_SELECTION:JSON.stringify([selection.model, selection.effort])});
    const first = await call("task", {cwd, prompt:"first", background:false, ...selection});
    assert.equal(first.status, "completed");
    const next = await call("task", {cwd, prompt:"second", background:false, conversationId:first.conversationId});
    assert.equal(next.status, "completed");
  });
}

test("a competing Unix socket bind can report EEXIST before session startup", integration, async t => {
  const scratch = makeTempDir();
  const preload = path.join(scratch,"bind.mjs");
  const marker = path.join(scratch,"bind");
  const receipt = path.join(scratch,"receipt");
  fs.writeFileSync(preload,`import net from "node:net";
    import fs from "node:fs";
    if (process.argv[1]?.endsWith("session-worker.mjs") && !fs.existsSync(process.env.BIND_MARKER)) {
      net.Server.prototype.listen = function () {
        fs.writeFileSync(process.env.BIND_MARKER,"busy");
        process.nextTick(() => this.emit("error",Object.assign(new Error("busy"),{code:"EEXIST",syscall:"listen"})));
        return this;
      };
    }`);
  const {cwd,call} = client(t,{NODE_OPTIONS:'--import="' + preload + '"',BIND_MARKER:marker,RECEIPT:receipt});
  const result = await call("task",{cwd,sessionId:"named",prompt:"once",background:false});
  assert.equal(result.status,"completed");
  assert.equal(fs.readFileSync(marker,"utf8"),"busy");
  assert.equal(fs.readFileSync(receipt,"utf8"),"received\n");
});

test("review preserves whitespace and accepts marker-like text in untracked documents", integration, async t => {
  const {cwd, call} = client(t);
  fs.writeFileSync(path.join(cwd, "notes.md"), "## Dirty Submodules\n(skipped: example)\nline  \n\n");
  const result = await call("review", {cwd, background:false});
  assert.match(result.response, /line  \n\n/);
});

test("tracked and untracked binary data cannot produce a partial review", integration, async t => {
  const {cwd, call} = client(t);
  const file = path.join(cwd, "data");
  fs.writeFileSync(file, Buffer.concat([Buffer.alloc(5000, 65), Buffer.from([0])]));
  assert.match(await call("review", {cwd}, true), /Incomplete/);
  runGitSetup(["add", "data"], cwd);
  assert.match(await call("review", {cwd}, true), /Incomplete/);
});

test("working tree snapshots preserve Git status columns and final diff whitespace", integration, async t => {
  const {cwd, call} = client(t);
  const file = path.join(cwd, "file");
  fs.writeFileSync(file, "old\n");
  runGitSetup(["add", "file"], cwd);
  runGitSetup(["commit", "-m", "base"], cwd);
  fs.writeFileSync(file, "new  \n");
  const result = await call("review", {cwd, background:false});
  assert.match(result.response, /## Git Status\n\n M file/);
  assert.match(result.response, /\+new  \n/);
});

test("cancelling an unacknowledged background launch prevents submission", integration, async t => {
  const receipt = path.join(makeTempDir(), "receipt");
  const {cwd, call, child} = client(t, {RECEIPT:receipt});
  const launch = {jsonrpc:"2.0", id:"launch", method:"tools/call", params:{name:"antigravity_task",arguments:{cwd,prompt:"cancel"}}};
  const cancel = {jsonrpc:"2.0", method:"notifications/cancelled",params:{requestId:"launch"}};
  child.stdin.write([launch, cancel].map(value => JSON.stringify(value)).join("\n")+"\n");
  await call("task",{cwd,prompt:"control",background:false});
  await call("setup");
  assert.equal(fs.readFileSync(receipt,"utf8"), "received\n");
});

async function waitForReceipt(receipt) {
  const deadline = Date.now() + integration.timeout;
  while (!fs.existsSync(receipt) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(receipt));
}

test("cancellation closes a pipe inherited by a descendant after CLI exit", integration, async t => {
  const receipt = path.join(makeTempDir(), "receipt");
  const {cwd,call} = client(t, {RECEIPT:receipt});
  const {jobId} = await call("task",{cwd,prompt:"KEEP_PIPE"});
  await waitForReceipt(receipt);
  await call("setup");
  const start = Date.now();
  assert.equal((await call("cancel",{cwd,jobId})).status,"cancelled");
  assert.ok(Date.now() - start < 2000);
});

test("original cwd still retrieves and cancels jobs after workspace removal", integration, async t => {
  const receipt = path.join(makeTempDir(),"receipt");
  const {cwd,call} = client(t,{RECEIPT:receipt});
  const task = await call("task",{cwd,prompt:"ok",background:false});
  fs.unlinkSync(receipt);
  const active = await call("task",{cwd,prompt:"STALL"});
  await waitForReceipt(receipt);
  fs.renameSync(cwd, path.join(makeTempDir(), "moved"));
  assert.equal((await call("result",{cwd,jobId:task.jobId})).status,"completed");
  assert.equal((await call("cancel",{cwd,jobId:active.jobId})).status,"cancelled");
});

test("a missing nested checkout stays reachable only by its original ID and enclosing checkout", integration, async t => {
  const receipt = path.join(makeTempDir(),"receipt");
  const {cwd:outer,call} = client(t,{RECEIPT:receipt});
  const inner = path.join(outer,"inner");
  const cwd = path.join(inner,"sub");
  fs.mkdirSync(cwd,{recursive:true});
  initGitRepo(inner);
  const scope = {cwd,sessionId:"nested"};
  const {jobId} = await call("task",{...scope,prompt:"STALL"});
  const lookup = {...scope,jobId};
  await waitForReceipt(receipt);
  fs.renameSync(inner,inner + "-moved");
  assert.equal((await call("status",lookup)).status,"running");
  assert.match(await call("status",{...lookup,cwd:outer},true),/Unknown job/);
  assert.match(await call("status",{...lookup,jobId:jobId.slice(0,-1)},true),/Unknown job/);
  fs.mkdirSync(inner);
  assert.match(await call("status",lookup,true),/Unknown job/);
  initGitRepo(inner);
  assert.match(await call("cancel",lookup,true),/Unknown job/);
  fs.renameSync(inner,inner + "-other");
  fs.renameSync(path.join(outer,".git"),path.join(outer,"saved"));
  initGitRepo(outer);
  assert.match(await call("cancel",lookup,true),/Unknown job/);
  fs.renameSync(path.join(outer,".git"),path.join(outer,"other"));
  fs.renameSync(path.join(outer,"saved"),path.join(outer,".git"));
  assert.equal((await call("cancel",lookup)).status,"cancelled");
  assert.equal(JSON.parse(await call("result",lookup,true)).status,"cancelled");
});

test("a slow Git collector cannot block MCP ping and can be cancelled", integration, async t => {
  const bin = makeTempDir();
  const marker = path.join(bin,"started");
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\ntouch "$MARKER"\nsleep 4\nexit 1\n');
  const {cwd,child,request} = client(t, {MARKER:marker,PATH:bin});
  const launch = {jsonrpc:"2.0",id:"slow",method:"tools/call",params:{name:"antigravity_review",arguments:{cwd}}};
  child.stdin.write(JSON.stringify(launch)+"\n");
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve,10));
  assert.ok(fs.existsSync(marker));
  const start = Date.now();
  await request("ping",{});
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/cancelled",params:{requestId:"slow"}})+"\n");
  assert.ok(Date.now() - start < 2000);
});

test("review refuses an unmerged modify/delete conflict", integration, async t => {
  const {cwd,call} = client(t);
  const file = path.join(cwd,"file");
  fs.writeFileSync(file,"base");
  runGitSetup(["add","file"],cwd);
  runGitSetup(["commit","-m","base"],cwd);
  runGitSetup(["checkout","-b","change"],cwd);
  fs.writeFileSync(file,"changed");
  runGitSetup(["commit","-am","change"],cwd);
  runGitSetup(["checkout","main"],cwd);
  runGitSetup(["rm","file"],cwd);
  runGitSetup(["commit","-m","delete"],cwd);
  assert.equal(run("git", ["merge","change"], {cwd}).status, 1);
  assert.match(run("git", ["ls-files","--unmerged"], {cwd}).stdout, /\tfile/);
  assert.match(await call("review",{cwd},true),/unmerged/i);
});

test("a buffered launch can be cancelled before its batch response", integration, async t => {
  const {cwd,child,request} = client(t);
  const batch = new Promise(resolve => {
    createInterface({input:child.stdout}).on("line", line => {
      const reply = JSON.parse(line);
      if (Array.isArray(reply)) resolve(reply);
    });
  });
  const launch = {jsonrpc:"2.0",id:"launch",method:"tools/call",params:{name:"antigravity_task",arguments:{cwd,prompt:"STALL"}}};
  const slow = {...launch,id:"slow",params:{name:"antigravity_task",arguments:{cwd,prompt:"STALL",background:false}}};
  child.stdin.write(JSON.stringify([launch,slow,{jsonrpc:"2.0",id:"control",method:"ping"}])+"\n");
  await request("ping",{});
  for (const requestId of ["launch","slow"]) {
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/cancelled",params:{requestId}})+"\n");
  }
  assert.deepEqual((await batch).map(item => item.id), ["control"]);
});

test("workspace follows OS semantics for a symlink followed by a parent segment", integration, async t => {
  const {cwd,call} = client(t);
  const second = makeTempDir();
  initGitRepo(second);
  fs.mkdirSync(path.join(second,"nested"));
  fs.symlinkSync(path.join(second,"nested"), path.join(cwd,"link"));
  fs.writeFileSync(path.join(second,"file"),"selected repository");
  const result = await call("review",{cwd:cwd+"/link/..",background:false});
  assert.match(result.response,/selected repository/);
  assert.equal((await call("status",{cwd:second,jobId:result.jobId})).status,"completed");
  assert.match(await call("status",{cwd,jobId:result.jobId},true),/Unknown job/);
});

test("Git collection ignores redirected config and disables lazy fetching", integration, async t => {
  const bin = makeTempDir();
  const log = path.join(bin,"git-env");
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\necho "$GIT_CONFIG|$GIT_NO_LAZY_FETCH" >> "$LOG"\nexec "$FIXTURE_GIT" "$@"\n');
  const {cwd,call} = client(t, {GIT_CONFIG:"/dev/null", LOG:log, PATH:bin});
  fs.writeFileSync(path.join(cwd,"file"), "text");
  await call("review",{cwd,background:false});
  assert.deepEqual([...new Set(fs.readFileSync(log,"utf8").trim().split("\n"))], ["|1"]);
});

test("failed filter discovery stops collection before submission", integration, async t => {
  const bin = makeTempDir();
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\nif [ "$1" = config ]; then exit 2; fi\nexec "$FIXTURE_GIT" "$@"\n');
  const {cwd,call} = client(t, {PATH:bin});
  fs.writeFileSync(path.join(cwd,"file"), "text");
  assert.match(await call("review",{cwd},true), /filter/i);
});

test("successful Git commands with traversal warnings cannot produce clean reviews", integration, async t => {
  const bin = makeTempDir();
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\ncase " $* " in *" --others "*) echo "warning: could not open directory hidden/: Permission denied" >&2 ;; esac\nexec "$FIXTURE_GIT" "$@"\n');
  const {cwd,call} = client(t, {PATH:bin});
  fs.writeFileSync(path.join(cwd, "file"),"other change");
  assert.match(await call("review",{cwd,scope:"auto"},true),/incomplete/i);
});

test("a local clean filter cannot expose raw unstaged text through a review", integration, async t => {
  const {cwd,call} = client(t);
  const file = path.join(cwd,"note.txt");
  fs.writeFileSync(path.join(cwd,".gitattributes"),"*.txt filter=mask\n");
  fs.writeFileSync(file,"masked\n");
  runGitSetup(["add","."],cwd);
  runGitSetup(["commit","-m","base"],cwd);
  runGitSetup(["config","filter.mask.clean","sed s/fixture/masked/"],cwd);
  fs.writeFileSync(file,"fixture\nnew line\n");
  const normal = run("git",["diff"],{cwd});
  assert.equal(normal.status,0);
  assert.match(normal.stdout,/new line/);
  assert.doesNotMatch(normal.stdout,/fixture/);
  assert.match(await call("review",{cwd},true),/sanitized/);
  fs.writeFileSync(file,"masked\n");
  fs.writeFileSync(path.join(cwd,"ordinary.js"),"safe");
  assert.equal((await call("review",{cwd,background:false})).status,"completed");
});

test("disabled textconv protects working, staged and committed rename inputs", integration, async t => {
  const {cwd,call} = client(t);
  fs.writeFileSync(path.join(cwd,".gitattributes"),"old.txt diff=mask\n");
  fs.writeFileSync(path.join(cwd,"old.txt"),"fixture\nretained\n");
  runGitSetup(["add","."],cwd);
  runGitSetup(["commit","-m","base"],cwd);
  runGitSetup(["config","diff.mask.textconv","sed s/fixture/masked/"],cwd);
  fs.writeFileSync(path.join(cwd,"old.txt"),"changed\nretained\n");
  const normal = run("git",["diff"],{cwd});
  assert.match(normal.stdout,/-masked/);
  assert.doesNotMatch(normal.stdout,/fixture/);
  assert.match(await call("review",{cwd},true),/sanitized/);
  runGitSetup(["mv","old.txt","new.txt"],cwd);
  runGitSetup(["add","."],cwd);
  assert.match(await call("review",{cwd},true),/sanitized/);
  runGitSetup(["commit","-m","rename"],cwd);
  assert.match(await call("review",{cwd,base:"HEAD~1"},true),/sanitized/);
});

test("refreshing index metadata alone does not invalidate a review", integration, async t => {
  const bin = makeTempDir();
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\ncase " $* " in *" status "*) touch .git/index ;; esac\nexec "$FIXTURE_GIT" "$@"\n');
  const {cwd,call} = client(t,{PATH:bin});
  fs.writeFileSync(path.join(cwd,"regular"),"staged");
  runGitSetup(["add","."],cwd);
  assert.equal((await call("review",{cwd,background:false})).status,"completed");
});

for (const initial of ["partially staged", "previously unstaged"]) {
  test("partial staging between patch reads rejects a " + initial + " file", integration, async t => {
    const bin = makeTempDir();
    writeExecutable(path.join(bin,"git"), `#!/bin/sh
  case " $* " in
    *" --patch "*" --cached "*)
      "$FIXTURE_GIT" "$@" || exit 1
      echo intermediate > regular
      "$FIXTURE_GIT" add regular || exit 1
      echo working > regular
      exit 0 ;;
  esac
  exec "$FIXTURE_GIT" "$@"
  `);
    const {cwd,call} = client(t,{PATH:bin});
    const file = path.join(cwd,"regular");
    fs.writeFileSync(file,"base\n");
    runGitSetup(["add","."],cwd);
    runGitSetup(["commit","-m","base"],cwd);
    if (initial === "partially staged") {
      fs.writeFileSync(file,"staged\n");
      runGitSetup(["add","regular"],cwd);
    }
    fs.writeFileSync(file,"working\n");
    assert.match(await call("review",{cwd},true),/Incomplete/);
    assert.equal(run("git",["show",":regular"],{cwd}).stdout.trim(),"intermediate");
  });
}

for (const scope of ["working-tree", "branch"]) {
  test("removing a masking rule after patch collection blocks " + scope + " review", integration, async t => {
    const bin = makeTempDir();
    writeExecutable(path.join(bin,"git"), `#!/bin/sh
case " $* " in
  *" --cached "*) ;;
  *" --patch "*)
    "$FIXTURE_GIT" "$@" || exit 1
    : > .git/info/attributes
    exit 0 ;;
esac
exec "$FIXTURE_GIT" "$@"
`);
    const {cwd,call} = client(t,{PATH:bin});
    const file = path.join(cwd,"note.txt");
    fs.writeFileSync(file,"base\n");
    runGitSetup(["add","."],cwd);
    runGitSetup(["commit","-m","base"],cwd);
    fs.writeFileSync(file,"fixture\n");
    const branch = scope === "branch";
    if (branch) runGitSetup(["commit","-am","change"],cwd);
    runGitSetup(["config",branch ? "diff.mask.textconv" : "filter.mask.clean","sed s/fixture/masked/"],cwd);
    const attributes = path.join(cwd,".git/info/attributes");
    fs.writeFileSync(attributes,branch ? "note.txt diff=mask\n" : "note.txt filter=mask\n");
    assert.match(await call("review",branch ? {cwd,base:"HEAD~1"} : {cwd},true),/sanitized/);
  });
}

test("a filtered edit arriving during collection cannot enter a previously safe patch", integration, async t => {
  const bin = makeTempDir();
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\ncase " $* " in *" status "*) echo fixture > late.txt ;; esac\nexec "$FIXTURE_GIT" "$@"\n');
  const {cwd,call} = client(t,{PATH:bin});
  fs.writeFileSync(path.join(cwd,".gitattributes"),"late.txt filter=mask\n");
  fs.writeFileSync(path.join(cwd,"late.txt"),"masked\n");
  fs.writeFileSync(path.join(cwd,"regular"),"base");
  runGitSetup(["add","."],cwd);
  runGitSetup(["commit","-m","base"],cwd);
  runGitSetup(["config","filter.mask.clean","sed s/fixture/masked/"],cwd);
  fs.writeFileSync(path.join(cwd,"regular"),"changed");
  assert.match(await call("review",{cwd},true),/Incomplete|sanitized/);
});

for (const [change, action] of [
  ["created", "echo new > late.txt"],
  ["excluded", "echo note.txt >> .git/info/exclude"]
]) {
  test("a newly " + change + " untracked path invalidates the review", integration, async t => {
    const bin = makeTempDir();
    writeExecutable(path.join(bin,"git"), '#!/bin/sh\ncase " $* " in *" status "*) '+action+' ;; esac\nexec "$FIXTURE_GIT" "$@"\n');
    const {cwd,call} = client(t,{PATH:bin});
    fs.writeFileSync(path.join(cwd,"regular"),"base");
    runGitSetup(["add","."],cwd);
    runGitSetup(["commit","-m","base"],cwd);
    fs.writeFileSync(path.join(cwd,"regular"),"changed");
    fs.writeFileSync(path.join(cwd,"note.txt"),"fixture");
    assert.match(await call("review",{cwd},true),/Incomplete/);
  });
}

for (const sessionId of [undefined, "named"]) {
test("job lookup survives a directory replaced with a file but rejects another workspace " + (sessionId ?? "anonymous"), integration, async t => {
  const {cwd,call} = client(t);
  const child = path.join(cwd,"child");
  fs.mkdirSync(child);
  const {jobId} = await call("task",{cwd:child,sessionId,prompt:"STALL"});
  fs.renameSync(child, child + "-saved");
  fs.symlinkSync(cwd,child);
  assert.match(await call("status",{cwd:child,sessionId,jobId},true),/Unknown job/);
  fs.unlinkSync(child);
  fs.writeFileSync(child,"replacement");
  assert.equal((await call("cancel",{cwd:child,sessionId,jobId})).status,"cancelled");
});
}

test("replacing the root during status cannot switch repositories with identical paths", integration, async t => {
  const bin = makeTempDir();
  const other = makeTempDir();
  initGitRepo(other);
  fs.writeFileSync(path.join(other,"note.txt"),"second");
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\ncase " $* " in *" status "*) here=$(pwd -P); mv "$here" "$here-old" && ln -s "$OTHER" "$here" ;; esac\nexec "$FIXTURE_GIT" "$@"\n');
  const {cwd,call} = client(t,{PATH:bin,OTHER:other});
  fs.writeFileSync(path.join(cwd,"note.txt"),"first");
  assert.match(await call("review",{cwd},true),/directory changed/);
});

test("named reviews pin the checkout before worker startup", integration, async t => {
  const {cwd, request, bin} = client(t);
  const inner = path.join(cwd, "inner");
  fs.mkdirSync(inner);
  initGitRepo(inner);
  fs.writeFileSync(path.join(cwd, ".git", "info", "exclude"), "inner/\n");
  fs.writeFileSync(path.join(cwd, "outer"), "unrelated change");
  fs.writeFileSync(path.join(inner, "file"), "inner change");
  const launch = request("tools/call", {
    name: "antigravity_review", arguments: {cwd:inner, sessionId:"pin", background:false}
  });
  await request("ping", {});
  fs.renameSync(path.join(inner, ".git"), path.join(bin, "saved"));
  const result = await launch;
  assert.match(result.content[0].text, /Git checkout boundary changed/);
  assert.equal(result.isError, true);
});

for (const phase of ["before", "after"]) {
test("loss of a nested Git directory " + phase + " discovery cannot redirect review", integration, async t => {
  const bin = makeTempDir();
  const flag = path.join(bin, "seen");
  if (phase === "before") fs.writeFileSync(flag, "");
  writeExecutable(path.join(bin,"git"), '#!/bin/sh\ncase " $* " in *" --show-toplevel "*) if [ -f "$FLAG" ] && [ ! -d "$FLAG-saved" ] && [ -d .git ]; then mv .git "$FLAG-saved"; fi; touch "$FLAG" ;; esac\nexec "$FIXTURE_GIT" "$@"\n');
  const {cwd,call} = client(t,{PATH:bin, FLAG:flag});
  const inner = path.join(cwd,"inner");
  fs.mkdirSync(inner);
  initGitRepo(inner);
  fs.writeFileSync(path.join(cwd,".git","info","exclude"),"inner/\n");
  fs.writeFileSync(path.join(cwd,"outer"),"unrelated change");
  fs.writeFileSync(path.join(inner,"file"),"inner change");
  assert.match(await call("review",{cwd:inner},true), /Git|git|ENOENT/);
});
}

test("status isolates host sessions, long polls, and cancels only an unambiguous job", integration, async t => {
  const { cwd, call } = client(t);
  const a = { cwd, sessionId: "A" };
  const b = { cwd, sessionId: "B" };
  const first = await call("task", { ...a, prompt: "STALL" });
  const second = await call("task", { ...a, prompt: "STALL" });
  const third = await call("task", { ...b, prompt: "STALL" });
  const list = await call("status", { ...a, wait: true, timeoutMs: 5 });
  assert.equal(list.active, 2);
  assert.deepEqual(list.jobs.map(job => job.jobId), [second.jobId, first.jobId]);
  assert.equal((await call("status", { cwd })).total, 0);
  assert.match(await call("cancel", a, true), /Multiple/);
  assert.match(await call("cancel", { ...a, jobId: third.jobId }, true), /Unknown/);
  assert.match(await call("result", a, true), /No finished/);
  assert.equal((await call("result", { ...a, jobId: first.jobId, timeoutMs: 0 })).status, "running");
  assert.equal((await call("cancel", b)).jobId, third.jobId);
  assert.equal((await call("cancel", { ...a, jobId: second.jobId })).status, "cancelled");
  assert.equal((await call("cancel", a)).jobId, first.jobId);
  assert.match(await call("cancel", a, true), /No active/);
  assert.equal(JSON.parse(await call("result", a, true)).jobId, first.jobId);
});

test("status and result select by completion order, retain errors and omit reply bodies from lists", integration, async t => {
  const { cwd, call } = client(t);
  const pending = await call("task", { cwd, prompt: "STALL" });
  const done = await call("task", { cwd, prompt: "payload", purpose: "consult" });
  const finished = await call("status", { cwd, jobId: done.jobId, wait: true });
  assert.equal(finished.status, "completed");
  assert.ok(finished.startedAt && finished.finishedAt);
  assert.equal((await call("result", { cwd })).jobId, done.jobId);
  const summary = await call("status", { cwd, all: true });
  assert.equal(summary.total, 2);
  assert.doesNotMatch(JSON.stringify(summary), /payload/);
  await call("cancel", { cwd, jobId: pending.jobId });
  assert.equal(JSON.parse(await call("result", { cwd }, true)).jobId, pending.jobId);
  const last = await call("task", { cwd, prompt: "EXIT_ERROR" });
  assert.equal((await call("status", { cwd, wait: true })).active, 0);
  assert.equal(JSON.parse(await call("result", { cwd }, true)).jobId, last.jobId);
});

test("rescue, proposed patches and handoffs have distinct instructions and controlled follow-ups", integration, async t => {
  const { cwd, call } = client(t);
  const base = { cwd, sessionId: "host", background: false };
  const invoke = options => call("task", { ...base, ...options });
  const consult = await invoke({ purpose: "consult", prompt: "explain", model: "gemini-4-neon-low", effort: "low" });
  assert.match(consult.response, /Answer the supplied question/);
  assert.doesNotMatch(consult.response, /No findings/);
  const patch = await invoke({ purpose: "patch", prompt: "fix", resume: true });
  assert.match(patch.response, /unified diff/);
  assert.equal(patch.conversationId, consult.conversationId);
  assert.equal(patch.effort, "low");
  const handoff = await invoke({ purpose: "transfer", prompt: "goal and decisions" });
  assert.notEqual(handoff.conversationId, patch.conversationId);
  assert.match(handoff.response, /Receive this handoff/);
  assert.deepEqual(await call("resume_candidate", { cwd }), { available: false });
  const status = await call("status", { cwd, sessionId: "host" });
  assert.deepEqual(await call("resume_candidate", { cwd, sessionId: "host" }),
    { available: true, ...status.resumeCandidate });
  assert.equal(status.resumeCandidate.conversationId, handoff.conversationId);
  assert.equal((await call("status", { cwd })).resumeCandidate, null);
  const follow = await invoke({ resume: true, prompt: "continue" });
  assert.equal(follow.conversationId, handoff.conversationId);
  assert.match(follow.response, /Answer the supplied question/);
  assert.match(await call("task", { cwd, prompt: "hello", conversationId: follow.conversationId }, true), /Unknown/);
  assert.match(await call("task", { ...base, prompt: "hello", resume: true, purpose: "transfer" }, true), /fresh/);
  assert.match(await call("task", { ...base, prompt: "hello", resume: true, conversationId: consult.conversationId }, true), /Choose/);
  const busy = await call("task", { ...base, prompt: "STALL", resume: true, background: true });
  assert.equal((await call("resume_candidate", { cwd, sessionId: "host" })).busy, true);
  assert.match(await call("task", { ...base, prompt: "again", resume: true }, true), /busy/);
  await call("cancel", { cwd, sessionId: "host", jobId: busy.jobId });
});

test("invalid routing flags never fall back to the latest job or a new conversation", integration, async t => {
  const { cwd, call } = client(t);
  for (const timeoutMs of [-1, 1.5, 120001, "10"]) {
    assert.match(await call("status", { cwd, wait: true, timeoutMs }, true), /integer/);
  }
  assert.match(await call("status", { cwd, timeoutMs: 10 }, true), /wait/);
  assert.match(await call("status", { cwd, all: true, jobId: "abc" }, true), /Choose/);
  assert.match(await call("cancel", { cwd, jobId: "  " }, true), /blank/);
  assert.match(await call("result", { cwd: "." }, true), /absolute/);
  assert.match(await call("task", { cwd, prompt: "test", resume: true }, true), /Unknown/);
  assert.match(await call("task", { cwd, prompt: "test", conversationId: "" }, true), /blank/);
  assert.match(await call("task", { cwd, prompt: "test", purpose: "execute" }, true), /one of/);
  assert.equal((await call("status", { cwd })).total, 0);
});

test("gate is local, workspace specific, reversible and inert on nested stops", integration, async t => {
  const home = makeTempDir();
  const env = { CODEX_HOME: home, WRONG_MODEL: "bad" };
  const { cwd, call } = client(t, env);
  const stop = (override = {}) => {
    const response = run("node", ["plugins/antigravity/scripts/stop-review-gate.mjs"], {
      env: { ...process.env, ...env, HOME: home },
      input: JSON.stringify({ hook_event_name: "Stop", cwd, stop_hook_active: false, last_assistant_message: "private", ...override })
    });
    assert.equal(response.status, 0, response.stderr);
    assert.doesNotMatch(response.stdout, /private/);
    return JSON.parse(response.stdout);
  };
  const toggle = reviewGate => call("setup", { cwd, reviewGate });
  assert.equal((await toggle("status")).reviewGate, false);
  assert.match(await call("setup", { reviewGate: "enable" }, true), /cwd/);
  assert.equal((await toggle("enable")).reviewGate, true);
  assert.equal((await toggle("enable")).reviewGate, true);
  assert.equal((await call("status", { cwd })).reviewGate, true);
  assert.deepEqual(stop(), {});
  fs.writeFileSync(path.join(cwd, "new.txt"), "example");
  assert.equal(stop().decision, "block");
  assert.deepEqual(stop({ stop_hook_active: true }), {});
  assert.deepEqual(stop({ agent_id: "sub" }), {});
  assert.deepEqual(stop({ cwd: makeTempDir() }), {});
  assert.equal((await toggle("disable")).reviewGate, false);
  assert.deepEqual(stop(), {});
});

test("a named session survives an MCP reconnect without exposing jobs to another session", integration, async t => {
  const home = makeTempDir();
  const profile = { HOME: home, CODEX_HOME: home };
  const first = client(t, profile);
  const context = { cwd: first.cwd, sessionId: "stable-chat" };
  const done = await first.call("task", { ...context, purpose: "consult", prompt: "first", background: false });
  const active = await first.call("task", { ...context, prompt: "STALL" });
  first.child.stdin.end();
  await first.closed;
  const next = client(t, profile, first.bin);
  assert.equal((await next.call("status", { ...context, sessionId: "other" })).total, 0);
  assert.equal((await next.call("status", context)).active, 1);
  assert.equal((await next.call("result", context)).conversationId, done.conversationId);
  const follow = await next.call("task", { ...context, resume: true, prompt: "follow", background: false });
  assert.equal(follow.conversationId, done.conversationId);
  assert.equal((await next.call("cancel", context)).jobId, active.jobId);
  assert.deepEqual(fs.readdirSync(home), ["antigravity-history"]);
});

test("concurrent first connections share a worker and a bounded history", integration, async t => {
  const home = makeTempDir();
  const one = client(t, { HOME: home });
  const two = client(t, { HOME: home }, one.bin);
  const args = { cwd: one.cwd, sessionId: "race" };
  const launches = await Promise.all([one, two].map(c => c.call("task", { ...args, prompt: "STALL" })));
  for (const c of [one, two]) assert.equal((await c.call("status", args)).active, 2);
  for (const item of launches) await one.call("cancel", { ...args, jobId: item.jobId });
  for (let i = 0; i < 9; i++) await two.call("task", { ...args, prompt: "task " + i, background: false });
  assert.equal((await one.call("status", args)).jobs.length, 10);
  assert.equal((await two.call("status", { ...args, all: true })).jobs.length, 11);
});

test("cancelled named result polls leave the original job running", integration, async t => {
  const { cwd, child, call, request } = client(t);
  const args = { cwd, sessionId: "poll" };
  const { jobId } = await call("task", { ...args, prompt: "STALL" });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "poll", method: "tools/call",
    params: { name: "antigravity_result", arguments: { ...args, jobId } } }) + "\n");
  await request("ping", {});
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "poll" } }) + "\n");
  assert.equal((await call("status", { ...args, jobId })).status, "running");
  assert.equal((await call("cancel", args)).status, "cancelled");
});

test("a status wait uses the initial deadline set and reports current membership", integration, async t => {
  const { cwd, call, request } = client(t);
  const first = await call("task", { cwd, prompt: "STALL" });
  const poll = call("status", { cwd, wait: true });
  await request("ping", {});
  const next = await call("task", { cwd, prompt: "STALL" });
  const done = await call("task", { cwd, purpose: "consult", prompt: "finished", background: false });
  await call("cancel", { cwd, jobId: first.jobId });
  const snapshot = await poll;
  assert.equal(snapshot.active, 1);
  assert.equal(snapshot.jobs[0].jobId, next.jobId);
  assert.equal(snapshot.total, 3);
  assert.equal(snapshot.resumeCandidate.jobId, done.jobId);
  await call("cancel", { cwd, jobId: next.jobId });
});

test("named sessions never route through a different client CLI", integration, async t => {
  const home = makeTempDir();
  const first = client(t, { HOME: home });
  const second = client(t, { HOME: home });
  const context = { cwd: first.cwd, sessionId: "same" };
  await first.call("status", context);
  // Select different binaries without changing any environment value except PATH.
  for (const instance of [first, second]) {
    const executable = path.join(instance.bin, "agy");
    writeExecutable(executable, "#!/usr/bin/env node\nprocess.env.FIXTURE_REPLY = " + JSON.stringify(instance.bin) + ";\n" +
      fs.readFileSync(executable, "utf8").replace(/^#!.*\n/, ""));
  }
  const reply = await second.call("task", { ...context, prompt: "hello", background: false });
  assert.equal(reply.response, second.bin);
  assert.equal((await first.call("status", context)).total, 0);
});

test("a cancelled named launch in a pending batch is not left running", integration, async t => {
  const { cwd, call, child } = client(t);
  const link = path.join(cwd, "alias");
  fs.symlinkSync(cwd, link);
  const context = { cwd: link, sessionId: "queued" };
  await call("status", context);
  const launch = {jsonrpc:"2.0",id:"launch",method:"tools/call",params:{name:"antigravity_task",arguments:{...context,prompt:"STALL"}}};
  const slow = {...launch,id:"slow",params:{name:"antigravity_task",arguments:{...context,prompt:"STALL",background:false}}};
  child.stdin.write(JSON.stringify([launch,slow]) + "\n");
  const deadline = Date.now() + 3000;
  while ((await call("status", context)).active !== 2) {
    assert.ok(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  fs.unlinkSync(link);
  fs.symlinkSync(makeTempDir(), link);
  context.cwd = cwd;
  for (const requestId of ["launch", "slow"]) {
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/cancelled",params:{requestId}})+"\n");
  }
  const final = await call("status", { ...context, wait: true, timeoutMs: 3000 });
  assert.equal(final.active, 0);
  assert.deepEqual(final.jobs.map(item => item.status), ["cancelled", "cancelled"]);
});

test("trusted hooks review only an approved, unchanged snapshot in the matching turn", integration, async t => {
  const home = makeTempDir();
  const receipt = path.join(home, "receipt");
  const verdictFile = path.join(home, "verdict");
  const {cwd, bin, call} = client(t, {CODEX_HOME: home, RECEIPT:receipt, VERDICT_FILE:verdictFile, ANTIGRAVITY_SESSION_IDLE_MS:"5000"});
  const file = path.join(cwd, "file");
  const setup = (reviewGate, args = {}, failure = false) => call("setup", {cwd, reviewGate, ...args}, failure);
  const hook = (turn, verdict = "", override = {}) => {
    fs.writeFileSync(verdictFile, verdict);
    const event = verdict ? "Stop" : "UserPromptSubmit";
    const script = verdict ? "stop-review-gate" : "command-alias";
    const result = run(process.execPath, ["plugins/antigravity/scripts/" + script + ".mjs"], {
      env: {HOME:home, CODEX_HOME:home, RECEIPT:receipt, GATE_VERDICT:verdict,
        PATH:[bin, path.dirname(process.execPath), path.dirname(fixtureGit), "/usr/bin", "/bin"].join(path.delimiter),
        GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:process.env.GIT_CONFIG_GLOBAL},
      input: JSON.stringify({hook_event_name:event, cwd, session_id:"one", turn_id:turn, stop_hook_active:false,
        prompt:"private-hook-message", last_assistant_message:"private-hook-message", ...override})
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private-hook-message/);
    return JSON.parse(result.stdout);
  };
  await setup("enable");
  fs.writeFileSync(file, "approved change");
  const token = turn => hook(turn).hookSpecificOutput.additionalContext.match(/gateTurn=([a-f0-9]{64})/)[1];
  const {input, snapshotDigest} = await setup("preview");
  assert.match(input, /approved change/);
  const approve = turn => setup("approve", { gateTurn: token(turn), snapshotDigest });
  await setup("skip", {gateTurn: token("skip")});
  assert.deepEqual(hook("skip", "ALLOW: ok"), {});
  await approve("changed");
  fs.appendFileSync(file, " new");
  assert.match(hook("changed", "ALLOW: ok").reason, /changed/);
  fs.writeFileSync(file, "approved change");
  assert.match(await setup("approve", {gateTurn:token("pass"), snapshotDigest:"skip"}, true), /digest/);
  await approve("pass");
  assert.deepEqual(hook("pass", "ALLOW: ok", {session_id:"other"}), {});
  assert.deepEqual(hook("pass", "ALLOW: ok", {stop_hook_active:true}), {});
  assert.equal(fs.existsSync(receipt), false);
  assert.match(hook("pass", "ALLOW: ok").systemMessage, /--session-id one/);
  assert.deepEqual(hook("pass", "ALLOW: ok"), {});
  await approve("fail");
  const fullReply = "BLOCK: file:1 defect" + " detail".repeat(700);
  const feedback = hook("fail", fullReply).reason;
  assert.match(feedback, /truncated/);
  assert.match(feedback, /file:1 defect/);
  const session = {cwd, sessionId:"one"};
  const history = await call("status", session);
  assert.equal(history.total, 2);
  assert.equal(history.jobs[0].kind, "stop_review");
  assert.equal(history.jobs[0].conversationId, undefined);
  assert.ok(feedback.includes("$antigravity:result " + history.jobs[0].jobId + " --session-id one"));
  const latest = await call("result", session);
  assert.equal(latest.response, fullReply);
  assert.equal((await call("resume_candidate", session)).available, false);
  assert.match(await call("task", {...session, conversationId:latest.conversationId}, true), /Unknown/);
  assert.equal((await call("status", {...session,sessionId:"other"})).total, 0);
  await approve("invalid");
  assert.match(hook("invalid", "ALLOW: ok\nBLOCK: defect").reason, /Invalid/);
  await approve("mixed");
  assert.match(hook("mixed", "ALLOW: ok BLOCK: bad").reason, /Invalid/);
  await approve("quota");
  assert.match(hook("quota","QUOTA").reason,/Antigravity quota exhausted\. Resets in 16m51s\./);
  assert.deepEqual(hook("quota","QUOTA"),{});
  await approve("unicode");
  assert.match(hook("unicode", "ALLOW: ok\u2028BLOCK: bad").reason, /Invalid/);
  assert.deepEqual(hook("removed", "ALLOW: ok", {cwd:path.join(cwd,"missing")}), {});
  assert.deepEqual(hook("missing", "ALLOW: ok", {cwd:undefined}), {});
  await approve("interrupted");
  assert.deepEqual(hook("interrupted", "ALLOW: ok", {hook_event_name:"Interrupt"}), {});
  assert.deepEqual(hook("interrupted", "ALLOW: ok"), {});
  await approve("disabled");
  await setup("disable");
  assert.deepEqual(fs.readdirSync(path.join(home, "antigravity-review-gates")), []);
  await setup("enable");
  assert.deepEqual(hook("disabled", "ALLOW: ok"), {});
  assert.deepEqual(hook("setup-only", "ALLOW: ok"), {});
  token("missing-decision");
  assert.match(hook("missing-decision", "ALLOW: ok").reason, /No approved/);
  assert.equal(fs.readFileSync(receipt, "utf8"), "received\n".repeat(6));
});

test("job status includes lifecycle, a safe summary and commands for that job", integration, async t => {
  const {cwd, call} = client(t);
  const launched = await call("task", {cwd, purpose:"consult", prompt:"private STALL"});
  const {jobId} = launched;
  assert.equal(launched.phase, "starting");
  const deadline = Date.now() + 5000;
  let running;
  do {
    running = await call("status", {cwd, jobId, wait:true, timeoutMs:100});
  } while (running.phase === "starting" && Date.now() < deadline);
  assert.equal(running.phase, "awaiting-response");
  assert.equal(running.summary, "Read-only consultation");
  assert.equal(running.cwd, cwd);
  const location = /^[a-zA-Z0-9_./:-]+$/.test(cwd) ? " --cwd " + cwd : "";
  assert.ok(running.followUps.includes("$antigravity:cancel " + jobId + location));
  assert.doesNotMatch(JSON.stringify(running), /private STALL/);
  await call("cancel", {cwd, jobId});
  const {jobs} = await call("status", {cwd});
  assert.equal(jobs[0].phase, "cancelled");
  assert.deepEqual(jobs[0].followUps, ["$antigravity:result " + jobId + location]);
});

test("manual previews pin auto selection and reject changed material before sending", integration, async t => {
  const receipt = path.join(makeTempDir(), "receipt");
  const { cwd, call } = client(t, { RECEIPT: receipt });
  runGitSetup(["commit", "--allow-empty", "-m", "base"], cwd);
  runGitSetup(["checkout", "-b", "feature"], cwd);
  fs.writeFileSync(path.join(cwd, "feature"), "safe");
  runGitSetup(["add", "."], cwd);
  runGitSetup(["commit", "-m", "feature"], cwd);
  const args = {cwd, scope:"auto", sessionId:"release"};
  const {scope, base, snapshotDigest} = await call("review", {...args, preview:true});
  assert.equal(scope, "branch");
  fs.writeFileSync(path.join(cwd, "private"), "unrelated");
  assert.match(await call("review", {...args, snapshotDigest}, true), /changed/);
  const preview = await call("adversarial_review", {...args, preview:true});
  assert.equal(preview.scope, "working-tree");
  assert.equal(preview.fileCount, 1);
  assert.equal(preview.previewBytes, Buffer.byteLength(preview.input));
  fs.appendFileSync(path.join(cwd, "private"), "changed");
  assert.match(await call("adversarial_review", {...args, snapshotDigest:preview.snapshotDigest}, true), /changed/);
  assert.equal(fs.existsSync(receipt), false);
  const done = await call("review", {...args, scope, base, snapshotDigest, background:false});
  assert.doesNotMatch(done.response, /unrelated/);
  assert.ok(done.followUps[0].endsWith("--session-id release"));
});

test("an excerpt review never displaces the Rescue candidate", integration, async t => {
  const {cwd, call} = client(t);
  const task = opts => call("task", {cwd, background:false, prompt:"example", ...opts});
  const consult = await task({purpose:"consult"});
  const excerpt = await task({purpose:"review"});
  await task({});
  assert.equal((await call("resume_candidate", {cwd})).conversationId, consult.conversationId);
  const next = await call("task", {cwd, resume:true, background:false});
  assert.match(next.response, /next unresolved step/);
  assert.match(await call("task", {cwd}, true), /prompt/);
  assert.equal((await task({resume:true})).conversationId, consult.conversationId);
  assert.equal((await task({conversationId:excerpt.conversationId})).conversationId, excerpt.conversationId);
});

test("Stop reports only matching background activity without enabling the gate", integration, async t => {
  const home = makeTempDir();
  const receipt = path.join(home,"receipt");
  const {cwd:outer, call} = client(t, {CODEX_HOME:home,RECEIPT:receipt});
  const cwd = path.join(outer,"sub");
  fs.mkdirSync(cwd);
  function stop(sessionId, active = false) {
    const result = run(process.execPath, ["plugins/antigravity/scripts/stop-review-gate.mjs"], {
      env: { CODEX_HOME:home, HOME:home },
      input: JSON.stringify({hook_event_name:"Stop", stop_hook_active:active, cwd, session_id:sessionId})
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const args = {cwd, sessionId:"session"};
  const {jobId} = await call("task", {...args, prompt:"STALL"});
  await waitForReceipt(receipt);
  assert.deepEqual(stop("other"), {});
  assert.ok(stop("session").systemMessage.includes(jobId));
  assert.ok(stop("session", true).systemMessage.includes(jobId));
  initGitRepo(cwd);
  assert.deepEqual(stop("session"), {});
  assert.equal((await call("status",args)).total,0);
  await call("cancel", {...args, cwd:outer, jobId});
  assert.deepEqual(stop("session"), {});
});

test("adversarial reviews reject prose and inconsistent verdicts but preserve raw diagnostics", integration, async t => {
  for (const reply of ["I cannot review", '{"verdict":"approve","summary":"ok","findings":[{}],"next_steps":[]}']) {
    const {cwd, call} = client(t, {FIXTURE_REPLY:reply});
    fs.writeFileSync(path.join(cwd, "note"), "example");
    const failed = JSON.parse(await call("adversarial_review", {cwd, background:false}, true));
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /Invalid adversarial/);
    assert.equal(failed.response, reply);
    assert.equal((await call("resume_candidate", {cwd})).available, false);
  }
});

test("a fresh background Rescue blocks implicit resume but leaves an idle explicit ID usable", integration, async t => {
  const {cwd, call} = client(t);
  const args = {cwd, sessionId:"scope"};
  const first = await call("task", {...args, prompt:"first", purpose:"consult", background:false});
  const active = await call("task", {...args, prompt:"STALL", purpose:"consult"});
  assert.deepEqual(await call("resume_candidate", args), {available:false, busy:true, jobId:active.jobId});
  assert.match(await call("task", {...args, resume:true}, true), /busy/);
  assert.deepEqual(await call("resume_candidate", {...args, sessionId:"other"}), {available:false});
  const next = await call("task", {...args, conversationId:first.conversationId, background:false});
  assert.equal(next.conversationId, first.conversationId);
  await call("cancel", {...args, jobId:active.jobId});
  assert.equal((await call("resume_candidate", args)).available, true);
});

test("a replacement worker cannot spend a previous Stop approval", integration, async t => {
  const home = makeTempDir();
  const receipt = path.join(home, "receipt");
  const {cwd, call} = client(t, {CODEX_HOME:home, RECEIPT:receipt, ANTIGRAVITY_SESSION_IDLE_MS:"400"});
  const setup = (reviewGate, fields = {}) => call("setup", {cwd, reviewGate, ...fields});
  const hook = (turn, event) => {
    const script = event === "Stop" ? "stop-review-gate" : "command-alias";
    const response = run(process.execPath, ["plugins/antigravity/scripts/" + script + ".mjs"], {
      env:{CODEX_HOME:home, HOME:home},
      input:JSON.stringify({cwd, prompt:"test", hook_event_name:event, stop_hook_active:false, session_id:"one", turn_id:turn})
    });
    return JSON.parse(response.stdout);
  };
  await setup("enable");
  fs.writeFileSync(path.join(cwd,"file"), "change");
  const {snapshotDigest} = await setup("preview");
  for (const turn of ["unavailable", "replaced"]) {
    const hint = hook(turn, "UserPromptSubmit").hookSpecificOutput.additionalContext;
    await setup("approve", {gateTurn:hint.match(/gateTurn=([a-f0-9]{64})/)[1], snapshotDigest});
    await new Promise(resolve => setTimeout(resolve, 850));
    if (turn === "replaced") await call("status", {cwd, sessionId:"one"});
    assert.equal(hook(turn, "Stop").decision, "block");
    assert.deepEqual(hook(turn, "Stop"), {});
    assert.equal(fs.existsSync(receipt), false);
  }
});

const hasTerminal = ["darwin","linux"].includes(process.platform) && fs.existsSync("/usr/bin/script");
const terminalIntegration = {...integration,skip:!hasTerminal};

for (const trusted of [true,false]) {
  test("MCP preserves the selected project and " + (trusted ? "names a fresh conversation once" : "does not accept CLI trust"), integration, async t => {
    const log = path.join(makeTempDir(),"terminal");
    const id = "628547d5-f48c-4466-ae27-24a481b93822";
    const {bin,cwd,call} = client(t, {TERMINAL_LOG:log, FAKE_SESSION:id, EXPECT_PROJECT:"fixture", TRUST_PROMPT:trusted ? "" : "1"});
    const directory = path.join(bin,".gemini","config","projects");
    fs.mkdirSync(directory,{recursive:true});
    fs.mkdirSync(path.join(bin,".gemini","antigravity-cli"));
    const folderUri = (await import("node:url")).pathToFileURL(cwd).href;
    fs.writeFileSync(path.join(directory,"fixture.json"),JSON.stringify({id:"fixture",projectResources:{resources:[{folderUri}]}}));
    const args = {cwd,background:false,purpose:"consult"};
    const first = await call("task",{...args,prompt:"Check\npermissions"});
    assert.equal(first.status,"completed",JSON.stringify(first));
    assert.equal(first.projectId,"fixture");
    assert.equal(first.titleApplied,trusted && hasTerminal);
    assert.equal(first.taskTitle,"Antigravity Companion Task: Check permissions");
    if (trusted && hasTerminal) {
      assert.equal(first.conversationId,id);
      assert.equal(first.conversationTitle,"Antigravity Companion Task: Check permissions");
    } else assert.notEqual(first.conversationId,id);
    const second = await call("task",{...args,resume:true,prompt:"Continue"});
    assert.equal(second.conversationId,first.conversationId);
    assert.equal(second.conversationTitle,first.conversationTitle);
    if (hasTerminal) {
      assert.equal(fs.readFileSync(log,"utf8"),trusted ? "opened\n/rename " + first.conversationTitle + "\n" : "opened\n");
    } else assert.equal(fs.existsSync(log),false);
  });
}

test("named results survive worker exit and a new process in the same checkout", integration, async t => {
  const home = makeTempDir();
  const env = {HOME:home, CODEX_HOME:home, FIXTURE_REPLY:"stored reply", ANTIGRAVITY_SESSION_IDLE_MS:"50"};
  const first = client(t, env);
  const nested = path.join(first.cwd,"nested");
  fs.mkdirSync(nested);
  const scope = {cwd:nested, sessionId:"stable"};
  const task = await first.call("task", {...scope, purpose:"consult", prompt:"check", background:false});
  const gate = await first.call("setup",{cwd:nested, reviewGate:"enable"});
  assert.equal(gate.reviewGate,true);
  first.child.stdin.end();
  await first.closed;
  const directory = path.join(home,"antigravity-history");
  const folder = path.join(directory,fs.readdirSync(directory)[0],task.jobId);
  assert.equal(fs.statSync(folder).mode & 0o077,0);
  assert.equal(fs.statSync(path.join(folder,"result")).mode & 0o077,0);
  const metadata = fs.readFileSync(path.join(folder,"metadata"),"utf8");
  assert.doesNotMatch(metadata,/stored reply|controller|FIXTURE_REPLY|check"/);
  // A different worker environment guarantees an empty memory cache.
  const second = client(t,{...env,ANTIGRAVITY_SESSION_IDLE_MS:"800"},first.bin);
  const fromRoot = {cwd:first.cwd,sessionId:scope.sessionId};
  const status = await second.call("status",fromRoot);
  assert.equal(status.total,1);
  assert.equal(status.reviewGate,false);
  assert.equal(status.resumeCandidate.conversationId,task.conversationId);
  assert.equal(status.jobs[0].response,undefined);
  const recovered = await second.call("result",{...fromRoot,jobId:task.jobId.slice(0,10)});
  assert.equal(recovered.response,"stored reply");
  assert.equal(recovered.cwd,nested);
  const change = await second.call("task",{...fromRoot,conversationId:task.conversationId,prompt:"follow up",
    model:"gemini-4-neon-low", effort:"low", background:false});
  assert.equal(change.conversationId,task.conversationId);
  assert.equal(change.effort,"low");
  assert.equal(change.taskTitle,task.taskTitle);
  assert.equal((await second.call("result",{...scope,jobId:task.jobId})).model,null);
  const again = await second.call("task",{...scope,resume:true,effort:"medium",background:false});
  assert.equal(again.model,"gemini-4-neon-medium");
  assert.equal(again.effort,"medium");
  assert.equal(again.conversationId,task.conversationId);
  assert.equal((await second.call("status",{...scope,sessionId:"other"})).total,0);
  assert.equal((await second.call("status",{cwd:nested})).total,0);
  initGitRepo(nested);
  assert.equal((await second.call("status",scope)).total,0);
  assert.match(await second.call("task",{...scope,conversationId:task.conversationId,prompt:"hi"},true),/Unknown/);
});

test("different workers cannot resume a named thread concurrently", integration, async t => {
  const home = makeTempDir();
  const env = {HOME:home, CODEX_HOME:home};
  const a = client(t,env);
  const b = client(t,{...env,ANTIGRAVITY_SESSION_IDLE_MS:"2000"},a.bin);
  const args = {cwd:a.cwd,sessionId:"one",purpose:"consult"};
  const job = await a.call("task",{...args,prompt:"begin",background:false});
  const continuation = {...args,conversationId:job.conversationId,prompt:"STALL"};
  const active = await a.call("task",continuation);
  assert.equal((await b.call("resume_candidate",{cwd:a.cwd,sessionId:args.sessionId})).busy,true);
  assert.match(await b.call("task",continuation,true),/busy/);
  await a.call("cancel",{cwd:a.cwd,sessionId:"one",jobId:active.jobId});
  assert.equal((await b.call("resume_candidate",{cwd:a.cwd,sessionId:args.sessionId})).busy,false);
  const workers = [a,b];
  const attempts = await Promise.all(workers.map(worker => worker.request("tools/call",{
    name:"antigravity_task",arguments:continuation
  })));
  const winners = attempts.filter(result => !result.isError);
  assert.equal(winners.length,1);
  assert.match(attempts.find(result => result.isError).content[0].text,/busy/);
  const owner = workers[attempts.indexOf(winners[0])];
  const {jobId} = JSON.parse(winners[0].content[0].text);
  assert.equal((await owner.call("cancel",{cwd:a.cwd,sessionId:args.sessionId,jobId})).status,"cancelled");
  assert.equal((await b.call("task",{...continuation,prompt:"continue",background:false})).conversationId,job.conversationId);
});

test("model discovery accepts a new exact ID, validates efforts and preserves defaults", integration, async t => {
  const {call,cwd} = client(t,{FAKE_CATALOG:"Fetching available models...\nfuture-2-max\tFuture (Max)\nfuture-auto\tAutomatic"});
  const setup = await call("setup");
  assert.equal(setup.catalogSource,"cli");
  assert.deepEqual(setup.profiles,[{model:"future-2-max",effort:"max"},{model:"future-auto",effort:null}]);
  assert.deepEqual(setup.profile,{model:null,effort:null});
  const args = {cwd,model:"future-2-max",effort:"max",prompt:"Explain",purpose:"consult",background:false};
  const result = await call("task",args);
  assert.equal(result.model,args.model);
  assert.equal(result.effort,args.effort);
  assert.match(await call("task",{...args,effort:"low"},true),/match/);
  assert.match(await call("task",{...args,model:"unknown-max"},true),/Unknown/);
  assert.match(await call("task",{...args,model:"--project"},true),/exact/);
  assert.equal((await call("task",{...args,model:"future-auto",effort:undefined,resume:true})).effort,null);
});

test("quota failures keep the reported reset interval but omit private CLI diagnostics", integration, async t => {
  const error = "transport error (ResourceExhausted, HTTP 429): Individual quota reached. " +
    "Please upgrade your subscription to increase your limits. Resets in 1h2m41s.: RESOURCE_EXHAUSTED private";
  const expected = "Antigravity quota exhausted. Resets in 1h2m41s.";
  const {call,cwd} = client(t,{FIXTURE_FAILURE:JSON.stringify({error})});
  const args = {cwd,prompt:"check",background:false};
  const failure = JSON.parse(await call("task",args,true));
  assert.equal(failure.status,"failed");
  assert.equal(failure.error,expected);
  assert.equal(failure.conversationId,undefined);
  assert.equal(JSON.parse(await call("result",{cwd,jobId:failure.jobId},true)).error,expected);
  assert.equal((await call("status",{cwd})).jobs[0].error,expected);
  const startup = client(t,{INIT_FAILURE:"Individual quota reached. Resets in bad-data."});
  assert.equal(await startup.call("setup",{},true),"Antigravity quota exhausted.");
});

test("only a matching failed CLI result can report a quota or rate limit", integration, async t => {
  const quota = "Individual quota reached. Resets in 45s.";
  const ordinary = client(t,{FIXTURE_REPLY:quota});
  assert.equal((await ordinary.call("task",{cwd:ordinary.cwd,prompt:"check",background:false})).response,quota);
  for (const [reply,expected] of [
    [{error:"transport error (HTTP 429): private"},"Antigravity rate limit reached (HTTP 429)."],
    [{error:quota,conversation_id:"other"},"Invalid or unsuccessful Antigravity result."],
    [{error:"private failure"},"Invalid or unsuccessful Antigravity result."]
  ]) {
    const {call,cwd} = client(t,{FIXTURE_FAILURE:JSON.stringify(reply)});
    assert.equal(JSON.parse(await call("task",{cwd,prompt:"check",background:false},true)).error,expected);
  }
});

test("anonymous jobs do not create durable history", integration, async t => {
  const home = makeTempDir();
  const {call,cwd} = client(t,{HOME:home,CODEX_HOME:home});
  await call("task",{cwd,prompt:"text",background:false});
  assert.deepEqual(fs.readdirSync(home),[]);
});

test("adversarial review validates final structured output even with concatenated CLI turns", integration, async t => {
  const valid = {verdict:"approve",summary:"OK",findings:[],next_steps:[]};
  const json = JSON.stringify(valid);
  const {call,cwd} = client(t,{FIXTURE_REPLY:json+"\n"+json+"\n",NATIVE_RESULT:json});
  const result = await call("task",{cwd,purpose:"adversarial",prompt:"check",background:false});
  assert.deepEqual(result.review,valid);
  assert.deepEqual(JSON.parse(result.response),valid);
  const absent = client(t,{FIXTURE_REPLY:json,NATIVE_RESULT:"null"});
  assert.deepEqual((await absent.call("task",{cwd:absent.cwd,purpose:"adversarial",prompt:"check",background:false})).review,valid);
  const bad = client(t,{FIXTURE_REPLY:json,NATIVE_RESULT:JSON.stringify({...valid,verdict:"needs-attention"})});
  const failed = await bad.call("task",{cwd:bad.cwd,purpose:"adversarial",prompt:"check",background:false},true);
  assert.match(failed,/Invalid adversarial/);
});

test("implicit resume inherits the last successful profile of the selected discussion", integration, async t => {
  const {call,cwd} = client(t);
  const args = {cwd,sessionId:"inherit",background:false,prompt:"Discuss"};
  const initial = await call("task",{...args,purpose:"consult",model:"gemini-4-neon-low",effort:"low"});
  const review = await call("task",{...args,purpose:"review",conversationId:initial.conversationId,
    model:"gemini-4-neon-high",effort:"high"});
  await call("task",{...args,purpose:"review"});
  const candidate = await call("resume_candidate",{cwd,sessionId:args.sessionId});
  assert.equal(candidate.conversationId,initial.conversationId);
  assert.equal(candidate.model,review.model);
  const next = await call("task",{...args,resume:true});
  assert.equal(next.model,review.model);
  assert.equal(next.effort,review.effort);
});

test("changing PATH resolution during a job cannot move its result to a different CLI", integration, async t => {
  const fallback = makeTempDir();
  const receipt = path.join(fallback,"receipt");
  const {call,cwd,bin} = client(t,{PATH:fallback,RECEIPT:receipt});
  const original = path.join(bin,"agy");
  const replacement = path.join(fallback,"agy");
  fs.copyFileSync(original,replacement);
  fs.copyFileSync(path.join(bin,"package.json"),path.join(fallback,"package.json"));
  const args = {cwd,sessionId:"pinned"};
  const task = await call("task",{...args,prompt:"STALL",purpose:"consult"});
  const deadline = Date.now() + integration.timeout;
  while (!fs.existsSync(receipt)) {
    assert.ok(Date.now() < deadline && !t.signal.aborted,"The fake CLI did not receive the prompt.");
    await new Promise(resolve => setTimeout(resolve,10));
  }
  fs.renameSync(original,original+".old");
  assert.equal((await call("status",args)).total,0);
  fs.renameSync(original+".old",original);
  assert.equal((await call("cancel",{...args,jobId:task.jobId})).status,"cancelled");
});

test("redirected launch alias cannot expose a busy task in its former scope", integration, async t => {
  const {cwd,call} = client(t);
  const alias = path.join(cwd,"alias");
  const next = path.join(cwd,"next");
  fs.mkdirSync(next);
  fs.symlinkSync(cwd,alias);
  const args = {cwd:alias,sessionId:"busy"};
  const task = await call("task",{...args,purpose:"consult",prompt:"STALL"});
  try {
    fs.unlinkSync(alias);
    fs.symlinkSync(next,alias);
    assert.equal((await call("status",args)).total,0);
    assert.deepEqual(await call("resume_candidate",args),{available:false});
    assert.match(await call("task",{...args,resume:true},true),/Unknown conversation/);
  } finally {
    await call("cancel",{...args,cwd,jobId:task.jobId});
  }
});

test("named in-memory conversations can continue with a profile inside a checkout", integration, async t => {
  const repo = makeTempDir();
  initGitRepo(repo);
  const home = path.join(repo,".codex");
  const {cwd,call} = client(t,{CODEX_HOME:home});
  const args = {cwd,sessionId:"local",background:false,purpose:"consult"};
  const task = await call("task",{...args,prompt:"Begin"});
  assert.match(task.historyWarning,/Could not save/);
  assert.equal(fs.existsSync(home),false);
  const follow = await call("task",{...args,resume:true});
  assert.equal(follow.conversationId,task.conversationId);
  assert.equal(fs.existsSync(home),false);
});

test("unrelated damaged metadata cannot block a known result or a unique live prefix", integration, async t => {
  const home = makeTempDir();
  const env = {HOME:home,CODEX_HOME:home};
  const first = client(t,env);
  const args = {cwd:first.cwd,sessionId:"durable"};
  const saved = await first.call("task",{...args,prompt:"saved",background:false});
  const broken = await first.call("task",{...args,prompt:"broken",background:false});
  const base = path.join(home,"antigravity-history");
  fs.writeFileSync(path.join(base,fs.readdirSync(base)[0],broken.jobId,"metadata"),"{");
  const second = client(t,{...env,ANTIGRAVITY_SESSION_IDLE_MS:"2000"},first.bin);
  const result = await second.call("result",{...args,jobId:saved.jobId});
  assert.equal(result.response,saved.response);
  await second.call("result",args,true);
  const active = await second.call("task",{...args,prompt:"STALL"});
  assert.equal((await second.call("cancel",{...args,jobId:active.jobId.slice(0,16)})).status,"cancelled");
});

test("a split title quoting a trust prompt cannot mask a real prompt", terminalIntegration, async t => {
  for (const late of [false,true]) {
    const log = path.join(makeTempDir(),"terminal");
    const id = "628547d5-f48c-4466-ae27-24a481b93822";
    const {bin,cwd,call} = client(t,{TERMINAL_LOG:log,FAKE_SESSION:id,SPLIT_ECHO:"1",LATE_TRUST:late ? "1" : ""});
    fs.mkdirSync(path.join(bin,".gemini","antigravity-cli"),{recursive:true});
    const task = await call("task",{cwd,background:false,prompt:"Check why Do you trust requires permission here"});
    assert.equal(task.titleApplied,!late);
    assert.equal(fs.readFileSync(log,"utf8"),late ? "opened\n" : "opened\n/rename " + task.taskTitle + "\n");
  }
});

test("an early naming exit falls back without waiting for the terminal deadline", terminalIntegration, async t => {
  const log = path.join(makeTempDir(),"terminal");
  const {bin,cwd,call} = client(t,{TERMINAL_LOG:log,EARLY_EXIT:"1"});
  fs.mkdirSync(path.join(bin,".gemini","antigravity-cli"),{recursive:true});
  const task = await call("task",{cwd,background:false,prompt:"Check"});
  assert.equal(task.status,"completed");
  assert.equal(task.titleApplied,false);
  assert.equal(fs.readFileSync(log,"utf8"),"opened\n");
});

test("a broken nested Git pointer blocks exact recovery through a deleted folder", integration, async t => {
  const {cwd,call} = client(t);
  const parent = path.join(cwd,"parent");
  const sub = path.join(parent,"sub");
  fs.mkdirSync(sub,{recursive:true});
  const args = {cwd:sub,sessionId:"broken-pointer"};
  const {jobId} = await call("task",{...args,prompt:"check",background:false});
  fs.rmdirSync(sub);
  fs.writeFileSync(path.join(parent,".git"),"gitdir: missing\n");
  assert.match(await call("result",{...args,jobId},true),/ENOENT|Unknown job|Git directory/);
  assert.equal((await call("result",{...args,cwd,jobId})).status,"completed");
});

test("model discovery cannot redirect a launch alias to another folder in the checkout", integration, async t => {
  const receipt = path.join(makeTempDir(),"receipt");
  const {cwd,call,bin} = client(t,{RECEIPT:receipt,FAKE_CATALOG:"new-high\tNew (High)"});
  const alias = path.join(cwd,"alias");
  const sub = path.join(cwd,"sub");
  fs.mkdirSync(sub);
  fs.symlinkSync(sub,alias);
  const cli = path.join(bin,"agy");
  const swap = "fs.unlinkSync(" + JSON.stringify(alias) + "); fs.symlinkSync(" +
    JSON.stringify(cwd) + "," + JSON.stringify(alias) + ");";
  fs.writeFileSync(cli,fs.readFileSync(cli,"utf8").replace('if (process.env.FAKE_CATALOG)',swap + ' if (process.env.FAKE_CATALOG)'));
  assert.match(await call("task",{cwd:alias,prompt:"check",model:"new-high"},true),/Workspace directory changed/);
  assert.equal((await call("status",{cwd})).total,0);
  assert.equal(fs.existsSync(receipt),false);
});

test("a missing subfolder cannot revive an ID under a different checkout or CLI", integration, async t => {
  const binB = makeTempDir();
  const {cwd,call,bin} = client(t,{PATH:binB});
  const cli = path.join(bin,"agy");
  fs.copyFileSync(cli,path.join(binB,"agy"));
  const sub = path.join(cwd,"sub");
  fs.mkdirSync(sub);
  const scope = {cwd:sub,sessionId:"fixed"};
  const task = await call("task",{...scope,prompt:"check",background:false});
  const lookup = {...scope,jobId:task.jobId};
  const original = path.join(makeTempDir(),"original");
  fs.renameSync(cwd,original);
  assert.equal((await call("result",lookup)).status,"completed");
  fs.mkdirSync(cwd);
  initGitRepo(cwd);
  for (const tool of ["result","status","cancel"]) {
    assert.match(await call(tool,lookup,true),/Unknown job|changed/);
  }
  fs.renameSync(cwd,path.join(makeTempDir(),"replacement"));
  fs.renameSync(original,cwd);
  fs.rmdirSync(sub);
  fs.renameSync(cli,cli+".old");
  assert.match(await call("result",lookup,true),/Unknown job|changed/);
  fs.renameSync(cli+".old",cli);
  assert.equal((await call("result",lookup)).status,"completed");
});

test("a waiting status cannot combine an old checkout with a new nested repository", integration, async t => {
  const {cwd,call,request} = client(t);
  const child = path.join(cwd,"child");
  fs.mkdirSync(child);
  const active = await call("task",{cwd:child,prompt:"STALL"});
  const pending = request("tools/call",{name:"antigravity_status",arguments:{cwd:child,wait:true,timeoutMs:3000}});
  await request("ping",{});
  initGitRepo(child);
  const nested = await call("task",{cwd:child,prompt:"STALL",purpose:"consult"});
  await call("cancel",{cwd,jobId:active.jobId});
  const result = await pending;
  await call("cancel",{cwd:child,jobId:nested.jobId});
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,/changed/);
});

test("exact archived IDs survive deletion of a subfolder only in their original checkout", integration, async t => {
  const home = makeTempDir();
  const env = {HOME:home,CODEX_HOME:home};
  const a = client(t,env);
  const b = client(t,{...env,ANTIGRAVITY_SESSION_IDLE_MS:"2000"},a.bin);
  const sub = path.join(a.cwd,"sub");
  fs.mkdirSync(sub);
  const args = {cwd:sub,sessionId:"original"};
  const {jobId} = await a.call("task",{...args,prompt:"saved",background:false});
  fs.rmdirSync(sub);
  for (const name of ["result","status","cancel"]) {
    assert.equal((await b.call(name,{...args,jobId})).status,"completed");
  }
  await b.call("result",{...args,jobId:jobId.slice(0,16)},true);
  await b.call("result",{...args,jobId,cwd:path.join(a.cwd,"other")},true);
  await b.call("result",{...args,jobId,sessionId:"other"},true);
  fs.renameSync(path.join(a.cwd,".git"),path.join(a.cwd,"old"));
  initGitRepo(a.cwd);
  await b.call("result",{...args,jobId},true);
});

test("recreating a subdirectory preserves the latest profile and redirecting it never restores an older turn", integration, async t => {
  const {cwd,call} = client(t);
  const sub = path.join(cwd,"sub");
  fs.mkdirSync(sub);
  const args = {cwd,sessionId:"original"};
  const task = {purpose:"consult",prompt:"check",background:false};
  const initial = await call("task",{...args,...task,model:"gemini-4-neon-low"});
  const nested = {...args,cwd:sub};
  const latest = await call("task",{...nested,...task,conversationId:initial.conversationId,model:"gemini-4-neon-high"});
  fs.renameSync(sub,sub+"-saved");
  fs.mkdirSync(sub);
  assert.equal((await call("result",nested)).jobId,latest.jobId);
  assert.equal((await call("resume_candidate",nested)).model,latest.model);
  const next = await call("task",{...nested,resume:true,background:false});
  assert.equal(next.model,latest.model);
  fs.rmdirSync(sub);
  fs.symlinkSync(cwd,sub);
  assert.equal((await call("resume_candidate",nested)).available,false);
  assert.match(await call("task",{...nested,conversationId:initial.conversationId},true),/Unknown conversation/);
  assert.equal((await call("resume_candidate",args)).jobId,next.jobId);
});

test("an older redirected launch never hides a later visible continuation", integration, async t => {
  const home = makeTempDir();
  const env = {HOME:home,CODEX_HOME:home};
  const a = client(t,env);
  const b = client(t,{...env,ANTIGRAVITY_SESSION_IDLE_MS:"2000"},a.bin);
  const pathA = path.join(a.cwd,"alias");
  const pathB = path.join(a.cwd,"folder");
  fs.mkdirSync(pathB);
  fs.symlinkSync(a.cwd,pathA);
  const main = {cwd:a.cwd,sessionId:"test"};
  const alias = {...main,cwd:pathA};
  const start = {purpose:"consult",background:false,prompt:"check"};
  const old = await a.call("task",{...main,...start});
  const initial = await a.call("task",{...alias,...start});
  const continuation = {...main,conversationId:initial.conversationId};
  const active = await a.call("task",{...continuation,prompt:"STALL"});
  fs.unlinkSync(pathA);
  fs.symlinkSync(pathB,pathA);
  const snapshot = await a.call("status",alias);
  const cancelled = await a.call("cancel",alias);
  assert.equal(cancelled.jobId,active.jobId);
  assert.equal(snapshot.active,1);
  assert.deepEqual(snapshot.jobs.map(item => item.jobId),[active.jobId,old.jobId]);
  assert.equal(snapshot.resumeCandidate.jobId,active.jobId);
  assert.equal((await a.call("resume_candidate",alias)).available,false);
  const next = await a.call("task",{...continuation,...start,model:"gemini-4-neon-low"});
  for (const {call} of [a,b]) {
    const status = await call("status",alias);
    assert.equal(status.resumeCandidate.jobId,next.jobId);
    assert.equal((await call("resume_candidate",alias)).jobId,next.jobId);
    assert.equal((await call("result",alias)).jobId,next.jobId);
  }
  const again = await b.call("task",{...alias,resume:true,background:false});
  assert.equal(again.conversationId,initial.conversationId);
  assert.equal(again.model,next.model);
});

test("a submitted continuation stays busy when its worker dies before the CLI exits", integration, async t => {
  const home = makeTempDir();
  const env = {HOME:home,CODEX_HOME:home,TMPDIR:home};
  const first = client(t,env);
  const scope = {cwd:first.cwd,sessionId:"crash"};
  const start = await first.call("task",{...scope,prompt:"first",purpose:"consult",background:false});
  const receipt = path.join(home,"receipt");
  const args = {...scope,conversationId:start.conversationId,prompt:"STALL",background:false};
  const entry = new URL("../plugins/antigravity/scripts/lib/jobs.mjs",import.meta.url);
  const worker = spawn(process.execPath,["--input-type=module","-e",
    'import {runTool} from ' + JSON.stringify(entry.href) +
    ';await runTool("antigravity_task",JSON.parse(process.argv[1]),new AbortController().signal);',JSON.stringify(args)],
    {env:{...env,RELEASE_ON_FILE:"1",RECEIPT:receipt,PATH:[first.bin,path.dirname(process.execPath),"/usr/bin","/bin"].join(path.delimiter)},
      stdio:["ignore","ignore","inherit"]});
  const exit = new Promise(resolve => worker.once("close",resolve));
  const deadline = Date.now() + integration.timeout;
  try {
    while (!fs.existsSync(receipt)) {
      assert.equal(worker.exitCode,null);
      assert.ok(Date.now() < deadline);
      await new Promise(resolve => setTimeout(resolve,10));
    }
    worker.kill("SIGKILL");
    await exit;
    const busy = await first.call("resume_candidate",scope);
    assert.equal(busy.busy,true);
    assert.match(await first.call("task",{...args,prompt:"duplicate"},true),/busy/);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await exit;
    fs.writeFileSync(receipt+".release","");
  }
  while ((await first.call("resume_candidate",scope)).busy) {
    assert.ok(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve,10));
  }
  assert.equal((await first.call("task",{...args,prompt:"after exit"})).status,"completed");
});

test("a hidden running consultation prevents implicit fallback to an earlier discussion", integration, async t => {
  const {cwd,call} = client(t);
  const root = {cwd,sessionId:"redirect"};
  const alias = {...root,cwd:path.join(cwd,"alias")};
  const target = path.join(cwd,"target");
  fs.mkdirSync(target);
  fs.symlinkSync(cwd,alias.cwd);
  const first = await call("task",{...root,purpose:"consult",prompt:"first",background:false});
  const running = await call("task",{...alias,purpose:"consult",prompt:"STALL"});
  try {
    fs.unlinkSync(alias.cwd);
    fs.symlinkSync(target,alias.cwd);
    assert.deepEqual(await call("resume_candidate",alias),{available:false});
    assert.equal((await call("status",alias)).resumeCandidate,null);
    assert.match(await call("task",{...alias,resume:true},true),/Unknown conversation|busy/);
    assert.equal((await call("task",{...alias,conversationId:first.conversationId,background:false})).status,"completed");
  } finally {
    await call("cancel",{...root,jobId:running.jobId});
  }
});

test("follow-up commands use the current checkout when the launch directory becomes a nested repo", integration, async t => {
  const {cwd,call} = client(t);
  const child = path.join(cwd,"sub");
  fs.mkdirSync(child);
  const original = await call("task",{cwd:child,prompt:"check",background:false});
  initGitRepo(child);
  const [job] = (await call("status",{cwd})).jobs;
  assert.equal(job.cwd,child);
  assert.equal(job.jobId,original.jobId);
  const location = /^[a-zA-Z0-9_./:-]+$/.test(cwd) ? " --cwd " + cwd : "";
  assert.deepEqual(job.followUps,["$antigravity:result " + job.jobId + location]);
  assert.deepEqual((await call("result",{cwd,jobId:job.jobId})).followUps,job.followUps);
  const spaced = path.join(cwd,"another folder");
  fs.mkdirSync(spaced);
  const [listed] = (await call("status",{cwd:spaced})).jobs;
  assert.equal(listed.cwd,child);
  assert.equal(listed.followUpCwd,spaced);
  assert.deepEqual(listed.followUps,["$antigravity:result " + listed.jobId]);
  const saved = await call("result",{cwd:listed.followUpCwd,jobId:listed.jobId});
  assert.equal(saved.followUpCwd,spaced);
  assert.equal(saved.response,original.response);
});

test("Stop rechecks the approved folder after CLI startup before sending the snapshot", integration, async t => {
  const home = makeTempDir();
  const receipt = path.join(home,"receipt");
  const {bin,cwd,call} = client(t,{CODEX_HOME:home,RECEIPT:receipt,GATE_VERDICT:"ALLOW: ok"});
  const sub = path.join(cwd,"sub");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(cwd,"change"),"approved change");
  const hook = (event,name) => {
    const result = run(process.execPath,["plugins/antigravity/scripts/" + name + ".mjs"],{
      env:{HOME:bin,CODEX_HOME:home,PATH:[bin,path.dirname(process.execPath),"/usr/bin","/bin"].join(path.delimiter)},
      input:JSON.stringify({hook_event_name:event,prompt:"review",cwd:sub,session_id:"swap",turn_id:"test",stop_hook_active:false})
    });
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  await call("setup",{cwd:sub,reviewGate:"enable"});
  const hint = hook("UserPromptSubmit","command-alias").hookSpecificOutput.additionalContext;
  const gateTurn = hint.match(/gateTurn=([a-f0-9]{64})/)[1];
  const {snapshotDigest} = await call("setup",{cwd:sub,reviewGate:"preview"});
  await call("setup",{cwd:sub,reviewGate:"approve",gateTurn,snapshotDigest});
  const executable = path.join(bin,"agy");
  const fixture = fs.readFileSync(executable,"utf8");
  writeExecutable(executable,fixture.replace("const emit =", "const folder = " + JSON.stringify(sub) +
    "; fs.renameSync(folder,folder+'-old'); fs.mkdirSync(folder);\nconst emit ="));
  assert.equal(hook("Stop","stop-review-gate").decision,"block");
  assert.ok(fs.existsSync(sub+"-old"));
  assert.equal(fs.existsSync(receipt),false);
});

test("a foreground reply uses the original checkout after its folder becomes a nested repository", integration, async t => {
  const {cwd,bin,call} = client(t);
  const sub = path.join(cwd,"sub");
  fs.mkdirSync(sub);
  const executable = path.join(bin,"agy");
  const fixture = fs.readFileSync(executable,"utf8");
  writeExecutable(executable,fixture.replace("  const response =", "  fs.mkdirSync(" +
    JSON.stringify(path.join(sub,".git")) + ");\n  const response ="));
  const task = await call("task",{cwd:sub,purpose:"consult",prompt:"check",background:false});
  assert.equal(task.status,"completed");
  assert.equal(task.cwd,sub);
  assert.equal(task.followUpCwd,fs.realpathSync.native(cwd));
  assert.equal((await call("result",{cwd:task.followUpCwd,jobId:task.jobId})).response,task.response);
});
