import { advertise } from "./notice.mjs";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { definitions, validateToolArguments } from "./requests.mjs";
import { runTool, stopJobs, runStop } from "./jobs.mjs";
import { activeJobs } from "./history.mjs";

const defaultIdleMs = 15 * 60_000;
const requestedIdleMs = Number(process.env.ANTIGRAVITY_SESSION_IDLE_MS);
const idleMs = Number.isSafeInteger(requestedIdleMs) && requestedIdleMs > 0
  ? Math.min(requestedIdleMs, defaultIdleMs) : defaultIdleMs;
const address = process.argv[2];
const requestTimeoutMs = 10_000;
let idle;
const clients = new Map();
const receipts = new Map();
let closing = false;
function checkIdle() {
  clearTimeout(idle);
  if (!clients.size && !closing) {
    idle = setTimeout(() => {
      if (activeJobs().length) checkIdle();
      else {
        closing = true;
        server.close();
      }
    }, idleMs);
  }
}

const server = net.createServer(socket => {
  if (closing) return socket.destroy();
  clearTimeout(idle);
  const controller = new AbortController();
  clients.set(socket, controller);
  let acknowledged = false;
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    if (!acknowledged) controller.abort();
    clients.delete(socket);
    checkIdle();
  });
  socket.setTimeout(requestTimeoutMs, () => socket.destroy());
  socket.setEncoding("utf8");
  let line = "";
  async function submit(chunk) {
    if (closing || controller.signal.aborted) return socket.destroy();
    line += chunk;
    if (!line.includes("\n")) return;
    socket.off("data", submit);
    socket.setTimeout(0);
    let response;
    try {
      const { name, args, expected, revoke, stop } = JSON.parse(line);
      line = "";
      if (stop) {
        response = {value: await runStop(stop.root, stop.sessionId, stop.turnId, controller.signal)};
      } else if (revoke) {
        receipts.get(revoke)?.abort();
        response = { value: true };
      } else {
        const definition = definitions.find(tool => tool.name === name);
        const approvedSetup = name === "antigravity_setup" && args?.reviewGate === "approve";
        if (!definition || !expected || (!approvedSetup && (!args?.sessionId || name === "antigravity_setup"))) {
          throw new Error("Invalid session request.");
        }
        const options = validateToolArguments(definition, args);
        const value = await runTool(name, options, controller.signal, expected, address);
        response = { value };
        if (["antigravity_task", "antigravity_review", "antigravity_adversarial_review"].includes(name)) {
          const job = activeJobs().find(item => item.jobId === value.jobId);
          if (job) {
            await advertise(job);
            const receipt = randomUUID();
            receipts.set(receipt, job.controller);
            void job.done.then(() => receipts.delete(receipt));
            response = { value, receipt };
          }
        }
      }
    } catch (error) {
      response = { error: error.message };
    }
    if (socket.destroyed) return;
    socket.setTimeout(requestTimeoutMs);
    let receipt = "";
    socket.on("data", chunk => {
      receipt += chunk;
      if (receipt === "ack\n") {
        acknowledged = true;
        socket.end();
      } else if (!"ack\n".startsWith(receipt)) socket.destroy();
    });
    socket.write(JSON.stringify(response) + "\n");
  }
  socket.on("data", submit);
});

function notify(status) {
  if (process.connected) process.send(status, () => {
    if (process.connected) process.disconnect();
  });
}
server.on("error", error => {
  // Concurrent Unix binds can return EEXIST on macOS. The client will
  // reconnect to the winning worker before sending any request.
  const {code} = /** @type {NodeJS.ErrnoException} */ (error);
  notify(code === "EADDRINUSE" || code === "EEXIST" ? "busy" : {code});
});
server.listen(address, () => {
  notify("ready");
  checkIdle();
});
process.once("SIGTERM", () => {
  closing = true;
  clearTimeout(idle);
  server.close();
  for (const [socket, controller] of clients) {
    controller.abort();
    socket.destroy();
  }
  void stopJobs();
});
