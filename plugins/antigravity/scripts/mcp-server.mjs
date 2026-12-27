#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for antigravity-plugin-codex.

import fs from "node:fs";
import process from "node:process";
import { definitions as TOOL_DEFINITIONS, runTool, stopJobs } from "./lib/jobs.mjs";

const PLUGIN_MANIFEST_URL = new URL("../.codex-plugin/plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([DEFAULT_PROTOCOL_VERSION, "2024-11-05"]);
const SERVER_NAME = "antigravity";
const PROGRESS_HEARTBEAT_INTERVAL_MS = 15_000;
const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

const TOOL_BY_NAME = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

/** Writes a JSON-RPC message to stdout using newline-delimited framing. */
function writeJsonRpc(message) {
  if (process.stdout.writableEnded) {
    return;
  }
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Sends a JSON-RPC error response. */
function sendError(id, code, message, data = undefined) {
  const error = data === undefined ? { code, message } : { code, message, data };
  writeJsonRpc({ jsonrpc: "2.0", id, error });
}

/** Logs diagnostic messages to stderr without interfering with stdout JSON-RPC framing. */
function logDiagnostic(message) {
  process.stderr.write(`[antigravity-mcp] ${message}\n`);
}

/** Validates tool call arguments against the tool's JSON Schema before execution. */
function validateToolArguments(tool, rawArgs) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`Arguments for tool "${tool.name}" must be a JSON object.`);
  }

  const schema = tool.inputSchema;
  const allowedProps = schema.properties ?? {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(allowedProps, key)) {
        throw new Error(`Unknown argument "${key}" for tool "${tool.name}".`);
      }
    }
  }

  for (const requiredKey of schema.required ?? []) {
    const val = args[requiredKey];
    if (val === undefined || val === null || (allowedProps[requiredKey]?.type === "string" && String(val).trim() === "")) {
      throw new Error(`Missing required argument "${requiredKey}" for tool "${tool.name}".`);
    }
  }

  for (const [key, propSchema] of Object.entries(allowedProps)) {
    const value = args[key];
    if (value === undefined) {
      continue;
    }
    if (propSchema.type === "string" && typeof value !== "string") {
      throw new Error(`Argument "${key}" for tool "${tool.name}" must be a string.`);
    }
    if (propSchema.type === "boolean" && typeof value !== "boolean") {
      throw new Error(`Argument "${key}" for tool "${tool.name}" must be a boolean.`);
    }
    if (propSchema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`Argument "${key}" for tool "${tool.name}" must be a finite number.`);
    }
    if (propSchema.enum && !propSchema.enum.includes(value)) {
      throw new Error(
        `Argument "${key}" for tool "${tool.name}" must be one of: ${propSchema.enum.join(", ")}.`
      );
    }
  }

  return args;
}

/** Creates a progress reporter with periodic heartbeats for long-running MCP tool calls. */
function createMcpProgressSession(progressToken) {
  if (progressToken === undefined || progressToken === null) {
    return {
      onProgress: null,
      stop: () => {}
    };
  }

  let progressCount = 0;
  let stopped = false;

  function sendProgress(message) {
    if (stopped || !message) {
      return;
    }
    progressCount += 1;
    writeJsonRpc({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress: progressCount,
        message
      }
    });
  }

  const timer = setInterval(() => {
    sendProgress("Antigravity audit in progress...");
  }, PROGRESS_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();

  return {
    onProgress(event) {
      const message =
        typeof event === "string" ? event.trim() : String(event?.message ?? "").trim();
      if (message) {
        sendProgress(message);
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}

/** Starts the MCP server request loop over stdio. */
function startServer() {
  const inFlightRequests = new Map();
  let shuttingDown = false;
  let lineBuffer = "";

  function isValidJsonRpcId(id) {
    return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  }

  function buildRequestKey(id) {
    return `${typeof id}:${String(id)}`;
  }

  function abortInFlightEntry(entry) {
    if (!entry || entry.cancelled) {
      return;
    }
    entry.cancelled = true;
    entry.controller.abort();
  }

  async function executeTool(name, args, token, state) {
    const progress = createMcpProgressSession(token);
    try {
      const value = await runTool(name, args, state.controller.signal);
      return {
        content: [{ type: "text", text: JSON.stringify(value) }],
        isError: ["failed", "cancelled"].includes(value.status) && name !== "antigravity_cancel"
      };
    } finally {
      progress.stop();
    }
  }

  async function shutdownAndExit(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdin.destroy();
    for (const entry of inFlightRequests.values()) abortInFlightEntry(entry);
    await stopJobs();
    process.exitCode = code;
  }

  /** Handles a single decoded JSON-RPC request or notification and passes any response envelope to reply. */
  async function handleSingleMessage(message, reply = writeJsonRpc, batchRequests = null) {
    const replyResult = (id, result) => {
      reply({ jsonrpc: "2.0", id, result });
    };
    const replyError = (id, code, errorMessage, data = undefined) => {
      const error = data === undefined ? { code, message: errorMessage } : { code, message: errorMessage, data };
      reply({ jsonrpc: "2.0", id, error });
    };

    if (!message || typeof message !== "object" || Array.isArray(message)) {
      replyError(null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request.");
      return;
    }

    const safeErrorId = isValidJsonRpcId(message.id) ? message.id : null;
    if (message.jsonrpc !== "2.0") {
      replyError(safeErrorId, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC version.");
      return;
    }

    if (message.id !== undefined && !isValidJsonRpcId(message.id)) {
      replyError(null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request id.");
      return;
    }

    const hasId = message.id !== undefined;
    const method = message.method;
    if (typeof method !== "string") {
      replyError(hasId ? message.id : null, JSONRPC_INVALID_REQUEST, "Missing JSON-RPC method.");
      return;
    }

    if (
      message.params !== undefined &&
      (message.params === null || typeof message.params !== "object" || Array.isArray(message.params))
    ) {
      if (hasId) {
        replyError(message.id, JSONRPC_INVALID_PARAMS, "Invalid JSON-RPC params.");
      }
      return;
    }

    // Notifications without an id do not expect a response.
    if (!hasId) {
      if (method === "notifications/cancelled") {
        const rawRequestId = message.params?.requestId;
        if (isValidJsonRpcId(rawRequestId)) {
          abortInFlightEntry(inFlightRequests.get(buildRequestKey(rawRequestId)));
        }
      }
      return;
    }

    switch (method) {
      case "initialize": {
        if (batchRequests) {
          replyError(message.id, JSONRPC_INVALID_REQUEST, "Batching initialize requests is not allowed.");
          return;
        }
        const params = message.params;
        if (
          !params ||
          typeof params !== "object" ||
          Array.isArray(params) ||
          typeof params.protocolVersion !== "string" ||
          !params.protocolVersion.trim() ||
          !params.clientInfo ||
          typeof params.clientInfo !== "object" ||
          Array.isArray(params.clientInfo)
        ) {
          replyError(
            message.id,
            JSONRPC_INVALID_PARAMS,
            "initialize requires non-empty string protocolVersion and object clientInfo."
          );
          return;
        }
        const requestedVersion = params.protocolVersion.trim();
        const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
        replyResult(message.id, {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: SERVER_NAME,
            version: PLUGIN_MANIFEST.version
          }
        });
        return;
      }

      case "ping":
        replyResult(message.id, {});
        return;

      case "tools/list":
        replyResult(message.id, { tools: TOOL_DEFINITIONS });
        return;

      case "tools/call": {
        const params = message.params;
        if (!params || typeof params !== "object" || typeof params.name !== "string") {
          replyError(message.id, JSONRPC_INVALID_PARAMS, "Missing tool name in tools/call.");
          return;
        }

        const tool = TOOL_BY_NAME.get(params.name);
        if (!tool) {
          replyError(message.id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${params.name}`);
          return;
        }

        let validatedArgs;
        try {
          validatedArgs = validateToolArguments(tool, params.arguments);
        } catch (validationError) {
          const text = validationError instanceof Error ? validationError.message : String(validationError);
          replyResult(message.id, {
            content: [{ type: "text", text }],
            isError: true
          });
          return;
        }

        const requestKey = buildRequestKey(message.id);
        if (inFlightRequests.has(requestKey)) {
          replyError(message.id, JSONRPC_INVALID_REQUEST, "Duplicate request id.");
          return;
        }
        const cancellationState = {
          controller: new AbortController(),
          cancelled: false
        };
        inFlightRequests.set(requestKey, cancellationState);

        try {
          const toolResult = await executeTool(
            tool.name,
            validatedArgs,
            params._meta?.progressToken,
            cancellationState
          );
          if (!cancellationState.cancelled) {
            replyResult(message.id, toolResult);
          }
        } catch (error) {
          if (!cancellationState.cancelled) {
            const text = error instanceof Error ? error.message : String(error);
            replyResult(message.id, {
              content: [{ type: "text", text }],
              isError: true
            });
          }
        } finally {
          // Keep launches cancellable until their batch is ready for delivery.
          if (batchRequests) batchRequests.set(requestKey, cancellationState);
          else inFlightRequests.delete(requestKey);
        }
        return;
      }

      default:
        replyError(message.id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  /** Handles single JSON-RPC payloads as well as JSON-RPC 2.0 batch arrays. */
  async function handleMessage(payload) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        sendError(null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request.");
        return;
      }
      const batchResponses = [];
      const batchRequests = new Map();
      await Promise.all(
        payload.map(async (item) => {
          try {
            await handleSingleMessage(
              item,
              (envelope) => {
                batchResponses.push(envelope);
              },
              batchRequests
            );
          } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            logDiagnostic(`Unhandled message error: ${text}`);
            if (item && typeof item === "object" && isValidJsonRpcId(item.id)) {
              batchResponses.push({
                jsonrpc: "2.0",
                id: item.id,
                error: { code: JSONRPC_INTERNAL_ERROR, message: text }
              });
            }
          }
        })
      );
      const replies = batchResponses.filter(reply =>
        reply.error || !batchRequests.get(buildRequestKey(reply.id))?.cancelled
      );
      for (const key of batchRequests.keys()) inFlightRequests.delete(key);
      if (replies.length > 0) {
        writeJsonRpc(replies);
      }
      return;
    }

    await handleSingleMessage(payload, writeJsonRpc);
  }

  function dispatchLine(line) {
    if (shuttingDown) return;
    const trimmed = line.replace(/\r$/, "").trim();
    if (!trimmed) {
      return;
    }

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      sendError(
        null,
        JSONRPC_PARSE_ERROR,
        `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`
      );
      return;
    }

    void handleMessage(message)
      .catch((error) => {
        const text = error instanceof Error ? error.message : String(error);
        logDiagnostic(`Unhandled message error: ${text}`);
        if (!Array.isArray(message) && message?.id !== undefined && isValidJsonRpcId(message.id)) {
          sendError(message.id, JSONRPC_INTERNAL_ERROR, text);
        }
      });
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    lineBuffer += chunk;
    let newlineIndex = lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      dispatchLine(line);
      newlineIndex = lineBuffer.indexOf("\n");
    }
  });

  process.stdin.on("end", () => {
    if (lineBuffer.trim()) {
      dispatchLine(lineBuffer);
      lineBuffer = "";
    }
    void shutdownAndExit(0);
  });

  process.on("SIGTERM", () => {
    void shutdownAndExit(0);
  });

  process.on("SIGINT", () => {
    void shutdownAndExit(0);
  });

  process.stdout.on("error", (error) => {
    if ("code" in error && error.code === "EPIPE") {
      void shutdownAndExit(0);
    }
  });
}

// Ignore Git hook overrides that could redirect the review to another repository.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
  delete process.env[key];
}
process.env.GIT_OPTIONAL_LOCKS = "0";
startServer();
