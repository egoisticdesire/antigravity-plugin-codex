import { checkoutBoundary, directoryIdentity } from "../plugins/antigravity/scripts/lib/fs.mjs";
import { fork } from "node:child_process";
import net from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { initGitRepo, makeTempDir, writeExecutable } from "./helpers.mjs";
import { resolveTrustedCommand } from "../plugins/antigravity/scripts/lib/process.mjs";

test("stopping the session worker aborts a Git collector and closes idle clients", {
  skip: process.platform === "win32", timeout: 10000
}, async t => {
  const bin = makeTempDir();
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "file.txt"), "change");
  const marker = path.join(bin, "git-started");
  const launched = path.join(bin, "agy-started");
  const git = resolveTrustedCommand("git");
  assert.ok(git);
  writeExecutable(path.join(bin, "git"), '#!/bin/sh\ntouch "$MARKER"\nsleep 2\nexec "$FIXTURE_GIT" "$@"\n');
  writeExecutable(path.join(bin, "agy"), '#!/bin/sh\ntouch "$LAUNCHED"\nexit 1\n');
  const env = { HOME: bin, FIXTURE_GIT: git, MARKER: marker, LAUNCHED: launched,
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: "1" };
  assert.equal(resolveTrustedCommand("agy", env), path.join(bin, "agy"));
  const dir = fs.mkdtempSync("/tmp/antigravity-test-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const address = path.join(dir, "test.sock");
  const child = fork(new URL("../plugins/antigravity/scripts/lib/session-worker.mjs", import.meta.url),
    [address], { env, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exited = once(child, "exit");
  assert.deepEqual(await once(child, "message"), ["ready", undefined]);
  const active = net.createConnection(address);
  const idle = net.createConnection(address);
  for (const socket of [active, idle]) {
    socket.on("error", () => socket.destroy());
    t.after(() => socket.destroy());
  }
  const expected = { ...directoryIdentity(cwd), boundary: checkoutBoundary(fs.realpathSync.native(cwd)) };
  active.write(JSON.stringify({ expected, name: "antigravity_review", args: { cwd, sessionId: "one" } }) + "\n");
  while (!fs.existsSync(marker)) {
    assert.equal(child.exitCode, null);
    await delay(10);
  }
  const start = Date.now();
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.ok(Date.now() - start < 1800);
  assert.equal(fs.existsSync(launched), false);
});
