// Modified from openai/codex-plugin-cc for codex-plugin-claude.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isUtf8 } from "node:buffer";
import os from "node:os";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { copyBlobs } from "./review-tree.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const BINARY_PROBE_BYTES = 8192;
const MAX_TOTAL_UNTRACKED_INLINE_FILES = 20;
const MAX_TOTAL_UNTRACKED_INLINE_BYTES = 128 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;
const UNTRUSTED_GIT_CONFIG_FLAGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "log.showSignature=false",
  "-c",
  "diff.external="
];
const DEFAULT_GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const FILTER_CONFIG_NAME_PATTERN = /^filter\.(.+)\.(?:clean|smudge|process)$/i;
const FILTER_DRIVER_FORBIDDEN_CHARS = /[\0\r\n]/;

function filterDrivers(cwd, baseEnv, allScopes = false) {
  const effectiveEnv = baseEnv ?? process.env;
  const result = runCommand(
    "git",
    ["config", "--show-scope", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
    { cwd, env: effectiveEnv, maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES, shell: false }
  );
  if (!result.error && result.status === 1 && !result.stdout && !result.stderr) return new Set();
  if (result.error || result.status !== 0 || !result.stdout.endsWith("\0")) {
    throw new Error("Cannot inspect Git filter configuration. Review stopped.");
  }

  const drivers = new Set();
  const fields = result.stdout.slice(0, -1).split("\0");
  for (let index = 0; index < fields.length; index += 2) {
    const scope = fields[index];
    const keyName = fields[index + 1];
    if (!keyName || FILTER_DRIVER_FORBIDDEN_CHARS.test(keyName)) {
      throw new Error("Invalid Git filter configuration.");
    }
    if (!allScopes && (scope === "global" || scope === "system")) continue;
    const match = FILTER_CONFIG_NAME_PATTERN.exec(keyName);
    const driver = match?.[1] ?? "";
    if (!driver) {
      throw new Error("Refusing to run Git with unsupported local filter driver name.");
    }
    drivers.add(driver);
  }

  return drivers;
}

/** Disable local drivers while preserving global and system filters. */
function buildGitFilterDisableEnv(cwd, baseEnv) {
  const drivers = filterDrivers(cwd, baseEnv);
  const effectiveEnv = baseEnv ?? process.env;
  if (drivers.size === 0) {
    return baseEnv;
  }

  const env = { ...effectiveEnv };
  const rawCount = env.GIT_CONFIG_COUNT;
  let count = 0;
  if (rawCount !== undefined && String(rawCount).trim() !== "") {
    const parsedCount = Number.parseInt(String(rawCount).trim(), 10);
    if (!Number.isInteger(parsedCount) || parsedCount < 0) {
      throw new Error(`Invalid GIT_CONFIG_COUNT value: ${rawCount}`);
    }
    count = parsedCount;
  }

  for (const driver of drivers) {
    const entries = [
      [`filter.${driver}.clean`, ""],
      [`filter.${driver}.smudge`, ""],
      [`filter.${driver}.process`, ""],
      [`filter.${driver}.required`, "false"]
    ];
    for (const [key, value] of entries) {
      env[`GIT_CONFIG_KEY_${count}`] = key;
      env[`GIT_CONFIG_VALUE_${count}`] = value;
      count += 1;
    }
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

/** Resolves hardened Git CLI flags and environment overrides for the requested subcommand. */
function buildGitInvocation(cwd, args, options = {}) {
  const subcommand = args[0];
  const needsFilterHardening = subcommand === "diff" || subcommand === "status";
  const env = needsFilterHardening ? buildGitFilterDisableEnv(cwd, options.env) : options.env;
  return {
    args: [...UNTRUSTED_GIT_CONFIG_FLAGS, subcommand,
      ...(subcommand === "diff" ? ["--no-color", "--ignore-submodules=dirty"] : []),
      ...args.slice(1)],
    options: {
      cwd,
      maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES,
      ...options,
      env: { ...(env ?? process.env), LC_ALL: "C", LANGUAGE: "C" },
      shell: false
    }
  };
}

/** Runs Git via trusted executable resolution without repo-local fsmonitor, untrackedCache, signatures, or local filters. */
function git(cwd, args, options = {}) {
  const invocation = buildGitInvocation(cwd, args, options);
  return runCommand("git", invocation.args, invocation.options);
}

/** Runs Git via trusted executable resolution and throws on spawn errors or non-zero exit status. */
function gitChecked(cwd, args, options = {}) {
  const invocation = buildGitInvocation(cwd, args, options);
  const result = runCommandChecked("git", invocation.args, invocation.options);
  // Git may exit successfully even when traversal or ignore-file reads failed.
  if (/^(?:warning|error): (?:could not open|unable to (?:access|read|open|stat)|cannot (?:access|read|open|stat)|failed to (?:read|open|stat)|could not (?:read|stat))/im.test(result.stderr)) {
    throw new Error("Incomplete Git snapshot. Check repository and ignore-file permissions.");
  }
  return result;
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function measureGitOutputBytes(cwd, args, maxBytes, env = undefined) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1, env });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return maxBytes + 1;
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return Buffer.byteLength(result.stdout, "utf8");
}

function measureCombinedGitOutputBytes(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd, baseRef) {
  if (typeof baseRef !== "string" || !baseRef.trim() || baseRef.trim().startsWith("-")) {
    throw new Error(`Invalid Git base reference: ${String(baseRef)}`);
  }
  const trimmedBase = baseRef.trim();
  const resolved = gitChecked(cwd, [
    "-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify", "--end-of-options", `${trimmedBase}^{commit}`
  ], { env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" } });
  if (resolved.stderr.includes("is ambiguous")) {
    throw new Error("Git base is ambiguous. Use a fully qualified ref such as refs/heads/main.");
  }
  const resolvedBase = resolved.stdout.trim();
  const tip = gitChecked(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]).stdout.trim();
  const mergeBase = gitChecked(cwd, ["merge-base", tip, resolvedBase]).stdout.trim();
  return {
    mergeBase,
    tip,
    commitRange: `${mergeBase}..${tip}`,
    reviewRange: `${trimmedBase}...HEAD`
  };
}

/** Validates that the workspace directory exists inside a Git repository and returns its top-level root. */
export function discoverRepository(cwd) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("Workspace directory path must be a non-empty string.");
  }
  try {
    if (!fs.statSync(cwd).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${cwd}`);
    }
  } catch (error) {
    const code = error && /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code && code !== "ENOENT" && code !== "ENOTDIR") {
      throw error;
    }
    throw new Error(`Workspace directory does not exist: ${cwd}`);
  }

  const result = git(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  // Only Git's record terminator is disposable. Spaces and CR may belong to the path.
  const paths = result.stdout.replace(/\n$/, "").split("\n");
  if (paths.length !== 2 || !paths.every(path.isAbsolute)) throw new Error("Ambiguous Git directory paths.");
  const [root, metadata] = paths;
  const relative = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(cwd));
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Git root does not contain the requested workspace.");
  }
  if (relative) {
    // A nested repository can declare an enclosing worktree owned by another Git directory.
    const gitDirectory = directory => fs.realpathSync.native(
      gitChecked(directory, ["rev-parse", "--absolute-git-dir"]).stdout.replace(/\n$/, "")
    );
    if (fs.realpathSync.native(metadata) !== gitDirectory(root)) {
      throw new Error("The worktree root belongs to a different Git directory.");
    }
  }
  return {root, metadata};
}

export function ensureGitRepository(cwd) {
  return discoverRepository(cwd).root;
}

export function getRepoRoot(cwd) {
  return ensureGitRepository(cwd);
}

function defaultBranchRef(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      const candidateBranch = remoteHead.replace("refs/remotes/origin/", "");
      const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidateBranch}`]);
      if (local.status === 0) {
        return { name: candidateBranch, ref: `refs/heads/${candidateBranch}` };
      }
      const remote = git(cwd, ["show-ref", "--verify", "--quiet", remoteHead]);
      if (remote.status === 0) {
        return { name: `origin/${candidateBranch}`, ref: remoteHead };
      }
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return { name: candidate, ref: `refs/heads/${candidate}` };
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return { name: `origin/${candidate}`, ref: `refs/remotes/origin/${candidate}` };
    }
  }

  throw new Error("Unable to detect the repository default branch. Set base to a Git ref or scope to working-tree.");
}

export function detectDefaultBranch(cwd) {
  return defaultBranchRef(cwd).name;
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

const INDEX_CHUNK_BYTES = 64 * 1024;

function indexEntries(cwd, env) {
  return nulRecords(cwd,["ls-files","--stage","-z"],env);
}

/** Retry large Git listings in a private file, preserving NUL records across reads. */
function* nulRecords(cwd, args, env = process.env) {
  try {
    const result = gitChecked(cwd,args,{env});
    yield* result.stdout.split("\0");
    return;
  } catch (error) {
    if (error.code !== "ENOBUFS") throw error;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-index-"));
  const file = path.join(dir, "entries");
  try {
    const fd = fs.openSync(file, "wx+", 0o600);
    try {
      gitChecked(cwd, args, { env, stdio: ["ignore", fd, "pipe"] });
      const chunk = Buffer.allocUnsafe(INDEX_CHUNK_BYTES);
      let position = 0;
      let pending = Buffer.alloc(0);
      while (true) {
        const size = fs.readSync(fd, chunk, 0, chunk.length, position);
        if (!size) break;
        position += size;
        const bytes = Buffer.concat([pending, chunk.subarray(0, size)]);
        const end = bytes.lastIndexOf(0);
        if (end >= 0) {
          if (!isUtf8(bytes.subarray(0, end))) throw new Error("Invalid UTF-8 in Git listing.");
          yield* bytes.toString("utf8", 0, end).split("\0");
        }
        pending = bytes.subarray(end + 1);
      }
      if (pending.length) throw new Error("Incomplete Git listing.");
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Ignore stat-cache refreshes. Compare modes, blob IDs, stages and paths.
// The buffered listing has a trailing empty field that the streamed one omits.
export function indexRevision(cwd) {
  const hash = createHash("sha256");
  for (const entry of indexEntries(cwd, process.env)) {
    if (entry) hash.update(entry).update("\0");
  }
  return hash.digest("hex");
}

// A client launched by a Git hook can inherit another checkout or index.
// Normalize before choosing a worker as well as before Git discovery.
export function prepareGitEnvironment(env = process.env) {
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_ATTR_SOURCE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete env[key];
  }
  env.GIT_OPTIONAL_LOCKS = "0";
}

// Inspect each initialized gitlink separately so its own local filters are disabled.
function dirtySubmodules(root) {
  const dirty = [];
  const pending = [fs.realpathSync.native(root)];
  const canonicalRoot = pending[0];
  const childEnv = { ...process.env };
  prepareGitEnvironment(childEnv);

  while (pending.length) {
    const cwd = pending.pop();
    const env = cwd === canonicalRoot ? process.env : childEnv;
    for (const entry of indexEntries(cwd, env)) {
      if (/^[0-7]+ [a-f0-9]+ [123]\t/.test(entry)) {
        throw new Error("Resolve unmerged Git entries before requesting a review.");
      }
      const match = /^160000 [a-f0-9]+ 0\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      const child = path.resolve(cwd, match[1]);
      if (!fs.existsSync(path.join(child, ".git")) || fs.realpathSync.native(child) !== child) continue;
      const status = gitChecked(child, [
        "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"
      ], { env: childEnv });
      if (status.stdout) dirty.push(path.relative(canonicalRoot, child).split(path.sep).join("/"));
      pending.push(child);
    }
  }
  return dirty;
}

function listedPaths(cwd,args,env = process.env) {
  return [...nulRecords(cwd,args,env)].filter(Boolean);
}

function untrackedPaths(cwd) {
  return listedPaths(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
}

export function getWorkingTreeState(cwd) {
  const staged = listedPaths(cwd, ["diff", "--cached", "--name-only", "--no-renames", "--no-textconv", "-z"]);
  const submodules = dirtySubmodules(cwd);
  const unstagedPaths = listedPaths(cwd, ["diff", "--name-only", "--no-renames", "--no-textconv", "--ignore-submodules=dirty", "-z"]);
  const unstaged = listUniqueFiles(unstagedPaths, submodules);
  const untracked = untrackedPaths(cwd);

  return {
    staged,
    submodules,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

/** Resolves the repository root and selects the working-tree or branch review target. */
export function resolveReviewTarget(cwd, options = {}) {
  const repoRoot = ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const rawBase = options.base ?? null;
  if (rawBase !== null && (typeof rawBase !== "string" || !rawBase.trim() || rawBase.trim().startsWith("-"))) {
    throw new Error(`Invalid Git base reference: ${String(rawBase)}`);
  }
  const baseRef = rawBase === null ? null : rawBase.trim();
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or set base to a Git ref.`
    );
  }

  if (requestedScope === "branch") {
    const { name: detectedBase, ref: qualifiedBase } = defaultBranchRef(repoRoot);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase, qualifiedBase,
      explicit: true
    };
  }

  const state = getWorkingTreeState(repoRoot);
  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const { name: detectedBase, ref: qualifiedBase } = defaultBranchRef(repoRoot);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase, qualifiedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body || "(none)", ""].join("\n");
}

/** Safely read a local overlay without following links or blocking on FIFOs. */
function formatUntrackedFile(cwd, relativePath, tree = undefined, {beforePatch = undefined, copyOnly = false, modeBase = undefined, encoded = false} = {}) {
  const root = fs.realpathSync.native(cwd);
  const absolutePath = path.join(root, relativePath);
  const changed = {entry: `### ${relativePath}\n(skipped: file changed during collection)`, inlined:false, bytes:0};
  const parent = path.dirname(absolutePath);
  const validParent = () => (parent === root || parent.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) &&
    fs.realpathSync.native(parent) === parent;
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  const nonBlockFlag = fs.constants.O_NONBLOCK ?? 0;

  if (!noFollowFlag) {
    try {
      const lstat = fs.lstatSync(absolutePath);
      if (lstat.isSymbolicLink()) {
        return {
          entry: fs.existsSync(absolutePath)
            ? `### ${relativePath}\n(skipped: symlink not followed)`
            : `### ${relativePath}\n(skipped: broken symlink or unreadable file)`,
          inlined: false,
          bytes: 0
        };
      }
      if (lstat.isDirectory()) {
        return { entry: `### ${relativePath}\n(skipped: directory)`, inlined: false, bytes: 0 };
      }
      if (!lstat.isFile()) {
        return { entry: `### ${relativePath}\n(skipped: non-regular file)`, inlined: false, bytes: 0 };
      }
    } catch {
      return { entry: `### ${relativePath}\n(skipped: broken symlink or unreadable file)`, inlined: false, bytes: 0 };
    }
  }

  let fd = null;
  let original;
  try {
    if (!validParent()) return changed;
    original = fs.lstatSync(absolutePath, {bigint:true});
    fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | noFollowFlag | nonBlockFlag);
  } catch (error) {
    const code = error && /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === "EISDIR") {
      return { entry: `### ${relativePath}\n(skipped: directory)`, inlined: false, bytes: 0 };
    }
    if (code === "ELOOP") {
      return {
        entry: fs.existsSync(absolutePath)
          ? `### ${relativePath}\n(skipped: symlink not followed)`
          : `### ${relativePath}\n(skipped: broken symlink or unreadable file)`,
        inlined: false,
        bytes: 0
      };
    }
    return { entry: `### ${relativePath}\n(skipped: broken symlink or unreadable file)`, inlined: false, bytes: 0 };
  }

  let buffer;
  try {
    const sameFile = stat => stat.isFile() && stat.dev === original.dev && stat.ino === original.ino &&
      stat.size === original.size && stat.ctimeNs === original.ctimeNs && stat.mtimeNs === original.mtimeNs;
    const stats = fs.fstatSync(fd);
    if (stats.isDirectory()) {
      return { entry: `### ${relativePath}\n(skipped: directory)`, inlined: false, bytes: 0 };
    }
    if (!stats.isFile()) {
      return { entry: `### ${relativePath}\n(skipped: non-regular file)`, inlined: false, bytes: 0 };
    }
    if ((beforePatch && !sameFile(beforePatch)) || !validParent() || !sameFile(fs.fstatSync(fd, {bigint:true}))) return changed;
    if (!tree && stats.size > MAX_UNTRACKED_BYTES) {
      return {
        entry: `### ${relativePath}\n(skipped: ${stats.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`,
        inlined: false,
        bytes: 0
      };
    }

    const stable = () => sameFile(fs.fstatSync(fd,{bigint:true})) && sameFile(fs.lstatSync(absolutePath,{bigint:true})) && validParent();
    // Git already decoded the patch. Raw bytes in another encoding do not
    // belong in the UTF-8 tree, even when they happen to look like UTF-8.
    if (encoded) return stable() ? {inlined:false, skipContext:true, bytes:0, entry:""} : changed;

    // Positional reads leave this regular file at offset zero (libuv also
    // restores the offset on Windows). Hash it without reopening the path.
    const binary = () => {
      const modeOnly = Boolean(modeBase) &&
        gitChecked(cwd,["hash-object","--no-filters","--stdin"],{stdio:[fd,"pipe","pipe"]}).stdout.trim() === modeBase && stable();
      return { entry: `### ${relativePath}\n(skipped: binary file)`, inlined:false, bytes:0, skipContext:modeOnly };
    };
    // Reject obvious binary assets before allocating the full file.
    let totalRead = 0;
    let prefix;
    if (tree && stats.size >= BINARY_PROBE_BYTES) {
      prefix = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
      totalRead = fs.readSync(fd,prefix,0,prefix.length,0);
      if (prefix.subarray(0,totalRead).includes(0)) return binary();
    }
    const readBuffer = Buffer.allocUnsafe(stats.size + 1);
    prefix?.copy(readBuffer,0,0,totalRead);
    while (totalRead < readBuffer.length) {
      const chunkRead = fs.readSync(fd, readBuffer, totalRead, readBuffer.length - totalRead, totalRead);
      if (chunkRead === 0) {
        break;
      }
      totalRead += chunkRead;
    }
    if (!tree && totalRead > MAX_UNTRACKED_BYTES) {
      return {
        entry: `### ${relativePath}\n(skipped: ${totalRead} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`,
        inlined: false,
        bytes: 0
      };
    }
    if (totalRead !== stats.size || !sameFile(fs.lstatSync(absolutePath, {bigint:true})) || !validParent()) return changed;
    buffer = readBuffer.subarray(0, totalRead);
    if (!isProbablyText(buffer)) return binary();
  } catch {
    return { entry: `### ${relativePath}\n(skipped: broken symlink or unreadable file)`, inlined: false, bytes: 0 };
  } finally {
    fs.closeSync(fd);
  }

  tree?.add(relativePath,buffer);
  return {
    entry: copyOnly ? "" : [`### ${relativePath}`, "```", buffer.toString("utf8"), "```"].join("\n"),
    inlined: true,
    bytes: buffer.length
  };
}

/** Formats untracked text files up to aggregate file-count and byte budgets. */
function formatUntrackedFilesSection(cwd, untrackedFiles, check, tree) {
  const entries = [];
  const encoded = encodedPaths(cwd,untrackedFiles);
  let inlinedFiles = 0;
  let totalInlinedBytes = 0;

  for (const file of untrackedFiles) {
    if (!tree && (inlinedFiles >= MAX_TOTAL_UNTRACKED_INLINE_FILES || totalInlinedBytes >= MAX_TOTAL_UNTRACKED_INLINE_BYTES)) {
      entries.push(
        `### ${file}\n(skipped: omitted after reaching untracked inline limit (${MAX_TOTAL_UNTRACKED_INLINE_FILES} files / ${MAX_TOTAL_UNTRACKED_INLINE_BYTES} bytes))`
      );
      continue;
    }

    check?.();
    if (encoded.has(file)) {
      entries.push(`### ${file}\n(skipped: non-UTF-8 working-tree encoding)`);
      continue;
    }
    const formatted = formatUntrackedFile(cwd, file, tree);
    if (!tree && formatted.inlined && totalInlinedBytes + formatted.bytes > MAX_TOTAL_UNTRACKED_INLINE_BYTES) {
      entries.push(
        `### ${file}\n(skipped: omitted because including ${formatted.bytes} bytes would exceed ${MAX_TOTAL_UNTRACKED_INLINE_BYTES} byte untracked limit)`
      );
      continue;
    }

    if (formatted.inlined) {
      inlinedFiles += 1;
      totalInlinedBytes += formatted.bytes;
    }
    entries.push(formatted.entry);
  }

  return { content: entries.join("\n\n"), complete: inlinedFiles === untrackedFiles.length };
}

// Bind every patch to its own NUL-delimited path list. With renames disabled,
// each header has one path and a double NUL separates the records from the patch.
function checkedPatch(cwd, comparison, expectedPaths, includeDiff = true, stagedEntries = new Map(), tree = undefined, env = undefined) {
  const overlay = new Map();
  let encoded;
  if (tree && !comparison.length) {
    encoded = encodedPaths(cwd,expectedPaths);
    for (const file of expectedPaths) {
      try {
        overlay.set(file,fs.lstatSync(path.join(cwd,file),{bigint:true,throwIfNoEntry:false}));
      } catch (error) {
        // Replacing a directory with a file deletes its tracked children.
        if (error.code !== "ENOTDIR") throw error;
      }
    }
  }
  const args = [
    "diff", "--raw", "--no-abbrev", "-z", ...(includeDiff ? ["--patch", "--binary"] : []), "--no-renames",
    "--no-ext-diff", "--no-textconv", "--submodule=short", ...comparison
  ];
  const output = reviewOutput(cwd,args,tree,env);
  if (!output) return { patch: "", incomplete: expectedPaths.length !== 0 };
  const boundary = includeDiff ? output.indexOf("\0\0") : output.length - 1;
  if (boundary < 0) throw new Error("Incomplete Git patch metadata.");
  const fields = output.slice(0, boundary).split("\0");
  const patch = output.slice(boundary + 2);
  const pending = new Set(expectedPaths);
  let incomplete = (includeDiff && !patch) || /^GIT binary patch$/m.test(patch) || patch.includes("\0");
  for (let i = 0; i < fields.length; i += 2) {
    const [before, after, oldId, newId] = fields[i].split(" ");
    // Both halves of a partially staged edit must refer to the same index entry.
    const file = fields[i + 1];
    if (tree && !comparison.length && pending.has(file) && /^100(644|755)$/.test(after)) {
      const prior = overlay.get(file);
      const modeBase = /^:100(644|755)$/.test(before) && before.slice(1) !== after ? oldId : undefined;
      const copy = prior && formatUntrackedFile(cwd,file,tree,{beforePatch:prior,copyOnly:true,modeBase,encoded:encoded.has(file)});
      if (copy?.skipContext) tree.skip();
      else if (!copy?.inlined) incomplete = true;
    } else if (tree && !comparison.length && pending.has(file) && after === "120000") {
      tree.skip();
    }
    if (comparison.includes("--cached")) {
      stagedEntries.set(file, after + " " + newId);
    } else if (stagedEntries.has(file) && stagedEntries.get(file) !== before.slice(1) + " " + oldId) {
      incomplete = true;
    }
    if (before === ":160000" || after === "160000" || !pending.delete(fields[i + 1])) {
      incomplete = true;
    }
  }
  return { patch, incomplete: incomplete || pending.size !== 0 };
}

// The IPC buffer size is not a review-size policy. Keep large Git output in
// the collector's private scratch directory until its metadata is verified.
function reviewOutput(cwd,args,tree,env = undefined) {
  if (!tree) return gitChecked(cwd,args,{env}).stdout;
  const name = path.join(os.tmpdir(),"output-" + randomUUID());
  const fd = fs.openSync(name,"wx",0o600);
  try {
    gitChecked(cwd,args,{env,stdio:["ignore",fd,"pipe"]});
    const bytes = fs.readFileSync(name);
    if (!isUtf8(bytes)) throw new Error("Git returned non-UTF-8 data. Refusing a lossy snapshot.");
    return bytes.toString();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(name);
  }
}

function collectSources(cwd, tree, tip = undefined, overlays = [], indexEnv = currentIndex) {
  const skip = new Set(overlays);
  const records = tip
    ? nulRecords(cwd,["ls-tree","-r","--full-tree","-z",tip])
    : indexEntries(cwd, process.env);
  const entries = [];
  for (const record of records) {
    if (!record) continue;
    const match = /^(\d+) (?:(?:blob|commit) )?([0-9a-f]+)(?: 0)?\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error("Incomplete snapshot. Unexpected Git file entry.");
    const [,mode,id,file] = match;
    if (skip.has(file)) continue;
    if (!/^100(644|755)$/.test(mode)) { tree.skip(); continue; }
    entries.push({file,id});
  }
  const paths = entries.map(entry => entry.file);
  const masked = maskedContext(cwd,paths,indexEnv);
  const visible = entries.filter(({file}) => !masked.has(file));
  for (let i=0;i<masked.size;i++) tree.skip();
  copyBlobs(visible,tree,(input,fd) => {
    gitChecked(cwd,["cat-file","--batch"],{input,stdio:["pipe",fd,"pipe"]});
  });
  if (maskedContext(cwd,visible.map(entry => entry.file),indexEnv).size) {
    throw new Error("Incomplete snapshot. Git masking rules changed during collection.");
  }
}

function currentIndex() { return process.env; }

// Read attributes from the tip. Git versions without GIT_ATTR_SOURCE fall
// back to the private index when run in an empty working directory.
function withBranchIndex(cwd,metadata,tip,collect) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),"attributes-"));
  try {
    const env = {...process.env,GIT_INDEX_FILE:path.join(directory,"index")};
    gitChecked(cwd,["-c","core.hooksPath=" + directory,"-c","core.splitIndex=false",
      "read-tree","--no-sparse-checkout",tip],{env});
    const diffEnv = {...env,GIT_DIR:metadata,GIT_WORK_TREE:directory,GIT_ATTR_SOURCE:tip};
    return collect(() => env,diffEnv);
  } finally {
    fs.rmSync(directory,{recursive:true,force:true});
  }
}

// Bound individual check-attr buffers without limiting the repository size.
const attributeBatch = 512;
function pathsUsing(cwd, paths, attribute, drivers, indexEnv = undefined) {
  if (!drivers) return paths;
  if (!paths.length || !drivers.size) return [];
  return matchingAttributes(cwd,paths,attribute,value => drivers.has(value),indexEnv);
}

function matchingAttributes(cwd, paths, attribute, matches, indexEnv = undefined) {
  const source = indexEnv ? ["--cached"] : [];
  const env = indexEnv?.();
  const masked = [];
  for (let start=0;start<paths.length;start+=attributeBatch) {
    const batch = paths.slice(start,start+attributeBatch);
    const fields = gitChecked(cwd, ["check-attr", ...source, "-z", "--stdin", attribute], {
      env, input: batch.join("\0") + "\0"
    }).stdout.split("\0");
    if (fields.length !== batch.length * 3 + 1) throw new Error("Incomplete Git attribute lookup.");
    for (const [index,file] of batch.entries()) {
      const offset = index * 3;
      if (fields[offset] !== file || fields[offset+1] !== attribute) throw new Error("Unexpected Git attribute response.");
      if (matches(fields[offset+2])) masked.push(file);
    }
  }
  return masked;
}

function encodedPaths(cwd, paths) {
  return new Set(matchingAttributes(cwd,paths,"working-tree-encoding",
    value => !["unspecified","unset","set"].includes(value) && !/^utf-?8$/i.test(value)));
}

function diffDrivers(cwd) {
  if (process.env.GIT_EXTERNAL_DIFF) return null;
  const config = runCommand("git", [
    "config", "-z", "--name-only", "--get-regexp", "^diff\\.(external|.*\\.(command|textconv))$"
  ], {cwd, shell:false, maxBuffer:DEFAULT_GIT_MAX_BUFFER_BYTES});
  if (!config.error && config.status === 1 && !config.stdout && !config.stderr) return new Set();
  if (config.error || config.status !== 0 || !config.stdout.endsWith("\0")) {
    throw new Error("Cannot inspect Git diff drivers. Review stopped.");
  }
  const drivers = new Set();
  for (const key of config.stdout.slice(0, -1).split("\0")) {
    const match = /^diff\.(.+)\.(?:command|textconv)$/.exec(key);
    if (!match) return null;
    drivers.add(match[1]);
  }
  return drivers;
}

function usesExternalDiff(cwd, paths) {
  return pathsUsing(cwd,paths,"diff",diffDrivers(cwd)).length > 0;
}

// The project copy contains unchanged files too. Never expose raw objects a
// converter can hide, even when worktree attributes differ from the index.
function maskedContext(cwd,paths,indexEnv) {
  const filters = filterDrivers(cwd,process.env,true);
  const diffs = diffDrivers(cwd);
  return new Set([
    ...pathsUsing(cwd,paths,"filter",filters),
    ...pathsUsing(cwd,paths,"filter",filters,indexEnv),
    ...pathsUsing(cwd,paths,"diff",diffs),
    ...pathsUsing(cwd,paths,"diff",diffs,indexEnv)
  ]);
}

// An investigation authorizes current files only. Even "unchanged" index
// blobs can be stale (assume-unchanged, sparse checkouts or a local deletion).
export function collectWorkspaceFiles(cwd, tree, check) {
  const state = getWorkingTreeState(cwd);
  if (state.submodules.length) throw new Error("Incomplete snapshot. Check for dirty submodules.");
  const paths = listUniqueFiles(listedPaths(cwd, ["ls-files", "--cached", "-z"]), state.untracked);
  const masked = maskedContext(cwd,paths,currentIndex);
  const encoded = encodedPaths(cwd,paths);
  if ((paths.length > 0 && masked.size === paths.length) ||
      [...state.staged,...state.unstaged,...state.untracked].some(file => masked.has(file))) {
    throw new Error("A Git filter or diff driver may hide raw file content. Use antigravity_task with a sanitized excerpt.");
  }
  for (const file of paths) {
    check();
    if (masked.has(file) || encoded.has(file) || !formatUntrackedFile(cwd,file,tree,{copyOnly:true}).inlined) tree.skip();
  }
  const finalMasked = maskedContext(cwd,paths,currentIndex);
  if (state.untracked.join("\0") !== untrackedPaths(cwd).join("\0") ||
      [...finalMasked].some(file => !masked.has(file)) ||
      [...encodedPaths(cwd,paths)].some(file => !encoded.has(file))) {
    throw new Error("Incomplete snapshot. Git exclusions changed during collection.");
  }
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);
  // Remember masking rules even if they disappear while Git reads the patch.
  const overlays = [...state.unstaged,...state.untracked];
  const hasMaskingDriver = () => {
    const filters = filterDrivers(cwd,process.env,true);
    const diffs = diffDrivers(cwd);
    return pathsUsing(cwd,overlays,"filter",filters).length > 0 ||
      pathsUsing(cwd,overlays,"filter",filters,currentIndex).length > 0 ||
      pathsUsing(cwd,changedFiles,"diff",diffs).length > 0 ||
      pathsUsing(cwd,changedFiles,"diff",diffs,currentIndex).length > 0;
  };
  const initiallyFiltered = hasMaskingDriver();
  const status = reviewOutput(cwd, ["status", "--short", "--untracked-files=all", "--ignore-submodules=dirty"], options.tree);
  const untracked = formatUntrackedFilesSection(cwd, state.untracked, options.check, options.tree);

  let parts;
  let incomplete = !untracked.complete || state.submodules.length > 0;
  if (includeDiff) {
    const stagedEntries = new Map();
    const staged = checkedPatch(cwd, ["--cached"], state.staged, includeDiff, stagedEntries, options.tree);
    const unstaged = checkedPatch(cwd, [], state.unstaged, includeDiff, stagedEntries, options.tree);
    incomplete ||= staged.incomplete || unstaged.incomplete;
    if (options.tree && changedFiles.length && !incomplete && !initiallyFiltered) collectSources(cwd,options.tree,undefined,state.unstaged);
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", staged.patch),
      formatSection("Unstaged Diff", unstaged.patch),
      formatSection("Untracked Files", untracked.content)
    ];
  } else {
    const stagedStat = gitChecked(cwd, [
      "diff",
      "--shortstat",
      "--cached",
      "--no-textconv",
      "--ignore-submodules=dirty"
    ]).stdout.trim();
    const unstagedStat = gitChecked(cwd, [
      "diff",
      "--shortstat",
      "--no-textconv",
      "--ignore-submodules=dirty"
    ]).stdout.trim();
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection("Changed Files", changedFiles.join("\n")),
      formatSection("Untracked Files", untracked.content)
    ];
  }

  if (state.submodules.length) {
    parts.push(formatSection("Dirty Submodules", state.submodules.map((name) => JSON.stringify(name)).join("\n")));
  }
  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    filtered: initiallyFiltered || hasMaskingDriver(),
    // Recheck exclusions after reading the material. A build may also have added files.
    incomplete: incomplete || state.untracked.join("\0") !== untrackedPaths(cwd).join("\0"),
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = options.changedFiles;
  const hasMaskingDriver = () => usesExternalDiff(cwd,changedFiles) ||
    pathsUsing(cwd,changedFiles,"diff",diffDrivers(cwd),options.indexEnv).length > 0;
  const initiallyFiltered = hasMaskingDriver();
  const logOutput = reviewOutput(cwd, ["log", "--no-show-signature", "--oneline", "--decorate", comparison.commitRange], options.tree).trim();
  const {diffEnv,tree} = options;
  const diffStat = reviewOutput(diffEnv.GIT_WORK_TREE, ["diff", "--stat", "--no-textconv", comparison.commitRange], tree,diffEnv).trim();
  const {patch, incomplete} = checkedPatch(diffEnv.GIT_WORK_TREE, [comparison.commitRange], changedFiles, includeDiff, new Map(), tree,diffEnv);
  if (options.tree && changedFiles.length && !incomplete && !initiallyFiltered) collectSources(cwd,options.tree,comparison.tip,[],options.indexEnv);
  return {
    mode: "branch",
    filtered: initiallyFiltered || hasMaskingDriver(),
    incomplete,
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Branch Diff", patch)
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Changed Files", changedFiles.join("\n"))
        ].join("\n"),
    changedFiles,
    comparison
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  if (options.includeDiff !== false) {
    return "Use the repository context below as primary evidence.";
  }

  return "The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.";
}

export function collectReviewContext(cwd, target, options = {}) {
  const {root:repoRoot,metadata} = discoverRepository(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;
  let submoduleGuidance = "";

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    if (state.submodules.length) {
      submoduleGuidance = " Inspect changes inside the listed dirty submodules with read-only Git commands. The parent diff only shows gitlinks.";
    }
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"],
        ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"]
      ],
      maxInlineDiffBytes
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, { includeDiff, check:options.check, tree:options.tree });
    if (!includeDiff || /^[+-]Subproject commit [a-f0-9]+/m.test(details.content)) {
      submoduleGuidance += " For each changed gitlink, inspect the diff between the old and new submodule commits using read-only Git commands. If the commits are unavailable locally, report that limitation.";
    }
  } else {
    const comparison = buildBranchComparison(repoRoot, target.qualifiedBase ?? target.baseRef);
    details = withBranchIndex(repoRoot,metadata,comparison.tip,(indexEnv,diffEnv) => {
      const changedFiles = listedPaths(diffEnv.GIT_WORK_TREE,
        ["diff", "--name-only", "--no-renames", "--no-textconv", "-z", comparison.commitRange],diffEnv);
      diffBytes = measureGitOutputBytes(
        diffEnv.GIT_WORK_TREE,
        ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=short", comparison.commitRange],
        maxInlineDiffBytes,diffEnv
      );
      includeDiff = options.includeDiff ?? (changedFiles.length <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
      return collectBranchContext(repoRoot,target.baseRef,{includeDiff,comparison,changedFiles,tree:options.tree,indexEnv,diffEnv});
    });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    selfCollect: details.changedFiles.length > maxInlineFiles || Buffer.byteLength(details.content) > maxInlineDiffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }) + submoduleGuidance,
    ...details
  };
}
