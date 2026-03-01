/**
 * Unit tests for worktree/PM input validation (Zod schemas).
 */

import {
  submitTaskInputSchema,
  createWorkerInputSchema,
  finishTaskInputSchema,
  renameSessionInputSchema,
} from "../shared/validation.js";

describe("validation", () => {
  describe("submitTaskInputSchema", () => {
    it("accepts valid submit_task input", () => {
      const result = submitTaskInputSchema.safeParse({
        description: "Add login API",
        repo_root: "/some/project",
      });
      expect(result.success).toBe(true);
    });

    it("rejects empty description", () => {
      const result = submitTaskInputSchema.safeParse({ description: "", repo_root: "/proj" });
      expect(result.success).toBe(false);
    });

    it("rejects missing repo_root", () => {
      const result = submitTaskInputSchema.safeParse({ description: "Task" });
      expect(result.success).toBe(false);
    });

    it("accepts optional task_id uuid", () => {
      const result = submitTaskInputSchema.safeParse({
        description: "Task",
        repo_root: "/some/project",
        task_id: "550e8400-e29b-41d4-a716-446655440000",
      });
      expect(result.success).toBe(true);
    });
  });

  describe("createWorkerInputSchema", () => {
    it("accepts prompt_file only", () => {
      const result = createWorkerInputSchema.safeParse({ name: "dev", prompt_file: "developer" });
      expect(result.success).toBe(true);
    });

    it("accepts prompt only", () => {
      const result = createWorkerInputSchema.safeParse({ name: "dev", prompt: "You are a developer." });
      expect(result.success).toBe(true);
    });

    it("rejects neither prompt nor prompt_file", () => {
      const result = createWorkerInputSchema.safeParse({ name: "dev" });
      expect(result.success).toBe(false);
    });

    it("rejects empty name", () => {
      const result = createWorkerInputSchema.safeParse({ name: "", prompt_file: "developer" });
      expect(result.success).toBe(false);
    });
  });

  describe("finishTaskInputSchema", () => {
    it("accepts valid summary", () => {
      const result = finishTaskInputSchema.safeParse({ summary: "Done." });
      expect(result.success).toBe(true);
    });

    it("rejects empty summary", () => {
      const result = finishTaskInputSchema.safeParse({ summary: "" });
      expect(result.success).toBe(false);
    });
  });

  describe("renameSessionInputSchema", () => {
    it("accepts valid display_name", () => {
      const result = renameSessionInputSchema.safeParse({ display_name: "Add login" });
      expect(result.success).toBe(true);
    });

    it("rejects empty display_name", () => {
      const result = renameSessionInputSchema.safeParse({ display_name: "" });
      expect(result.success).toBe(false);
    });

    it("rejects display_name over 128 chars", () => {
      const result = renameSessionInputSchema.safeParse({
        display_name: "a".repeat(129),
      });
      expect(result.success).toBe(false);
    });
  });
});
