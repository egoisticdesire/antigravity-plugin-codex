// Modified from openai/codex-plugin-cc for codex-plugin-claude.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  collectReviewContext,
  detectDefaultBranch,
  ensureGitRepository,
  getWorkingTreeState,
  resolveReviewTarget
} from "../plugins/antigravity/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run, runGitSetup, writeExecutable } from "./helpers.mjs";
import { reviewTree } from "../plugins/antigravity/scripts/lib/review-tree.mjs";

test("private review material can be removed after a completed review", async () => {
  const dir = makeTempDir();
  const tree = reviewTree(dir,false);
  tree.add("lib/file.txt",Buffer.from("test"));
  tree.finish("diff");
  assert.equal(fs.readFileSync(path.join(dir,"repo","lib","file.txt"),"utf8"),"test");
  await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:3});
  assert.equal(fs.existsSync(dir),false);
});

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Set base to a Git ref or scope to working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".agents", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.agents\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", (t) => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  try {
    fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip(`symlink creation blocked (${error.code})`);
      return;
    }
    throw error;
  }

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link/);
  assert.match(context.content, /skipped: broken symlink or unreadable file/i);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

test("collectReviewContext does not follow untracked symlinks outside the repository", (t) => {
  const outerDir = makeTempDir();
  const secretPath = path.join(outerDir, "secret.txt");
  fs.writeFileSync(secretPath, "TOP_SECRET_EXTERNAL_TOKEN\n", "utf8");

  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  try {
    fs.symlinkSync(secretPath, path.join(cwd, "leaked-link.txt"));
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip(`symlink creation blocked (${error.code})`);
      return;
    }
    throw error;
  }

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.doesNotMatch(context.content, /TOP_SECRET_EXTERNAL_TOKEN/);
  assert.match(context.content, /### leaked-link\.txt\n\(skipped: symlink not followed\)/);
});

test("collectReviewContext handles non-ASCII untracked filenames via NUL-delimited git output", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "café.js"), "export const coffee = 'LATTE_MARKER';\n", "utf8");

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.equal(context.changedFiles.includes("café.js"), true);
  assert.match(context.content, /LATTE_MARKER/);
});

test("collectReviewContext rejects flag-like base refs and disables core.fsmonitor", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  assert.equal(run("git", ["config", "core.fsmonitor", "touch fsmonitor-ran && false"], { cwd }).status, 0);

  const workingTree = resolveReviewTarget(cwd, { scope: "working-tree" });
  collectReviewContext(cwd, workingTree);
  assert.equal(fs.existsSync(path.join(cwd, "fsmonitor-ran")), false);

  assert.throws(
    () => collectReviewContext(cwd, { mode: "branch", label: "branch diff", baseRef: "--all", explicit: true }),
    /Invalid Git base reference/
  );
});

test("ensureGitRepository rejects missing directories and collectReviewContext enforces untracked inline caps", () => {
  const missingCwd = path.join(makeTempDir(), "missing-repo");
  assert.throws(() => ensureGitRepository(missingCwd), /Workspace directory does not exist/);

  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "base.js"), "console.log('base');\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  for (let i = 1; i <= 23; i += 1) {
    const label = String(i).padStart(2, "0");
    fs.writeFileSync(path.join(cwd, `untracked-${label}.txt`), `line-${label}\n`, "utf8");
  }

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /line-20/);
  assert.doesNotMatch(context.content, /line-21/);
  assert.match(context.content, /skipped: omitted after reaching untracked inline limit/);
});

test("detectDefaultBranch retains origin/<branch> without local branch and resolveReviewTarget checks repoRoot and base refs", () => {
  const bareOrigin = makeTempDir();
  runGitSetup(["init", "--bare", "-b", "main"], bareOrigin);

  const seed = makeTempDir();
  initGitRepo(seed);
  fs.writeFileSync(path.join(seed, "app.js"), "console.log('init');\n");
  runGitSetup(["add", "app.js"], seed);
  runGitSetup(["commit", "-m", "init"], seed);
  runGitSetup(["push", bareOrigin, "main"], seed);

  const work = makeTempDir();
  initGitRepo(work);
  runGitSetup(["remote", "add", "origin", bareOrigin], work);
  runGitSetup(["fetch", "origin"], work);
  runGitSetup(["checkout", "-B", "feature/work", "origin/main"], work);
  runGitSetup(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], work);

  assert.equal(detectDefaultBranch(work), "origin/main");

  const siblingDir = path.join(work, "nested");
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(work, "sibling-untracked.js"), "export const x = 1;\n");
  const fromSubdir = resolveReviewTarget(siblingDir, {});
  assert.equal(fromSubdir.mode, "working-tree");

  assert.throws(() => resolveReviewTarget(work, { base: "   " }), /Invalid Git base reference/);
  assert.throws(() => resolveReviewTarget(work, { base: "--all" }), /Invalid Git base reference/);
});

test("resolveReviewTarget ignores working tree for explicit base and collectReviewContext disables git filter drivers", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "note.txt"), "hello\n", "utf8");
  fs.writeFileSync(path.join(cwd, ".gitattributes"), "*.txt filter=evil\n", "utf8");
  run("git", ["add", "note.txt", ".gitattributes"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const nodeCmd = `"${process.execPath.replace(/\\/g, "/")}"`;
  const markerScript = `${nodeCmd} -e "require('fs').writeFileSync('filter-pwned','1')"`;
  assert.equal(run("git", ["config", "filter.evil.clean", markerScript], { cwd }).status, 0);
  fs.writeFileSync(path.join(cwd, "note.txt"), "modified\n", "utf8");

  const baseTarget = resolveReviewTarget(cwd, { base: "HEAD" });
  assert.equal(baseTarget.mode, "branch");
  assert.equal(baseTarget.baseRef, "HEAD");
  assert.equal(fs.existsSync(path.join(cwd, "filter-pwned")), false);

  const workingTreeTarget = resolveReviewTarget(cwd, { scope: "working-tree" });
  assert.equal(workingTreeTarget.mode, "working-tree");
  const context = collectReviewContext(cwd, workingTreeTarget);
  assert.match(context.content, /modified/);
  assert.equal(fs.existsSync(path.join(cwd, "filter-pwned")), false);
});

test("git hardening preserves global filters, blocks '=' driver names, and disables log signature verification", () => {
  const nodeCmd = `"${process.execPath.replace(/\\/g, "/")}"`;
  const globalDir = makeTempDir();
  const globalConfigPath = path.join(globalDir, "gitconfig");
  const upperClean = `${nodeCmd} -e "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(s.toUpperCase()))"`;
  const lowerSmudge = `${nodeCmd} -e "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(s.toLowerCase()))"`;
  fs.writeFileSync(globalConfigPath, "", "utf8");
  assert.equal(
    run("git", ["config", "--file", globalConfigPath, "filter.globalcase.clean", upperClean], { cwd: globalDir }).status,
    0
  );
  assert.equal(
    run("git", ["config", "--file", globalConfigPath, "filter.globalcase.smudge", lowerSmudge], { cwd: globalDir }).status,
    0
  );
  assert.equal(
    run("git", ["config", "--file", globalConfigPath, "filter.globalcase.required", "true"], { cwd: globalDir }).status,
    0
  );

  const globalRepo = makeTempDir();
  const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
  try {
    initGitRepo(globalRepo);
    fs.writeFileSync(path.join(globalRepo, ".gitattributes"), "*.dat filter=globalcase\n", "utf8");
    fs.writeFileSync(path.join(globalRepo, "f.dat"), "hello\n", "utf8");
    assert.equal(run("git", ["add", ".gitattributes", "f.dat"], { cwd: globalRepo }).status, 0);
    assert.equal(run("git", ["commit", "-m", "init"], { cwd: globalRepo }).status, 0);
    assert.equal(run("git", ["show", "HEAD:f.dat"], { cwd: globalRepo }).stdout, "HELLO\n");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(globalRepo, "f.dat"), future, future);

    const state = getWorkingTreeState(globalRepo);
    assert.deepEqual(state.unstaged, []);
    assert.equal(state.isDirty, false);
  } finally {
    if (previousGlobalConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    }
  }

  const eqRepo = makeTempDir();
  initGitRepo(eqRepo);
  fs.writeFileSync(path.join(eqRepo, ".gitattributes"), "*.txt filter=x=y\n", "utf8");
  fs.writeFileSync(path.join(eqRepo, "note.txt"), "base\n", "utf8");
  run("git", ["add", ".gitattributes", "note.txt"], { cwd: eqRepo });
  run("git", ["commit", "-m", "init"], { cwd: eqRepo });
  const eqMarker = `${nodeCmd} -e "require('fs').writeFileSync('eq-pwned','1')"`;
  assert.equal(run("git", ["config", "filter.x=y.clean", eqMarker], { cwd: eqRepo }).status, 0);
  fs.writeFileSync(path.join(eqRepo, "note.txt"), "changed\n", "utf8");

  const eqContext = collectReviewContext(eqRepo, resolveReviewTarget(eqRepo, { scope: "working-tree" }));
  assert.match(eqContext.content, /changed/);
  assert.equal(fs.existsSync(path.join(eqRepo, "eq-pwned")), false);

  const gpgRepo = makeTempDir();
  initGitRepo(gpgRepo);
  fs.writeFileSync(path.join(gpgRepo, "a.js"), "console.log(1);\n", "utf8");
  run("git", ["add", "a.js"], { cwd: gpgRepo });
  run("git", ["commit", "-m", "base"], { cwd: gpgRepo });
  const baseSha = run("git", ["rev-parse", "HEAD"], { cwd: gpgRepo }).stdout.trim();
  fs.writeFileSync(path.join(gpgRepo, "b.js"), "console.log(2);\n", "utf8");
  run("git", ["add", "b.js"], { cwd: gpgRepo });
  run("git", ["commit", "-m", "signed"], { cwd: gpgRepo });
  const rawCommit = run("git", ["cat-file", "commit", "HEAD"], { cwd: gpgRepo }).stdout;
  const blankIndex = rawCommit.indexOf("\n\n");
  assert.notEqual(blankIndex, -1);
  const signedCommit =
    `${rawCommit.slice(0, blankIndex)}\n` +
    "gpgsig -----BEGIN PGP SIGNATURE-----\n iQIzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n -----END PGP SIGNATURE-----" +
    `${rawCommit.slice(blankIndex)}`;
  const signedSha = run("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
    cwd: gpgRepo,
    input: signedCommit
  }).stdout.trim();
  run("git", ["update-ref", "HEAD", signedSha], { cwd: gpgRepo });

  const markerDir = makeTempDir();
  const markerFile = path.join(markerDir, "gpg-pwned");
  const gpgScriptPath = path.join(markerDir, process.platform === "win32" ? "gpg-marker.cmd" : "gpg-marker.sh");
  if (process.platform === "win32") {
    writeExecutable(gpgScriptPath, `@echo off\r\necho 1 > "${markerFile}"\r\n`);
  } else {
    writeExecutable(gpgScriptPath, `#!/bin/sh\necho 1 > "${markerFile}"\n`);
  }
  assert.equal(run("git", ["config", "gpg.program", gpgScriptPath.replace(/\\/g, "/")], { cwd: gpgRepo }).status, 0);
  assert.equal(run("git", ["config", "log.showSignature", "true"], { cwd: gpgRepo }).status, 0);

  const branchContext = collectReviewContext(gpgRepo, resolveReviewTarget(gpgRepo, { base: baseSha }));
  assert.match(branchContext.content, /signed/);
  assert.equal(fs.existsSync(markerFile), false);
});

test("dirty submodules select working-tree review and identify paths for inspection", () => {
  const repo = makeTempDir();
  const source = makeTempDir();
  initGitRepo(repo);
  initGitRepo(source);
  fs.writeFileSync(path.join(source, "tracked.txt"), "original");
  runGitSetup(["add", "tracked.txt"], source);
  runGitSetup(["commit", "-m", "base"], source);
  const name = "nested module";
  runGitSetup(["submodule", "add", source, name], repo);
  runGitSetup(["commit", "-m", "add submodule"], repo);
  assert.equal(resolveReviewTarget(repo).mode, "branch");
  fs.writeFileSync(path.join(repo, name, "tracked.txt"), "modified");
  assert.equal(resolveReviewTarget(repo).mode, "working-tree");
  const context = collectReviewContext(repo, { mode: "working-tree" });
  assert.deepEqual(context.changedFiles, [name]);
  assert.match(context.content, /nested module/);
  assert.match(context.collectionGuidance, /submodule/i);

  const child = path.join(repo, name);
  runGitSetup(["-c", "user.name=Test", "-c", "user.email=tests@example.com", "commit", "-am", "advance"], child);
  const target = { mode: "working-tree" };
  const unstaged = collectReviewContext(repo, target);
  assert.match(unstaged.content, /Subproject commit/);
  assert.match(unstaged.collectionGuidance, /between the old and new submodule commits/);
  runGitSetup(["add", name], repo);
  const staged = collectReviewContext(repo, target);
  assert.match(staged.content, /Subproject commit/);
  assert.match(staged.collectionGuidance, /between the old and new submodule commits/);
  const summary = collectReviewContext(repo, target, { includeDiff: false });
  assert.match(summary.collectionGuidance, /between the old and new submodule commits/);
});

test("a tracked embedded repository without .gitmodules contributes local changes", () => {
  const repo = makeTempDir();
  const nested = path.join(repo, "embedded");
  initGitRepo(repo);
  fs.mkdirSync(nested);
  initGitRepo(nested);
  fs.writeFileSync(path.join(nested, "tracked.txt"), "original");
  runGitSetup(["add", "tracked.txt"], nested);
  runGitSetup(["commit", "-m", "base"], nested);
  runGitSetup(["add", "embedded"], repo);
  runGitSetup(["commit", "-m", "track gitlink"], repo);
  fs.writeFileSync(path.join(nested, "tracked.txt"), "modified");
  assert.equal(resolveReviewTarget(repo).mode, "working-tree");
  assert.deepEqual(collectReviewContext(repo, { mode: "working-tree" }).changedFiles, ["embedded"]);
});

test("clean workspace reviews skip context blobs for both targets", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd,"unchanged"),"text");
  runGitSetup(["add","."],cwd);
  runGitSetup(["commit","-m","base"],cwd);
  const tree = {add() { assert.fail("Copied a file with no changes to review."); }};
  for (const target of [{mode:"working-tree"},{mode:"branch",baseRef:"HEAD"}]) {
    assert.equal(collectReviewContext(cwd,target,{includeDiff:true,tree}).fileCount,0);
  }
});

test("workspace binary detection stops before a full overlay allocation", t => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const binary = Buffer.alloc(1024 * 1024);
  fs.writeFileSync(path.join(cwd,"data"),binary);
  const allocate = Buffer.allocUnsafe;
  let allocated = false;
  t.mock.method(Buffer,"allocUnsafe",size => {
    if (size === binary.length + 1) allocated = true;
    return allocate(size);
  });
  const result = collectReviewContext(cwd,{mode:"working-tree"},{includeDiff:true,tree:reviewTree(makeTempDir(),true)});
  assert.ok(result.incomplete);
  assert.equal(allocated,false);
});

test("automatic review handles an index listing larger than the Git output buffer", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const blob = run("git", ["hash-object", "-w", "--stdin"], { cwd, input: "" });
  assert.equal(blob.status, 0, blob.stderr);
  // 170,000 SHA-1 stage records with 50-byte names exceed 16 MiB without creating files.
  const paths = Array.from({ length: 170000 }, (_, i) => String(i).padStart(50, "0"));
  const prefix = `100644 ${blob.stdout.trim()}\t`;
  const indexed = run("git", ["update-index", "--index-info"], {
    cwd, input: paths.map((name) => prefix + name + "\n").join("")
  });
  assert.equal(indexed.status, 0, indexed.stderr);
  const skipped = run("git", ["update-index", "--skip-worktree", "--stdin"], {
    cwd, input: paths.join("\n") + "\n"
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  runGitSetup(["commit", "-q", "-m", "base"], cwd);
  fs.writeFileSync(path.join(cwd, "new.txt"), "added");
  const target = resolveReviewTarget(cwd);
  assert.equal(target.mode, "working-tree");
  assert.deepEqual(collectReviewContext(cwd, target).changedFiles, ["new.txt"]);
  runGitSetup(["add","new.txt"],cwd);
  runGitSetup(["commit","-q","-m","new file"],cwd);
  let count = 0;
  const tree = {add() { count++; },skip() { assert.fail("Unexpected skipped file."); }};
  const branch = collectReviewContext(cwd,{mode:"branch",baseRef:"HEAD~1"},{includeDiff:true,tree});
  assert.deepEqual(branch.changedFiles,["new.txt"]);
  assert.equal(count,paths.length+1);
});

test("Git root keeps trailing spaces adjacent to a sibling", {skip:process.platform==="win32"}, () => {
  const parent = makeTempDir();
  for (const name of ["app", "app "]) {
    const root = path.join(parent, name);
    fs.mkdirSync(root);
    initGitRepo(root);
    fs.writeFileSync(path.join(root, "value"), name === "app" ? "sibling" : "expected");
  }
  const cwd = path.join(parent, "app ");
  assert.equal(fs.realpathSync(ensureGitRepository(cwd)), fs.realpathSync(cwd));
  assert.match(collectReviewContext(cwd, {mode:"working-tree"}).content, /expected/);
});

test("rejects lossy Git text", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "file"), Buffer.from([0xe9, 10]));
  runGitSetup(["add", "file"], cwd);
  assert.throws(() => collectReviewContext(cwd, {mode:"working-tree"}), /UTF-8/);
});

test("Git settings cannot hide gitlink renames from a mixed branch review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  runGitSetup(["commit", "--allow-empty", "-m", "root"], cwd);
  const oid = run("git", ["rev-parse", "HEAD"], {cwd}).stdout.trim();
  const addLink = name => runGitSetup(["update-index", "--add", "--cacheinfo", "160000", oid, name], cwd);
  addLink("old");
  runGitSetup(["commit", "-m", "base"], cwd);
  runGitSetup(["update-index", "--force-remove", "old"], cwd);
  addLink("new");
  fs.writeFileSync(path.join(cwd, "file"), "ordinary");
  runGitSetup(["add", "file"], cwd);
  runGitSetup(["commit", "-m", "rename"], cwd);
  for (const ignore of ["all", "none"]) {
    runGitSetup(["config", "diff.ignoreSubmodules", ignore], cwd);
    runGitSetup(["config", "color.ui", "always"], cwd);
    const target = {mode:"branch",baseRef:"HEAD~1"};
    assert.equal(collectReviewContext(cwd, target).incomplete, true);
    assert.equal(collectReviewContext(cwd, target, {includeDiff:true}).incomplete, true);
  }
});

test("an untracked parent swapped during open cannot supply external text", {skip:process.platform==="win32"}, t => {
  const cwd = fs.realpathSync(makeTempDir());
  initGitRepo(cwd);
  const dir = path.join(cwd, "folder");
  const outside = makeTempDir();
  fs.mkdirSync(dir);
  const target = path.join(dir, "config");
  fs.writeFileSync(target, "expected");
  fs.writeFileSync(path.join(outside, "config"), "external fixture");
  const open = fs.openSync;
  let swapped = false;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (!swapped && file === target) {
      swapped = true;
      fs.renameSync(dir, dir + "-saved");
      fs.symlinkSync(outside, dir);
    }
    return open(file, ...args);
  });
  const review = collectReviewContext(cwd, {mode:"working-tree"});
  assert.ok(swapped);
  assert.doesNotMatch(review.content, /external fixture/);
  assert.equal(review.incomplete, true);
});

test("a tag named main cannot shadow the default branch", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  runGitSetup(["commit", "--allow-empty", "-m", "base"], cwd);
  runGitSetup(["tag", "main"], cwd);
  fs.writeFileSync(path.join(cwd, "base"), "unrelated");
  runGitSetup(["add","."],cwd);
  runGitSetup(["commit","-m","shared"],cwd);
  runGitSetup(["checkout","-b","feature"],cwd);
  fs.writeFileSync(path.join(cwd, "change"), "feature");
  runGitSetup(["add","."],cwd);
  runGitSetup(["commit","-m","feature"],cwd);
  assert.deepEqual(collectReviewContext(cwd, resolveReviewTarget(cwd)).changedFiles, ["change"]);
  runGitSetup(["config","core.warnAmbiguousRefs","false"],cwd);
  const review = base => collectReviewContext(cwd, resolveReviewTarget(cwd, {base}));
  assert.throws(() => review("main"), /ambiguous/);
  assert.deepEqual(review("refs/heads/main").changedFiles, ["change"]);
  assert.deepEqual(review("HEAD~1").changedFiles, ["change"]);
});

test("nested core.worktree cannot redirect review to an enclosing repository", () => {
  const outer = makeTempDir();
  const inner = path.join(outer, "inner");
  fs.mkdirSync(inner);
  initGitRepo(outer);
  initGitRepo(inner);
  runGitSetup(["config", "core.worktree", "../.."], inner);
  assert.throws(() => ensureGitRepository(inner), /different Git directory/);
});
