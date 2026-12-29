import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { cliEnvironment } from "./fs.mjs";

const prefix = "Antigravity Companion Task";
const excerptLimit = 56;
const terminalTimeoutMs = 30_000;
const exitGraceMs = 3000;
const maxScreenChars = 32768;
const cursorVisible = "\x1b[?25h";

export function companionTitle(text) {
  const chars = Array.from(text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim());
  const excerpt = chars.length > excerptLimit ? chars.slice(0, excerptLimit - 3).join("") + "..." : chars.join("");
  return excerpt ? prefix + ": " + excerpt : prefix;
}

const projectsFolder = () => path.join(os.homedir(), ".gemini", "config", "projects");
const projectFile = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.json$/;

/** Include every local project root, even siblings of the selected checkout. */
export function projectFolders(id, directory = projectsFolder()) {
  if (!id) return [];
  if (!projectFile.test(id + ".json")) throw new Error("Invalid Antigravity project ID.");
  const file = path.join(directory,id + ".json");
  if (!fs.lstatSync(file).isFile()) throw new Error("Invalid project configuration.");
  const project = JSON.parse(fs.readFileSync(file,"utf8"));
  if (project.id !== id || !Array.isArray(project.projectResources?.resources)) {
    throw new Error("Cannot identify Antigravity project folders.");
  }
  const folders = new Set();
  for (const resource of project.projectResources.resources) {
    for (const uri of [resource?.gitFolder?.folderUri,resource?.folderUri]) {
      if (typeof uri !== "string" || !uri.startsWith("file:///")) continue;
      const local = fileURLToPath(uri);
      folders.add(local);
      try { folders.add(fs.realpathSync.native(local)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  return [...folders];
}

/** Match local resources only. A tie must not attach a conversation to an arbitrary project. */
export function projectFor(workspace, directory = projectsFolder()) {
  let entries;
  try { entries = fs.readdirSync(directory, {withFileTypes:true}); }
  catch { return undefined; }
  const matches = new Set();
  let depth = -1;
  for (const entry of entries) {
    if (!entry.isFile() || !projectFile.test(entry.name)) continue;
    try {
      const id = entry.name.slice(0,-".json".length);
      for (const local of projectFolders(id,directory)) {
        let folder;
        try { folder = fs.realpathSync.native(local); }
        catch { continue; }
        const relative = path.relative(folder, workspace);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
        if (folder.length > depth) {
          matches.clear();
          depth = folder.length;
        }
        if (folder.length === depth) matches.add(id);
      }
    } catch { /* A partial or unavailable project file is not a match. */ }
  }
  return matches.size === 1 ? matches.values().next().value : undefined;
}

// script needs a pipe on macOS, while Node supplies a socket. No input is evaluated as shell code.
/** @returns {[string, string[]]} */
function terminalArgs(executable, args) {
  if (process.platform === "darwin") {
    // Let Node close the input to cat even if script exits without reading.
    return ["/bin/sh", ["-c", '/bin/cat 2>/dev/null | { /usr/bin/script "$@" 2>/dev/null; printf x >&2; }', "script", "-q", "/dev/null",
      "/bin/sh", "-c", '/bin/stty rows 36 cols 200; exec "$@"', "agy", executable, ...args]];
  }
  return ["/usr/bin/script", ["-q", "-e", "-c", '/bin/stty rows 36 cols 200; exec "$AGY_BINARY" --no-server --mode plan --settings "$AGY_SETTINGS" ${AGY_PROJECT:+--project "$AGY_PROJECT"}', "/dev/null"]];
}

// The user's title may quote a permission prompt. Only ignore the exact
// command echo and confirmation, even when the terminal splits a line.
function permissionPrompt(screen, echoes) {
  for (const echo of echoes) {
    screen = screen.replaceAll(echo, "");
    const start = screen.lastIndexOf(prefix);
    const header = echo.indexOf(prefix);
    if (header >= 0 && start >= header && echo.startsWith(screen.slice(start - header))) {
      screen = screen.slice(0, start - header);
    }
  }
  return /Do you trust|enter Confirm|requires permission|Allow once/i.test(screen);
}

/** Name an empty CLI thread before its first turn. Never drive the user's terminal or accept trust prompts. */
export async function prepareConversation({executable, cwd, projectId, title, settings, signal}) {
  const base = path.join(os.homedir(), ".gemini", "antigravity-cli");
  if (!["darwin","linux"].includes(process.platform) || !fs.existsSync("/usr/bin/script") || !fs.existsSync(base)) return;
  const args = ["--no-server","--mode","plan","--settings",settings];
  if (projectId) args.push("--project",projectId);
  signal.throwIfAborted();
  const [command, argv] = terminalArgs(executable, args);
  const commandLine = "/rename " + title;
  const confirmation = "Conversation renamed to: " + title;
  return await new Promise(resolve => {
    const child = spawn(command, argv, {cwd, detached:true, stdio:["pipe","pipe","pipe"],
      env:{...cliEnvironment(cwd), TERM:"xterm-256color", SHELL:"/bin/sh",
        AGY_BINARY:executable, AGY_SETTINGS:settings, AGY_PROJECT:projectId ?? ""}});
    let phase = "opening";
    let output = "";
    let renamed = false;
    let deadline = setTimeout(stop, terminalTimeoutMs);
    function stop() {
      if (phase === "closing") return;
      phase = "closing";
      output = "";
      clearTimeout(deadline);
      if (!child.stdin.writableEnded) child.stdin.end("\x03\x03");
      deadline = setTimeout(() => {
        try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {}
        child.stdout.destroy();
        child.stderr.destroy();
      }, exitGraceMs);
    }
    signal.addEventListener("abort", stop, {once:true});
    child.once("error",stop);
    child.stdin.on("error",stop);
    child.stdout.on("error",stop);
    child.stderr.on("error",stop);
    if (process.platform === "darwin") {
      child.stderr.once("data", () => child.stdin.end());
    } else child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      output = (output + chunk).slice(-maxScreenChars);
      const screen = stripVTControlCharacters(output);
      if (phase === "closing") return;
      if (permissionPrompt(screen, phase === "opening" ? [] : [commandLine, confirmation])) return stop();
      if (phase === "opening" && screen.includes("? for shortcuts")) {
        phase = "typing";
        output = "";
        child.stdin.write("\x1b[200~" + commandLine + "\x1b[201~");
      } else if (phase === "typing" && screen.includes(commandLine) && output.endsWith(cursorVisible)) {
        // agy 1.6.4 repaints a single 'p' in the plan footer. Never send
        // Enter on an incomplete redraw or when another prompt follows.
        const tail = screen.slice(screen.indexOf(commandLine) + commandLine.length);
        if (tail.trim() && !/^\r?\n\r?\n p$/.test(tail)) return stop();
        phase = "submitted";
        output = "";
        child.stdin.write("\r");
      } else if (phase === "submitted" && screen.includes(confirmation)) {
        renamed = true;
        stop();
      }
    });
    child.once("close", () => {
      clearTimeout(deadline);
      signal.removeEventListener("abort",stop);
      const resume = stripVTControlCharacters(output).match(/Resume with -c[^\n]*\s+agy --conversation=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/i);
      resolve(renamed && resume ? resume[1] : undefined);
    });
  });
}
