/**
 * Task ticker: submit MCP tracks tmux per task and periodically:
 * - Checks for .taskpod/DONE.md → mark task completed (tmux session is left running for inspection/continuation).
 * - Else: capture all panes in the task's tmux window; if any pane shows "Generating...", "Thinking...", etc.
 *   → some agent actively working → GET /tick only. If no pane shows activity → POST /wake with cooldown.
 */

import { existsSync } from "fs";
import { join } from "path";
import {
  loadTaskRegistry,
  markTaskCompleted,
  markTaskMissing,
  getEffectiveSessionName,
  getRegistryRoot,
} from "../shared/task-registry.js";
import {
  capturePane,
  getWorkerMcpPort,
  hasSession,
  listPaneIds,
} from "../shared/tmux.js";

const TICK_INTERVAL_MS = 5000;
const DONE_FILENAME = "DONE.md";
/** Minimum ms between /wake per task to avoid spamming when agent is waiting. */
const WAKE_COOLDOWN_MS = 60_000;
/** Lines of pane content to capture when checking for activity. */
const PANE_CAPTURE_LINES = 50;

/** Regex for UI text that indicates an agent is actively working (e.g. "Generating tokens", "Thinking"). */
const AGENT_ACTIVE_REGEX = /Generating(\s*tokens)?|Thinking(\s*tokens)?|Updating(\s*tokens)?|Running(\s*tokens)?/i;

function log(msg: string): void {
  console.error(`[task-ticker] ${msg}`);
}

/** Return true if any pane in the task's tmux window (PM or workers) shows agent activity. */
function isAnyAgentActiveInSession(sessionName: string): boolean {
  const paneIds = listPaneIds(sessionName, "0");
  for (const paneId of paneIds) {
    const content = capturePane(sessionName, paneId, PANE_CAPTURE_LINES);
    if (AGENT_ACTIVE_REGEX.test(content)) return true;
  }
  return false;
}

/**
 * Start a timer that every intervalMs:
 * - Loads the single task registry from the taskpod install dir.
 * - Skips tasks with completed_at or missing_at.
 * - For each task: if DONE.md exists, mark completed. Else if session exists: if any pane shows
 *   activity (Generating/Thinking/...) → GET /tick only; else → POST /wake if cooldown elapsed.
 */
export function startTaskTicker(intervalMs: number = TICK_INTERVAL_MS): () => void {
  const lastWakeByTaskId: Record<string, number> = {};

  const tick = (): void => {
    const when = new Date().toISOString();
    const now = Date.now();
    const all = loadTaskRegistry(getRegistryRoot());
    const tasks = all.filter((t) => !t.completed_at && !t.missing_at);
    const completedCount = all.filter((t) => t.completed_at).length;
    const missingCount = all.filter((t) => t.missing_at).length;
    log(`${when} check start: ${tasks.length} active (${completedCount} completed, ${missingCount} missing)`);
    if (tasks.length === 0) return;

    for (const task of tasks) {
      const shortId = task.task_id.slice(0, 8);
      const isRemote = task.remote_host != null;
      const worktreeGone = !isRemote && (
        !existsSync(task.worktree_path) || !existsSync(join(task.worktree_path, ".taskpod"))
      );
      if (worktreeGone) {
        markTaskMissing(task.task_id);
        log(`${when} task ${shortId}: worktree gone (${task.worktree_path}) → marked missing`);
        continue;
      }
      const donePath = join(task.worktree_path, ".taskpod", DONE_FILENAME);
      if (existsSync(donePath)) {
        markTaskCompleted(task.task_id);
        delete lastWakeByTaskId[task.task_id];
        log(`${when} task ${shortId}: DONE.md found → marked completed (tmux session left running)`);
        continue;
      }
      const sessionName = getEffectiveSessionName(task.task_id);
      if (!hasSession(sessionName)) {
        log(`${when} task ${shortId}: session ${sessionName} missing → skip`);
        continue;
      }
      const port = getWorkerMcpPort(task.task_id);
      const agentActive = isAnyAgentActiveInSession(sessionName);

      if (agentActive) {
        log(`${when} task ${shortId}: some pane shows activity (Generating/Thinking/...) → GET /tick`);
        fetch(`http://localhost:${port}/tick`)
          .then((r) => {
            if (!r.ok) log(`${when} task ${shortId}: tick responded ${r.status}`);
          })
          .catch((err) => log(`${when} task ${shortId}: tick failed: ${err instanceof Error ? err.message : String(err)}`));
        continue;
      }

      const lastWake = lastWakeByTaskId[task.task_id] ?? 0;
      const cooldownElapsed = now - lastWake >= WAKE_COOLDOWN_MS;
      if (!cooldownElapsed) {
        log(`${when} task ${shortId}: no activity in any pane, wake cooldown → skip (next in ${Math.ceil((WAKE_COOLDOWN_MS - (now - lastWake)) / 1000)}s)`);
        continue;
      }

      const url = `http://localhost:${port}/wake`;
      log(`${when} task ${shortId}: no activity in any pane → POST /wake`);
      lastWakeByTaskId[task.task_id] = now;
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message:
            "Please check worker progress and continue. If the task is complete, call finish_task with a summary (do not run sleep or idle).",
        }),
      })
        .then((r) => {
          if (!r.ok) log(`${when} task ${shortId}: wake responded ${r.status}`);
        })
        .catch((err) => log(`${when} task ${shortId}: wake failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  };

  tick();
  const id = setInterval(tick, intervalMs);
  return (): void => clearInterval(id);
}
