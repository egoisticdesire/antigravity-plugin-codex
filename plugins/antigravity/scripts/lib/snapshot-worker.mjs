import { directoryIdentity, verifyBoundary, verifyDirectory } from "./fs.mjs";
import { collectReviewContext, discoverRepository, indexRevision, resolveReviewTarget } from "./git.mjs";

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
  const target = resolveReviewTarget(repo, { scope: args.scope ?? (args.base ? "branch" : "working-tree"), base: args.base });
  check();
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
  const focus = name === "antigravity_adversarial_review" ? "Stress failure paths, races, rollback and stale state." : "";
  const input = [focus, args.focus, context.summary, context.content].filter(Boolean).join("\n\n");
  return {input, repository, gitDir};
}

// Send only bounded review material over IPC. Keep the synchronous Git work off MCP.
process.once("message", message => {
  const { name, root, args, limit } = /** @type {{name:string, root:{root:string,key:string}, args:object, limit:number}} */ (message);
  try {
    const {input, repository, gitDir} = snapshot(name, root, args);
    if (Buffer.byteLength(input) > limit) throw new Error("Snapshot too large. Use smaller excerpts with antigravity_task.");
    process.send({ input, repository, gitDir });
  } catch (error) {
    process.send({ error: error.message });
  }
});
