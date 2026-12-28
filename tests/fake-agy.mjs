#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const args = process.argv.slice(2);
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
assert.ok(args.includes("--no-server") && args.includes("--disable-slash-commands"));
assert.ok(!args.includes("--dangerously-skip-permissions"));
const deny = JSON.parse(flag("--settings")).permissions.deny;
for (const action of ["command", "read_file", "write_file", "mcp"]) assert.ok(deny.includes(action + "(*)"));
if (process.env.EXPECT_SELECTION) {
  assert.deepEqual([model, effort], JSON.parse(process.env.EXPECT_SELECTION));
}
if (model && effort) assert.equal(effort, model.split("-").at(-1));
emit({event:"init",conversation_id:id,init:{
  model: process.env.WRONG_MODEL || model, cwd: process.cwd(), permission_mode:"request-review"
}});
for await (const line of createInterface({input:process.stdin})) {
  const input = JSON.parse(line).message.content;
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
  if (input.includes("KEEP_PIPE")) {
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {stdio:["ignore", "inherit", "ignore"]}).unref();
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
