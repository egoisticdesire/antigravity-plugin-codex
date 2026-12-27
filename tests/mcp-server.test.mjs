import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { resolveTrustedCommand } from "../plugins/antigravity/scripts/lib/process.mjs";
import { initGitRepo, makeTempDir, run, runGitSetup, writeExecutable } from "./helpers.mjs";

const fixtureGit = resolveTrustedCommand("git");

function client(t, env = {}) {
  assert.ok(fixtureGit, "Git is required for MCP tests.");
  const cwd = makeTempDir();
  const bin = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(bin, "package.json"), JSON.stringify({type:"module"}));
  writeExecutable(path.join(bin, "agy"), fs.readFileSync(new URL("./fake-agy.mjs", import.meta.url)));
  const fixtureEnv = {
    HOME:bin, ...env, FIXTURE_GIT:fixtureGit,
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
  return {cwd, request, call, child};
}

const integration = { skip: process.platform === "win32", timeout: 15_000 };
test("MCP checks the profile before submitting data and rejects unsupported pairs", integration, async t => {
  const {request, call, cwd} = client(t);
  assert.equal((await request("tools/list", {})).tools.length, 7);
  const {profiles, profile} = await call("setup");
  assert.equal(profiles.length, 23);
  assert.deepEqual(profile, {model:null, effort:null});
  assert.match(await call("setup", {model:"gemini-4-carbon-high", effort:"xhigh"}, true), /match/);
  assert.match(await call("setup", {effort:"max"}, true), /one of/);
  assert.match(await call("task", {cwd, prompt:"hi", shell:true}, true), /Unknown argument/);
  const wrong = client(t, {WRONG_MODEL:"other"});
  assert.match(await wrong.call("setup", {model:"gemini-4-neon-low"}, true), /Unexpected/);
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
  assert.match(result.response,/\+local/);
  assert.match(result.response,/untracked text/);
  const branch = await call("adversarial_review",{cwd,base:"HEAD~1",background:false});
  assert.match(branch.response,/\+committed/);
  assert.doesNotMatch(branch.response,/\+local|untracked text/);
  assert.notEqual(result.conversationId,branch.conversationId);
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

test("cancellation closes a pipe inherited by a descendant after CLI exit", integration, async t => {
  const receipt = path.join(makeTempDir(), "receipt");
  const {cwd,call} = client(t, {RECEIPT:receipt});
  const {jobId} = await call("task",{cwd,prompt:"KEEP_PIPE"});
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(receipt) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(receipt));
  await call("setup");
  const start = Date.now();
  assert.equal((await call("cancel",{cwd,jobId})).status,"cancelled");
  assert.ok(Date.now() - start < 2000);
});

test("original cwd still retrieves and cancels jobs after workspace removal", integration, async t => {
  const {cwd,call} = client(t);
  const task = await call("task",{cwd,prompt:"ok",background:false});
  const active = await call("task",{cwd,prompt:"STALL"});
  fs.renameSync(cwd, path.join(makeTempDir(), "moved"));
  assert.equal((await call("result",{cwd,jobId:task.jobId})).status,"completed");
  assert.equal((await call("cancel",{cwd,jobId:active.jobId})).status,"cancelled");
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

test("job lookup survives a directory replaced with a file but rejects another workspace", integration, async t => {
  const {cwd,call} = client(t);
  const child = path.join(cwd,"child");
  fs.mkdirSync(child);
  const {jobId} = await call("task",{cwd:child,prompt:"STALL"});
  fs.renameSync(child, child + "-saved");
  fs.symlinkSync(cwd,child);
  assert.match(await call("status",{cwd:child,jobId},true),/Unknown job/);
  fs.unlinkSync(child);
  fs.writeFileSync(child,"replacement");
  assert.equal((await call("cancel",{cwd:child,jobId})).status,"cancelled");
});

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
