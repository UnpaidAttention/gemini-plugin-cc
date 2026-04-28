#!/usr/bin/env node

/**
 * ACP broker. Mirrors codex-plugin's app-server-broker.
 * Listens on a Unix socket / Windows named pipe and forwards JSON-RPC frames
 * to a single shared `gemini --acp` subprocess. Routes notifications back to
 * whichever client owns the active prompt.
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, GeminiAcpClient } from "./lib/acp-client.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";

const STREAMING_METHODS = new Set(["session/prompt"]);

function buildStreamSessionIds(method, params, result) {
  const sessionIds = new Set();
  if (params?.sessionId) {
    sessionIds.add(params.sessionId);
  }
  if (method === "session/new" && result?.sessionId) {
    sessionIds.add(result.sessionId);
  }
  return sessionIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) return;
  socket.write(`${JSON.stringify(message)}\n`);
}

function isCancelRequest(message) {
  return message?.method === "session/cancel";
}

function writePidFile(pidFile) {
  if (!pidFile) return;
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/acp-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  writePidFile(pidFile);

  let activeRequestSocket = null;
  let activeStreamSocket = null;
  let activeStreamSessionIds = null;
  const sockets = new Set();
  // Lazy-init: listen first, then connect to gemini in the background so the parent's
  // socket-readiness probe can succeed before gemini --acp finishes initialization.
  let acpClient = null;
  let acpClientPromise = null;
  function getAcpClient() {
    if (acpClient) return Promise.resolve(acpClient);
    if (acpClientPromise) return acpClientPromise;
    acpClientPromise = GeminiAcpClient.connect(cwd, { disableBroker: true }).then((c) => {
      acpClient = c;
      acpClient.setNotificationHandler(routeNotification);
      return acpClient;
    });
    return acpClientPromise;
  }

  function clearSocketOwnership(socket) {
    if (activeRequestSocket === socket) activeRequestSocket = null;
    if (activeStreamSocket === socket) {
      activeStreamSocket = null;
      activeStreamSessionIds = null;
    }
  }

  function routeNotification(message) {
    const target = activeRequestSocket ?? activeStreamSocket;
    if (!target) return;
    send(target, message);
    // Gemini ACP doesn't have a clean "turn completed" notification — completion is
    // signaled by the session/prompt response. We clear stream state when the
    // session/prompt request resolves below.
  }

  async function shutdown(server) {
    for (const socket of sockets) socket.end();
    if (acpClient) {
      await acpClient.close().catch(() => {});
    }
    await new Promise((resolve) => server.close(resolve));
    if (listenTarget.kind === "unix" && fs.existsSync(listenTarget.path)) {
      fs.unlinkSync(listenTarget.path);
    }
    if (pidFile && fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", async (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");

        if (!line.trim()) continue;

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            jsonrpc: "2.0",
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        // Treat each socket's initialize/initialized as broker-level, not forwarded.
        if (message.id !== undefined && message.method === "initialize") {
          send(socket, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: 1,
              authMethods: [],
              agentInfo: { name: "gemini-companion-broker", title: "Gemini Companion Broker", version: "1.0.0" },
              agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
            }
          });
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          send(socket, { jsonrpc: "2.0", id: message.id, result: {} });
          await shutdown(server);
          process.exit(0);
        }

        if (message.id === undefined) {
          continue;
        }

        const allowCancelDuringActiveStream =
          isCancelRequest(message) && activeStreamSocket && activeStreamSocket !== socket && !activeRequestSocket;

        if (
          ((activeRequestSocket && activeRequestSocket !== socket) || (activeStreamSocket && activeStreamSocket !== socket)) &&
          !allowCancelDuringActiveStream
        ) {
          send(socket, {
            jsonrpc: "2.0",
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Gemini broker is busy.")
          });
          continue;
        }

        if (allowCancelDuringActiveStream) {
          try {
            const client = await getAcpClient();
            const result = await client.request(message.method, message.params ?? {});
            send(socket, { jsonrpc: "2.0", id: message.id, result });
          } catch (error) {
            send(socket, {
              jsonrpc: "2.0",
              id: message.id,
              error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
            });
          }
          continue;
        }

        const isStreaming = STREAMING_METHODS.has(message.method);
        activeRequestSocket = socket;
        if (isStreaming) {
          activeStreamSocket = socket;
          activeStreamSessionIds = new Set([message.params?.sessionId].filter(Boolean));
        }

        try {
          const client = await getAcpClient();
          const result = await client.request(message.method, message.params ?? {});
          send(socket, { jsonrpc: "2.0", id: message.id, result });
          if (isStreaming) {
            activeStreamSessionIds = buildStreamSessionIds(message.method, message.params ?? {}, result);
            // session/prompt resolves when the turn is over; clear stream ownership.
            if (activeStreamSocket === socket) {
              activeStreamSocket = null;
              activeStreamSessionIds = null;
            }
          }
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
        } catch (error) {
          send(socket, {
            jsonrpc: "2.0",
            id: message.id,
            error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
          });
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
          if (activeStreamSocket === socket) {
            activeStreamSocket = null;
            activeStreamSessionIds = null;
          }
        }
      }
    });

    socket.on("close", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
    });

    socket.on("error", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
    });
  });

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  server.listen(listenTarget.path);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
