/**
 * Mode-aware tool definitions and handlers: main (submit_task, list_tasks) and worktree (worker MCP tools).
 * Worker MCP is only visible to the PM agent when running from a task worktree.
 */

import { execSync, spawnSync } from "child_process";
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import {
  parseProjectDir,
  isRemoteProjectDir,
  normalizeProjectDir,
  formatSshTarget,
  type RemoteProjectDir,
} from "./project-dir.js";
import { runRemoteBootstrap } from "./remote-bootstrap.js";
import {
  getSubmitProjectDir,
  getRepoRoot,
  createWorktree,
  findWorktreeRoot,
  resolveProjectRoot,
  mergeWorktreeBranchIntoRepo,
  getTaskBranchName,
  buildPmStartPromptContent,
} from "./worktree.js";
import {
  loadTaskRegistry,
  appendTaskRegistry,
  getRegistryRoot,
  getEffectiveSessionName,
  updateTaskSessionName,
  markTaskCompleted,
} from "./task-registry.js";
import {
  loadWorktreeState,
  saveWorktreeState,
  loadWorktreeStateFromDir,
  saveWorktreeStateToDir,
} from "../worker/worktree-state.js";
import {
  ensureSession,
  buildWorkerWindowCommand,
  buildRemoteWorkerWindowCommand,
  getWorkerMcpPort,
  renameSession,
  createPane,
  capturePane,
  sendKeys,
  writeWorkerInbox,
  readWorkerOutputFile,
} from "./tmux.js";
import type { WorktreeState } from "./worktree-types.js";
import type { WorkerEntry } from "./worktree-types.js";
import {
  submitTaskInputSchema,
  listTasksInputSchema,
  forwardToWorkerInputSchema,
  createWorkerInputSchema,
  askUserInputSchema,
  finishTaskInputSchema,
  renameSessionInputSchema,
} from "./validation.js";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function textContent(text: string): ToolResult {
  return { content: [{ type: "text" as const, text }] };
}

function jsonContent(obj: unknown): ToolResult {
  return textContent(JSON.stringify(obj, null, 2));
}

export type ServerMode = "main" | "worktree";

export interface MainContext {
  mode: "main";
  repoRoot: string;
  /** Directory containing taskpod dist/ (worker MCP server, headless PM). Default: TASKPOD_INSTALL_ROOT or cwd. */
  taskpodRoot: string;
}

export interface WorktreeContext {
  mode: "worktree";
  worktreeRoot: string;
  repoRoot: string;
  state: WorktreeState;
  saveState: () => void;
  taskId: string;
  description: string;
}

export type ServerContext = MainContext | WorktreeContext;

const MAIN_TOOLS: ToolDef[] = [
  {
    name: "submit_task",
    description:
      "Create a new task and its git worktree in the given project. Returns task_id and worktree_path. The PM agent is started in tmux (window 0). repo_root is required (e.g. ~/workspace/spendlens)—no task is run under the taskpod repo unless you explicitly pass taskpod's path.",
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string", description: "Task description" },
        repo_root: { type: "string", description: "Git repo root where the task worktree will be created (e.g. ~/workspace/spendlens). Required." },
        task_id: { type: "string", format: "uuid", description: "Optional; generated if omitted" },
      },
      required: ["description", "repo_root"],
    },
  },
  {
    name: "list_tasks",
    description: "List all tasks (task_id, worktree_path, description) from the registry for the given project. repo_root is required.",
    inputSchema: {
      type: "object",
      properties: {
        repo_root: { type: "string", description: "Git repo root to list tasks from (e.g. ~/workspace/spendlens). Required." },
      },
      required: ["repo_root"],
    },
  },
];

const WORKTREE_TOOLS: ToolDef[] = [
  {
    name: "get_worker_outputs",
    description:
      "Get the latest output from each worker (via MCP). Returns { worker_name: output_text }. PM talks to workers only via MCP; use this to read what workers have produced.",
    inputSchema: {
      type: "object",
      properties: {
        lines: { type: "number", description: "Optional lines of history per pane (default 200)" },
      },
    },
  },
  {
    name: "forward_to_worker",
    description: "Send content to a worker (via MCP). Use this to give instructions or next steps. Only the PM may use this.",
    inputSchema: {
      type: "object",
      properties: {
        worker_name: { type: "string" },
        content: { type: "string" },
      },
      required: ["worker_name", "content"],
    },
  },
  {
    name: "create_worker",
    description:
      "Create a worker: MCP creates a tmux pane and runs the worker there (MCP controls the command). Pass prompt_file (e.g. developer, developer-python, developer-typescript, developer-go, reviewer, tester, generalist) for the correct role prompt. Optionally prompt to append task-specific instructions. Optionally model (from list_models) to run this worker with a specific model.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        prompt: { type: "string", description: "Full custom prompt. Prefer prompt_file for role-based workers." },
        prompt_file: { type: "string", description: "Role prompt from .taskpod/prompts/. Use: developer, developer-python, developer-typescript, developer-go, reviewer, tester, or generalist (or any base name of a *-agent-prompt.md in .taskpod/prompts/)." },
        model: { type: "string", description: "Optional. Model id for this worker (e.g. sonnet-4.6, gpt-5.3-codex). Use list_models to see available ids." },
      },
      required: ["name"],
    },
  },
  {
    name: "list_models",
    description:
      "List available agent models (Cursor Agent). Use this to choose a model when creating workers with create_worker (pass the model id as the model parameter).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_workers",
    description: "Return the list of workers for this task (name, prompt, tmux pane).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ask_user",
    description: "Record a message that requests user input. Surface in Cursor or log.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "finish_task",
    description:
      "Mark the task as complete. Writes .taskpod/DONE.md with your summary, then merges the task worktree branch into the main repo (so the main repo gets the commits from the worktree). The worktree and tmux session are left in place (no cleanup). Call this when the task is done; do not run sleep or idle loops.",
    inputSchema: {
      type: "object",
      properties: { summary: { type: "string", description: "Short summary of what was done and outcome." } },
      required: ["summary"],
    },
  },
  {
    name: "rename_session",
    description:
      "Rename the tmux session to a user-friendly name (e.g. based on task requirements). Call once when the PM starts so the session appears with a readable name in tmux list. Spaces and colons are replaced with hyphens.",
    inputSchema: {
      type: "object",
      properties: { display_name: { type: "string", description: "User-visible session name (max 128 chars)." } },
      required: ["display_name"],
    },
  },
];

export function getToolDefinitionsForMode(mode: ServerMode): ToolDef[] {
  return mode === "main" ? MAIN_TOOLS : WORKTREE_TOOLS;
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

const PROMPT_FILE_SHORTHAND: Record<string, string> = {
  developer: "developer-agent-prompt.md",
  reviewer: "reviewer-agent-prompt.md",
  tester: "tester-agent-prompt.md",
  generalist: "generalist-agent-prompt.md",
  review: "reviewer-agent-prompt.md",
  test: "tester-agent-prompt.md",
  worker: "generalist-agent-prompt.md",
};

/**
 * Resolve worker prompt text. For remote tasks (TASKPOD_STATE_DIR set), load from taskpod
 * install specialists/ since the worktree is on the remote host.
 */
function resolveWorkerPrompt(
  worktreeRoot: string,
  prompt: string | undefined,
  promptFile: string | undefined
): string {
  let text = "";
  if (promptFile != null && promptFile.trim()) {
    const normalized = promptFile.trim().toLowerCase();
    const fileName =
      PROMPT_FILE_SHORTHAND[normalized] ??
      (normalized.endsWith(".md") ? normalized : `${normalized}-agent-prompt.md`);

    const stateDir = process.env.TASKPOD_STATE_DIR?.trim();
    if (stateDir) {
      const taskpodRoot = getRegistryRoot();
      const promptPath = join(taskpodRoot, "specialists", fileName);
      if (existsSync(promptPath)) {
        text = readFileSync(promptPath, "utf-8").trim();
      } else {
        const specialistsDir = join(taskpodRoot, "specialists");
        const available = existsSync(specialistsDir)
          ? readdirSync(specialistsDir).filter((f) => f.endsWith(".md")).join(", ")
          : "none";
        throw new Error(
          `prompt_file "${promptFile}" not found (resolved to ${fileName}). Available in specialists/: ${available}. Use prompt_file: "developer", "developer-python", "developer-typescript", "developer-go", "reviewer", "tester", or "generalist".`
        );
      }
    } else {
      const promptPath = join(worktreeRoot, ".taskpod", "prompts", fileName);
      if (existsSync(promptPath)) {
        text = readFileSync(promptPath, "utf-8").trim();
      } else {
        const promptsDir = join(worktreeRoot, ".taskpod", "prompts");
        const available = existsSync(promptsDir)
          ? readdirSync(promptsDir).filter((f) => f.endsWith(".md")).join(", ")
          : "none";
        throw new Error(
          `prompt_file "${promptFile}" not found (resolved to ${fileName}). Available in .taskpod/prompts/: ${available}. Use prompt_file: "developer", "developer-python", "developer-typescript", "developer-go", "reviewer", "tester", or "generalist" for role prompts.`
        );
      }
    }
  }
  if (prompt != null && prompt.trim()) {
    text = text ? `${text}\n\n---\n\n${prompt.trim()}` : prompt.trim();
  }
  if (!text) {
    throw new Error(
      "Worker prompt is empty. Use prompt_file (e.g. developer, developer-python, developer-typescript, developer-go, reviewer, tester, generalist) for the correct role prompt, or pass prompt with full text."
    );
  }
  return text;
}

const DEFAULT_AGENT_COMMAND =
  'agent "Read your role and instructions from the file at TASKPOD_WORKER_PROMPT_FILE. The PM will send you tasks via this pane or the inbox. Start by reading your prompt file, then wait for instructions."';

function buildAgentCommand(
  agentCommand: string,
  promptFilePath: string,
  worktreeRoot: string,
  workerName: string,
  model?: string
): string {
  let cmd = agentCommand;
  if (model != null && model.trim()) {
    // agent "..." -> agent --model <id> "..."
    cmd = `agent -f --model ${shellEscape(model.trim())} ${agentCommand.slice(6)}`;
  }
  const env = `TASKPOD_WORKER_PROMPT_FILE=${shellEscape(promptFilePath)} TASKPOD_WORKTREE_ROOT=${shellEscape(worktreeRoot)} TASKPOD_WORKER_NAME=${shellEscape(workerName)}`;
  return `env ${env} ${cmd}`;
}

export function handleToolCallForMode(
  context: ServerContext,
  name: string,
  args: unknown
): ToolResult {
  try {
    if (context.mode === "main") {
      return handleMainTool(context, name, args);
    }
    return handleWorktreeTool(context, name, args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...jsonContent({ error: message }), isError: true };
  }
}

function handleMainTool(
  _ctx: MainContext,
  name: string,
  args: unknown
): ToolResult {
  switch (name) {
    case "submit_task": {
      const parsed = submitTaskInputSchema.parse(args);
      const projectDir = parseProjectDir(parsed.repo_root);

      if (isRemoteProjectDir(projectDir)) {
        let result: { task_id: string; worktree_path: string; branch: string };
        try {
          result = runRemoteBootstrap(
            projectDir as RemoteProjectDir,
            parsed.description,
            parsed.task_id
          );
        } catch (err) {
          return {
            ...jsonContent({
              error: err instanceof Error ? err.message : String(err),
            }),
            isError: true,
          };
        }
        const stateDir = join(_ctx.taskpodRoot, ".taskpod", "tasks", result.task_id);
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, "description"), parsed.description, "utf-8");
        const remoteRepoRoot = join(result.worktree_path, "..", "..");
        writeFileSync(join(stateDir, "repo_root"), remoteRepoRoot, "utf-8");
        const initialState = {
          task_id: result.task_id,
          description: parsed.description,
          workers: [],
        };
        saveWorktreeStateToDir(stateDir, initialState);
        const workerMcpPort = getWorkerMcpPort(result.task_id);
        const mcpUrl = `http://localhost:${workerMcpPort}`;
        const remoteHint =
          "\n\nThis project is on a remote host. You and all workers run locally. Use SSH MCP for all file edits and commands—do not run ssh in a shell; use only the SSH MCP tools.";
        const pmStartPrompt = buildPmStartPromptContent(
          _ctx.taskpodRoot,
          parsed.description,
          mcpUrl,
          remoteHint
        );
        writeFileSync(join(stateDir, "pm_start_prompt.txt"), pmStartPrompt, "utf-8");
        writeFileSync(join(stateDir, "ssh_target"), formatSshTarget(projectDir), "utf-8");
        if (projectDir.port != null) {
          writeFileSync(join(stateDir, "ssh_port"), String(projectDir.port), "utf-8");
        }
        appendTaskRegistry(_ctx.taskpodRoot, {
          task_id: result.task_id,
          repo_root: result.worktree_path,
          worktree_path: result.worktree_path,
          description: parsed.description,
          created_at: Date.now(),
          remote_host: projectDir.host,
          project_dir: normalizeProjectDir(projectDir),
        });
        const sessionName = getEffectiveSessionName(result.task_id);
        const windowCommand = buildRemoteWorkerWindowCommand(
          _ctx.taskpodRoot,
          result.task_id,
          result.worktree_path,
          join(stateDir, "pm_start_prompt.txt")
        );
        ensureSession(sessionName, _ctx.taskpodRoot, windowCommand);
        return jsonContent({
          task_id: result.task_id,
          worktree_path: result.worktree_path,
          branch: result.branch,
          worker_mcp_url: mcpUrl,
          message:
            "Remote worktree created. PM and workers run locally; Worker MCP at " +
            mcpUrl +
            ". Use SSH MCP (not ssh command) for files/commands on the remote project.",
        });
      }

      const repoRoot = resolveProjectRoot(parsed.repo_root);
      const result = createWorktree(
        repoRoot,
        parsed.description,
        parsed.task_id,
        _ctx.taskpodRoot,
        _ctx.taskpodRoot
      );
      const sessionName = getEffectiveSessionName(result.task_id);
      const workerMcpPort = getWorkerMcpPort(result.task_id);
      const windowCommand = buildWorkerWindowCommand(_ctx.taskpodRoot, repoRoot, result.worktree_path, result.task_id);
      ensureSession(sessionName, result.worktree_path, windowCommand);
      const mcpUrl = `http://localhost:${workerMcpPort}`;
      return jsonContent({
        task_id: result.task_id,
        worktree_path: result.worktree_path,
        branch: result.branch,
        worker_mcp_url: mcpUrl,
        message:
          "Worker MCP HTTP server will run on " + mcpUrl + " in window 0. The PM agent is started with this URL in its prompt (.taskpod/pm_start_prompt.txt) so it can connect to the worker MCP at runtime. Set TASKPOD_HEADLESS_PM=1 and OPENAI_API_KEY for headless Node PM.",
      });
    }
    case "list_tasks": {
      const parsed = listTasksInputSchema.parse(args ?? {});
      const projectDir = parseProjectDir(parsed.repo_root);
      const all = loadTaskRegistry(_ctx.taskpodRoot);
      const entries = isRemoteProjectDir(projectDir)
        ? all.filter(
            (e) =>
              e.project_dir === normalizeProjectDir(projectDir) ||
              (e.remote_host != null && e.repo_root === projectDir.path)
          )
        : all.filter((e) => e.repo_root === resolveProjectRoot(parsed.repo_root));
      return jsonContent({ tasks: entries });
    }
    default:
      return { ...jsonContent({ error: `Unknown tool: ${name}` }), isError: true };
  }
}

function isRemoteTask(): boolean {
  return !!process.env.TASKPOD_STATE_DIR?.trim();
}

function getWorktreeBaseForFs(ctx: WorktreeContext): string {
  const stateDir = process.env.TASKPOD_STATE_DIR?.trim();
  return stateDir ? stateDir : ctx.worktreeRoot;
}

function getWorktreeRootForPane(ctx: WorktreeContext): string {
  return isRemoteTask() ? getRegistryRoot() : ctx.worktreeRoot;
}

function handleWorktreeTool(
  ctx: WorktreeContext,
  name: string,
  args: unknown
): ToolResult {
  switch (name) {
    case "get_worker_outputs": {
      const lines =
        typeof args === "object" && args !== null && "lines" in args
          ? Number((args as { lines?: number }).lines)
          : 200;
      const outputs: Record<string, string> = {};
      const sessionName = getEffectiveSessionName(ctx.taskId);
      const baseFs = getWorktreeBaseForFs(ctx);
      for (const w of ctx.state.workers) {
        const pane = capturePane(sessionName, w.tmux_pane, lines);
        const fileOut = readWorkerOutputFile(baseFs, w.name, { remote: isRemoteTask() });
        outputs[w.name] = fileOut || pane || "";
      }
      return jsonContent({ outputs });
    }
    case "forward_to_worker": {
      const parsed = forwardToWorkerInputSchema.parse(args);
      const worker = ctx.state.workers.find((w) => w.name === parsed.worker_name);
      if (!worker) {
        return { ...jsonContent({ error: `Worker not found: ${parsed.worker_name}` }), isError: true };
      }
      writeWorkerInbox(getWorktreeBaseForFs(ctx), parsed.worker_name, parsed.content, {
        remote: isRemoteTask(),
      });
      let paneNote: string | undefined;
      try {
        const sessionName = getEffectiveSessionName(ctx.taskId);
        sendKeys(sessionName, worker.tmux_pane, parsed.content);
      } catch {
        paneNote = "Content written to worker inbox; tmux pane was unavailable (pane may have closed).";
      }
      return jsonContent({
        forwarded: true,
        worker_name: parsed.worker_name,
        ...(paneNote ? { note: paneNote } : {}),
      });
    }
    case "create_worker": {
      const parsed = createWorkerInputSchema.parse(args);
      if (ctx.state.workers.some((w) => w.name === parsed.name)) {
        return { ...jsonContent({ error: `Worker already exists: ${parsed.name}` }), isError: true };
      }
      const promptText = resolveWorkerPrompt(ctx.worktreeRoot, parsed.prompt, parsed.prompt_file);
      const sessionName = getEffectiveSessionName(ctx.taskId);
      const baseFs = getWorktreeBaseForFs(ctx);
      const paneRoot = getWorktreeRootForPane(ctx);
      ensureSession(sessionName, paneRoot);

      const workersDir = isRemoteTask()
        ? join(baseFs, "workers", parsed.name)
        : join(ctx.worktreeRoot, ".taskpod", "workers", parsed.name);
      if (!existsSync(workersDir)) {
        mkdirSync(workersDir, { recursive: true });
      }
      const promptFilePath = join(workersDir, "prompt");
      writeFileSync(promptFilePath, promptText, "utf-8");

      writeWorkerInbox(baseFs, parsed.name, promptText, { remote: isRemoteTask() });

      const runCmd = buildAgentCommand(
        DEFAULT_AGENT_COMMAND,
        promptFilePath,
        ctx.worktreeRoot,
        parsed.name,
        parsed.model
      );
      const paneId = createPane(sessionName, "0", paneRoot, runCmd);

      const entry: WorkerEntry = {
        name: parsed.name,
        prompt: promptText,
        tmux_session: sessionName,
        tmux_pane: paneId,
        created_at: Date.now(),
        ...(parsed.model ? { model: parsed.model } : {}),
      };
      ctx.state.workers.push(entry);
      ctx.saveState();
      return jsonContent({ created: true, worker: entry });
    }
    case "rename_session": {
      const parsed = renameSessionInputSchema.parse(args);
      const currentName = getEffectiveSessionName(ctx.taskId);
      renameSession(currentName, parsed.display_name);
      const sanitized = parsed.display_name.replace(/[\s:]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 128) || currentName;
      updateTaskSessionName(ctx.taskId, sanitized);
      return jsonContent({ renamed: true, session_name: sanitized });
    }
    case "list_workers":
      return jsonContent({ workers: ctx.state.workers });
    case "list_models": {
      try {
        const out = execSync("agent models", {
          encoding: "utf-8",
          cwd: ctx.worktreeRoot,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const models: { id: string; display_name: string }[] = [];
        for (const line of out.split("\n")) {
          const t = line.trim();
          if (!t || t === "Available models") continue;
          const dash = t.indexOf(" - ");
          if (dash > 0) {
            const id = t.slice(0, dash).trim();
            const display_name = t.slice(dash + 3).trim();
            if (id) models.push({ id, display_name });
          }
        }
        return jsonContent({ models });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ...jsonContent({ error: `Failed to list models (is Cursor Agent in PATH?): ${msg}`, models: [] }),
          isError: true,
        };
      }
    }
    case "ask_user": {
      const parsed = askUserInputSchema.parse(args);
      return jsonContent({
        ask_user: true,
        message: parsed.message,
        note: "Surface this message to the user in Cursor or log.",
      });
    }
    case "finish_task": {
      const parsed = finishTaskInputSchema.parse(args);
      const branch = getTaskBranchName(ctx.taskId);
      const content = `# Task complete\n\n${parsed.summary}\n\nCompleted at: ${new Date().toISOString()}\n`;

      const stateDir = process.env.TASKPOD_STATE_DIR?.trim();
      if (stateDir && existsSync(join(stateDir, "ssh_target"))) {
        const sshTarget = readFileSync(join(stateDir, "ssh_target"), "utf-8").trim();
        const sshPortArg: string[] = [];
        const portPath = join(stateDir, "ssh_port");
        if (existsSync(portPath)) {
          const port = readFileSync(portPath, "utf-8").trim();
          if (port) sshPortArg.push("-p", port);
        }
        const worktreeEscaped = "'" + ctx.worktreeRoot.replace(/'/g, "'\"'\"'") + "'";
        const repoEscaped = "'" + ctx.repoRoot.replace(/'/g, "'\"'\"'") + "'";
        const mkdirAndWrite = spawnSync(
          "ssh",
          [...sshPortArg, sshTarget, `mkdir -p ${worktreeEscaped}/.taskpod && cat > ${worktreeEscaped}/.taskpod/DONE.md`],
          { input: content, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
        );
        if (mkdirAndWrite.status !== 0) {
          return {
            ...jsonContent({
              finished: true,
              merged: false,
              error: "Failed to write DONE.md on remote: " + (mkdirAndWrite.stderr?.trim() || String(mkdirAndWrite.status)),
            }),
            isError: true,
          };
        }
        const mergeResult = spawnSync("ssh", [...sshPortArg, sshTarget, `cd ${repoEscaped} && git merge ${branch} --no-edit`], {
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
        });
        markTaskCompleted(ctx.taskId);
        if (mergeResult.status === 0) {
          return jsonContent({
            finished: true,
            merged: true,
            branch,
            note: "Wrote .taskpod/DONE.md on remote. Merged branch " + branch + " into main repo. Task marked complete.",
          });
        }
        return jsonContent({
          finished: true,
          merged: false,
          merge_error: mergeResult.stderr?.trim() || String(mergeResult.status),
          branch,
          note: "Wrote .taskpod/DONE.md on remote. Task marked complete. Merge failed on remote.",
        });
      }

      const donePath = join(ctx.worktreeRoot, ".taskpod", "DONE.md");
      writeFileSync(donePath, content, "utf-8");
      const mergeResult = mergeWorktreeBranchIntoRepo(ctx.repoRoot, ctx.taskId);
      if (mergeResult.merged) {
        return jsonContent({
          finished: true,
          merged: true,
          branch,
          note:
            "Wrote .taskpod/DONE.md. Merged branch " +
            branch +
            " into main repo. Task marked complete; tmux session and worktree left for inspection or continuation.",
        });
      }
      return jsonContent({
        finished: true,
        merged: false,
        merge_error: mergeResult.error,
        branch,
        note:
          "Wrote .taskpod/DONE.md. Task marked complete. Merge of " +
          branch +
          " into main repo failed (e.g. conflicts or no commits). Worktree and tmux session left for inspection.",
      });
    }
    default:
      return { ...jsonContent({ error: `Unknown tool: ${name}` }), isError: true };
  }
}

export function buildSubmitContext(cwd: string): MainContext {
  const projectDir = getSubmitProjectDir(cwd);
  const repoRoot =
    projectDir.kind === "local" ? getRepoRoot(projectDir.path) : projectDir.path;
  const taskpodRoot = getRegistryRoot();
  return { mode: "main", repoRoot, taskpodRoot };
}

export function buildWorkerContext(cwd: string): WorktreeContext {
  const stateDir = process.env.TASKPOD_STATE_DIR?.trim();
  const remoteWorktree = process.env.TASKPOD_REMOTE_WORKTREE?.trim();
  const taskIdEnv = process.env.TASKPOD_TASK_ID?.trim();

  if (stateDir && remoteWorktree && taskIdEnv) {
    const descPath = join(stateDir, "description");
    const repoRootPath = join(stateDir, "repo_root");
    const description = existsSync(descPath) ? readFileSync(descPath, "utf-8") : "";
    const repoRoot = existsSync(repoRootPath) ? readFileSync(repoRootPath, "utf-8").trim() : remoteWorktree;
    const state = loadWorktreeStateFromDir(stateDir, taskIdEnv, description);
    const saveState = () => saveWorktreeStateToDir(stateDir, state);
    return {
      mode: "worktree",
      worktreeRoot: remoteWorktree,
      repoRoot,
      state,
      saveState,
      taskId: taskIdEnv,
      description,
    };
  }

  const worktreeRoot = findWorktreeRoot(cwd);
  if (!worktreeRoot) {
    throw new Error(
      "Not in an taskpod worktree. Open the task worktree folder (created by submit_task) and run the worker MCP from there."
    );
  }
  const taskIdPath = join(worktreeRoot, ".taskpod", "task_id");
  const descPath = join(worktreeRoot, ".taskpod", "description");
  const taskId = existsSync(taskIdPath) ? readFileSync(taskIdPath, "utf-8").trim() : "";
  const description = existsSync(descPath) ? readFileSync(descPath, "utf-8") : "";
  const state = loadWorktreeState(worktreeRoot, taskId, description);
  const saveState = () => saveWorktreeState(worktreeRoot, state);
  const repoRootPath = join(worktreeRoot, ".taskpod", "repo_root");
  const repoRoot = existsSync(repoRootPath) ? readFileSync(repoRootPath, "utf-8").trim() : worktreeRoot;
  return {
    mode: "worktree",
    worktreeRoot,
    repoRoot,
    state,
    saveState,
    taskId,
    description,
  };
}
