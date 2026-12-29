#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for antigravity-plugin-codex.
import fs from "node:fs";
import path from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { isProbablyText } from "./lib/fs.mjs";
import { prepareGitEnvironment } from "./lib/git.mjs";
import { ArgumentError, looksLikeExport, normalizeArgv, pollCommand, wantsJson } from "./lib/companion.mjs";
import { definitions, maxPromptBytes, maxWaitMs, progressIntervalMs, validateToolArguments } from "./lib/requests.mjs";
import { dispatch, pinRequestScope } from "./lib/session.mjs";

const usage = `Usage: node scripts/antigravity-companion.mjs COMMAND [--cwd DIR] [--json] [options]
  setup [--enable-review-gate|--disable-review-gate|--gate-status]
  review | adversarial-review [--base REF] [--scope auto|working-tree|branch]
    [--preview|--snapshot-digest HEX] [--snapshot-only] [focus ...]
  task | rescue [--fresh|--resume|--resume-last|--thread-id ID] [--non-resumable]
    [--read-only|--write] [--read-workspace] [--prompt-file FILE] [prompt ...]
  transfer [--source FILE] [approved handoff ...]
  task-resume-candidate
  status [JOB_ID] [--all] [--wait] [--timeout-ms MS] [--poll-interval-ms MS]
  result [JOB_ID [--wait] [--timeout-ms MS]]
  cancel [JOB_ID]
Use --session-id ID for jobs and follow-ups. Setup and launches accept --model ID and --effort LEVEL.
Launches wait by default. Use --background to detach on macOS or Linux.
Use -C for --cwd, -m for --model and -- before literal text.
Review can read repository text. Use --snapshot-only for a diff alone or --preview to check scope.
Task and transfer can read UTF-8 text from stdin. Transfer expects a prepared summary.
--write requests a proposed patch only. --non-resumable disables plugin continuation only.`;

const launch = ["background", "wait", "model", "effort"];
const review = [...launch, "base", "scope", "preview", "snapshot-digest", "snapshot-only"];
const commands = new Map([
  ["setup", ["model", "effort", "enable-review-gate", "disable-review-gate", "gate-status", "thread-mode"]],
  ["review", review], ["adversarial-review", review],
  ["task", [...launch, "fresh", "resume", "resume-last", "thread-id", "read-only", "write",
    "prompt-file", "non-resumable", "thread-mode", "read-workspace"]],
  ["transfer", [...launch, "source"]],
  ["task-resume-candidate", []],
  ["status", ["all", "wait", "timeout-ms", "poll-interval-ms"]],
  ["result", ["wait", "timeout-ms"]],
  ["cancel", []]
]);
const stringOptions = new Set(["model", "effort", "scope", "base", "snapshot-digest", "source",
  "thread-id", "thread-mode", "prompt-file", "timeout-ms", "poll-interval-ms", "cwd", "session-id"]);
const short = { cwd:"C", model:"m" };

function parse(command, argv) {
  const names = commands.get(command);
  if (!names) throw new Error(usage);
  /** @type {Record<string, {type:"string"|"boolean", short?:string}>} */
  const options = Object.create(null);
  for (const name of [...names, "cwd", "json", ...(command === "setup" ? [] : ["session-id"])]) {
    options[name] = { type:stringOptions.has(name) ? "string" : "boolean", ...(short[name] ? {short:short[name]} : {}) };
  }
  const {values, positionals, tokens} = parseArgs({args:argv, options, allowPositionals:true, tokens:true});
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error("Duplicate option --" + token.name);
    if (token.value !== undefined && !token.value.trim()) throw new Error("Empty value for --" + token.name);
    seen.add(token.name);
  }
  if (values.wait && values.background) throw new Error("Choose --wait or --background.");
  if (values.write && values["read-only"]) throw new Error("Choose --write or --read-only.");
  if (values.preview && values["snapshot-digest"]) throw new Error("Omit --preview to submit a checked snapshot.");
  if (values.background && process.platform === "win32") throw new Error("Detached CLI jobs require a shared Unix worker.");
  if (values["thread-mode"]) throw new Error("Unsupported --thread-mode. The CLI cannot enforce Codex thread modes.");
  return {values, positionals};
}

function decode(bytes) {
  if (bytes.length > maxPromptBytes || !isProbablyText(bytes) || !bytes.toString().trim()) {
    throw new Error("Expected nonempty UTF-8 text up to 512 KiB.");
  }
  return bytes.toString();
}

// Preserve symlink/.. semantics. Lexical normalization could select different
// material from the directory the caller named.
function absolute(directory, file) {
  if (process.platform === "win32") return path.resolve(directory, file);
  return path.isAbsolute(file) ? file : directory + path.sep + file;
}

function readFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > maxPromptBytes) throw new Error("Expected a regular file up to 512 KiB.");
  const {O_RDONLY, O_NOFOLLOW, O_NONBLOCK} = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile() || stat.dev !== current.dev || stat.ino !== current.ino) throw new Error("Input file changed.");
    const bytes = Buffer.alloc(maxPromptBytes + 1);
    let total = 0;
    while (total < bytes.length) {
      const read = fs.readSync(fd, bytes, total, bytes.length - total, null);
      if (!read) break;
      total += read;
    }
    if (total !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error("Input file changed.");
    return decode(bytes.subarray(0, total));
  } finally {
    fs.closeSync(fd);
  }
}

async function promptText(cwd, file, words) {
  if (file) return readFile(absolute(cwd, file));
  if (words.length) return words.join(" ");
  if (process.stdin.isTTY) return;
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > maxPromptBytes) throw new Error("Input exceeds 512 KiB.");
    chunks.push(chunk);
  }
  if (total) return decode(Buffer.concat(chunks));
}

function milliseconds(value) {
  if (value === undefined) return;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Expected integer milliseconds.");
  return Number(value);
}

async function request(command, values, words) {
  const cwd = values.cwd ? absolute(process.cwd(), values.cwd) : process.cwd();
  const scope = {cwd, sessionId:values["session-id"] ?? (process.env.CODEX_THREAD_ID || "cli")};
  const profile = {model:values.model, effort:values.effort};
  const start = {...scope, ...profile, background:Boolean(values.background)};
  if (command === "task" || command === "transfer") {
    const transfer = command === "transfer";
    const handoffError = "Use a prepared plain-text handoff. For conversation exports use $antigravity:transfer in chat.";
    if (transfer && /\.jsonl?$/i.test(values.source ?? "")) throw new Error(handoffError);
    const readWorkspace = values["read-workspace"];
    const expected = pinRequestScope("antigravity_task",{cwd,readWorkspace});
    const prompt = await promptText(cwd, values["prompt-file"] ?? values.source, words);
    if (transfer) {
      // Only the chat skill can select and summarize messages from an export.
      if (looksLikeExport(prompt)) throw new Error(handoffError);
      return {tool:"task", expected, args:{...start, purpose:"transfer", prompt}};
    }
    return {tool:"task", expected, args:{...start, prompt, write:Boolean(values.write), fresh:values.fresh, readWorkspace,
      resumeLast:values["resume-last"] || values.resume, threadId:values["thread-id"],
      resumable:values["non-resumable"] ? false : undefined}};
  }
  if (command === "review" || command === "adversarial-review") {
    return {tool:command.replace("-", "_"), args:{...start, scope:values.scope ?? "auto", base:values.base,
      preview:values.preview, snapshotOnly:values["snapshot-only"], snapshotDigest:values["snapshot-digest"], focus:words.length ? words.join(" ") : undefined}};
  }
  const lookup = ["status", "result", "cancel"].includes(command);
  if (words.length > (lookup ? 1 : 0)) throw new Error("Unexpected positional argument.");
  if (command === "setup") return {tool:command, args:{cwd, ...profile, enableReviewGate:values["enable-review-gate"],
    disableReviewGate:values["disable-review-gate"], reviewGate:values["gate-status"] ? "status" : undefined}};
  if (command === "task-resume-candidate") return {tool:"resume_candidate", args:scope};
  const job = {...scope, jobId:words[0]};
  if (command === "cancel") return {tool:command, args:job};
  const timeoutMs = milliseconds(values["timeout-ms"]);
  if (command === "result") return {tool:command, args:{...job, timeoutMs}};
  return {tool:command, args:{...job, all:values.all, wait:values.wait, timeoutMs:timeoutMs ?? (values.wait ? maxWaitMs : undefined)}};
}

async function execute(command, values, words, signal) {
  const {tool, args, expected} = await request(command, values, words);
  const name = "antigravity_" + tool;
  const definition = definitions.find(item => item.name === name);
  const options = validateToolArguments(definition, args);
  const interval = milliseconds(values["poll-interval-ms"]);
  if (interval !== undefined && (!options.jobId || !options.wait || !interval)) {
    throw new Error("--poll-interval-ms requires a positive value and status JOB_ID --wait.");
  }
  if (command === "result" && values.wait && !options.jobId) throw new Error("result --wait requires JOB_ID.");
  const send = args => dispatch(name, args, signal, expected);
  const launch = ["task", "transfer", "review", "adversarial-review"].includes(command);
  const waiting = launch ? !values.background && !values.preview : values.wait && options.timeoutMs !== 0;
  let timer;
  try {
    signal.throwIfAborted();
    if (!values.json && waiting) {
      const start = Date.now();
      console.error("Waiting for Antigravity...");
      timer = setInterval(() => {
        const seconds = Math.floor((Date.now() - start) / 1000);
        console.error(`Waiting for Antigravity (${seconds}s)...`);
      }, progressIntervalMs);
      timer.unref();
    }
    if (values.wait && (interval || command === "result") && options.jobId) {
      return await pollCommand(send, options, interval, signal);
    }
    return await send(options);
  } finally {
    clearInterval(timer);
  }
}

function render(value) {
  if (value.jobs) {
    const cell = field => String(field ?? "").replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
    return ["| Job | Kind | Status | Phase | Elapsed (ms) | Summary | Actions |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...value.jobs.map(job => "| " + [job.jobId, job.kind, job.status, job.phase, job.elapsedMs, job.summary,
        job.followUps.join(" / ")].map(cell).join(" | ") + " |"),
      JSON.stringify({active:value.active,total:value.total,reviewGate:value.reviewGate,resumeCandidate:value.resumeCandidate})].join("\n");
  }
  const {response, ...details} = value;
  return JSON.stringify(details, null, 2) + (response ? "\n\n" + response : "");
}

prepareGitEnvironment();
const [subcommand, ...argv] = process.argv.slice(2);
if (!subcommand || ["help", "--help", "-h"].includes(subcommand) || (argv.length === 1 && ["-h", "--help"].includes(argv[0]))) {
  console.log(usage);
} else {
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
    if (!process.stdin.isTTY) process.stdin.destroy();
  };
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let json = false;
  try {
    const command = subcommand === "rescue" ? "task" : subcommand;
    const args = normalizeArgv(command, argv);
    json = wantsJson(args);
    const {values, positionals} = parse(command, args);
    const result = await execute(command, values, positionals, controller.signal);
    if (command !== "cancel" && ["failed", "cancelled"].includes(result.status)) process.exitCode = 1;
    console.log(json ? JSON.stringify(result) : stripVTControlCharacters(render(result)));
  } catch (error) {
    const message = controller.signal.aborted ? "Command interrupted." : error.message;
    if (json || (error instanceof ArgumentError && error.json)) console.log(JSON.stringify({error:message}));
    else console.error(stripVTControlCharacters(message));
    process.exitCode = 1;
  }
}
