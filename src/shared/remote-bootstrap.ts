/**
 * Run worktree-only bootstrap on a remote host via SSH.
 * Remote needs only git and a shell; taskpod does not need to be installed on the remote.
 * All worktree creation and .taskpod file writing is driven from local via SSH.
 */

import { spawnSync } from "child_process";
import type { RemoteProjectDir } from "./project-dir.js";
import { formatSshTarget, formatSshPortArg } from "./project-dir.js";
import { getWorkerMcpPort } from "./tmux.js";
import type { WorktreeState } from "./worktree-types.js";

const WORKTREES_DIR = ".worktrees";
const TASKPOD_DIR = ".taskpod";

/** Escape a value for use inside single-quoted remote shell string: '...' -> '\''...'\'' */
function escapeForRemoteShell(value: string): string {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

export interface RemoteBootstrapResult {
  task_id: string;
  worktree_path: string;
  branch: string;
}

function runSsh(
  projectDir: RemoteProjectDir,
  remoteCmd: string,
  stdin?: string
): { status: number; stdout: string; stderr: string } {
  const target = formatSshTarget(projectDir);
  const portArgs = formatSshPortArg(projectDir);
  const result = spawnSync("ssh", [...portArgs, target, remoteCmd], {
    encoding: "utf-8",
    input: stdin,
    stdio: stdin !== undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
  });
  return {
    status: result.status ?? -1,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

/**
 * Create a task worktree on the remote host via SSH only. No Node or taskpod required on the remote.
 * Runs: git worktree add, then writes .taskpod/* files by piping content over SSH.
 */
export function runRemoteBootstrap(
  projectDir: RemoteProjectDir,
  description: string,
  taskId?: string
): RemoteBootstrapResult {
  const id = taskId ?? crypto.randomUUID();
  const shortId = id.slice(0, 8);
  const branch = `taskpod-${shortId}`;
  const repoPath = projectDir.path;
  const worktreePath = `${repoPath.replace(/\/$/, "")}/${WORKTREES_DIR}/${id}`;

  const target = formatSshTarget(projectDir);
  const portArgs = formatSshPortArg(projectDir);

  const addWorktreeCmd = `cd ${escapeForRemoteShell(repoPath)} && git worktree add ${escapeForRemoteShell(worktreePath)} -b ${escapeForRemoteShell(branch)}`;
  const addResult = spawnSync("ssh", [...portArgs, target, addWorktreeCmd], {
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (addResult.status !== 0) {
    const stderr = addResult.stderr?.trim() || "";
    throw new Error(`Remote git worktree add failed (exit ${addResult.status}): ${stderr || "see stderr"}`);
  }

  const workerMcpPort = getWorkerMcpPort(id);
  const workerMcpUrl = `http://localhost:${workerMcpPort}`;
  const initialState: WorktreeState = { task_id: id, description, workers: [] };
  const stateJson = JSON.stringify(initialState, null, 2);
  const pmStartPrompt = `Task: ${description}\n\nWorker MCP URL (connect to use tools): ${workerMcpUrl}\n\nThis project is on a remote host. You and all workers run locally. Use SSH MCP for all file edits and commands—do not run ssh in a shell; use only the SSH MCP tools.`;

  const baseCmd = `cd ${escapeForRemoteShell(worktreePath)} && mkdir -p ${TASKPOD_DIR} && `;
  const write = (filename: string, content: string): void => {
    const cmd = baseCmd + `cat > ${TASKPOD_DIR}/${filename}`;
    const r = runSsh(projectDir, cmd, content);
    if (r.status !== 0) {
      throw new Error(`Remote write .taskpod/${filename} failed (exit ${r.status}): ${r.stderr}`);
    }
  };

  write("task_id", id);
  write("description", description);
  write("repo_root", repoPath);
  write("worker_mcp_port", String(workerMcpPort));
  write("worker_mcp_url", workerMcpUrl);
  write("state.json", stateJson);
  write("pm_start_prompt.txt", pmStartPrompt);

  return { task_id: id, worktree_path: worktreePath, branch };
}
