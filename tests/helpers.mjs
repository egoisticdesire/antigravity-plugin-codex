// Modified from openai/codex-plugin-cc for codex-plugin-claude.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { after } from "node:test";
import { spawnSync } from "node:child_process";

// Node runs each test file in its own process. Never inherit a live host session.
for (const key of Object.keys(process.env)) {
  if (/^(GIT_|CODEX_|CLAUDE_|ANTHROPIC_|OPENAI_)/i.test(key)) {
    delete process.env[key];
  }
}
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-fixtures-"));
after(() => fs.rmSync(fixtureRoot, { recursive:true, force:true }));

process.env.XDG_CONFIG_HOME = makeTempDir();
process.env.GIT_ATTR_NOSYSTEM = "1";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = path.join(makeTempDir(), "empty.gitconfig");
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
process.env.GIT_ALLOW_PROTOCOL = "file";

export function makeTempDir() {
  return fs.mkdtempSync(path.join(fixtureRoot, "case-"));
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

/** Looks up PATH case-insensitively on native or plain environment objects. */
export function getEnvPath(env = process.env) {
  if (!env || typeof env !== "object") {
    return "";
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string") {
      return value;
    }
  }
  return typeof env.PATH === "string" ? env.PATH : "";
}

/** Clones an environment object, removing case-variant path keys before applying PATH and extra vars. */
export function withEnvPath(nextPath, baseEnv = process.env, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (key.toLowerCase() === "path") {
      continue;
    }
    env[key] = value;
  }
  Object.assign(env, extra);
  env.PATH = nextPath;
  return env;
}

export function run(command, args, options = {}) {
  const executable = command === "node" ? process.execPath : command;
  return spawnSync(executable, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    timeout: options.timeout,
    shell: options.shell ?? false,
    windowsHide: true
  });
}

/** Runs a synchronous git setup command and throws if it exits non-zero. */
export function runGitSetup(args, cwd) {
  const result = run("git", args, { cwd });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
  }
}

export function initGitRepo(cwd) {
  runGitSetup(["init", "-b", "main"], cwd);
  runGitSetup(["config", "user.name", "Codex Plugin Tests"], cwd);
  runGitSetup(["config", "user.email", "tests@example.com"], cwd);
  runGitSetup(["config", "commit.gpgsign", "false"], cwd);
  runGitSetup(["config", "tag.gpgsign", "false"], cwd);
}
