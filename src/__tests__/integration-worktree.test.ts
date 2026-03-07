/**
 * Integration test: submit a simple task (create worktree) and exercise PM agent tools.
 * Uses a temporary git repo. Set TASKPOD_TEST_NO_TMUX=1 so tmux is not required.
 */

import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { execSync } from "child_process";
import {
  buildSubmitContext,
  buildWorkerContext,
  handleToolCallForMode,
} from "../shared/tools-mode.js";
import { loadTaskRegistry, appendTaskRegistry } from "../shared/task-registry.js";

function parseResult(result: { content: Array<{ text: string }>; isError?: boolean }) {
  const data = JSON.parse(result.content[0].text);
  if (result.isError && data.error) throw new Error(data.error);
  return data;
}

describe("integration: submit task and PM agents", () => {
  let repoRoot: string;
  let worktreePath: string;
  let taskId: string;

  beforeAll(() => {
    process.env.TASKPOD_TEST_NO_TMUX = "1";
    delete process.env.TASKPOD_PROJECT_ROOT;
    repoRoot = mkdtempSync(join(tmpdir(), "taskpod-integration-"));
    execSync("git init", { cwd: repoRoot });
    execSync("git config user.email test@test.com", { cwd: repoRoot });
    execSync("git config user.name Test", { cwd: repoRoot });
    const readme = join(repoRoot, "README.md");
    writeFileSync(readme, "# Repo\n", "utf-8");
    execSync("git add README.md", { cwd: repoRoot });
    execSync("git commit -m initial", { cwd: repoRoot });
  });

  afterAll(() => {
    if (repoRoot && existsSync(repoRoot)) {
      if (worktreePath && existsSync(worktreePath)) {
        try {
          execSync("git worktree remove -f " + worktreePath, { cwd: repoRoot });
        } catch {
          rmSync(worktreePath, { recursive: true, force: true });
        }
      }
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("submit_task creates worktree and registers task", () => {
    const submitCtx = buildSubmitContext(repoRoot);
    const result = handleToolCallForMode(submitCtx, "submit_task", {
      description: "Simple integration task",
      repo_root: repoRoot,
    });
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(data.task_id).toBeDefined();
    expect(data.worktree_path).toBeDefined();
    expect(data.branch).toMatch(/^taskpod-/);
    taskId = data.task_id;
    worktreePath = data.worktree_path;

    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(join(worktreePath, ".taskpod", "task_id"))).toBe(true);
    expect(existsSync(join(worktreePath, ".taskpod", "description"))).toBe(true);
    expect(existsSync(join(worktreePath, ".taskpod", "state.json"))).toBe(true);
    expect(readFileSync(join(worktreePath, ".taskpod", "task_id"), "utf-8").trim()).toBe(
      taskId
    );
  });

  it("list_tasks returns the created task", () => {
    const submitCtx = buildSubmitContext(repoRoot);
    const result = handleToolCallForMode(submitCtx, "list_tasks", { repo_root: repoRoot });
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(Array.isArray(data.tasks)).toBe(true);
    expect(data.tasks.length).toBeGreaterThanOrEqual(1);
    const task = data.tasks.find((t: { task_id: string }) => t.task_id === taskId);
    expect(task).toBeDefined();
    expect(task.worktree_path).toBe(worktreePath);
    expect(task.description).toBe("Simple integration task");
  });

  it("PM context: list_workers is initially empty", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "list_workers", {});
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(Array.isArray(data.workers)).toBe(true);
    expect(data.workers).toHaveLength(0);
  });

  it("PM context: get_worker_outputs returns empty when no workers", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "get_worker_outputs", {});
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(data.outputs).toEqual({});
  });

  it("PM context: create_worker adds a worker", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "create_worker", {
      name: "developer",
      prompt: "You are a developer agent.",
    });
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(data.created).toBe(true);
    expect(data.worker.name).toBe("developer");
    expect(data.worker.prompt).toBe("You are a developer agent.");
    expect(data.worker.tmux_session).toBe(`taskpod-${taskId.slice(0, 8)}`);
    expect(data.worker.tmux_pane).toBeDefined();
  });

  it("PM context: list_workers returns the created worker", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "list_workers", {});
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(data.workers).toHaveLength(1);
    expect(data.workers[0].name).toBe("developer");
    expect(data.workers[0].prompt).toBe("You are a developer agent.");
  });

  it("PM context: get_worker_outputs returns key for worker", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "get_worker_outputs", {});
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(data.outputs).toHaveProperty("developer");
  });

  it("PM context: forward_to_worker succeeds", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "forward_to_worker", {
      worker_name: "developer",
      content: "Please implement feature X.",
    });
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(data.forwarded).toBe(true);
    expect(data.worker_name).toBe("developer");
  });

  it("PM context: forward_to_worker to unknown worker fails", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "forward_to_worker", {
      worker_name: "nonexistent",
      content: "Hi",
    });
    expect(result.isError).toBe(true);
    const data = JSON.parse(result.content[0].text);
    expect(data.error).toContain("not found");
  });

  it("PM context: ask_user returns message", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "ask_user", {
      message: "Should we proceed?",
    });
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(data.ask_user).toBe(true);
    expect(data.message).toBe("Should we proceed?");
  });

  it("PM context: create_worker duplicate name fails", () => {
    const workerCtx = buildWorkerContext(worktreePath);
    const result = handleToolCallForMode(workerCtx, "create_worker", {
      name: "developer",
      prompt: "Another prompt",
    });
    expect(result.isError).toBe(true);
    const data = JSON.parse(result.content[0].text);
    expect(data.error).toContain("already exists");
  });

  it("registry has task after full flow", () => {
    // Registry is written to taskpodRoot; in this test submit context used repoRoot as cwd so registry is in repoRoot
    const registryRoot = buildSubmitContext(repoRoot).taskpodRoot;
    const entries = loadTaskRegistry(registryRoot);
    expect(entries.some((e) => e.task_id === taskId)).toBe(true);
  });

  it("submit_task with remote repo_root does not require TASKPOD_REMOTE_INSTALL_ROOT", () => {
    const submitCtx = buildSubmitContext(repoRoot);
    const result = handleToolCallForMode(submitCtx, "submit_task", {
      description: "Remote task",
      repo_root: "ssh://host/workspaces/proj",
    });
    expect(result.isError).toBe(true);
    const data = JSON.parse(result.content[0].text);
    expect(data.error).not.toContain("TASKPOD_REMOTE_INSTALL_ROOT");
  });

  it("list_tasks with remote repo_root matches entries with project_dir", () => {
    const registryRoot = buildSubmitContext(repoRoot).taskpodRoot;
    const remoteTaskId = "00000000-0000-4000-8000-000000000001";
    appendTaskRegistry(registryRoot, {
      task_id: remoteTaskId,
      repo_root: "/workspaces/proj/.worktrees/" + remoteTaskId,
      worktree_path: "/workspaces/proj/.worktrees/" + remoteTaskId,
      description: "Remote task",
      created_at: Date.now(),
      remote_host: "host",
      project_dir: "ssh://host/workspaces/proj",
    });
    const submitCtx = buildSubmitContext(repoRoot);
    const result = handleToolCallForMode(submitCtx, "list_tasks", {
      repo_root: "ssh://host/workspaces/proj",
    });
    expect(result.isError).toBeFalsy();
    const data = parseResult(result);
    expect(Array.isArray(data.tasks)).toBe(true);
    const remoteTask = data.tasks.find((t: { task_id: string }) => t.task_id === remoteTaskId);
    expect(remoteTask).toBeDefined();
    expect(remoteTask.description).toBe("Remote task");
  });
});
