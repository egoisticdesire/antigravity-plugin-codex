import { prepareConversation, projectFolders } from "./conversations.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { cliEnvironment, scratchParent } from "./fs.mjs";
import path from "node:path";
import { createInterface } from "node:readline";
import { terminateProcessTree } from "./process.mjs";
import { cliPath } from "./profiles.mjs";
import { fileURLToPath } from "node:url";

const reviewSchema = fileURLToPath(new URL("../../schemas/review-output.schema.json", import.meta.url));
const setupTimeoutMs = 15 * 60_000;
const maxStreamBytes = 16 * 1024 * 1024;
const settings = {
  agentMode: "",
  toolPermission: "request-review",
  permissions: {
    deny: ["command(*)", "read_file(*)", "write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]
  }
};

// Slash expansion is disabled for untrusted prompts. agy can ignore plan
// mode in that configuration, so keep explicit restrictions on every turn.
function workspaceSettings(cwd, repository, projectId) {
  const deny = settings.permissions.deny.filter(action => action !== "read_file(*)");
  for (const root of new Set([repository,...projectFolders(projectId)])) {
    const relative = path.relative(root,cwd);
    if (!(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))) {
      throw new Error("Select a temporary directory outside the Antigravity project.");
    }
    deny.push("read_file(" + root + ")");
  }
  return {...settings,permissions:{allow:["read_file(" + cwd + ")"],deny}};
}

const readers = new Set(["read_file","view_file","grep_search","grep","list_dir","list_directory","find_by_name","glob"]);
function inspectRead(step, cwd, conversation) {
  const {tool_info:info,tool_name:name,state} = step;
  if (step.conversation_id !== conversation || !readers.has(name) || (info?.name && info.name !== name)) {
    throw new Error("Unexpected tool or session during read-only review.");
  }
  const params = info?.parameters;
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Invalid review tool input.");
  const paths = [];
  for (const [key,value] of Object.entries(params)) {
    const values = Array.isArray(value) ? value : [value];
    if (/^(?:(?:absolute|file|search|directory|dir|root|base|target)_?paths?|paths?|search_?dir(?:ectory)?|directory|dir|target_?file|root|cwd)$/i.test(key)) {
      paths.push(...values);
    } else if (/^(?:glob|include|exclude)(?:_?pattern)?s?$/i.test(key) ||
        (/^patterns?$/i.test(key) && (name === "glob" || name === "find_by_name"))) {
      for (const pattern of values) {
        // Allow extension lists such as *.{js,ts}. Other brace expressions
        // could introduce new path components after expansion.
        const simple = typeof pattern === "string" && pattern.replace(/\{[\w-]+(?:,[\w-]+)+\}/g,"ext");
        if (!simple || /[{}]/.test(simple) || /(?:^|[!,(|])(?:[\\/]|[a-z]:|~)/i.test(simple) ||
            /(?:^|[\\/!,(|])\.\.(?:[\\/),|]|$)/.test(simple)) {
          throw new Error("Unsafe file search pattern during review.");
        }
      }
    }
  }
  const fileRead = name === "read_file" || name === "view_file";
  if (!paths.length && name !== "glob" && name !== "grep") throw new Error("Unscoped file read during review.");
  let changes = false;
  for (const value of paths) {
    if (typeof value !== "string" || !value || value.startsWith("~") || value.split(/[\\/]/).includes("..")) {
      throw new Error("Invalid file path during review.");
    }
    const relative = path.relative(cwd,path.resolve(cwd,value));
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error("Read outside the private review directory.");
    }
    if (fileRead && relative === "changes.txt" && state === "DONE" && !info.error) changes = true;
  }
  return changes;
}

/** Only expose known diagnostics, never the CLI's free-form error text. */
export class AntigravityLimitError extends Error {}

function checkFailure(reply, expectedId, startupProfile) {
  if (!reply || reply.status === "SUCCESS" ||
      (expectedId && reply.conversation_id && reply.conversation_id !== expectedId)) return;
  const detail = typeof reply.error === "string" ? reply.error : reply.error?.message;
  const message = typeof detail === "string" ? detail : "";
  const quota = /\bquota (?:reached|exhausted|exceeded)\b/i.test(message);
  if (quota || /\bHTTP 429\b/i.test(message)) {
    const reset = /\bresets in ((?:\d{1,6}[dhms]){1,4})(?=[.\s:]|$)/i.exec(message);
    const reason = quota ? "Antigravity quota exhausted." : "Antigravity rate limit reached (HTTP 429).";
    throw new AntigravityLimitError(reason + (reset ? " Resets in " + reset[1] + "." : ""));
  }
  if (!startupProfile || reply.status !== "ERROR") return;
  const unsupportedEffort = message.includes("--effort is not supported");
  if (!startupProfile.model && startupProfile.effort && unsupportedEffort) {
    throw new Error("The current Antigravity model does not support --effort. Omit effort or specify a compatible model ID.");
  }
  // agy can also reject a valid pair when fetching its model catalog fails.
  if (unsupportedEffort || /invalid model selection/i.test(message)) {
    throw new Error("Antigravity could not start with the requested model or effort. Check connectivity and run agy models. No prompt was sent.");
  }
  throw new Error("Antigravity could not start the session. No prompt was sent.");
}

/** Start an isolated CLI process with per-session tool restrictions. */
export async function runAgy({ executable = cliPath(), prompt, profile, conversationId, thread = undefined, workspace = undefined, structured = false, signal, onReady = () => {}, onStep = (_stage) => {} }) {
  signal.throwIfAborted();
  if (process.env.ANTIGRAVITY_AUDIT_ACTIVE) throw new Error("Nested delegation is disabled.");
  const cwd = workspace?.directory ?? fs.mkdtempSync(path.join(scratchParent(), "antigravity-audit-"));
  try {
    const args = [
      "--no-server", "--mode", "plan", "--disable-slash-commands",
      "--input-format", "stream-json", "--output-format", "stream-json"
    ];
    if (profile.model) args.push("--model", profile.model);
    if (profile.effort) args.push("--effort", profile.effort);

    if (structured) args.push("--json-schema", reviewSchema);
    if (thread?.projectId) args.push("--project", thread.projectId);
    const activeSettings = () => workspace ? workspaceSettings(cwd,workspace.repository,thread?.projectId) : settings;
    let sessionSettings = activeSettings();
    let named = thread?.named;
    if (thread && !conversationId) {
      conversationId = await prepareConversation({
        executable, cwd:thread.workspace, projectId:thread.projectId,
        title:thread.title, settings:JSON.stringify(settings), signal
      });
      signal.throwIfAborted();
      named = Boolean(conversationId);
      // The project may have acquired more folders while the terminal was open.
      if (workspace) sessionSettings = activeSettings();
    }
    if (conversationId) args.push("--conversation", conversationId);
    args.push("--settings",JSON.stringify(sessionSettings));
    const child = spawn(executable, args, {
      cwd, detached: process.platform !== "win32", windowsHide: true,
      env: cliEnvironment(cwd),
      stdio: ["pipe", "pipe", "ignore"]
    });
    const response = await exchange(child, { cwd, prompt, profile, conversationId, structured, signal, onReady, onStep, workspace });
    if (thread) return { ...response, projectId:thread.projectId, taskTitle:thread.title,
      conversationTitle:named ? thread.title : undefined, titleApplied:named };
    return response;
  } finally {
    if (!workspace) fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** Validate init before sending the prompt. An empty input checks startup only. */
function exchange(child, { cwd, prompt, profile, conversationId, structured, signal, onReady, onStep, workspace }) {
  return new Promise((resolve, reject) => {
    let id;
    let result;
    let failure;
    let bytes = 0;
    let readChanges = false;
    let reads = 0;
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
    // Only the empty setup probe has a deadline. Stop supplies its own signal.
    const timer = prompt == null
      ? setTimeout(() => fail(new Error("Antigravity setup timed out.")), setupTimeoutMs)
      : undefined;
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
        if (event.event === "result" && !result) checkFailure(event.result,id ?? conversationId,id ? undefined : profile);
        if (!id) {
          const init = event.init;
          const session = event.conversation_id;
          if (event.event !== "init" || typeof session !== "string" || !session ||
              (conversationId && session !== conversationId) ||
              !init || (profile.model && init.model !== profile.model) ||
              (profile.effort && init.effort != null && init.effort !== profile.effort) ||
              init.permission_mode !== "request-review" || fs.realpathSync.native(init.cwd) !== fs.realpathSync.native(cwd)) {
            throw new Error("Unexpected Antigravity session, model, effort, directory or permissions.");
          }
          id = session;
          onReady(child.pid);
          const message = { event: "user", message: { content: prompt } };
          child.stdin.end(prompt ? JSON.stringify(message) + "\n" : "");
          return;
        }
        if (event.event === "init" || event.step_update?.subagent_info || (!workspace && event.step_update?.step_type === "tool")) {
          throw new Error("Unexpected session, tool use or delegation during snapshot audit.");
        }
        if (event.step_update?.step_type === "tool") {
          if (inspectRead(event.step_update,cwd,id)) readChanges = true;
          if (event.step_update.state === "DONE" && !event.step_update.tool_info?.error) reads++;
          onStep("reading");
        }
        // Never forward CLI text, partial output or diagnostics as progress.
        if (event.event === "step_update" && !result && event.step_update?.conversation_id === id) {
          if (event.step_update.step_type === "user_input") onStep("input");
          if (event.step_update.step_type === "agent_response") onStep("response");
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
          if (workspace?.inputMode === "self-collect" && !readChanges) {
            throw new Error("Incomplete review. Antigravity did not read the Git changes.");
          }
          result = { conversationId: id, response, ...(workspace ? {inputMode:workspace.inputMode,reads,contextFiles:workspace.contextFiles,excluded:workspace.excluded} : {}) };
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
