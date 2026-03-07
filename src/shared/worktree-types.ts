/**
 * Types for multi-PM worktree feature: task registry (main repo) and worktree state (per task).
 * PM uses worker tmux I/O only.
 */

/** One entry in the task registry (single file in taskpod install dir: .taskpod/registry.json). */
export interface TaskRegistryEntry {
  task_id: string;
  /** Git repo root for this task (project root, e.g. ~/workspace/spendlens). For remote tasks, path on the remote. */
  repo_root: string;
  worktree_path: string;
  description: string;
  created_at: number;
  /** Set when .taskpod/DONE.md exists; task is marked completed; tmux session is left running. */
  completed_at?: number;
  /** Set when the worktree path is gone (directory removed or invalid). Ticker skips; list_tasks still shows it. */
  missing_at?: number;
  /** User-friendly tmux session name set by PM (e.g. via rename_session). When set, used instead of taskpod-<short_id>. */
  tmux_session_name?: string;
  /** For remote tasks: SSH host (e.g. from ssh://user@host/path). */
  remote_host?: string;
  /** Optional worker MCP URL (for remote tasks still localhost since Worker MCP runs locally). */
  worker_mcp_url?: string;
  /** Canonical project dir for matching in list_tasks (e.g. normalized ssh URL). */
  project_dir?: string;
}

/** One worker in a worktree: name, prompt, tmux session and pane (pane id e.g. "%1"). */
export interface WorkerEntry {
  name: string;
  prompt: string;
  tmux_session: string;
  /** Tmux pane id (e.g. "%1") where the worker runs. */
  tmux_pane: string;
  created_at: number;
  /** Optional. Model id used for this worker (e.g. sonnet-4.6, gpt-5.3-codex). */
  model?: string;
}

/** Worktree state (per task, .taskpod/state.json). */
export interface WorktreeState {
  task_id: string;
  description: string;
  workers: WorkerEntry[];
  /** Optional: last captured output per worker for PM context. */
  last_outputs?: Record<string, string>;
}
