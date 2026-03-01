#!/usr/bin/env node
/**
 * Headless PM agent: runs the PM loop (LLM + PM tools) in-process. No Cursor UI.
 * Run from a task worktree: npm run dev:project-manager (or tsx src/worker/pm-agent.ts)
 * Requires OPENAI_API_KEY (or OPENAI_BASE_URL for alternate API).
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import {
  buildWorkerContext,
  getToolDefinitionsForMode,
  handleToolCallForMode,
  type WorktreeContext,
} from "../shared/tools-mode.js";
import type { ToolDef, ToolResult } from "../shared/tools-mode.js";

const DEFAULT_MODEL = "gpt-4o-mini";
const TICK_SLEEP_MS = 30_000;

function loadSystemPrompt(worktreeRoot: string): string {
  const path = join(worktreeRoot, "project-manager-agent-prompt.md");
  if (!existsSync(path)) {
    return `You are the Project Manager (PM) agent for taskpod. Use the provided tools to orchestrate workers: list_models, list_workers, get_worker_outputs, create_worker, forward_to_worker, ask_user. Use list_models to see available models; pass model to create_worker to run a worker with a specific model. Be conservative and escalate to the user when uncertain.`;
  }
  return readFileSync(path, "utf-8");
}

function toolDefsToOpenAI(tools: ToolDef[]): unknown[] {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}

function toolResultToText(result: ToolResult): string {
  const parts = result.content?.filter((c) => c.type === "text").map((c) => (c as { text: string }).text) ?? [];
  return parts.join("\n") + (result.isError ? "\n(Error)" : "");
}

async function chatWithTools(
  apiKey: string,
  model: string,
  messages: { role: string; content: string | null; name?: string; tool_call_id?: string }[],
  toolsOpenAI: unknown[]
): Promise<{ content: string | null; tool_calls?: { id: string; name: string; arguments: string }[] }> {
  const base = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  const body: Record<string, unknown> = {
    model,
    messages,
  };
  if (toolsOpenAI.length > 0) {
    body.tools = toolsOpenAI;
    body.tool_choice = "auto";
  }
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`LLM API error ${res.status}: ${err}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id: string; function?: { name: string; arguments: string } }>;
      };
    }>;
  };
  const msg = data.choices?.[0]?.message;
  if (!msg) throw new Error("No message in LLM response");
  const tool_calls = msg.tool_calls?.map((tc) => ({
    id: tc.id,
    name: tc.function?.name ?? "",
    arguments: tc.function?.arguments ?? "{}",
  }));
  return { content: msg.content ?? null, tool_calls };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runAgent(ctx: WorktreeContext, apiKey: string, model: string): Promise<void> {
  const toolDefs = getToolDefinitionsForMode("worktree");
  const toolsOpenAI = toolDefsToOpenAI(toolDefs);
  const systemPrompt = loadSystemPrompt(ctx.worktreeRoot);

  const messages: { role: string; content: string | null; name?: string; tool_call_id?: string }[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: `Task: ${ctx.description}\nTask ID: ${ctx.taskId}\n\nYou are the PM agent. First design and architect (plan which workers you need). Then create those workers with create_worker. Then periodically use get_worker_outputs and direct workers with forward_to_worker. Use ask_user when you need human input. Start now.`,
    },
  ];

  let turns = 0;
  const maxTurnsPerTick = 20;

  while (true) {
    const response = await chatWithTools(apiKey, model, messages, toolsOpenAI);

    if (response.content) {
      process.stderr.write(`[PM] ${response.content.slice(0, 200)}${response.content.length > 200 ? "..." : ""}\n`);
    }

    if (response.tool_calls?.length) {
      const assistantMsg: Record<string, unknown> = {
        role: "assistant",
        content: response.content ?? null,
        tool_calls: response.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
      messages.push(assistantMsg as (typeof messages)[0]);
      for (const tc of response.tool_calls) {
        let args: unknown = {};
        try {
          args = JSON.parse(tc.arguments);
        } catch {
          // ignore
        }
        const result = handleToolCallForMode(ctx, tc.name, args);
        const text = toolResultToText(result);
        messages.push({ role: "tool", content: text, tool_call_id: tc.id });
      }
      turns++;
      if (turns >= maxTurnsPerTick) {
        process.stderr.write("[PM] Max turns per tick; sleeping.\n");
        turns = 0;
        await sleep(TICK_SLEEP_MS);
        messages.push({
          role: "user",
          content: "Next tick. Check worker outputs and continue.",
        });
      }
      continue;
    }

    turns = 0;
    process.stderr.write("[PM] Idle; sleeping.\n");
    await sleep(TICK_SLEEP_MS);
    messages.push({
      role: "user",
      content: "Next tick: call get_worker_outputs (and list_workers if needed), then decide and use forward_to_worker or ask_user as appropriate.",
    });
  }
}

function main(): void {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.error("OPENAI_API_KEY is required for headless PM agent.");
    process.exit(1);
  }
  const model = process.env.TASKPOD_PM_MODEL ?? DEFAULT_MODEL;

  try {
    const worktreeCwd = process.env.TASKPOD_WORKTREE ?? process.cwd();
    const ctx = buildWorkerContext(worktreeCwd);
    process.stderr.write(`[PM agent] Worktree ${ctx.worktreeRoot}, task ${ctx.taskId}\n`);
    runAgent(ctx, apiKey, model).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();
