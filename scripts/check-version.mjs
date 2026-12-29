import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const marketplace = read(".agents/plugins/marketplace.json");
const [entry] = marketplace.plugins;
const root = entry.source.path;
const plugin = read(root + "/.codex-plugin/plugin.json");
assert.equal(plugin.name, entry.name);
assert.equal(marketplace.name, read("package.json").name);
for (const icon of [plugin.interface.logo, plugin.interface.composerIcon]) {
  assert.ok(readFileSync(root + "/" + icon).length > 0);
}
for (const guide of ["README.md", root + "/README.md"]) {
  const install = "codex plugin marketplace add https://github.com/egoisticdesire/" +
    marketplace.name + ".git && codex plugin add " + plugin.name + "@" + marketplace.name;
  assert.ok(readFileSync(guide, "utf8").includes(install), guide);
}
assert.equal(read("package.json").name, read("package-lock.json").name);
const server = read(root + "/" + plugin.mcpServers).mcpServers[plugin.name];
assert.equal(server.command, "node");
assert.equal(server.cwd, "./");
readFileSync(root + "/" + server.args[0]);
readFileSync(root + "/scripts/antigravity-companion.mjs");
const commands = ["setup", "review", "adversarial-review", "rescue", "status", "result", "cancel", "transfer"];
for (const name of commands) {
  const dir = root + "/" + plugin.skills + "/" + name;
  const instructions = readFileSync(dir + "/SKILL.md", "utf8");
  assert.equal(instructions.match(/^name: (.+)$/m)?.[1], name);
  const id = "$" + plugin.name + ":" + name;
  assert.ok(readFileSync(dir + "/agents/openai.yaml", "utf8").includes(id));
  for (const guide of ["README.md", root + "/README.md"]) {
    assert.ok(readFileSync(guide, "utf8").includes(id), guide + " is missing " + id);
  }
}
const hooks = read(root + "/hooks/hooks.json").hooks;
for (const event of ["UserPromptSubmit", "Stop", "Interrupt"]) {
  const handler = hooks[event][0].hooks[0];
  assert.equal(handler.type, "command");
  const script = handler.command.match(/\$PLUGIN_ROOT\/(scripts\/[a-z-]+\.mjs)/)?.[1];
  assert.ok(script);
  readFileSync(root + "/" + script);
}
for (const file of ["LICENSE", "NOTICE"]) {
  assert.equal(readFileSync(root + "/" + file, "utf8"), readFileSync(file, "utf8"));
}
