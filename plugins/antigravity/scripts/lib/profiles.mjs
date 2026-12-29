import { execFile } from "node:child_process";
import fs from "node:fs";
import { cliEnvironment, scratchParent } from "./fs.mjs";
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
const metadataTimeoutMs = 30_000;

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

/** Keep metadata probes outside the workspace and discard free-form errors. */
async function probe(signal, executable, args) {
  signal.throwIfAborted();
  const cwd = fs.mkdtempSync(path.join(scratchParent(), "antigravity-probe-"));
  try {
    const result = await new Promise(resolve => {
      const child = execFile(executable, args, {
        cwd, timeout:metadataTimeoutMs, killSignal:"SIGKILL", windowsHide:true,
        env:cliEnvironment(cwd)
      }, (error, stdout) => {
        signal.removeEventListener("abort",abort);
        resolve({code:error ? error.code : 0, output:error ? "" : stdout});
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
    return result;
  } finally {
    fs.rmSync(cwd, {recursive:true,force:true});
  }
}

async function catalog(signal, executable) {
  const {output} = await probe(signal, executable, ["models"]);
  const live = parseCatalog(output);
  return live.length ? {profiles:live, catalogSource:"cli"} : {profiles:bundled, catalogSource:"bundled"};
}

export async function installationInfo(signal, executable) {
  // A configured API key can be used independently of interactive sign-in.
  const keyConfigured = Boolean(process.env.GEMINI_API_KEY);
  const login = keyConfigured ? null : await probe(signal, executable, ["login", "--status"]);
  if (login?.code === 1) throw new Error("Antigravity is signed out. Run agy login and repeat setup.");
  const authStatus = keyConfigured ? "key-configured" : login?.code === 0 ? "signed-in" : "unknown";
  const {output} = await probe(signal, executable, ["--version"]);
  const version = output.trim();
  const cliVersion = /^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(version) ? version : null;
  return {cliVersion, nodeVersion:process.versions.node, authStatus};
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
