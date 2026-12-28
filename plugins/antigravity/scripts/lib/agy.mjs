import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { resolveTrustedCommand, terminateProcessTree } from "./process.mjs";

// Profile IDs encode the effort level. Orchestrator rejects --effort.
const standard = ["high", "medium", "low"];
const extended = ["xhigh", ...standard];
const families = {
  "gemini-4-neon": extended,
  "gemini-4-carbon": standard,
  "gemini-helium": extended,
  "gemini-4-hydrogen": extended,
  "claude-opus-5-5": standard,
  "claude-sonnet-5-5": standard
};
export const profiles = [
  ...Object.entries(families).flatMap(([family, levels]) =>
    levels.map(effort => ({ model: `${family}-${effort}`, effort }))),
  { model: "gemini-pro-orchestrator-neon", effort: null },
  { model: "gemini-pro-orchestrator", effort: null }
];
const timeoutMs = 15 * 60_000;
const maxStreamBytes = 16 * 1024 * 1024;
const settings = {
  permissions: {
    deny: ["command(*)", "read_file(*)", "write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]
  }
};

/** Start an isolated CLI process with per-session tool restrictions. */
export async function runAgy({ prompt, profile, conversationId, signal, onReady = () => {} }) {
  signal.throwIfAborted();
  if (process.env.ANTIGRAVITY_AUDIT_ACTIVE) throw new Error("Nested delegation is disabled.");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-audit-"));
  try {
    const args = [
      "--no-server", "--mode", "plan", "--disable-slash-commands",
      "--settings", JSON.stringify(settings),
      "--input-format", "stream-json", "--output-format", "stream-json"
    ];
    if (profile.model) args.push("--model", profile.model);
    if (profile.effort) args.push("--effort", profile.effort);
    if (conversationId) args.push("--conversation", conversationId);
    const command = process.platform === "win32" ? "agy.exe" : "agy";
    const executable = resolveTrustedCommand(command, process.env, cwd);
    if (!executable) throw new Error(`${command} is missing from PATH.`);
    const child = spawn(executable, args, {
      cwd, detached: process.platform !== "win32", windowsHide: true,
      env: { ...process.env, PWD: cwd, ANTIGRAVITY_AUDIT_ACTIVE: "1" },
      stdio: ["pipe", "pipe", "ignore"]
    });
    return await exchange(child, { cwd, prompt, profile, conversationId, signal, onReady });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** Validate init before sending the prompt. An empty input checks startup only. */
function exchange(child, { cwd, prompt, profile, conversationId, signal, onReady }) {
  return new Promise((resolve, reject) => {
    let id;
    let result;
    let failure;
    let bytes = 0;
    function fail(error) {
      if (failure) return;
      failure = error;
      const running = child.exitCode === null && child.signalCode === null;
      try {
        // A launcher can exit before the last writer in its process group.
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else if (child.pid && running) terminateProcessTree(child.pid);
      } catch {
        if (running) child.kill("SIGKILL");
      } finally {
        child.stdin.destroy();
        child.stdout.destroy();
      }
    }
    const abort = () => fail(new Error("Audit cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => fail(new Error("Antigravity timed out.")), timeoutMs);
    child.once("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maxStreamBytes) fail(new Error("Antigravity output exceeded the limit."));
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("error", fail);
    lines.on("line", line => {
      if (failure || !line.trim()) return;
      try {
        const event = JSON.parse(line);
        if (!id) {
          if (!profile.model && profile.effort && event.result?.error?.includes?.("--effort is not supported")) {
            throw new Error("The current Antigravity model does not support --effort. Omit effort or specify a compatible model ID.");
          }
          const init = event.init;
          id = event.conversation_id;
          if (event.event !== "init" || typeof id !== "string" || !id ||
              (conversationId && id !== conversationId) ||
              !init || (profile.model && init.model !== profile.model) ||
              (profile.effort && init.effort != null && init.effort !== profile.effort) ||
              init.permission_mode !== "request-review" || fs.realpathSync(init.cwd) !== fs.realpathSync(cwd)) {
            throw new Error("Unexpected Antigravity session, model, effort, directory or permissions.");
          }
          onReady();
          const message = { event: "user", message: { content: prompt } };
          child.stdin.end(prompt ? JSON.stringify(message) + "\n" : "");
          return;
        }
        if (event.event === "init" || event.step_update?.subagent_info || event.step_update?.step_type === "tool") {
          throw new Error("Unexpected session, tool use or delegation during snapshot audit.");
        }
        if (event.event === "result") {
          const reply = event.result;
          if (!prompt || result || reply?.conversation_id !== id || reply.status !== "SUCCESS" ||
              typeof reply.response !== "string" || !reply.response.trim()) {
            throw new Error("Invalid or unsuccessful Antigravity result.");
          }
          result = { conversationId: id, response: reply.response };
        }
      } catch (error) {
        fail(error instanceof SyntaxError ? new Error("Invalid Antigravity JSON.") : error);
      }
    });
    child.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      lines.close();
      if (failure) reject(failure);
      else if (code !== 0 || !id || (prompt && !result)) {
        reject(new Error(`Antigravity exited without a valid completion (exit ${code}). Check agy login and model availability.`));
      } else resolve({ ...profile, ...result });
    });
  });
}
