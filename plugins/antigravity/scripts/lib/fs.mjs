import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isUtf8 } from "node:buffer";

/** Validate the entire size-limited untracked file before decoding it. */
export function isProbablyText(buffer) {
  return !buffer.includes(0) && isUtf8(buffer);
}

/** Capture a canonical path and filesystem identity that survive JSON IPC. */
export function directoryIdentity(directory) {
  const root = fs.realpathSync.native(directory);
  const stat = fs.statSync(root, {bigint:true});
  if (!stat.isDirectory()) throw Object.assign(new Error("Expected a workspace directory."), {code:"ENOTDIR"});
  return {root, key: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`};
}

/** Refuse to follow a replacement directory or redirected ancestor. */
export function verifyDirectory(expected, directory = expected.root) {
  const actual = directoryIdentity(directory);
  if (actual.root !== expected.root || actual.key !== expected.key) {
    throw new Error("Workspace directory changed during collection.");
  }
}

/** Identify the nearest checkout marker before asynchronous Git discovery. */
export function checkoutBoundary(directory) {
  let current = directory;
  for (;;) {
    const marker = path.join(current, ".git");
    const stat = fs.lstatSync(marker, {bigint:true, throwIfNoEntry:false});
    if (stat) {
      // Linked worktrees use a file. Its contents can change without replacement.
      const revision = stat.isDirectory() ? "" : stat.ctimeNs;
      return { root:current, key:`${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${revision}` };
    }
    const parent = path.dirname(current);
    if (parent === current) throw Object.assign(new Error("This command must run inside a Git repository."), {code:"NO_CHECKOUT"});
    current = parent;
  }
}

export function verifyBoundary(directory, boundary, repository) {
  const current = checkoutBoundary(directory);
  if (boundary.root !== repository.root || current.root !== boundary.root || current.key !== boundary.key) {
    throw new Error("Git checkout boundary changed during collection.");
  }
}

// A concurrent review of another checkout must never encounter the
// reviewer's temporary files among its own untracked files.
export function scratchParent() {
  const candidates = [os.tmpdir()];
  if (process.platform !== "win32") candidates.push("/tmp");
  for (const candidate of candidates) {
    let parent;
    try {
      parent = fs.realpathSync.native(candidate);
      if (!fs.statSync(parent).isDirectory()) continue;
      fs.accessSync(parent,fs.constants.W_OK | fs.constants.X_OK);
    } catch { continue; }
    try { checkoutBoundary(parent); }
    catch (error) { if (error.code === "NO_CHECKOUT") return parent; }
  }
  throw new Error("Select a temporary directory outside Git checkouts.");
}

export function cliEnvironment(cwd) {
  const temp = scratchParent();
  return {...process.env, PWD:cwd, TMPDIR:temp, TEMP:temp, TMP:temp, ANTIGRAVITY_AUDIT_ACTIVE:"1"};
}

const maxGitPointerBytes = 1024 * 1024;

// A linked worktree or separate Git directory can be replaced without
// changing the pointer in the worktree.
function gitDirectory(root) {
  const marker = path.join(root,".git");
  const stat = fs.statSync(marker);
  if (stat.isDirectory()) return directoryIdentity(marker);
  if (!stat.isFile() || stat.size > maxGitPointerBytes) throw new Error("Invalid Git directory marker.");
  const pointer = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(fs.readFileSync(marker,"utf8"));
  if (!pointer) throw new Error("Invalid Git directory pointer.");
  const target = pointer[1];
  return directoryIdentity(path.isAbsolute(target) ? target : root + path.sep + target);
}

/** Identify the checkout independently of the CLI environment used by a hook. */
export function checkoutIdentity(workspace) {
  let boundary;
  try { boundary = checkoutBoundary(workspace.root); }
  catch (error) {
    if (error.code !== "NO_CHECKOUT") throw error;
    return {checkout:null, keys:[workspace.root,workspace.key]};
  }
  const repo = directoryIdentity(boundary.root);
  const git = gitDirectory(repo.root);
  return {checkout:repo.root, keys:[repo.root,repo.key,boundary.key,git.root,git.key]};
}
