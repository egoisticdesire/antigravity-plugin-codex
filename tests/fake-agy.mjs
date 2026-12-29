#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const args = process.argv.slice(2);
if (args[0] === "login") {
  assert.deepEqual(args, ["login","--status"]);
  console.log("private account information");
  process.exit(Number(process.env.LOGIN_STATUS || 0));
}
if (args[0] === "--version") {
  console.log(process.env.FAKE_VERSION || "1.6.4");
  process.exit(0);
}
if (args[0] === "models") {
  if (process.env.FAKE_CATALOG) console.log(process.env.FAKE_CATALOG);
  process.exit(0);
}
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const model = flag("--model");
const effort = flag("--effort");
const id = flag("--conversation") ?? randomUUID();
const emit = event => console.log(JSON.stringify(event).replaceAll("\u2028", "\\u2028"));
assert.equal(process.env.ANTIGRAVITY_AUDIT_ACTIVE, "1");
assert.equal(flag("--mode"), "plan");
if (process.env.EXPECT_PROJECT && process.env.EXPECT_PROJECT !== flag("--project")) process.exit(15);
if (!args.includes("--input-format")) {
  assert.ok(process.stdin.isTTY);
  assert.equal(process.stdout.columns,200);
  process.stdin.setRawMode(true);
  const log = process.env.TERMINAL_LOG;
  const stub = process.env.FAKE_SESSION;
  fs.appendFileSync(log, "opened\n");
  if (process.env.EARLY_EXIT) process.exit(1);
  if (process.env.TRUST_PROMPT) process.stdout.write("Do you trust this folder? enter Confirm");
  else process.stdout.write("? for shortcuts");
  let text = "";
  for await (const chunk of process.stdin) {
    if (chunk.includes(3)) {
      process.stdout.write("Resume with -c (or command below):\n  agy --conversation=" + stub + "\n");
      break;
    }
    if (chunk.includes(13)) {
      fs.appendFileSync(log, text + "\n");
      process.stdout.write("Conversation renamed to: " + text.slice("/rename ".length));
    } else {
      text += chunk.toString();
      if (text.endsWith("\x1b[201~")) {
        text = text.slice(6,-6);
        if (process.env.SPLIT_ECHO) {
          process.stdout.write(text.slice(0,-3));
          await new Promise(resolve => setTimeout(resolve,20));
          process.stdout.write(text.slice(-3) + (process.env.LATE_TRUST ? "\nDo you tr" : "\n\n p") + "\x1b[?25h");
          if (process.env.LATE_TRUST) {
            await new Promise(resolve => setTimeout(resolve,20));
            process.stdout.write("ust this folder?");
          }
        } else process.stdout.write(text + "\x1b[?25h");
      }
    }
  }
  process.exit(0);
}
assert.ok(args.includes("--no-server") && args.includes("--disable-slash-commands"));
assert.ok(!args.includes("--dangerously-skip-permissions"));
const settings = JSON.parse(flag("--settings"));
assert.equal(settings.agentMode,"");
assert.equal(settings.toolPermission,"request-review");
const {allow,deny} = settings.permissions;
const browse = !deny.includes("read_file(*)");
if (browse) {
  assert.deepEqual(allow,["read_file(" + process.cwd() + ")"]);
  assert.ok(deny.some(item => item.startsWith("read_file(")));
  for (const folder of JSON.parse(process.env.EXPECT_DENIED_ROOTS ?? "[]")) {
    assert.ok(deny.includes("read_file(" + folder + ")"));
  }
  assert.ok(fs.existsSync("files.txt"));
}
for (const action of ["command","write_file","mcp","read_url","execute_url","download_url"]) assert.ok(deny.includes(action + "(*)"));
if (process.env.EXPECT_SELECTION) {
  assert.deepEqual([model, effort], JSON.parse(process.env.EXPECT_SELECTION));
}
if (model && effort) assert.equal(effort, model.split("-").at(-1));
if (process.env.INIT_FAILURE || process.env.INIT_REPLY) {
  const result = process.env.INIT_REPLY ? JSON.parse(process.env.INIT_REPLY) : {status:"ERROR",error:process.env.INIT_FAILURE};
  emit({event:"result",result});
  process.exit(1);
}
emit({event:"init",conversation_id:id,init:{
  model: process.env.WRONG_MODEL || model, cwd: process.cwd(), permission_mode:"request-review"
}});
for await (const line of createInterface({input:process.stdin})) {
  let input = JSON.parse(line).message.content;
  if (browse) {
    assert.match(input,/built-in file viewing/);
    assert.equal(fs.existsSync("changes.txt"), !input.includes("Only the current working files are available."));
    if (process.env.DIRECTORY_LOG) fs.writeFileSync(process.env.DIRECTORY_LOG,process.cwd());
    const read = file => {
      const tool_name = process.env.READ_TOOL ?? "read_file";
      const parameters = process.env.READ_ARGS ? JSON.parse(process.env.READ_ARGS) : {Path:path.resolve(process.env.READ_PATH ?? file)};
      const tool_info = {name:tool_name,parameters};
      for (const state of ["ACTIVE","DONE"]) emit({event:"step_update",step_update:{
        step_type:"tool",tool_name,tool_info,state,conversation_id:id
      }});
      return fs.readFileSync(file,"utf8");
    };
    if (input.includes("The diff is not inline.") && !process.env.SKIP_DIFF) input += "\n" + read("changes.txt");
    if (process.env.READ_CONTEXT) {
      const files = JSON.parse(process.env.READ_CONTEXT);
      input += "\n" + JSON.stringify({list:read("files.txt"),files:files.map(file => read("repo/" + file))});
    }
  } else assert.ok(!fs.existsSync("changes.txt"));
  if (input.includes("Adversarial review. Challenge assumptions")) {
    const schema = JSON.parse(fs.readFileSync(flag("--json-schema"), "utf8"));
    assert.deepEqual(schema.required, ["verdict","summary","findings","next_steps"]);
  } else assert.equal(flag("--json-schema"),null);
  if (process.env.VERDICT_FILE) process.env.GATE_VERDICT = fs.readFileSync(process.env.VERDICT_FILE, "utf8");
  if (process.env.GATE_VERDICT) {
    assert.match(input, /Independent read-only stop review/);
    assert.doesNotMatch(input, /private-hook-message/);
    assert.match(input, /approved change/);
  }
  if (process.env.RECEIPT) fs.appendFileSync(process.env.RECEIPT, "received\n");
  if (process.env.STREAM_PROGRESS) {
    emit({event:"step_update",step_update:{conversation_id:randomUUID(),step_type:"user_input"}});
    emit({event:"step_update",step_update:{conversation_id:id,step_type:"unknown"}});
    emit({event:"step_update",step_update:{conversation_id:id,step_type:"user_input",state:"DONE",text_delta:input}});
    emit({event:"step_update",step_update:{conversation_id:id,step_type:"agent_response",state:"ACTIVE",
      text_delta:"private partial output",thinking:"private diagnostics"}});
  }
  const failure = process.env.GATE_VERDICT === "QUOTA" ? {error:"Individual quota reached. Resets in 16m51s."} :
    process.env.FIXTURE_FAILURE && JSON.parse(process.env.FIXTURE_FAILURE);
  if (failure) {
    emit({event:"result",result:{status:"ERROR",conversation_id:id,response:"",...failure}});
    process.exitCode = 1;
    break;
  }
  if (input.includes("KEEP_PIPE")) {
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {stdio:["ignore", "inherit", "ignore"]}).unref();
    process.exit(0);
  }
  if (input.includes("STALL") && process.env.RECEIPT && process.env.RELEASE_ON_FILE) {
    const deadline = Date.now() + 6000;
    while (!fs.existsSync(process.env.RECEIPT + ".release") && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve,10));
    }
    process.exit(0);
  }
  if (input.includes("STALL")) await new Promise(resolve => setTimeout(resolve, 60_000));
  if (input.includes("TOOL_CALL")) emit({event:"step_update",step_update:{step_type:"tool"}});
  if (input.includes("BAD_JSON")) console.log("{");
  const response = process.env.GATE_VERDICT || process.env.FIXTURE_REPLY ||
    (input.includes("Adversarial review. Challenge assumptions") ?
      JSON.stringify({verdict:"approve", summary:input, findings:[], next_steps:[]}) : input);
  const native = process.env.NATIVE_RESULT ? {structured_output:JSON.parse(process.env.NATIVE_RESULT)} : {};
  emit({event:"result",result:{status:"SUCCESS",response,conversation_id:id,...native}});
  if (input.includes("EXIT_ERROR")) process.exitCode = 1;
}
