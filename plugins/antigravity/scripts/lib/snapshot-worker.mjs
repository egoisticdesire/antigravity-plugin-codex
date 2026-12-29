import { directoryIdentity, verifyBoundary, verifyDirectory } from "./fs.mjs";
import { reviewTree } from "./review-tree.mjs";
import { getWorkingTreeState, collectReviewContext, collectWorkspaceFiles, discoverRepository, indexRevision, resolveReviewTarget, prepareGitEnvironment } from "./git.mjs";

// Match filter discovery to the repository used by diff and prevent implicit fetches.
delete process.env.GIT_CONFIG;
process.env.GIT_NO_LAZY_FETCH = "1";

prepareGitEnvironment();

function snapshot(name, root, args, directory, limit) {
  if (args.base !== undefined && args.scope === "working-tree") throw new Error("A working tree review cannot use base.");
  verifyDirectory(root);
  const {root:repo, metadata} = discoverRepository(root.root);
  const gitDir = directoryIdentity(metadata);
  const repository = directoryIdentity(repo);
  verifyBoundary(root.root, root.boundary, repository);
  verifyDirectory(root);
  // The worker handles exactly one request. Pin both paths so Git cannot
  // rediscover an enclosing checkout when a linked worktree disappears.
  process.env.GIT_DIR = gitDir.root;
  process.env.GIT_WORK_TREE = repository.root;
  const check = () => {
    verifyDirectory(root);
    verifyDirectory(repository);
    verifyDirectory(gitDir);
    verifyBoundary(root.root, root.boundary, repository);
  };
  if (name === "gate_dirty") {
    const dirty = getWorkingTreeState(repo).isDirty;
    check();
    return { input: dirty ? "dirty" : "clean", repository, gitDir };
  }
  const target = resolveReviewTarget(repo, { scope: args.scope ?? (args.base ? "branch" : "working-tree"), base: args.base });
  check();
  if (target.qualifiedBase) target.baseRef = target.qualifiedBase;
  const index = target.mode === "working-tree" ? indexRevision(repo) : null;
  const tree = directory ? reviewTree(directory, args.preview) : undefined;
  const workspace = name === "antigravity_task";
  if (workspace) collectWorkspaceFiles(repo,tree,check);
  const context = workspace ? null : collectReviewContext(repo, target, { includeDiff: true, check, tree });
  check();
  if (target.mode === "working-tree" && index !== indexRevision(repo)) {
    throw new Error("Incomplete snapshot. The Git index changed during collection.");
  }
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;
  const final = discoverRepository(root.root);
  if (directoryIdentity(final.metadata).key !== gitDir.key || directoryIdentity(final.root).key !== repository.key) {
    throw new Error("Git directory changed during collection.");
  }
  if (workspace) return {input:"workspace",repository,gitDir,inputMode:"workspace",...tree.finish()};
  if (!context.fileCount) throw new Error("No changes to review.");
  if (context.filtered) {
    throw new Error("A Git filter or diff driver may hide raw file content. Use antigravity_task with a sanitized excerpt.");
  }
  if (context.incomplete) {
    throw new Error("Incomplete snapshot. Check for binary changes, unreadable files, links, submodules or concurrent edits. Nothing sent.");
  }
  const focus = name === "antigravity_adversarial_review" ? "Challenge the design and assumptions. Seek realistic counterexamples, races, rollback failures and stale state. Separate actionable risks from trade-offs." : "";
  const heading = [focus, args.focus, context.summary].filter(Boolean).join("\n\n");
  const material = heading + "\n\n" + context.content;
  const details = {repository, gitDir, summary:context.summary, fileCount:context.fileCount,
    scope:target.mode, base:target.qualifiedBase ?? target.baseRef};
  if (!tree) return {input:material,...details};
  const packed = tree.finish(material);
  const materialBytes = Buffer.byteLength(material);
  const selfCollect = context.selfCollect || materialBytes > limit;
  const compact = selfCollect && (!args.preview || materialBytes > limit);
  const input = compact ? heading : material;
  return {input,...details,...packed,materialBytes,
    inputMode:selfCollect ? "self-collect" : "inline-diff"};
}

// Send only bounded review material over IPC. Keep the synchronous Git work off MCP.
process.once("message", message => {
  const { name, root, args, limit, directory } = /** @type {{name:string, root:{root:string,key:string}, args:object, limit:number, directory?:string}} */ (message);
  try {
    const result = snapshot(name, root, args, directory, limit);
    const size = Buffer.byteLength(result.input);
    if (size > limit) throw new Error(`Local inline input is ${size} bytes. The limit is ${limit} bytes. Nothing sent. Use a shorter focus or a workspace review.`);
    process.send(result);
  } catch (error) {
    process.send({ error: error.message });
  }
});
