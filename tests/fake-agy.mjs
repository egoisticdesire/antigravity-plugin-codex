#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const args = process.argv.slice(2);
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const model = flag("--model");
const effort = flag("--effort");
const id = flag("--conversation") ?? randomUUID();
const emit = event => console.log(JSON.stringify(event));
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
  if (process.env.RECEIPT) fs.appendFileSync(process.env.RECEIPT, "received\n");
  if (input.includes("KEEP_PIPE")) {
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {stdio:["ignore", "inherit", "ignore"]}).unref();
    process.exit(0);
  }
  if (input.includes("STALL")) await new Promise(resolve => setTimeout(resolve, 60_000));
  if (input.includes("TOOL_CALL")) emit({event:"step_update",step_update:{step_type:"tool"}});
  if (input.includes("BAD_JSON")) console.log("{");
  emit({event:"result",result:{status:"SUCCESS",response:input,conversation_id:id}});
  if (input.includes("EXIT_ERROR")) process.exitCode = 1;
}
