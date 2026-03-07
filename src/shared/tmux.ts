/**
 * Tmux integration: create session/window, capture pane output, send input to worker.
 * Used by worktree-mode MCP to run workers in tmux and let PM capture/forward.
 */

import { execSync } from "child_process";
import { writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync } from "fs";
import { join } from "path";

const TASKPOD_DIR = ".taskpod";
const WORKERS_DIR = "workers";

const WORKER_MCP_PORT_BASE = 9300;
const WORKER_MCP_PORT_RANGE = 1000;

/** Readable session name from task id: taskpod-<first 8 chars> (e.g. taskpod-62a6d362). */
export function getSessionName(taskId: string): string {
  return `taskpod-${taskId.slice(0, 8)}`;
}

/** Deterministic port for this task's worker MCP HTTP server (9300–10299). */
export function getWorkerMcpPort(taskId: string): number {
  const hex = taskId.replace(/-/g, "").slice(0, 8);
  return WORKER_MCP_PORT_BASE + (parseInt(hex, 16) % WORKER_MCP_PORT_RANGE);
}

/** When set (e.g. in integration tests), skip real tmux and no-op. */
function isTestNoTmux(): boolean {
  return process.env.TASKPOD_TEST_NO_TMUX === "1";
}

/** Return true if tmux session exists. Used by submit MCP to track tasks. */
export function hasSession(sessionName: string): boolean {
  if (isTestNoTmux()) return false;
  try {
    execSync(`tmux has-session -t ${sessionName}`, {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Return the current command running in the PM pane (window 0, pane 0).
 * Used for logging which pane is idle.
 */
export function getPmPaneCommand(sessionName: string): string {
  if (isTestNoTmux()) return "agent";
  try {
    const out = execSync(
      `tmux list-panes -t ${sessionName}:0 -F '#{pane_current_command}'`,
      { encoding: "utf-8" }
    );
    const firstLine = out.split("\n")[0]?.trim() ?? "";
    return firstLine;
  } catch {
    return "";
  }
}

/**
 * Return true if any pane in window 0 has command "agent" (PM or worker agent running).
 * Used to avoid waking when an agent is already active and to avoid spamming /wake.
 */
export function isAnyAgentRunningInWindow(sessionName: string): boolean {
  if (isTestNoTmux()) return true;
  try {
    const out = execSync(
      `tmux list-panes -t ${sessionName}:0 -F '#{pane_current_command}'`,
      { encoding: "utf-8" }
    );
    const commands = out.split("\n").map((s) => s.trim()).filter(Boolean);
    return commands.some((c) => c === "agent");
  } catch {
    return false;
  }
}

/**
 * List pane IDs in the given window (default window 0). Used by submit MCP to check all panes for agent activity.
 */
export function listPaneIds(sessionName: string, windowIndex: string = "0"): string[] {
  if (isTestNoTmux()) return ["%0"];
  try {
    const out = execSync(`tmux list-panes -t ${sessionName}:${windowIndex} -F '#{pane_id}'`, {
      encoding: "utf-8",
    });
    return out.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Kill the tmux session. Not called automatically when task is done; session is left running for inspection. */
export function killSession(sessionName: string): void {
  if (isTestNoTmux()) return;
  try {
    execSync(`tmux kill-session -t ${sessionName}`, { encoding: "utf-8" });
  } catch {
    // session may already be dead
  }
}

/** Rename tmux session (e.g. to a user-friendly name). newName is sanitized for tmux (no colons). */
export function renameSession(oldName: string, newName: string): void {
  if (isTestNoTmux()) return;
  const sanitized = newName.replace(/[\s:]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 128) || oldName;
  if (sanitized === oldName) return;
  try {
    execSync(`tmux rename-session -t ${oldName} ${sanitized}`, { encoding: "utf-8" });
  } catch {
    // ignore rename errors
  }
}

/**
 * Build the command to run in the PM tmux window (window 0).
 * - taskpodRoot: directory that contains dist/index-http.js and package.json (taskpod install). Worker MCP and headless PM run from here.
 * - repoRoot: target project repo root (for headless PM cd when needed).
 * - worktreePath: task worktree path. Session is created with -c worktreePath so pane cwd is the worktree.
 * - Always starts the worker MCP HTTP server in the background first (for /tick, /wake, and optional Cursor MCP connection).
 * - Default: then run Cursor Agent in the worktree with prompt from .taskpod/pm_start_prompt.txt.
 * - If TASKPOD_HEADLESS_PM=1: then run headless Node PM from taskpodRoot (requires OPENAI_API_KEY).
 */
export function buildWorkerWindowCommand(
  taskpodRoot: string,
  _repoRoot: string,
  worktreePath: string,
  taskId: string
): string {
  const escapeDouble = (s: string) => s.replace(/"/g, '\\"');
  const port = getWorkerMcpPort(taskId);
  const startWorkerMcp =
    `(cd "${escapeDouble(taskpodRoot)}" && PORT=${port} TASKPOD_MCP=worker TASKPOD_WORKTREE="${escapeDouble(worktreePath)}" node dist/index-http.js &)`;
  if (process.env.TASKPOD_HEADLESS_PM === "1") {
    return `bash -c '${startWorkerMcp}; sleep 2; cd "${escapeDouble(taskpodRoot)}" && TASKPOD_WORKTREE="${escapeDouble(worktreePath)}" npm run dev:project-manager; exec bash'`;
  }
  return `bash -c '${startWorkerMcp}; sleep 2; agent -f "$(cat .taskpod/pm_start_prompt.txt 2>/dev/null)"; exec bash'`;
}

/**
 * Build the command for the PM tmux window when the task is remote (worktree on remote, PM and Worker MCP run locally).
 * Starts local Worker MCP with TASKPOD_STATE_DIR, TASKPOD_REMOTE_WORKTREE, TASKPOD_TASK_ID; then runs agent with prompt from state dir.
 */
export function buildRemoteWorkerWindowCommand(
  taskpodRoot: string,
  taskId: string,
  remoteWorktreePath: string,
  promptPath: string
): string {
  const escapeDouble = (s: string) => s.replace(/"/g, '\\"');
  const port = getWorkerMcpPort(taskId);
  const stateDir = join(taskpodRoot, TASKPOD_DIR, "tasks", taskId);
  const startWorkerMcp =
    `(cd "${escapeDouble(taskpodRoot)}" && PORT=${port} TASKPOD_MCP=worker TASKPOD_WORKTREE="${escapeDouble(taskpodRoot)}" TASKPOD_TASK_ID="${escapeDouble(taskId)}" TASKPOD_REMOTE_WORKTREE="${escapeDouble(remoteWorktreePath)}" TASKPOD_STATE_DIR="${escapeDouble(stateDir)}" node dist/index-http.js &)`;
  return `bash -c '${startWorkerMcp}; sleep 2; agent -f "$(cat "${escapeDouble(promptPath)}" 2>/dev/null)"; exec bash'`;
}

/**
 * Get or create tmux session for this task. Session name = taskpod-<task_id>.
 * If initialCommand is provided and we create a new session, the first window runs that command.
 * Returns session name.
 */
export function ensureSession(
  sessionName: string,
  worktreeRoot: string,
  initialCommand?: string
): string {
  if (isTestNoTmux()) return sessionName;
  try {
    // Suppress tmux stderr ("can't find session: ...") when session does not exist yet
    execSync(`tmux has-session -t ${sessionName}`, {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "ignore"],
    });
    return sessionName;
  } catch {
    if (initialCommand) {
      const escaped = initialCommand.replace(/'/g, "'\\''");
      execSync(
        `tmux new-session -d -s ${sessionName} -c ${worktreeRoot} '${escaped}'`,
        { encoding: "utf-8" }
      );
    } else {
      execSync(`tmux new-session -d -s ${sessionName} -c ${worktreeRoot}`, {
        encoding: "utf-8",
      });
    }
    return sessionName;
  }
}

/**
 * Create a new tmux pane in the given window (worker runs in pane, not a new window).
 * Splits the window and runs the command in the new pane. Returns pane id (e.g. "%1").
 * Keeps the pane open with a shell if the command exits (e.g. agent not found) so the PM can still forward_to_worker.
 * windowIndex: usually "0" (PM window).
 */
export function createPane(
  sessionName: string,
  windowIndex: string,
  worktreeRoot: string,
  runCommand: string
): string {
  if (isTestNoTmux()) return "%0";
  const keepOpen = `${runCommand}; exec bash`;
  const escaped = keepOpen.replace(/'/g, "'\\''");
  const target = `${sessionName}:${windowIndex}`;
  const cwdEscaped = worktreeRoot.replace(/'/g, "'\"'\"'");
  const out = execSync(
    `tmux split-window -t ${target} -c '${cwdEscaped}' -P -F '#{pane_id}' '${escaped}'`,
    { encoding: "utf-8" }
  );
  return out.trim() || "%0";
}

/**
 * Capture the visible content of a tmux pane. paneTarget is pane id (e.g. "%1") or session:window.
 * Optionally specify -S lines of history (default 200).
 */
export function capturePane(
  sessionName: string,
  paneTarget: string,
  lines: number = 200
): string {
  if (isTestNoTmux()) return "";
  try {
    const target = paneTarget.startsWith("%") ? paneTarget : `${sessionName}:${paneTarget}`;
    const out = execSync(`tmux capture-pane -t ${target} -p -S -${lines}`, {
      encoding: "utf-8",
    });
    return out;
  } catch (err) {
    return "";
  }
}

/**
 * Send keys to a tmux pane. paneTarget is pane id (e.g. "%1") or session:window.
 * If content has newlines or is long, use paste buffer for reliability.
 * Sends Enter after the content so the input is submitted (e.g. in Cursor Agent).
 * When using paste buffer, we wait briefly before Enter so the pane app can finish
 * processing the pasted content (avoids "message not sent / no enter" in some terminals).
 */
export function sendKeys(sessionName: string, paneTarget: string, content: string): void {
  if (isTestNoTmux()) return;
  const target = paneTarget.startsWith("%") ? paneTarget : `${sessionName}:${paneTarget}`;
  const usePasteBuffer = content.includes("\n") || content.length > 100;
  if (usePasteBuffer) {
    // Use a unique buffer name so concurrent sendKeys (e.g. multiple forwards) don't overwrite.
    const bufName = `taskpod-paste-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const tmpFile = `/tmp/tmux-paste-${bufName}.txt`;
    writeFileSync(tmpFile, content, "utf-8");
    try {
      execSync(`tmux load-buffer -b ${bufName} ${tmpFile}`, { encoding: "utf-8" });
      execSync(`tmux paste-buffer -b ${bufName} -t ${target}`, { encoding: "utf-8" });
      execSync(`tmux delete-buffer -b ${bufName}`, { encoding: "utf-8" });
    } finally {
      try {
        unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
    // Brief delay so the pane app (e.g. Cursor Agent) can process the pasted content
    // before we send Enter; otherwise Enter can be lost or not submit the message.
    try {
      execSync("sleep 0.5", { encoding: "utf-8", stdio: "ignore" });
    } catch {
      // sleep failed (e.g. Windows), proceed anyway
    }
  } else {
    execSync(`tmux send-keys -t ${target} ${escapeShellArg(content)}`, {
      encoding: "utf-8",
    });
  }
  execSync(`tmux send-keys -t ${target} Enter`, { encoding: "utf-8" });
}

function escapeShellArg(s: string): string {
  return `'${s.replace(/'/g, "'\\\\''")}'`;
}

/**
 * Write content to worker inbox file. Runner script can watch this file.
 * Local: .taskpod/workers/<workerName>/inbox under basePath.
 * Remote: workers/<workerName>/inbox under basePath (state dir).
 */
export function writeWorkerInbox(
  basePath: string,
  workerName: string,
  content: string,
  options?: { remote?: boolean }
): void {
  const dir = options?.remote
    ? join(basePath, WORKERS_DIR, workerName)
    : join(basePath, TASKPOD_DIR, WORKERS_DIR, workerName);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(dir, "inbox"), content, "utf-8");
}

/**
 * Read worker last output from file if present.
 * Local: .taskpod/workers/<workerName>/last_output under basePath.
 * Remote: workers/<workerName>/last_output under basePath (state dir).
 */
export function readWorkerOutputFile(
  basePath: string,
  workerName: string,
  options?: { remote?: boolean }
): string {
  const path = options?.remote
    ? join(basePath, WORKERS_DIR, workerName, "last_output")
    : join(basePath, TASKPOD_DIR, WORKERS_DIR, workerName, "last_output");
  if (!existsSync(path)) {
    return "";
  }
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}
