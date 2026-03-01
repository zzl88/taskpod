/**
 * MCP server wiring: submit (main repo) and worker (task worktree).
 * - submit: submit_task, list_tasks.
 * - worker: get_worker_outputs, forward_to_worker, create_worker, list_models, list_workers, ask_user, rename_session, finish_task.
 */

import { createRequire } from "module";
import { pathToFileURL } from "url";
import type { ToolResult } from "./tools-mode.js";
import {
  getToolDefinitionsForMode,
  handleToolCallForMode,
  buildSubmitContext,
  buildWorkerContext,
  type ServerContext,
} from "./tools-mode.js";

const require = createRequire(import.meta.url);

export interface McpServerLike {
  setRequestHandler?(schema: unknown, handler: (req: unknown) => Promise<unknown>): void;
  connect(transport: unknown): Promise<void>;
}

export type { ServerContext };

function getSdkEsmPath(): string {
  const serverEntry = require.resolve("@modelcontextprotocol/sdk/server");
  return serverEntry.replace(/[/\\]server[/\\]index\.js$/i, "");
}

export type McpMode = "submit" | "worker";

export interface CreateServerOptions {
  mode: McpMode;
  cwd?: string;
}

export interface PendingPromptRef {
  current: boolean;
}

const CHECK_PROGRESS_MESSAGE =
  "Timer: please check worker progress (get_worker_outputs, then forward_to_worker or ask_user as needed).";

export async function createServer(
  options: CreateServerOptions
): Promise<{
  server: McpServerLike;
  store: null;
  context: ServerContext | null;
  pendingPromptRef: PendingPromptRef | null;
}> {
  const cwd = options.cwd ?? process.cwd();
  let toolDefs: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  let toolHandler: (name: string, args: unknown) => ToolResult;
  let context: ServerContext | null = null;
  const pendingPromptRef: PendingPromptRef | null = options.mode === "worker" ? { current: false } : null;

  if (options.mode === "submit") {
    context = buildSubmitContext(cwd);
    toolDefs = getToolDefinitionsForMode("main");
    toolHandler = (name: string, args: unknown) =>
      handleToolCallForMode(context!, name, args ?? {});
  } else {
    context = buildWorkerContext(cwd);
    toolDefs = getToolDefinitionsForMode("worktree");
    toolHandler = (name: string, args: unknown) => {
      const result = handleToolCallForMode(context!, name, args ?? {});
      if (pendingPromptRef!.current) {
        pendingPromptRef!.current = false;
        const prepend = { type: "text" as const, text: CHECK_PROGRESS_MESSAGE };
        return { ...result, content: [prepend, ...result.content] };
      }
      return result;
    };
  }

  const sdkServer = await import("@modelcontextprotocol/sdk/server").catch(() => null);
  if (!sdkServer || typeof sdkServer !== "object") {
    throw new Error("MCP SDK not found. Install with: npm install @modelcontextprotocol/sdk zod");
  }

  const ServerClass = (sdkServer as { Server?: new (info: unknown, opts?: unknown) => McpServerLike }).Server;
  if (typeof ServerClass !== "function") {
    throw new Error(
      "MCP SDK missing Server. Install @modelcontextprotocol/sdk and ensure it exports Server from 'server'."
    );
  }

  const serverName = options.mode === "submit" ? "taskpod-submit" : "taskpod-worker";

  const base = getSdkEsmPath();
  const typesModule = await import(pathToFileURL(`${base}/types.js`).href) as Record<string, unknown>;
  const ListToolsRequestSchema = typesModule.ListToolsRequestSchema;
  const CallToolRequestSchema = typesModule.CallToolRequestSchema;

  const server = new ServerClass(
    { name: serverName, version: "1.0.0" },
    { capabilities: { tools: {} } }
  ) as McpServerLike;

  if (server.setRequestHandler && ListToolsRequestSchema) {
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: toolDefs.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    }));
    if (CallToolRequestSchema) {
      server.setRequestHandler(CallToolRequestSchema, async (req: unknown) => {
        const request = req as { params: { name: string; arguments?: unknown } };
        const { name, arguments: args } = request.params;
        const result = toolHandler(name, args ?? {});
        return { content: result.content, isError: result.isError };
      });
    }
  } else {
    const tool = (server as { tool?: (name: string, desc: string, schema: object, handler: (a: unknown) => ToolResult) => void }).tool;
    if (typeof tool === "function") {
      for (const t of toolDefs) {
        const handler = toolHandler;
        tool(t.name, t.description, t.inputSchema as object, (args: unknown) => handler(t.name, args));
      }
    }
  }

  return { server, store: null, context, pendingPromptRef };
}

export async function createStdioTransport(): Promise<unknown> {
  const base = getSdkEsmPath();
  const stdioModule = await import(pathToFileURL(`${base}/server/stdio.js`).href) as { StdioServerTransport?: new () => unknown };
  const StdioServerTransport = stdioModule.StdioServerTransport;
  if (typeof StdioServerTransport !== "function") {
    throw new Error("StdioServerTransport not found on @modelcontextprotocol/sdk");
  }
  return new StdioServerTransport();
}
