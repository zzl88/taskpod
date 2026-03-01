/**
 * Input validation (Zod) for submit_task, create_worker, and other worktree/PM tools.
 */

import { z } from "zod";

export const submitTaskInputSchema = z.object({
  description: z.string().min(1),
  /** Git repo root where the task worktree will be created (e.g. ~/workspace/spendlens). Required. No tasks run under the taskpod repo unless that is the target. */
  repo_root: z.string().min(1),
  task_id: z.string().uuid().optional(),
});

export const listTasksInputSchema = z.object({
  /** Git repo root to list tasks from (e.g. ~/workspace/spendlens). Required. */
  repo_root: z.string().min(1),
});

export const forwardToWorkerInputSchema = z.object({
  worker_name: z.string().min(1),
  content: z.string(),
});

export const createWorkerInputSchema = z
  .object({
    name: z.string().min(1),
    /** System/role prompt for the worker. Use prompt_file to load from .taskpod/prompts/ (e.g. developer-agent-prompt.md) instead. */
    prompt: z.string().min(1).optional(),
    /** Optional. Filename in .taskpod/prompts/ (e.g. developer-agent-prompt.md, or shorthand: developer, reviewer, tester, generalist). Content used as worker prompt; optional prompt is appended. */
    prompt_file: z.string().min(1).optional(),
    /** Optional. Model id for this worker (e.g. gpt-5.3-codex, sonnet-4.6). Use list_models to see available ids. */
    model: z.string().min(1).optional(),
  })
  .refine((data) => data.prompt != null || data.prompt_file != null, {
    message: "At least one of prompt or prompt_file is required",
  });

export const askUserInputSchema = z.object({
  message: z.string(),
});

export const finishTaskInputSchema = z.object({
  summary: z.string().min(1),
});

export const renameSessionInputSchema = z.object({
  display_name: z.string().min(1).max(128),
});
