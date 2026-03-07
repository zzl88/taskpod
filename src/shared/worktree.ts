/**
 * Git worktree creation and bootstrap for new task worktrees.
 * Creates worktree, writes .taskpod/task_id, description, state.json.
 */

import { execSync } from "child_process";
import { writeFileSync, mkdirSync, existsSync, copyFileSync, readFileSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { parseProjectDir, type ProjectDir } from "./project-dir.js";
import { appendTaskRegistry } from "./task-registry.js";
import { getWorkerMcpPort } from "./tmux.js";
import type { WorktreeState } from "./worktree-types.js";
import type { TaskRegistryEntry } from "./worktree-types.js";

const TASKPOD_DIR = ".taskpod";
const WORKTREES_DIR = ".worktrees";

/**
 * Expand leading ~ to HOME in a path.
 */
function expandTilde(path: string): string {
  const s = path.trim();
  if (s === "~") return process.env.HOME || s;
  if (s.startsWith("~/")) return resolve(process.env.HOME || "", s.slice(2));
  if (s.startsWith("~\\")) return resolve(process.env.HOME || "", s.slice(2));
  return s;
}

/** True when running in a remote context (SSH or Dev Container). */
function isRemoteContext(): boolean {
  return !!(
    process.env.REMOTE_CONTAINERS === "true" ||
    process.env.SSH_CONNECTION ||
    process.env.CURSOR_REMOTE
  );
}

/**
 * Resolve git repo root (or worktree root) from cwd.
 * Throws if not in a git repo.
 */
export function getRepoRoot(cwd: string): string {
  try {
    const out = execSync("git rev-parse --show-toplevel", {
      encoding: "utf-8",
      cwd,
    });
    return out.trim();
  } catch {
    const remoteHint = isRemoteContext()
      ? " In SSH/Dev Container, ensure the path is the project git root as seen in this environment and that git is installed."
      : "";
    throw new Error(
      "Not a git repository. Run submit_task from the main repo root." + remoteHint
    );
  }
}

/**
 * Resolve the project dir for submit MCP / CLI. Prefer TASKPOD_PROJECT_DIR; if unset, use TASKPOD_PROJECT_ROOT.
 * Value may be a local path or remote (ssh://[user@]host:/path). Returns parsed ProjectDir.
 */
export function getSubmitProjectDir(cwd: string): ProjectDir {
  const envDir = process.env.TASKPOD_PROJECT_DIR?.trim();
  const envRoot = process.env.TASKPOD_PROJECT_ROOT?.trim();
  const value = envDir || envRoot;
  if (value) return parseProjectDir(value);
  return parseProjectDir(cwd);
}

/**
 * Resolve the repo root to use for submit MCP when project is local. If TASKPOD_PROJECT_ROOT is set (e.g. ~/workspace/spendlens),
 * that directory is used as the project/git root; otherwise cwd is used. The path must exist and be a git repository.
 * In SSH/Dev Container, use paths as seen in the remote environment (e.g. /workspaces/spendlens).
 * For remote project dir use getSubmitProjectDir and branch on kind.
 */
export function getSubmitRepoRoot(cwd: string): string {
  const envRoot = process.env.TASKPOD_PROJECT_ROOT?.trim();
  if (envRoot) {
    const absolute = resolve(expandTilde(envRoot));
    if (!existsSync(absolute)) {
      const remoteHint = isRemoteContext()
        ? " In SSH/Dev Container, use the project path as seen in this environment (e.g. /workspaces/myproject)."
        : "";
      throw new Error(
        `TASKPOD_PROJECT_ROOT path does not exist: ${absolute}.${remoteHint}`
      );
    }
    return getRepoRoot(absolute);
  }
  return getRepoRoot(cwd);
}

/**
 * Return the list of repo roots the task ticker should track. Tasks are registered per project;
 * if you submit tasks with repo_root pointing to other directories, the ticker must read those
 * registries too. Set TASKPOD_PROJECT_ROOTS to a comma-separated list of project paths
 * (e.g. ~/workspace/spendlens,~/workspace/other). If unset, uses a single root from
 * TASKPOD_PROJECT_ROOT or cwd (same as getSubmitRepoRoot).
 */
export function getTickerRepoRoots(cwd: string): string[] {
  const multi = process.env.TASKPOD_PROJECT_ROOTS?.trim();
  if (multi) {
    const roots: string[] = [];
    const seen = new Set<string>();
    for (const raw of multi.split(",")) {
      const path = raw.trim();
      if (!path) continue;
      try {
        const root = getRepoRoot(resolve(expandTilde(path)));
        if (!seen.has(root)) {
          seen.add(root);
          roots.push(root);
        }
      } catch {
        // skip invalid or non-git paths
      }
    }
    if (roots.length > 0) return roots;
  }
  try {
    return [getSubmitRepoRoot(cwd)];
  } catch {
    return [];
  }
}

/**
 * Resolve an explicit project path to a git repo root (e.g. for submit_task repo_root parameter).
 * Expands ~ and validates the path is a git repository.
 */
export function resolveProjectRoot(path: string): string {
  const absolute = resolve(expandTilde(path));
  return getRepoRoot(absolute);
}

/**
 * Create a new worktree for a task, bootstrap .taskpod files, and optionally register the task.
 * Returns task_id and worktree_path.
 * When promptsSourceRoot is set (e.g. taskpod repo when submitting from CLI), PM and
 * specialist prompts are copied from there so the PM agent gets "create workers" instructions
 * even when the target repo has no specialists/ directory.
 * When skipRegistry is true (e.g. remote bootstrap), the task is not appended to the local registry.
 */
export function createWorktree(
  repoRoot: string,
  description: string,
  taskId?: string,
  promptsSourceRoot?: string,
  registryRoot?: string,
  skipRegistry?: boolean
): { task_id: string; worktree_path: string; branch: string } {
  const id = taskId ?? crypto.randomUUID();
  const shortId = id.slice(0, 8);
  const branch = `taskpod-${shortId}`;
  const worktreePath = join(repoRoot, WORKTREES_DIR, id);

  // Create worktree: git worktree add <path> -b <branch>
  execSync(`git worktree add ${worktreePath} -b ${branch}`, {
    encoding: "utf-8",
    cwd: repoRoot,
  });

  const taskpodDir = join(worktreePath, TASKPOD_DIR);
  if (!existsSync(taskpodDir)) {
    mkdirSync(taskpodDir, { recursive: true });
  }

  writeFileSync(join(taskpodDir, "task_id"), id, "utf-8");
  writeFileSync(join(taskpodDir, "description"), description, "utf-8");
  writeFileSync(join(taskpodDir, "repo_root"), repoRoot, "utf-8");
  const workerMcpPort = getWorkerMcpPort(id);
  writeFileSync(join(taskpodDir, "worker_mcp_port"), String(workerMcpPort), "utf-8");
  writeFileSync(join(taskpodDir, "worker_mcp_url"), `http://localhost:${workerMcpPort}`, "utf-8");

  const initialState: WorktreeState = {
    task_id: id,
    description,
    workers: [],
  };
  writeFileSync(
    join(taskpodDir, "state.json"),
    JSON.stringify(initialState, null, 2),
    "utf-8"
  );

  // Ensure worktree has same package.json (and lockfile) as main repo so npm scripts exist
  const mainPkg = join(repoRoot, "package.json");
  const mainLock = join(repoRoot, "package-lock.json");
  if (existsSync(mainPkg)) {
    copyFileSync(mainPkg, join(worktreePath, "package.json"));
  }
  if (existsSync(mainLock)) {
    copyFileSync(mainLock, join(worktreePath, "package-lock.json"));
  }
  // Copy PM and specialist prompts from repo specialists/. Use promptsSourceRoot when set
  // (e.g. taskpod repo on CLI submit) so the PM gets "create workers" instructions even if
  // the target repo has no specialists/.
  const specialistsRoot = promptsSourceRoot ?? repoRoot;
  const mainPmPrompt = join(specialistsRoot, "specialists", "project-manager-agent-prompt.md");
  const worktreePmPrompt = join(worktreePath, "project-manager-agent-prompt.md");
  if (existsSync(mainPmPrompt)) {
    copyFileSync(mainPmPrompt, worktreePmPrompt);
  }
  const promptsDir = join(taskpodDir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  const specialistsDir = join(specialistsRoot, "specialists");
  if (existsSync(specialistsDir)) {
    const files = readdirSync(specialistsDir).filter(
      (f) => f.endsWith("-agent-prompt.md") && f !== "project-manager-agent-prompt.md"
    );
    for (const name of files) {
      copyFileSync(join(specialistsDir, name), join(promptsDir, name));
    }
  }
  // Combined start prompt for Cursor Agent: full PM instructions + task + MCP URL. Escape " as \" so agent "$(cat ...)" is safe.
  const mcpUrl = `http://localhost:${workerMcpPort}`;
  const combined = buildPmStartPromptContent(specialistsRoot, description, mcpUrl);
  writeFileSync(join(taskpodDir, "pm_start_prompt.txt"), combined.replace(/"/g, '\\"'), "utf-8");

  if (!skipRegistry) {
    const entry: TaskRegistryEntry = {
      task_id: id,
      repo_root: repoRoot,
      worktree_path: worktreePath,
      description,
      created_at: Date.now(),
    };
    const regRoot = registryRoot ?? promptsSourceRoot ?? repoRoot;
    appendTaskRegistry(regRoot, entry);
  }

  return { task_id: id, worktree_path: worktreePath, branch };
}

/**
 * Build the combined PM start prompt: full project-manager prompt + task + Worker MCP URL.
 * Use this so the PM gets instructions on how to connect (initialize, MCP-Session-Id, etc.).
 * @param promptsSourceRoot - Directory that contains specialists/ (e.g. taskpod install root).
 * @param description - Task description.
 * @param mcpUrl - Worker MCP URL (e.g. http://localhost:9316).
 * @param remoteHint - Optional line for remote tasks (SSH MCP, etc.).
 */
export function buildPmStartPromptContent(
  promptsSourceRoot: string,
  description: string,
  mcpUrl: string,
  remoteHint?: string
): string {
  const pmPromptPath = join(promptsSourceRoot, "specialists", "project-manager-agent-prompt.md");
  const pmPromptContent = existsSync(pmPromptPath) ? readFileSync(pmPromptPath, "utf-8") : "";
  const taskBlock = `Task: ${description}\n\nWorker MCP URL (connect to use tools): ${mcpUrl}${remoteHint ?? ""}`;
  return `${pmPromptContent.trim()}\n\n---\n\n${taskBlock}`;
}

/** Branch name used for a task worktree (taskpod-<short_id>). */
export function getTaskBranchName(taskId: string): string {
  return `taskpod-${taskId.slice(0, 8)}`;
}

/**
 * Merge the task worktree's branch into the main repo (current branch at repoRoot).
 * Does not remove the worktree. Run from the main repo directory.
 * Returns { merged: true } on success; throws or returns { merged: false, error } on failure.
 */
export function mergeWorktreeBranchIntoRepo(repoRoot: string, taskId: string): { merged: true } | { merged: false; error: string } {
  const branch = getTaskBranchName(taskId);
  try {
    execSync(`git merge ${branch} --no-edit`, {
      encoding: "utf-8",
      cwd: repoRoot,
    });
    return { merged: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { merged: false, error: message };
  }
}

/**
 * Check if cwd (or a parent) contains .taskpod/task_id (worktree mode).
 * Returns the directory that contains .taskpod/task_id, or null.
 */
export function findWorktreeRoot(cwd: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    const taskIdPath = join(dir, TASKPOD_DIR, "task_id");
    if (existsSync(taskIdPath)) {
      return dir;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}
