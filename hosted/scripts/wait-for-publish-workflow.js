#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/*
 * After `gh workflow run publish.yml`, wait until that version's run
 * finishes and exit 0 only when it succeeded. Used by make cut-release
 * before the local hosted-smoke-login gate.
 *
 *   node hosted/scripts/wait-for-publish-workflow.js --repo blowhorn-ai/blowhorn-mcp --version 1.2.0
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

export function parseArgs(argv) {
  const out = { repo: "blowhorn-ai/blowhorn-mcp", version: undefined, since: undefined, timeoutMs: 45 * 60 * 1000, intervalMs: 10_000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") out.repo = argv[++i];
    else if (a === "--version") out.version = argv[++i];
    else if (a === "--since") out.since = argv[++i];
    else if (a === "--timeout-ms") out.timeoutMs = Number(argv[++i]);
    else if (a === "--interval-ms") out.intervalMs = Number(argv[++i]);
    else return { error: `unknown argument: ${a}` };
  }
  if (!out.version || !/^\d+\.\d+\.\d+$/.test(out.version)) {
    return { error: "version must be plain X.Y.Z (--version)" };
  }
  return out;
}

/**
 * Prefer a run whose title names this version; otherwise the newest run
 * created at or after `since` (with a one-minute skew). Dispatch inputs are
 * not in `gh run list`, so `since` is how cut-release binds to the run it
 * just started.
 */
export function pickRun(runs, { version, since } = {}) {
  let list = [...(runs || [])];
  if (since) {
    const t = Date.parse(since) - 60_000;
    list = list.filter((r) => Date.parse(r.createdAt || 0) >= t);
  }
  const named = version
    ? list.filter((r) => `${r.displayTitle || ""} ${r.name || ""}`.includes(version) || `${r.displayTitle || ""}`.includes(`v${version}`))
    : [];
  const pool = named.length ? named : list;
  if (!pool.length) return null;
  pool.sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  return pool[0];
}

export function runIsDone(run) {
  const status = (run && run.status) || "";
  return status === "completed";
}

export function runSucceeded(run) {
  return runIsDone(run) && (run.conclusion === "success");
}

async function ghJson(args, { exec = execFileAsync } = {}) {
  const { stdout } = await exec("gh", args, { encoding: "utf8" });
  return JSON.parse(stdout);
}

export async function waitForPublishWorkflow({
  repo,
  version,
  since,
  timeoutMs,
  intervalMs,
  exec = execFileAsync,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  write = (l) => process.stdout.write(`${l}\n`),
} = {}) {
  const deadline = now() + timeoutMs;
  const listArgs = [
    "run", "list",
    "--repo", repo,
    "--workflow", "publish.yml",
    "--limit", "20",
    "--json", "databaseId,status,conclusion,displayTitle,name,createdAt,url",
  ];
  let run;
  while (now() < deadline) {
    const runs = await ghJson(listArgs, { exec });
    run = pickRun(runs, { version, since });
    if (run && runIsDone(run)) break;
    if (run) write(`publish.yml ${run.url || run.databaseId} is ${run.status}; waiting`);
    else write(`waiting for publish.yml for v${version} to appear`);
    await sleep(intervalMs);
  }
  if (!run) {
    write(`timed out waiting for publish.yml for v${version}`);
    return 1;
  }
  if (!runIsDone(run)) {
    write(`timed out waiting for publish.yml ${run.url || run.databaseId} to finish`);
    return 1;
  }
  if (!runSucceeded(run)) {
    write(`publish.yml ${run.url || run.databaseId} concluded ${run.conclusion || run.status}; the release is failed and must be fixed. Do not recut the published version.`);
    return 1;
  }
  write(`publish.yml succeeded: ${run.url || run.databaseId}`);
  return 0;
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    process.exit(1);
  }
  process.exit(await waitForPublishWorkflow(parsed));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
