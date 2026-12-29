import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";
import { resolveTrustedCommand } from "../plugins/antigravity/scripts/lib/process.mjs";
import { looksLikeExport, normalizeArgv, pollCommand } from "../plugins/antigravity/scripts/lib/companion.mjs";

const cli = path.resolve("plugins/antigravity/scripts/antigravity-companion.mjs");
const unix = {skip:process.platform === "win32", timeout:30_000};

function fixture() {
  const home = makeTempDir();
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const receipt = path.join(home,"receipt");
  const env = {
    HOME:home, CODEX_HOME:home, XDG_CONFIG_HOME:home, CODEX_THREAD_ID:"from-host", RECEIPT:receipt,
    PATH:[home,path.dirname(process.execPath),path.dirname(resolveTrustedCommand("git")),"/usr/bin","/bin"].join(path.delimiter),
    ANTIGRAVITY_SESSION_IDLE_MS:"2000", GIT_ATTR_NOSYSTEM:"1", GIT_CONFIG_NOSYSTEM:"1",
    GIT_CONFIG_GLOBAL:process.env.GIT_CONFIG_GLOBAL
  };
  fs.writeFileSync(path.join(home,"package.json"), '{"type":"module"}');
  writeExecutable(path.join(home,"agy"),fs.readFileSync(new URL("./fake-agy.mjs",import.meta.url)));
  assert.equal(resolveTrustedCommand("agy",env),path.join(home,"agy"));
  function invoke(args, input = "", code = 0) {
    const result = run("node",[cli,...args],{cwd,env,input,timeout:10_000});
    assert.equal(result.status,code,JSON.stringify(result));
    return result.stdout;
  }
  const call = ([command,...args], input = "", code = 0) => JSON.parse(invoke([command,"--json",...args],input,code));
  return {env, home, cwd, receipt, invoke, call};
}

test("companion exposes help without a configured reviewer", () => {
  const help = run("node",[cli,"--help"],{env:{PATH:path.dirname(process.execPath)}});
  assert.equal(help.status,0);
  for (const command of ["setup","review","adversarial-review","task","rescue","task-resume-candidate","transfer","status","result","cancel"]) {
    assert.ok(help.stdout.includes(command));
  }
});

test("raw flags preserve paths, quotes, empty values and literal options", () => {
  assert.deepEqual(normalizeArgv("review", ["--base main"]), ["--base","main"]);
  assert.deepEqual(normalizeArgv("task", ['--prompt-file "C:\\my folder\\prompt.txt"']),["--prompt-file","C:\\my folder\\prompt.txt"]);
  assert.deepEqual(normalizeArgv("task", ['--fresh -- "a b" --write']),["--fresh","--","a b","--write"]);
  assert.deepEqual(normalizeArgv("task", ['--prompt-file "" fallback']),["--prompt-file","","fallback"]);
  assert.deepEqual(normalizeArgv("status", ["abc --wait"]),["abc","--wait"]);
  assert.deepEqual(normalizeArgv("status", ["--cwd=/tmp/project - v2"]),["--cwd=/tmp/project - v2"]);
  assert.deepEqual(normalizeArgv("review", ['--cwd="my project" --preview focus']),["--cwd=my project","--preview","focus"]);
  assert.deepEqual(normalizeArgv("transfer", ["--source='my file'"]),["--source=my file"]);
  const unc = "\\\\server\\share\\file.txt";
  assert.deepEqual(normalizeArgv("task",['--prompt-file "' + unc + '"']),["--prompt-file",unc]);
  assert.deepEqual(normalizeArgv("transfer",['--source="' + unc + '"']),["--source=" + unc]);
  assert.deepEqual(normalizeArgv("review",['--cwd "' + unc + '" --preview']),["--cwd",unc,"--preview"]);
  assert.throws(() => normalizeArgv("task", ['--prompt-file "broken']),/quote/);
});

test("raw argument errors honor a completed JSON flag before the literal boundary", () => {
  for (const [tail,json] of [
    ['--json --prompt-file "broken',true],
    ['--fresh --json -- "broken',true],
    ['-- --json --prompt-file "broken',false],
    ['--fresh --prompt-file "broken --json',false]
  ]) {
    const result = run("node",[cli,"task",tail],{env:{PATH:path.dirname(process.execPath)},input:""});
    assert.equal(result.status,1);
    if (json) {
      assert.match(JSON.parse(result.stdout).error,/Unclosed quote/);
      assert.equal(result.stderr,"");
    } else {
      assert.equal(result.stdout,"");
      assert.match(result.stderr,/Unclosed quote/);
    }
  }
});

test("result and interval status polls pin an initially unique prefix", async () => {
  for (const interval of [undefined,100]) {
    const seen = [];
    const send = async ({jobId}) => {
      seen.push(jobId);
      return {jobId:"abcd",status:seen.length === 1 ? "running" : "completed"};
    };
    await pollCommand(send, {jobId:"a",timeoutMs:2000}, interval, new AbortController().signal);
    assert.deepEqual(seen, ["a","abcd"]);
  }
});

test("CLI selects only authorized inputs and preserves thread and profile across invocations", unix, () => {
  const {call,env,home,cwd,receipt} = fixture();
  assert.equal(call(["setup"]).status,"ready");
  assert.equal(call(["setup","--enable-review-gate"]).reviewGate,true);
  assert.equal(call(["setup","--gate-status"]).reviewGate,true);
  assert.equal(call(["setup","--disable-review-gate"]).reviewGate,false);
  assert.equal(fs.existsSync(receipt),false);
  fs.writeFileSync(path.join(cwd,"my question.txt"),"one\ntwo\n");
  const first = call(["rescue","--fresh","--prompt-file","my question.txt","-m","gemini-4-neon-low","--effort=low","ignored"]);
  assert.equal(first.sessionId,env.CODEX_THREAD_ID);
  assert.match(first.response,/one\ntwo\n$/);
  assert.doesNotMatch(first.response,/ignored/);
  assert.equal(call(["task-resume-candidate"]).threadId,first.threadId);
  const patch = call(["task","--write","--resume-last","--wait"],"propose a patch");
  assert.equal(patch.threadId,first.threadId);
  assert.equal(patch.model,first.model);
  assert.equal(patch.purpose,"patch");
  const follow = call(["task","--thread-id",first.threadId,"--read-only","--","--write","--fresh"]);
  assert.match(follow.response,/--write --fresh$/);
  assert.equal(follow.purpose,"consult");
  const source = path.join(home,"summary.txt");
  fs.writeFileSync(source,"approved handoff");
  const transfer = call(["transfer","--source",source]);
  assert.match(transfer.response,/approved handoff$/);
  assert.notEqual(transfer.conversationId,first.threadId);
  const single = call(["task","--non-resumable","one shot"]);
  assert.equal(single.resumable,false);
  assert.equal(single.resumeCommand,undefined);
  env.RECEIPT = path.join(home,"other-receipt");
  assert.equal(call(["task-resume-candidate"]).threadId,transfer.threadId);
  assert.match(call(["task","--thread-id",single.conversationId],"",1).error,/Unknown conversation/);
  assert.equal(call(["result",single.jobId]).resumable,false);
  assert.equal(fs.existsSync(env.RECEIPT),false);
});

test("labeled handoffs distinguish complete records from technical prose", () => {
  const entry = {role:"user",content:'nested [{ "quoted" }] and \\ escaped'};
  const values = [entry,[entry],null,0,-1.2e+27,"private",false,true,[],{},[[]]];
  const records = [entry,...values.map(item => [item,"private"]),...values.map(item => ({item}))];
  for (const heading of ["[Ops]", "{Release notes}", "[BUILD-42] [Staging]", "[CI/CD]", "[C++ & .NET]", "[#42]", "[QA: sign-off]", "[Release notes]:", "{Ops}:"]) {
    for (const newline of ["\n","\r\n","\r"]) {
      for (const record of records) {
        const compact = JSON.stringify(record);
        const formatted = JSON.stringify(record,null,2).replaceAll("\n",newline);
        for (const body of [compact,formatted,compact + newline + compact]) {
          for (const separator of [" ", " Handoff: ", " Check" + newline]) {
            assert.ok(looksLikeExport(heading + separator + body),JSON.stringify([heading,separator,body]));
          }
        }
      }
      for (const value of values) {
        const row = JSON.stringify(value);
        assert.ok(looksLikeExport([heading,row,row].join(newline)));
      }
      for (const prose of ['See [1] for details.', 'Use if [ "$ENV" ] then retry.', 'Pass ["--wait"] to the CLI.',
        'Check process.env["KEY"]', 'Review [Guide](manual.md)', '[ ] Check the rollout', 'Use { id: 1 } here.',
        'Range [0, 10)', 'Check [10" rack] wiring.', 'Use if [ "$c" = \'[\' ]; then continue; fi']) {
        assert.equal(looksLikeExport(heading + newline + prose),false,prose);
        assert.ok(looksLikeExport([heading,prose,JSON.stringify(entry,null,2),'and (10, 20]'].join(newline)),prose);
      }
    }
  }
});

test("transfer accepts labeled summaries but never sends a JSON export", unix, () => {
  const {cwd,call,receipt} = fixture();
  const entry = {role:"user",text:"private"};
  for (const input of ['[Ops]: ', '[1]: ', '[{"role":"user"}]: ', '[{"role":"user"}]', '  {"role":"user"}\n{"role":"assistant"}',
    '[true]', '[null] next', '[1, 2]', '[{"role":', '{unfinished', '[Ops]\n{"role":"user"}',
    '[Ops] [Staging]', '[Ops] [true]', '[Ops] {Next}\n{"role":"user"}', '[Ops] Check\n[Next]\n[{}]',
    '[Ops] Check\n{"role":"user","text":"private"}', '[Ops] Check ' + JSON.stringify(entry),
    '[Ops] Check\n' + JSON.stringify(entry,null,2), '[Ops] Check\r\n' + JSON.stringify([entry],null,2),
    '[Ops] Check\n[\n\n  "private"\n]', '[Ops] Export\n[0,"user","private"]\n[1,"assistant","reply"]',
    '[Ops] Export\n[\n -1.2e+3,\n "private"\n]', '[Ops] Export\n[false,"private"]', '[Ops] Export\n[null,"private"]',
    '[Ops] Export\n[{},"user","private"]\n[{},"assistant","reply"]',
    '[Ops] Export\n' + JSON.stringify([[[]],"private"],null,2), '[Ops] Export\n[\n {\n },\n "private"\n]',
    '[Ops]\n"User: private details"\n"Assistant: confidential reply"', '[Ops]\n1\ntrue\nnull\n"private"']) {
    assert.match(call(["transfer"],input,1).error,/plain-text handoff/);
  }
  assert.equal(fs.existsSync(receipt),false);
  fs.writeFileSync(path.join(cwd,"approved.txt"),"[Release notes]\nCheck the build.");
  assert.match(call(["transfer","--source","approved.txt"]).response,/\[Release notes\]\nCheck the build\.$/);
  assert.match(call(["transfer"],"{Ops} Inspect the rollout").response,/\{Ops\} Inspect the rollout$/);
  assert.match(call(["transfer","[BUILD-42] Deployment handoff"]).response,/\[BUILD-42\] Deployment handoff$/);
  const sections = "[BUILD-42] [Staging] Deployment handoff\r\n\r\n{Next steps}\nVerify the rollout.";
  assert.ok(call(["transfer"],sections).response.endsWith(sections));
  const notes = "[BUILD-42] Handoff\n[Guide](docs/guide.md)\n[runbook]: docs/run.md\n[ ] Verify\n" +
    "const items = [\n  { id: 1 }\n];\n[END]";
  assert.ok(call(["transfer"],notes).response.endsWith(notes));
  const checklist = "[Ops]\n[ ] Verify\n[Guide](docs/guide.md)";
  assert.ok(call(["transfer"],checklist).response.endsWith(checklist));
  const technical = '[BUILD-42] Verify process.env["NODE_ENV"] and call(["transfer"], input).\n' +
    'Use if [ "$ENV" = "prod" ] and keep {"name"} literal. See ["Guide"](docs/guide.md).';
  assert.ok(call(["transfer"],technical).response.endsWith(technical));
  const refs = '[Ops] See [1] for details. Pass ["--wait"] if [ "$ENV" ] is true.\n[1]: docs/guide.md';
  assert.ok(call(["transfer"],refs).response.endsWith(refs));
});

test("piped CLI input cannot change the selected directory or widen a nested checkout", unix, () => {
  const {cwd,home,env,receipt} = fixture();
  const inner = path.join(cwd,"inner");
  fs.mkdirSync(inner);
  initGitRepo(inner);
  fs.writeFileSync(path.join(cwd,"outer.txt"),"outer checkout only");
  const hook = path.join(home,"before-eof.cjs");
  const runWithChange = (args,change) => {
    fs.writeFileSync(hook,`const fs = require("node:fs");
      process.stdin.once("end", () => { ${change} });`);
    const result = run("node",["--require",hook,cli,...args,"--json","-C","inner"],{
      cwd,env:{...env,READ_CONTEXT:'["outer.txt"]'},input:"question",timeout:10_000
    });
    assert.equal(result.status,1,JSON.stringify(result));
    assert.equal(fs.existsSync(receipt),false);
    return JSON.parse(result.stdout).error;
  };
  const saved = JSON.stringify(path.join(home,"saved"));
  assert.match(runWithChange(["task","--read-workspace"],`fs.renameSync("inner/.git",${saved})`),/checkout boundary changed/);
  assert.match(runWithChange(["transfer"],'fs.renameSync("inner","moved"); fs.mkdirSync("inner")'),/directory changed/);
});

test("CLI pins a preview, runs adversarial review and controls a detached task by ID", unix, () => {
  const {call,invoke,cwd,receipt,env} = fixture();
  const file = path.join(cwd,"app.txt");
  fs.writeFileSync(file,"change");
  const preview = call(["review","-C",cwd,"--preview","--scope","working-tree"]);
  assert.equal(preview.fileCount,1);
  fs.writeFileSync(file,"another change");
  assert.match(call(["review","--snapshot-digest",preview.snapshotDigest],"",1).error,/changed/);
  assert.equal(fs.existsSync(receipt),false);
  const result = call(["adversarial-review","--scope=auto","test recovery"]);
  assert.equal(result.review.verdict,"approve");
  assert.match(result.review.summary,/test recovery/);
  const scope = ["--session-id","second"];
  env.CODEX_TOOL_CALL_ID = "launch-call";
  const job = call(["task",...scope,"--background","STALL"]);
  try {
    env.CODEX_TOOL_CALL_ID = "lookup-call";
    assert.equal(call(["status","--all"]).active,0);
    const running = call(["status",...scope,job.jobId.slice(0,8),"--wait","--timeout-ms=50","--poll-interval-ms","20"]);
    assert.equal(running.status,"running");
    assert.match(invoke(["status",...scope]),/\| Job \|.*Actions/);
    assert.equal(call(["result",...scope,job.jobId,"--timeout-ms","0"]).status,"running");
    assert.equal(call(["result",...scope,job.jobId,"--wait","--timeout-ms","0"]).status,"running");
    assert.match(call(["result",...scope,"--wait"],"",1).error,/requires JOB_ID/);
  } finally {
    env.CODEX_TOOL_CALL_ID = "cancel-call";
    assert.equal(call(["cancel",...scope,job.jobId]).status,"cancelled");
  }
  assert.equal(call(["result",...scope],"",1).jobId,job.jobId);
  const asyncReview = call(["review",...scope,"--background"]);
  assert.match(call(["result",...scope,asyncReview.jobId,"--wait"]).response,/another change/);
});

test("CLI rejects invalid options and unsafe file input before sending anything", unix, () => {
  const {call,cwd,receipt} = fixture();
  fs.writeFileSync(path.join(cwd,"invalid"),Buffer.from([0xff]));
  fs.symlinkSync("invalid",path.join(cwd,"alias"));
  fs.writeFileSync(path.join(cwd,"transcript.txt"),'{"role":"developer","text":"private"}');
  assert.match(call(["transfer","--source","missing.jsonl"],"",1).error,/\$antigravity:transfer/);
  for (const args of [
    ["review","--wait","--background"], ["task","--read-only","--write","text"],
    ["task","--resume","--fresh"], ["task","-m","one","--model=two","input"],
    ["task","--prompt-file","invalid","fallback"], ["task","--prompt-file","alias"],
    ["status","--timeout-ms=oops"], ["status","--poll-interval-ms","10"],
    ["transfer","--source","."], ["transfer","--source","missing","fallback"], ["transfer","--source","transcript.txt"],
    ["setup","--thread-mode","archive"], ["review","--typo"], ["cancel","one","two"]
  ]) assert.ok(call(args,"",1).error,args.join(" "));
  assert.equal(fs.existsSync(receipt),false);
});

test("CLI keeps filesystem semantics for a prompt selected through a linked directory", unix, () => {
  const {call,cwd} = fixture();
  const other = makeTempDir();
  fs.mkdirSync(path.join(other,"subdir"));
  fs.symlinkSync(path.join(other,"subdir"),path.join(cwd,"link"));
  fs.writeFileSync(path.join(cwd,"context.txt"),"unrelated");
  fs.writeFileSync(path.join(other,"context.txt"),"selected");
  const answer = call(["task","--prompt-file","link/../context.txt"]);
  assert.match(answer.response,/selected$/);
  assert.doesNotMatch(answer.response,/unrelated/);
});

test("named CLI workspace rescue reads the checkout and honors a quoted inline filename",unix,() => {
  const {cwd,env,call,invoke} = fixture();
  fs.writeFileSync(path.join(cwd,"a - b.txt"),"fixture question");
  assert.match(invoke(["task",'--prompt-file="a - b.txt"']),/fixture question/);
  env.READ_CONTEXT = '["a - b.txt"]';
  const answer = call(["rescue","--read-workspace","check files"]);
  assert.equal(answer.inputMode,"workspace");
  assert.match(answer.response,/fixture question/);
});

test("CLI previews use the workspace index even inside a Git hook", unix, () => {
  const {cwd,env,call,receipt} = fixture();
  fs.writeFileSync(path.join(cwd,".gitignore"),"other.txt\n");
  fs.writeFileSync(path.join(cwd,"other.txt"),"unapproved entry");
  env.GIT_INDEX_FILE = path.join(env.HOME,"index");
  assert.equal(run("git",["add","-f","other.txt"],{cwd,env}).status,0);
  fs.unlinkSync(path.join(cwd,"other.txt"));
  const preview = call(["review","--preview"]);
  assert.doesNotMatch(preview.input,/unapproved entry/);
  assert.equal(fs.existsSync(receipt),false);
});

test("CLI recognizes a single raw flag string without promoting ordinary prompt text", unix, () => {
  const {cwd,invoke,receipt,call} = fixture();
  fs.writeFileSync(path.join(cwd,"app.txt"),"local");
  const raw = '  --preview --json --scope working-tree "check C:\\work folder"';
  const preview = JSON.parse(invoke(["review",raw]));
  assert.equal(fs.existsSync(receipt),false);
  assert.ok(preview.input.includes("check C:\\work folder"));
  assert.ok(invoke(["task",'--json --prompt-file "" fallback'],"",1));
  assert.equal(fs.existsSync(receipt),false);
  const prose = "What's wrong with --write?";
  assert.ok(call(["task",prose]).response.endsWith(prose));
  assert.ok(call(["task","--","--write --fresh"]).response.endsWith("--write --fresh"));
});

test("raw inline options or focus before preview never submit a review", unix, () => {
  const {cwd,receipt,invoke} = fixture();
  fs.writeFileSync(path.join(cwd,"change.txt"),"local");
  for (const args of ["--session-id=demo --preview --json", "focus --preview --json", "--scope=auto --preview --json",
    'check retries "--preview"', "don't skip '--preview'", '--session-id=demo "--preview"']) {
    const output = invoke(["review",args]);
    assert.equal(fs.existsSync(receipt),false,args);
    assert.equal(JSON.parse(output).fileCount,1);
  }
  invoke(["review",'--cwd=. "--preview"'],"",1);
  assert.equal(fs.existsSync(receipt),false);
  const text = invoke(["task","--session-id=demo approved question"],"unselected stdin");
  assert.match(text,/"sessionId": "demo"/);
  assert.match(text,/approved question/);
  assert.doesNotMatch(text,/unselected stdin/);
});

test("foreground progress stays on stderr and leaves previews and JSON quiet", unix, () => {
  const {cwd,env} = fixture();
  fs.writeFileSync(path.join(cwd,"change.txt"),"local");
  function execute(args) {
    const result = run("node",[cli,...args],{cwd,env,input:"",timeout:10_000});
    assert.equal(result.status,0,JSON.stringify(result));
    return result;
  }
  const human = execute(["task","approved message"]);
  assert.match(human.stderr,/Waiting for Antigravity/);
  assert.doesNotMatch(human.stdout,/Waiting for Antigravity/);
  assert.match(human.stdout,/approved message/);
  assert.equal(execute(["review","--preview"]).stderr,"");
  const background = execute(["task","--background","hello"]);
  assert.equal(background.stderr,"");
  const id = JSON.parse(background.stdout).jobId;
  assert.match(execute(["result",id,"--wait"]).stderr,/Waiting for Antigravity/);
  const json = execute(["task","--json","hello"]);
  assert.equal(json.stderr,"");
  assert.match(JSON.parse(json.stdout).response,/hello/);
});

test("bullets stay literal and standalone inline filenames keep trailing spaces", unix, () => {
  const {cwd,invoke} = fixture();
  fs.writeFileSync(path.join(cwd,"private.txt"),"unapproved entry");
  fs.writeFileSync(path.join(cwd,"private.txt "),"approved entry");
  const question = "- explain --prompt-file private.txt";
  const prose = invoke(["task",question]);
  assert.ok(prose.includes(question));
  assert.doesNotMatch(prose,/unapproved entry/);
  const answer = invoke(["task","--prompt-file=private.txt "]);
  assert.doesNotMatch(answer,/unapproved entry/);
  assert.match(answer,/approved entry/);
});

test("blank lookup IDs never act as an omitted argument", unix, () => {
  const {call,invoke,cwd,env} = fixture();
  const job = call(["task","--background","STALL"]);
  try {
    for (const command of ["cancel","result","status"]) {
      const result = run("node",[cli,command,""],{cwd,env});
      assert.equal(result.status,1);
      assert.match(result.stderr,/blank|empty/i);
    }
    assert.equal(JSON.parse(invoke(["status","--json"])).active,1);
  } finally {
    call(["cancel",job.jobId]);
  }
});
