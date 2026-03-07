/**
 * Task registry: single file in taskpod install dir (.taskpod/registry.json).
 * All tasks (from any project) are stored in one registry. Each entry includes repo_root.
 * Registry is always stored locally in the taskpod install dir (where dist/ lives).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { getSessionName } from "./tmux.js";
import type { TaskRegistryEntry } from "./worktree-types.js";

const REGISTRY_FILENAME = "registry.json";
const REGISTRY_DIR = ".taskpod";

/** Infer taskpod install root from this module's path (e.g. .../dist/shared/task-registry.js -> .../). */
function getInstallRootFromModule(): string {
  const dir = dirname(fileURLToPath(import.meta.url));
  return resolve(dir, "..", "..");
}

/** Registry root = taskpod install dir (where dist/ and package.json live). Prefer env, then module location, so tasks are tracked locally. */
export function getRegistryRoot(): string {
  const env = process.env.TASKPOD_INSTALL_ROOT?.trim();
  if (env) return env;
  return getInstallRootFromModule();
}

function getRegistryPath(registryRoot: string): string {
  return `${registryRoot}/${REGISTRY_DIR}/${REGISTRY_FILENAME}`;
}

/**
 * Load all task entries from the single registry (taskpod install dir).
 * If registryRoot is omitted, uses getRegistryRoot().
 */
export function loadTaskRegistry(registryRoot?: string): TaskRegistryEntry[] {
  const root = registryRoot ?? getRegistryRoot();
  const path = getRegistryPath(root);
  if (!existsSync(path)) return [];
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as TaskRegistryEntry[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map((e) => (e.repo_root ? e : { ...e, repo_root: inferRepoRoot(e.worktree_path) }));
  } catch {
    return [];
  }
}

/** Infer repo root from worktree path (e.g. .../repo/.worktrees/id -> repo). For legacy entries. */
function inferRepoRoot(worktreePath: string): string {
  const match = worktreePath.match(/^(.+)[/\\]\.worktrees[/\\][^/\\]+$/);
  return match ? match[1] : worktreePath;
}

function saveTaskRegistry(registryRoot: string, entries: TaskRegistryEntry[]): void {
  const path = getRegistryPath(registryRoot);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify(entries, null, 2), "utf-8");
}

/**
 * Append or replace an entry in the single registry. Call with taskpod install dir as registryRoot.
 */
export function appendTaskRegistry(registryRoot: string, entry: TaskRegistryEntry): TaskRegistryEntry[] {
  const entries = loadTaskRegistry(registryRoot);
  const filtered = entries.filter((e) => e.task_id !== entry.task_id);
  filtered.push(entry);
  saveTaskRegistry(registryRoot, filtered);
  return filtered;
}

export function markTaskCompleted(taskId: string): void {
  const root = getRegistryRoot();
  const entries = loadTaskRegistry(root);
  const updated = entries.map((e) =>
    e.task_id === taskId ? { ...e, completed_at: Date.now() } : e
  );
  saveTaskRegistry(root, updated);
}

export function markTaskMissing(taskId: string): void {
  const root = getRegistryRoot();
  const entries = loadTaskRegistry(root);
  const updated = entries.map((e) =>
    e.task_id === taskId ? { ...e, missing_at: Date.now() } : e
  );
  saveTaskRegistry(root, updated);
}

/** Look up session name by task_id from the single registry. */
export function getEffectiveSessionName(taskId: string, _repoRoot?: string): string {
  const entries = loadTaskRegistry();
  const entry = entries.find((e) => e.task_id === taskId);
  return entry?.tmux_session_name ?? getSessionName(taskId);
}

export function updateTaskSessionName(taskId: string, sessionName: string): void {
  const root = getRegistryRoot();
  const entries = loadTaskRegistry(root);
  const updated = entries.map((e) =>
    e.task_id === taskId ? { ...e, tmux_session_name: sessionName } : e
  );
  saveTaskRegistry(root, updated);
}
