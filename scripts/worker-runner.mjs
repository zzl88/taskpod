#!/usr/bin/env node
/**
 * Worker runner: runs in a tmux window per worker. Reads prompt from
 * .taskpod/workers/<name>/prompt and inbox from .taskpod/workers/<name>/inbox.
 * Writes response to .taskpod/workers/<name>/last_output and stdout.
 * Stub: echoes input to output; replace with LLM call if desired.
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";

const [worktreeRoot, workerName] = process.argv.slice(2);
if (!worktreeRoot || !workerName) {
  console.error("Usage: node worker-runner.mjs <worktreeRoot> <workerName>");
  process.exit(1);
}

const TASKPOD_DIR = ".taskpod";
const WORKERS = "workers";

function path(...parts) {
  return join(worktreeRoot, TASKPOD_DIR, WORKERS, workerName, ...parts);
}

function readPrompt() {
  const p = path("prompt");
  if (!existsSync(p)) return "";
  return readFileSync(p, "utf-8");
}

function readInbox() {
  const p = path("inbox");
  if (!existsSync(p)) return "";
  return readFileSync(p, "utf-8");
}

function clearInbox() {
  const p = path("inbox");
  if (existsSync(p)) writeFileSync(p, "", "utf-8");
}

function writeOutput(content) {
  const p = path("last_output");
  writeFileSync(p, content, "utf-8");
  console.log(content);
}

// Stub: echo input as output. Replace with actual LLM call using prompt as system message.
function processInput(prompt, input) {
  return `[${workerName}] (prompt length: ${prompt.length} chars)\n\nInput:\n${input}\n\n(Stub: no LLM; replace worker-runner with real agent.)`;
}

const prompt = readPrompt();
console.error(`Worker ${workerName} started. Prompt loaded: ${prompt.length} chars. Waiting for inbox...`);

const pollMs = 2000;
function loop() {
  const input = readInbox().trim();
  if (input) {
    clearInbox();
    const output = processInput(prompt, input);
    writeOutput(output);
  }
  setTimeout(loop, pollMs);
}
loop();
