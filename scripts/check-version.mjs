import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const marketplace = read(".agents/plugins/marketplace.json");
const [entry] = marketplace.plugins;
const root = entry.source.path;
const plugin = read(root + "/.codex-plugin/plugin.json");
assert.equal(plugin.name, entry.name);
assert.equal(read("package.json").name, read("package-lock.json").name);
const server = read(root + "/" + plugin.mcpServers).mcpServers[plugin.name];
assert.equal(server.command, "node");
assert.equal(server.cwd, "./");
readFileSync(root + "/" + server.args[0]);
readFileSync(root + "/" + plugin.skills + "/antigravity-audit/SKILL.md");
for (const file of ["LICENSE", "NOTICE"]) {
  assert.equal(readFileSync(root + "/" + file, "utf8"), readFileSync(file, "utf8"));
}
