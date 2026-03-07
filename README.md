# Taskpod MCP Server

**Taskpod** runs **task-scoped multi-agent workflows**: one git worktree per task, a **PM agent** that designs and orchestrates **worker agents** in tmux.

**Flow:** Submit a task → PM agent starts in the task worktree → PM **designs/architects** (plans and breaks down the task) → PM **creates worker agents** in tmux (each with a name and prompt) → PM **gets prompted to check** worker outputs (by the submit MCP ticker) and **decides next steps**, sending instructions via `forward_to_worker` and escalating with `ask_user` when needed.

## Requirements

- Node.js 20+
- **tmux** (for worktree/PM flow)
- Git with worktree support

## Quick Start

**Submit a task** for a project (worktree is created in that project's repo). You must pass the **project path** (`repo_root`). No tasks run under the taskpod repo unless you target it explicitly (e.g. when updating taskpod itself).

```bash
npm install
npm run build
# Optional: for headless PM agent
export OPENAI_API_KEY=sk-...

# CLI: set TASKPOD_PROJECT_DIR or TASKPOD_PROJECT_ROOT to the target repo, then submit
export TASKPOD_PROJECT_DIR=~/workspace/spendlens
# or for remote: export TASKPOD_PROJECT_DIR=ssh://user@host/workspaces/proj
npm run submit -- "Implement login API"
# or: node dist/index.js submit "Implement login API"
```

Via MCP, call `submit_task` with **`repo_root`** required (e.g. `repo_root: "~/workspace/spendlens"` or `repo_root: "ssh://user@host/workspaces/proj"`).

Output: JSON with `task_id`, `worktree_path`, `branch`, `worker_mcp_url`. The worker MCP HTTP server and PM agent run in tmux window 0. Attach to watch: `tmux attach -t <session>` (session is `taskpod-<short_id>` until the PM calls `rename_session` with a friendly name).

**Connect the PM agent to the worker MCP:** The worker MCP URL is per task (e.g. `http://localhost:9916`) and is in the PM's task message. The PM connects via HTTP (e.g. curl): call **initialize** first; the server returns the session ID in the response; the PM must **capture** it and send it in the **`MCP-Session-Id`** header on all subsequent requests (`tools/list`, `tools/call`). No Cursor Settings or MCP client configuration—the PM uses the URL from its task message.

The PM agent will:
1. **Design/architect** — break down the task and decide which workers to create.
2. **Optionally rename the tmux session** — call `rename_session` with a short name (e.g. from the task description) so `tmux list-sessions` is readable.
3. **Create workers** — call `create_worker` for each (e.g. developer, reviewer); each gets a new pane in the same window.
4. **Get prompted to check** — The submit MCP ticker sends `/wake` when it sees no agent activity; when prompted, call `get_worker_outputs`, then direct workers via `forward_to_worker` or escalate with `ask_user`.
5. **Finish** — call `finish_task` with a summary when done; task is marked completed and tmux session is left running for inspection or continuation.

**Two MCPs:**

- **Submit** (`npm run start:submit`): from the **main repo**. Tools: `submit_task`, `list_tasks`. Ticker runs when using HTTP (submit mode) to poll for DONE.md and send `/tick` or `/wake` to the worker MCP.
- **Worker** (`npm run start:worker`): from a **task worktree**. Tools: `get_worker_outputs`, `forward_to_worker`, `create_worker`, `list_models`, `list_workers`, `ask_user`, `rename_session`, `finish_task`. Used by the PM agent. Use **list_models** to see available models; pass **model** to **create_worker** to run a worker with a specific model.

**Project path / dir:** `submit_task` and `list_tasks` **require** **`repo_root`** (the git repo where worktrees live). It may be a **local path** (e.g. `~/workspace/spendlens`) or a **remote dir** in the form **`ssh://[user@]host/path`** or SCP-style **`[user@]host:path`**. For the CLI, set **`TASKPOD_PROJECT_DIR`** (preferred) or **`TASKPOD_PROJECT_ROOT`** so the command targets that project. No task is run under the taskpod repo unless you pass its path.

**Single registry in taskpod install dir:** The task registry is a single file at **taskpod install dir** `.taskpod/registry.json` (not in each project). All tasks from all projects are listed there. The working directory (e.g. `~/workspace/spendlens`) is never written with a registry; only the taskpod install directory (e.g. `~/workspace/taskpod`) holds `.taskpod/registry.json`. Set **`TASKPOD_INSTALL_ROOT`** when running the submit MCP from another workspace so the registry and ticker use the correct taskpod path.

**Worker MCP runs from taskpod:** The worker MCP server (`node dist/index-http.js`) and headless PM run from the **taskpod install** directory (the one that contains `dist/`), not from the target project. When you run `npm run submit` from the taskpod repo, that directory is used automatically. When you use the submit MCP from another workspace (e.g. Cursor opened on a different project), set **`TASKPOD_INSTALL_ROOT`** to the taskpod repo path (e.g. `~/workspace/taskpod`) so the tmux pane starts the worker MCP from the correct place.

**Remote project (run taskpod locally, project on SSH host):** You can run taskpod **locally** and point at a project on a remote host. Set **`TASKPOD_PROJECT_DIR=ssh://[user@]host/path`** (or `user@host:/path`). When you submit a task, the **worktree is created on the remote** via SSH (git worktree add and .taskpod files written over SSH). The **remote only needs git and a shell**—taskpod and Node are not required on the remote. The **PM and all workers run locally** in your local tmux; they use **SSH MCP** (or equivalent) to edit files and run commands on the remote project. No tunnel is needed—the Worker MCP runs locally at `http://localhost:<port>`.

**Remote SSH / Dev Container (taskpod inside remote):** When Cursor (or VS Code) is connected via **SSH** or **Dev Container**, the MCP and CLI run inside the remote environment. Use paths **as seen in that environment** (e.g. `/workspaces/spendlens`, `/workspaces/taskpod`). Set **`TASKPOD_PROJECT_ROOT`** to the target project’s git root in the remote (e.g. `TASKPOD_PROJECT_ROOT=/workspaces/spendlens`). Set **`TASKPOD_INSTALL_ROOT`** to the taskpod install path in the remote if you’re not running from the taskpod directory (e.g. `TASKPOD_INSTALL_ROOT=/workspaces/taskpod`). The project directory must be a **git repository** inside the remote (clone or mount with `.git` so `git rev-parse --show-toplevel` works).

**Worker MCP over HTTP (Streamable HTTP):** The worker MCP uses the MCP Streamable HTTP transport. Clients must send **`Accept: application/json, text/event-stream`** and **`Content-Type: application/json`** on POST requests. **Normal session flow:** Call **initialize** first; the server returns the session ID in the response. The client must send that session ID in the **`MCP-Session-Id`** header on all subsequent requests (`tools/list`, `tools/call`). Worker MCP is per task on a task-specific port; the PM uses the URL from its task message. Sending **`MCP-Protocol-Version: 2025-03-26`** (or a supported version) is optional.

**Dev (no build):** `tsx src/index.ts submit` / `tsx src/index.ts worker`. Headless PM: `npm run dev:project-manager` from a task worktree (requires `OPENAI_API_KEY`).

Prompts live in **specialists/** (repo root): `project-manager-agent-prompt.md` and role prompts (`developer-agent-prompt.md`, `reviewer-agent-prompt.md`, `tester-agent-prompt.md`, `generalist-agent-prompt.md`, etc.) are copied into each worktree's `.taskpod/prompts/` for `create_worker`'s `prompt_file`.

## Project Layout

Source is grouped by MCP:

- **`src/submit/`** — Submit MCP: `task-ticker.ts` (polls for DONE.md, sends /tick and /wake).
- **`src/worker/`** — Worker MCP: `worktree-state.ts` (per-task state), `pm-agent.ts` (headless PM).
- **`src/shared/`** — Shared by both MCPs: `worktree.ts`, `worktree-types.ts`, `project-dir.ts` (parse local/remote project path), `remote-bootstrap.ts` (SSH worktree bootstrap), `task-registry.ts`, `tmux.ts`, `validation.ts`, `tools-mode.ts`, `server.ts`.
- **Entry points:** `src/index.ts` (stdio), `src/index-http.ts` (HTTP).
- **Prompts:** `specialists/` (repo root).

## Tests

```bash
npm test
```

Unit tests cover task registry, worktree tools, validation, and tool handlers without the MCP SDK.

## SDK Compatibility

The server tries:

1. `Server` + `setRequestHandler(ListToolsRequestSchema, CallToolRequestSchema)`
2. `McpServer` + `.tool(name, description, schema, handler)`

If your `@modelcontextprotocol/sdk` version uses different exports, adjust the dynamic import in `src/shared/server.ts`.
