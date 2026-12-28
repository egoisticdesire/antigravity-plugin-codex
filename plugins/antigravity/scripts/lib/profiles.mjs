import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTrustedCommand } from "./process.mjs";

const ordinary = ["high", "medium", "low"];
const extended = ["xhigh", ...ordinary];
const families = {
  "gemini-4-neon": extended,
  "gemini-4-carbon": ordinary,
  "gemini-helium": extended,
  "gemini-4-hydrogen": extended,
  "claude-opus-5-5": ordinary,
  "claude-sonnet-5-5": ordinary
};
const bundled = [
  ...Object.entries(families).flatMap(([family, levels]) =>
    levels.map(effort => ({ model: family + "-" + effort, effort }))),
  { model: "gemini-pro-orchestrator-neon", effort: null },
  { model: "gemini-pro-orchestrator", effort: null }
];
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
export const efforts = ["none", "low", "medium", "high", "xhigh", "max"];
const catalogTimeoutMs = 30_000;

export function cliPath(required = true) {
  const executable = resolveTrustedCommand(process.platform === "win32" ? "agy.exe" : "agy");
  if (!executable && required) throw new Error("agy is missing from PATH.");
  return executable ? fs.realpathSync.native(executable) : null;
}

export function parseCatalog(output) {
  const entries = new Map();
  for (const row of output.split(/\r?\n/)) {
    const [model, label] = row.split("\t");
    if (!label?.trim() || !modelId.test(model)) continue;
    const suffix = model.split("-").at(-1);
    entries.set(model, {model, effort:efforts.includes(suffix) ? suffix : null});
  }
  return [...entries.values()];
}

/** Query the installed CLI only on setup or when a new profile needs validation. */
async function catalog(signal, executable) {
  signal.throwIfAborted();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-models-"));
  try {
    const output = await new Promise(resolve => {
      const child = execFile(executable, ["models"], {
        cwd, timeout:catalogTimeoutMs, killSignal:"SIGKILL", windowsHide:true,
        env:{...process.env, PWD:cwd, ANTIGRAVITY_AUDIT_ACTIVE:"1"}
      }, (error, stdout) => {
        signal.removeEventListener("abort",abort);
        resolve(error ? "" : stdout);
      });
      // Wait for close before removing the probe directory. The built-in
      // AbortSignal may deliver its callback while the child is still live.
      const abort = () => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill("SIGKILL");
      };
      signal.addEventListener("abort",abort,{once:true});
      child.stdin.end();
    });
    signal.throwIfAborted();
    const live = parseCatalog(output);
    return live.length ? {profiles:live, catalogSource:"cli"} : {profiles:bundled, catalogSource:"bundled"};
  } finally {
    fs.rmSync(cwd, {recursive:true,force:true});
  }
}

/** Explicit changes replace the model/effort pair. Never attach a stale suffix to a new model. */
export async function selectProfile(args, previous, setup, signal, executable) {
  const effort = args.effort ?? (args.model ? null : previous?.effort ?? null);
  let model = args.model ?? previous?.model ?? null;
  if (!args.model && args.effort && model && efforts.includes(model.split("-").at(-1))) {
    model = model.slice(0, model.lastIndexOf("-") + 1) + effort;
  }
  if (model && !modelId.test(model)) throw new Error("Expected an exact agy model ID.");
  const query = setup || (model && !bundled.some(item => item.model === model)) ||
    (!model && effort && !bundled.some(item => item.effort === effort));
  const selection = query ? await catalog(signal, executable ?? cliPath()) : {profiles:bundled, catalogSource:"bundled"};
  const selected = selection.profiles.find(item => item.model === model);
  if (model && !selected) throw new Error("Unknown Antigravity profile. Check agy models.");
  if (model && effort && selected.effort !== effort) throw new Error("Model and effort must match the selected profile.");
  if (!model && effort && !selection.profiles.some(item => item.effort === effort)) {
    throw new Error("Use one of the available profile efforts. Check agy models.");
  }
  return {profile:{model,effort}, ...selection};
}
