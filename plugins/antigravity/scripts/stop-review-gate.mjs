import { runningNotice } from "./lib/notice.mjs";
import fs from "node:fs";
import path from "node:path";
import { directoryIdentity } from "./lib/fs.mjs";
import { gateTurn, gateRoute, reviewGate, takeDecision } from "./lib/gate.mjs";
import { dispatchStop } from "./lib/session.mjs";
import { dirtyForGate, runStop } from "./lib/jobs.mjs";

const reviewTimeoutMs = 14 * 60_000;
const block = reason => ({ decision: "block", reason });
const controller = new AbortController();
const abort = () => controller.abort();
process.once("SIGTERM", abort);
process.once("SIGINT", abort);

// Stop never forwards hook data. Only the exact snapshot checked during
// this turn can reach the CLI, even if files changed after the preview.
async function stop(input) {
  const interrupt = input.hook_event_name === "Interrupt";
  if ((!interrupt && (input.hook_event_name !== "Stop" || typeof input.stop_hook_active !== "boolean")) ||
      input.agent_id || process.env.ANTIGRAVITY_AUDIT_ACTIVE || typeof input.cwd !== "string" || !path.isAbsolute(input.cwd)) return {};
  let root;
  try { root = directoryIdentity(input.cwd); }
  catch { return {}; }
  if (interrupt) {
    const turn = gateTurn(input);
    if (turn && reviewGate(root)) takeDecision(root, turn);
    return {};
  }
  if (input.stop_hook_active || !reviewGate(root)) return runningNotice(root, input.session_id);
  const result = await review(input, root);
  const notice = await runningNotice(root, input.session_id);
  if (notice.systemMessage && result.systemMessage) result.systemMessage += " " + notice.systemMessage;
  return { ...notice, ...result };
}

async function review(input, root) {
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG", "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete process.env[key];
  process.env.GIT_OPTIONAL_LOCKS = "0";
  process.env.GIT_NO_LAZY_FETCH = "1";
  const turn = gateTurn(input);
  if (turn) {
    const route = gateRoute(root, turn);
    if (route) {
      try {
        return await dispatchStop(route, root, input.session_id, input.turn_id, controller.signal);
      } catch {
        takeDecision(root, turn);
        return block("Antigravity Stop worker unavailable or review incomplete. Check status before retrying.");
      }
    }
    if (process.platform === "win32" && route === undefined) {
      return runStop(root, input.session_id, input.turn_id, controller.signal);
    }
    const decision = takeDecision(root, turn);
    if (!decision || decision.value === "skip") return {};
  }
  if (!await dirtyForGate(root, controller.signal)) return {};
  return block("No approved Antigravity snapshot. Check scope, secrets and sharing permission. " +
    "Only if authorized, review this turn's unreviewed changes with $antigravity:review --wait. Otherwise skip and explain.");
}

const timer = setTimeout(abort, reviewTimeoutMs);
try {
  console.log(JSON.stringify(await stop(JSON.parse(fs.readFileSync(0, "utf8")))));
} catch {
  console.log(JSON.stringify(block("Antigravity stop review could not finish. Check setup, authorization and the working tree. Do not report a clean review.")));
} finally {
  clearTimeout(timer);
}
