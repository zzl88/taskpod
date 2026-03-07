/**
 * Load and save worktree state (.taskpod/state.json) for worktree mode.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "fs";
import { join } from "path";
import type { WorktreeState } from "../shared/worktree-types.js";

const STATE_FILENAME = "state.json";

export function getStatePath(worktreeRoot: string): string {
  return join(worktreeRoot, ".taskpod", STATE_FILENAME);
}

/** Load worktree state. Returns default state if file missing or invalid. */
export function loadWorktreeState(
  worktreeRoot: string,
  taskId: string,
  description: string
): WorktreeState {
  const path = getStatePath(worktreeRoot);
  if (!existsSync(path)) {
    return { task_id: taskId, description, workers: [] };
  }
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed != null &&
      typeof parsed === "object" &&
      typeof (parsed as WorktreeState).task_id === "string" &&
      Array.isArray((parsed as WorktreeState).workers)
    ) {
      const state = parsed as WorktreeState;
      for (const w of state.workers) {
        const entry = w as unknown as Record<string, unknown>;
        if (entry.tmux_window != null && entry.tmux_pane == null) entry.tmux_pane = entry.tmux_window;
      }
      return state;
    }
  } catch {
    // fall through to default
  }
  return { task_id: taskId, description, workers: [] };
}

/** Save worktree state atomically (write to temp then rename). */
export function saveWorktreeState(worktreeRoot: string, state: WorktreeState): void {
  const path = getStatePath(worktreeRoot);
  const dir = join(worktreeRoot, ".taskpod");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${path}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf-8");
  renameSync(tmpPath, path);
}

/** Load worktree state from a state dir (e.g. .taskpod/tasks/<task_id>). Used for remote tasks. */
export function loadWorktreeStateFromDir(
  stateDir: string,
  taskId: string,
  description: string
): WorktreeState {
  const path = join(stateDir, STATE_FILENAME);
  if (!existsSync(path)) {
    return { task_id: taskId, description, workers: [] };
  }
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed != null &&
      typeof parsed === "object" &&
      typeof (parsed as WorktreeState).task_id === "string" &&
      Array.isArray((parsed as WorktreeState).workers)
    ) {
      const state = parsed as WorktreeState;
      for (const w of state.workers) {
        const entry = w as unknown as Record<string, unknown>;
        if (entry.tmux_window != null && entry.tmux_pane == null) entry.tmux_pane = entry.tmux_window;
      }
      return state;
    }
  } catch {
    // fall through to default
  }
  return { task_id: taskId, description, workers: [] };
}

/** Save worktree state to a state dir. Used for remote tasks. */
export function saveWorktreeStateToDir(stateDir: string, state: WorktreeState): void {
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  const path = join(stateDir, STATE_FILENAME);
  const tmpPath = `${path}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf-8");
  renameSync(tmpPath, path);
}
