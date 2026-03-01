#!/usr/bin/env node
/**
 * Taskpod MCP server entry point. Two MCPs:
 * - submit: Task-submit MCP (submit_task, list_tasks). Run from main repo. Usage: node dist/index.js submit
 * - worker: Worker MCP (get_worker_outputs, forward_to_worker, create_worker, list_workers, ask_user). Run from worktree.
 * Usage: node dist/index.js worker
 * Log to stderr only (stdout is MCP protocol).
 *
 * Submit without Cursor: node dist/index.js submit "Task description"
 * Creates worktree and registers task; prints task_id and worktree_path then exits (no MCP server).
 */

import type { McpMode } from "./shared/server.js";
import { createServer, createStdioTransport } from "./shared/server.js";
import { getSubmitRepoRoot, createWorktree } from "./shared/worktree.js";
import { ensureSession, buildWorkerWindowCommand, getWorkerMcpPort } from "./shared/tmux.js";
import { startTaskTicker } from "./submit/task-ticker.js";

const VALID_MODES: McpMode[] = ["submit", "worker"];

async function main(): Promise<void> {
  const arg = process.argv[2];
  const mode: McpMode =
    arg === "submit" || arg === "worker" ? arg : !arg ? "submit" : (null as unknown as McpMode);

  if (!mode || !VALID_MODES.includes(mode)) {
    console.error("Usage: node dist/index.js [submit|worker]  (Taskpod MCP)");
    console.error("  submit - Task-submit MCP (main repo). Tools: submit_task, list_tasks. Default.");
    console.error("  worker - Worker MCP (worktree). Tools: get_worker_outputs, forward_to_worker, create_worker, list_models, list_workers, ask_user, rename_session, finish_task");
    console.error("");
    console.error("Submit a task without Cursor: node dist/index.js submit \"<task description>\"");
    process.exit(1);
  }

  // CLI: submit task from command line (no MCP server). Requires TASKPOD_PROJECT_ROOT (no task under taskpod repo by default).
  if (mode === "submit" && process.argv[3]) {
    const description = process.argv.slice(3).join(" ").trim();
    if (!description) {
      console.error("Usage: TASKPOD_PROJECT_ROOT=~/workspace/<project> node dist/index.js submit \"<task description>\"");
      process.exit(1);
    }
    if (!process.env.TASKPOD_PROJECT_ROOT?.trim()) {
      console.error("TASKPOD_PROJECT_ROOT is required for CLI submit (target repo path, e.g. export TASKPOD_PROJECT_ROOT=~/workspace/spendlens).");
      process.exit(1);
    }
    try {
      const repoRoot = getSubmitRepoRoot(process.cwd());
      const taskpodRoot = process.cwd();
      const { task_id, worktree_path, branch } = createWorktree(
        repoRoot,
        description,
        undefined,
        taskpodRoot,
        taskpodRoot
      );
      const { getEffectiveSessionName } = await import("./shared/task-registry.js");
      const sessionName = getEffectiveSessionName(task_id);
      const workerMcpPort = getWorkerMcpPort(task_id);
      const windowCommand = buildWorkerWindowCommand(taskpodRoot, repoRoot, worktree_path, task_id);
      ensureSession(sessionName, worktree_path, windowCommand);
      const mcpUrl = `http://localhost:${workerMcpPort}`;
      console.log(JSON.stringify({ task_id, worktree_path, branch, worker_mcp_url: mcpUrl }, null, 2));
      console.error("");
      console.error("Task created. Worker MCP HTTP server will run on " + mcpUrl + " (window 0). PM agent runs in the same window with the worker MCP URL in its prompt (.taskpod/pm_start_prompt.txt) so it can connect at runtime.");
      console.error("Attach: tmux attach -t " + sessionName);
      console.error("To use headless Node PM instead, set TASKPOD_HEADLESS_PM=1 and OPENAI_API_KEY before submit.");
      console.error(`  Session: ${sessionName}  (attach: tmux attach -t ${sessionName})`);
      return;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  const { server } = await createServer({ mode });
  if (mode === "submit") {
    startTaskTicker(5000);
    console.error("Task ticker started (every 5s); tracking tasks from registry.");
  }
  const transport = await createStdioTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("taskpod failed:", err);
  process.exit(1);
});
