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
readFileSync(root + "/" + plugin.skills + "/antigravity-audit/SKILL.md");
for (const file of ["LICENSE", "NOTICE"]) {
  assert.equal(readFileSync(root + "/" + file, "utf8"), readFileSync(file, "utf8"));
}
