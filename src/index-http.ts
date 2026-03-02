#!/usr/bin/env node
/**
 * Worker MCP (and submit MCP) over HTTP (Streamable HTTP / SSE).
 * When run as worker (TASKPOD_MCP=worker, TASKPOD_WORKTREE=...), this is the worker MCP
 * that the PM agent connects to at runtime via the HTTP URL (e.g. http://localhost:9316).
 * Listens on PORT (env or default 3000). Per-task port is set by tmux when starting the PM
 * (getWorkerMcpPort(taskId) in the 9300–10299 range).
 *
 * Client requirements (MCP Streamable HTTP):
 * - POST: Accept: application/json, text/event-stream; Content-Type: application/json.
 * - Normal session flow: server returns the session ID in the response to initialize; the client
 *   must send that session ID (MCP-Session-Id header) on all subsequent requests (tools/list, tools/call).
 * - Optional: MCP-Protocol-Version: 2025-03-26 (or 2025-11-25, etc.).
 * If the SDK does not provide Streamable HTTP transport, runs a minimal health-only server.
 */

import { createRequire } from "module";
import { pathToFileURL } from "url";
import type { McpMode } from "./shared/server.js";
import { createServer } from "./shared/server.js";
import { createServer as createHttpServer } from "http";
import { startTaskTicker } from "./submit/task-ticker.js";
import { getEffectiveSessionName } from "./shared/task-registry.js";
import { sendKeys } from "./shared/tmux.js";

const require = createRequire(import.meta.url);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.MCP_HTTP_HOST || "0.0.0.0";

function getSdkEsmPath(): string {
  const serverEntry = require.resolve("@modelcontextprotocol/sdk/server");
  return serverEntry.replace(/[/\\]server[/\\]index\.js$/i, "");
}

function startHealthOnly(): void {
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        name: "taskpod-mcp",
        status: "ok",
        transport: "stdio",
        message: "MCP over HTTP requires SDK with Streamable HTTP. Use stdio: npm run dev",
      })
    );
  });
  server.listen(PORT, HOST, () => {
    console.error(`taskpod listening on http://${HOST}:${PORT} (health only; use stdio for MCP)`);
  });
}

async function main(): Promise<void> {
  const mode = (process.env.TASKPOD_MCP ?? (process.env.TASKPOD_WORKTREE ? "worker" : "submit")) as McpMode;
  const cwd = process.env.TASKPOD_WORKTREE ?? process.cwd();
  const { server, pendingPromptRef, context } = await createServer({ mode, cwd });

  if (mode === "submit") {
    startTaskTicker(5000);
    console.error("Task ticker started (every 5s); tracking tasks from registry.");
  }

  let Transport: (new (opts?: unknown) => unknown) | undefined;
  try {
    const base = getSdkEsmPath();
    const streamableHttp = await import(pathToFileURL(`${base}/server/streamableHttp.js`).href) as Record<string, unknown>;
    Transport = (streamableHttp.StreamableHTTPServerTransport as new (opts?: unknown) => unknown) ?? (streamableHttp.NodeStreamableHTTPServerTransport as new (opts?: unknown) => unknown);
  } catch {
    Transport = undefined;
  }
  if (typeof Transport !== "function") {
    startHealthOnly();
    return;
  }

  // Worker MCP: one task per server. Use deterministic session ID (task ID) so the server
  // returns a stable ID in the initialize response; the client carries it on subsequent requests.
  const workerSessionId =
    context?.mode === "worktree" && context?.taskId ? context.taskId : null;

  const transport = new (Transport as new (opts: { sessionIdGenerator?: () => string }) => unknown)({
    sessionIdGenerator: () => workerSessionId ?? crypto.randomUUID(),
  }) as { handleRequest: (req: unknown, res: unknown, parsedBody?: unknown) => Promise<void>; start?: () => Promise<void> };

  await server.connect(transport);

  const httpServer = createHttpServer(async (req, res) => {
    console.error(`[${new Date().toISOString()}] ${req.method} ${req.url ?? "/"} from ${req.socket.remoteAddress}`);
    try {
      const path = (req.url ?? "/").split("?")[0];
      const accept = (req.headers["accept"] ?? "").toLowerCase();
      const isHealth =
        req.method === "GET" &&
        (path === "/" || path === "/health") &&
        !accept.includes("text/event-stream");
      if (isHealth) {
        const body = JSON.stringify({
          name: "taskpod-mcp",
          status: "ok",
          transport: "streamable-http",
          message: "MCP over HTTP. Use Accept: text/event-stream for GET or POST JSON-RPC for MCP.",
        });
        const bodyBytes = Buffer.byteLength(body, "utf8");
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(bodyBytes),
          Connection: "close",
        });
        res.end(body);
        return;
      }
      if (req.method === "GET" && path === "/tick" && pendingPromptRef) {
        pendingPromptRef.current = true;
        console.error(`[${new Date().toISOString()}] worker MCP /tick: set pending prompt for next tool call`);
        res.writeHead(204, { Connection: "close" });
        res.end();
        return;
      }
      if (req.method === "POST" && path === "/wake" && context?.mode === "worktree") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString("utf-8");
        let message = "Please check worker progress and continue.";
        try {
          const body = raw ? JSON.parse(raw) : {};
          if (typeof body.message === "string") message = body.message;
        } catch {
          // use default message
        }
        const sessionName = getEffectiveSessionName(context.taskId, context.repoRoot);
        sendKeys(sessionName, "0.0", message);
        console.error(`[${new Date().toISOString()}] worker MCP /wake: sent ${message.length} chars to pane %0 (session ${sessionName})`);
        res.writeHead(204, { Connection: "close" });
        res.end();
        return;
      }
      // For POST to MCP endpoint, pre-read body and pass as parsedBody so the SDK receives it
      // (Node→Web Request body stream can be unreliable in some environments).
      let parsedBody: unknown = undefined;
      if (req.method === "POST" && (path === "/" || path === "/mcp")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString("utf-8");
        if (raw.trim()) {
          try {
            parsedBody = JSON.parse(raw);
          } catch (err) {
            console.error("MCP POST body parse error:", err);
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32700, message: "Parse error: Invalid JSON" },
                id: null,
              })
            );
            return;
          }
        }
      }
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      console.error("HTTP request error:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal Server Error" }));
      }
    }
  });
  httpServer.listen(PORT, HOST, () => {
    console.error(`taskpod MCP HTTP listening on http://${HOST}:${PORT}`);
  });
}

main().catch((err) => {
  console.error("taskpod HTTP failed:", err);
  process.exit(1);
});
