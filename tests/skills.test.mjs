import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers.mjs";

const plugin = path.resolve("plugins/antigravity");
const commands = ["setup", "review", "adversarial-review", "rescue", "transfer", "status", "result", "cancel"];
const hooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks/hooks.json"), "utf8")).hooks;
function submit(prompt, extra = {}) {
  const response = run("node", [path.join(plugin, "scripts/command-alias.mjs")], {
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt, ...extra })
  });
  assert.equal(response.status, 0, response.stderr);
  return JSON.parse(response.stdout);
}

test("the plugin exposes exactly the eight documented chat skills", () => {
  const dirs = fs.readdirSync(path.join(plugin, "skills"), { withFileTypes: true });
  assert.deepEqual(dirs.filter(entry => entry.isDirectory()).map(entry => entry.name).sort(), [...commands].sort());
  for (const guide of ["README.md", path.join(plugin, "README.md")]) {
    const text = fs.readFileSync(guide, "utf8");
    assert.doesNotMatch(text, /\bantigravity_\w+/);
    for (const name of commands) assert.ok(text.includes("$antigravity:" + name));
  }
});

test("every alias selects one shipped skill without promoting arguments to developer context", () => {
  for (const name of commands) {
    const id = "antigravity:" + name;
    const result = submit("/" + id + " --wait\nsecret text").hookSpecificOutput;
    assert.equal(result.hookEventName, "UserPromptSubmit");
    assert.ok(result.additionalContext.includes("$" + id));
    assert.doesNotMatch(result.additionalContext, /secret|--wait/);
    assert.equal(result.additionalContext, submit("/" + id).hookSpecificOutput.additionalContext);
    const dir = path.join(plugin, "skills", name);
    const skill = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    assert.equal(skill.match(/^name: (.+)$/m)?.[1], name);
    for (const [, link] of skill.matchAll(/\]\(([^)]+\.md)\)/g)) {
      assert.ok(fs.statSync(path.resolve(dir, link)).isFile(), link);
    }
  }
});

test("aliases ignore incidental mentions, lookalikes, nested agents and other hook events", () => {
  for (const text of ["show /antigravity:review", "/antigravity:review;run", "/antigravity:other", "/codex:setup", "/antigravity:cancel-all"]) {
    assert.deepEqual(submit(text), {});
  }
  assert.deepEqual(submit("/antigravity:review", { agent_id: "child" }), {});
  assert.deepEqual(submit("/antigravity:review", { hook_event_name: "Stop" }), {});
});

test("Interrupt handlers stay within the Codex timeout limit", () => {
  const maxInterruptSeconds = 3;
  for (const group of hooks.Interrupt) {
    for (const handler of group.hooks) {
      assert.ok(handler.timeout > 0 && handler.timeout <= maxInterruptSeconds,
        `Interrupt timeout of ${handler.timeout}s exceeds the supported range`);
    }
  }
});

test("bundled hook commands resolve from the installed plugin root", { skip: process.platform === "win32" }, () => {
  for (const [event, groups] of Object.entries(hooks)) {
    const handler = groups[0].hooks[0];
    for (const command of [handler.command, handler.commandWindows]) {
      const result = run("/bin/sh", ["-c", command], {
        env: { ...process.env, PLUGIN_ROOT: plugin, PATH: path.dirname(process.execPath) },
        input: JSON.stringify({ hook_event_name: event, prompt: "/antigravity:status", stop_hook_active: true })
      });
      assert.equal(result.status, 0, result.stderr);
      const output = JSON.parse(result.stdout);
      if (event !== "UserPromptSubmit") assert.deepEqual(output, {});
      else assert.equal(output.hookSpecificOutput.hookEventName, event);
    }
  }
});
