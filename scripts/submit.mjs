#!/usr/bin/env node
/**
 * Submit a task without Cursor: create worktree and register task.
 * Run from your main repo root: node scripts/submit.mjs "Task description"
 * Or after npm install (from any dir): npx taskpod-mcp submit "Task description"
 */

import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { getRepoRoot, createWorktree } from "../dist/worktree.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const cwd = process.cwd();

function main() {
  const args = process.argv.slice(2);
  const description = args.join(" ").trim();
  if (!description) {
    console.error("Usage: node scripts/submit.mjs \"<task description>\"");
    console.error("Example: node scripts/submit.mjs \"Implement login API\"");
    process.exit(1);
  }

  try {
    const repoRoot = getRepoRoot(cwd);
    const { task_id, worktree_path, branch } = createWorktree(repoRoot, description);
    console.log(JSON.stringify({ task_id, worktree_path, branch }, null, 2));
    console.error("");
    console.error("Task created. To run the PM agent in this worktree:");
    console.error(`  cd ${worktree_path}`);
    console.error("  npm run dev:pm");
    console.error("  (or: npm run start:pm after npm run build)");
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

main();
