// Modified from openai/codex-plugin-cc for antigravity-plugin-codex.

export function wantsJson(tokens) {
  const index = tokens.indexOf("--json");
  const boundary = tokens.indexOf("--");
  return index !== -1 && (boundary === -1 || index < boundary);
}

export class ArgumentError extends Error {
  constructor(message, tokens) {
    super(message);
    this.json = wantsJson(tokens);
  }
}

// The source launchers also pass a whole command tail as one argument.
// Do not reinterpret ordinary task text or evaluate shell expressions.
export function normalizeArgv(command, argv) {
  if (argv.length !== 1) return argv;
  const raw = argv[0];
  if (!raw.trim()) return argv;
  const startsWithOption = /^\s*(?:--(?:[a-zA-Z]|\s|$)|-[a-zA-Z](?:\s|=|$))/.test(raw);
  if ((command === "task" || command === "transfer") && !startsWithOption) {
    return ["--", raw];
  }
  // Standalone inline paths may include significant spaces. Reject an
  // ambiguous tail instead of consuming a switch as part of the path.
  const inlinePath = raw.trimStart();
  if (/^--(?:prompt-file|source|cwd)=(?!["'])/.test(inlinePath)) {
    if (/\s["']?-(?:-[\w-]|[a-zA-Z](?:\s|=|$)|-(?:["']|\s|$))/.test(inlinePath)) {
      throw new Error("Pass the path and other options as separate arguments.");
    }
    return [inlinePath];
  }
  const tokens = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i], next = raw[i+1];
    if (quote) {
      if (char === quote) quote = "";
      else if (char === "\\" && next === "\\" && (!word || word.endsWith("="))) word += char + raw[++i];
      else if (quote === '"' && char === "\\" && (next === '"' || next === "\\")) word += raw[++i];
      else word += char;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(word);
      word = "";
      started = false;
    } else {
      started = true;
      if ((char === "'" || char === '"') && (!word || word.endsWith("="))) quote = char;
      else if (char === "\\" && next && /["'\s]/.test(next)) word += raw[++i];
      else word += char;
    }
  }
  if (quote) throw new ArgumentError("Unclosed quote in command arguments.", tokens);
  if (started) tokens.push(word);
  return tokens;
}

function inputKind(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" ? "record" : "scalar";
  } catch {
    return "text";
  }
}

// Inspect only complete records at a line or title boundary. Brackets in
// expressions, links and citations inside prose do not define a record.
function hasStructuredRecord(text) {
  const start = /(?:^|[\s,:])[\[{](?=\s*(?:["\d\[\]{}-]|true|false|null))/g;
  const token = /"(?:\\[^\r\n]|[^"\\\r\n])*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[\[\]{}:,]|\s+/y;
  while (start.exec(text)) {
    const from = start.lastIndex - 1;
    const closing = [text[from] === "[" ? "]" : "}"];
    let end = from + 1;
    // Stop at the first non-JSON token. An interval or quoted shell test
    // must not absorb a separate record on the next line.
    while (end < text.length && closing.length) {
      token.lastIndex = end;
      const part = token.exec(text)?.[0];
      if (!part) break;
      if (part === "[" || part === "{") closing.push(part === "[" ? "]" : "}");
      if (part === "]" || part === "}") {
        if (part !== closing.at(-1)) break;
        closing.pop();
      }
      end = token.lastIndex;
    }
    start.lastIndex = end;
    if (closing.length) {
      if (end === text.length) return true;
      continue;
    }
    if (!/^[^\S\r\n]*(?:[\r\n]|$)/.test(text.slice(end))) continue;
    if (inputKind(text.slice(from,end)) === "record") return true;
  }
  return false;
}

// Labeled handoffs must contain prose. Keep the original prompt unchanged.
export function looksLikeExport(prompt = "") {
  const text = prompt.trimStart();
  if (!/^[\[{]/.test(text)) return false;
  if (hasStructuredRecord(text)) return true;
  let hasProse = false;
  let afterLabel = true;
  let previousValue = false;
  for (const raw of text.split(/\r\n?|\n/)) {
    let line = raw.trimStart();
    while (/^[\[{]/.test(line)) {
      if (/^\[[^\[\]{}"]+\]\(|^\[\d+\]:\s+\S|^\[ \]\s+\S/.test(line)) break;
      const token = /^(\[([^\]]+)\]|\{([^}]+)\}):?(?=\s|$)/.exec(line);
      const label = (token?.[2] ?? token?.[3] ?? "").trim();
      if (!token || !/[\p{L}\p{N}]/u.test(label) || /["\[\]{}]/.test(label) || inputKind(token[1]) !== "text") {
        if (afterLabel) return true;
        break;
      }
      line = line.slice(token[0].length).trimStart();
      afterLabel = true;
    }
    if (!line) continue;
    afterLabel = false;
    // JSONL can consist entirely of strings, numbers or other scalar values.
    const kind = inputKind(line);
    if (kind === "record" || (previousValue && kind === "scalar")) return true;
    previousValue = kind === "scalar";
    if (kind === "text") hasProse = true;
  }
  return !hasProse;
}

// Resolve a prefix once. New jobs must not change which result we await.
export async function pollCommand(send, options, interval, signal) {
  const deadline = Date.now() + (options.timeoutMs ?? 0);
  const poll = {...options};
  do {
    signal.throwIfAborted();
    if (interval) poll.timeoutMs = Math.min(interval, Math.max(0, deadline - Date.now()));
    const value = await send(poll);
    if (value.status !== "running" || options.timeoutMs === 0) return value;
    if (interval && Date.now() >= deadline) return value;
    poll.jobId = value.jobId;
  } while (true);
}
