import { directoryIdentity, verifyBoundary, verifyDirectory } from "./fs.mjs";
import { getWorkingTreeState, collectReviewContext, discoverRepository, indexRevision, resolveReviewTarget } from "./git.mjs";

// Match filter discovery to the repository used by diff and prevent implicit fetches.
delete process.env.GIT_CONFIG;
process.env.GIT_NO_LAZY_FETCH = "1";

process.env.GIT_OPTIONAL_LOCKS = "0";

function snapshot(name, root, args) {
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
  const context = collectReviewContext(repo, target, { includeDiff: true, check });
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
  if (!context.fileCount) throw new Error("No changes to review.");
  if (context.filtered) {
    throw new Error("A Git filter or diff driver may hide raw file content. Use antigravity_task with a sanitized excerpt.");
  }
  if (context.incomplete) {
    throw new Error("Incomplete snapshot. Use antigravity_task with selected text.");
  }
  const focus = name === "antigravity_adversarial_review" ? "Challenge the design and assumptions. Seek realistic counterexamples, races, rollback failures and stale state. Separate actionable risks from trade-offs." : "";
  const input = [focus, args.focus, context.summary, context.content].filter(Boolean).join("\n\n");
  return {input, repository, gitDir, summary: context.summary, fileCount: context.fileCount, scope: target.mode, base: target.qualifiedBase ?? target.baseRef};
}

// Send only bounded review material over IPC. Keep the synchronous Git work off MCP.
process.once("message", message => {
  const { name, root, args, limit } = /** @type {{name:string, root:{root:string,key:string}, args:object, limit:number}} */ (message);
  try {
    const result = snapshot(name, root, args);
    if (Buffer.byteLength(result.input) > limit) throw new Error("Snapshot too large. Use smaller excerpts with antigravity_task.");
    process.send(result);
  } catch (error) {
    process.send({ error: error.message });
  }
});
