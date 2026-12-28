import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {makeTempDir,writeExecutable} from "./helpers.mjs";
import {selectProfile} from "../plugins/antigravity/scripts/lib/profiles.mjs";
import {isProcessAlive} from "../plugins/antigravity/scripts/lib/process.mjs";

const startupTimeoutMs = 10_000;
const probeLifetimeMs = 5000;
const pollIntervalMs = 10;

test("cancelling a model probe stops a CLI that ignores SIGTERM", {
  skip:process.platform==="win32", timeout:startupTimeoutMs + probeLifetimeMs
}, async () => {
  const bin = makeTempDir();
  const executable = path.join(bin,"agy");
  const marker = path.join(bin,"ready");
  writeExecutable(executable,"#!/usr/bin/env node\n" +
    'process.on("SIGTERM",()=>{});\n' +
    'const fs = require("node:fs"), marker = ' + JSON.stringify(marker) + ';\n' +
    'fs.writeFileSync(marker+".tmp",String(process.pid));\n' +
    'fs.renameSync(marker+".tmp",marker);\n' +
    'setTimeout(()=>process.exit(1),' + probeLifetimeMs + ');\n');
  const controller = new AbortController();
  const pending = selectProfile({},undefined,true,controller.signal,executable);
  const deadline = Date.now() + startupTimeoutMs;
  while (!fs.existsSync(marker)) {
    assert.ok(Date.now() < deadline);
    await delay(pollIntervalMs);
  }
  const pid = Number(fs.readFileSync(marker,"utf8"));
  assert.ok(isProcessAlive(pid));
  controller.abort();
  await assert.rejects(pending,{name:"AbortError"});
  assert.equal(isProcessAlive(pid),false);
});
