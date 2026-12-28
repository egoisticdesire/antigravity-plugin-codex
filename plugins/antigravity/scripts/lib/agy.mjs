import { prepareConversation } from "./conversations.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { terminateProcessTree } from "./process.mjs";
import { cliPath } from "./profiles.mjs";
import { fileURLToPath } from "node:url";

const reviewSchema = fileURLToPath(new URL("../../schemas/review-output.schema.json", import.meta.url));
const timeoutMinutes = 15;
const timeoutMs = timeoutMinutes * 60_000;
const maxStreamBytes = 16 * 1024 * 1024;
const settings = {
  permissions: {
    deny: ["command(*)", "read_file(*)", "write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]
  }
};

/** Only expose known diagnostics, never the CLI's free-form error text. */
export class AntigravityLimitError extends Error {}

function checkLimit(reply, expectedId) {
  if (!reply || reply.status === "SUCCESS" ||
      (expectedId && reply.conversation_id && reply.conversation_id !== expectedId)) return;
  const message = typeof reply.error === "string" ? reply.error : reply.error?.message;
  if (typeof message !== "string") return;
  const quota = /\bquota (?:reached|exhausted|exceeded)\b/i.test(message);
  if (!quota && !/\bHTTP 429\b/i.test(message)) return;
  const reset = /\bresets in ((?:\d{1,6}[dhms]){1,4})(?=[.\s:]|$)/i.exec(message);
  const reason = quota ? "Antigravity quota exhausted." : "Antigravity rate limit reached (HTTP 429).";
  throw new AntigravityLimitError(reason + (reset ? " Resets in " + reset[1] + "." : ""));
}

/** Start an isolated CLI process with per-session tool restrictions. */
export async function runAgy({ executable = cliPath(), prompt, profile, conversationId, thread = undefined, structured = false, signal, onReady = () => {} }) {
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

    if (structured) args.push("--json-schema", reviewSchema);
    if (thread?.projectId) args.push("--project", thread.projectId);
    let named = thread?.named;
    if (thread && !conversationId) {
      conversationId = await prepareConversation({
        executable, cwd:thread.workspace, projectId:thread.projectId,
        title:thread.title, settings:JSON.stringify(settings), signal
      });
      signal.throwIfAborted();
      named = Boolean(conversationId);
    }
    if (conversationId) args.push("--conversation", conversationId);
    const child = spawn(executable, args, {
      cwd, detached: process.platform !== "win32", windowsHide: true,
      env: { ...process.env, PWD: cwd, ANTIGRAVITY_AUDIT_ACTIVE: "1" },
      stdio: ["pipe", "pipe", "ignore"]
    });
    const response = await exchange(child, { cwd, prompt, profile, conversationId, structured, signal, onReady });
    if (thread) return { ...response, projectId:thread.projectId, taskTitle:thread.title,
      conversationTitle:named ? thread.title : undefined, titleApplied:named };
    return response;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** Validate init before sending the prompt. An empty input checks startup only. */
function exchange(child, { cwd, prompt, profile, conversationId, structured, signal, onReady }) {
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
    const timer = setTimeout(() => fail(new Error("Antigravity exceeded the " + timeoutMinutes + "-minute plugin timeout.")), timeoutMs);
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
        if (event.event === "result" && !result) checkLimit(event.result,id ?? conversationId);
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
          onReady(child.pid);
          const message = { event: "user", message: { content: prompt } };
          child.stdin.end(prompt ? JSON.stringify(message) + "\n" : "");
          return;
        }
        if (event.event === "init" || event.step_update?.subagent_info || event.step_update?.step_type === "tool") {
          throw new Error("Unexpected session, tool use or delegation during snapshot audit.");
        }
        if (event.event === "result") {
          const reply = event.result;
          // agy may concatenate multiple turns in response. Only the final structured
          // value is covered by --json-schema. Never parse a substring of free text.
          const native = structured && reply?.structured_output != null;
          const response = native ? JSON.stringify(reply.structured_output) : reply?.response;
          if (!prompt || result || reply?.conversation_id !== id || reply.status !== "SUCCESS" ||
              typeof response !== "string" || !response.trim()) {
            throw new Error("Invalid or unsuccessful Antigravity result.");
          }
          result = { conversationId: id, response };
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
