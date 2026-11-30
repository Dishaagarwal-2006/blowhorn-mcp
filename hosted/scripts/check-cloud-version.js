#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/*
 * Compares a live Cloud /api/system/version payload to a minimum version.
 * Production reports production-vX.Y.Z; staging reports staging-N or, while it
 * tracks its moving head, staging-latest. The
 * default URL is production Cloud. This script is the only place this
 * repository names that version endpoint, so listing files and skills can
 * point here instead of repeating the hostname.
 *
 *   node hosted/scripts/check-cloud-version.js --min 1.0.394
 *   node hosted/scripts/check-cloud-version.js --kind staging --min 6547
 *
 * Exit 0 when the live version is at least the minimum, 1 otherwise.
 * Prints the live version and the verdict; never prints secrets.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const PRODUCTION_URL = "https://cloud.layer5.io/api/system/version";
const STAGING_URL = "https://staging-cloud.layer5.io/api/system/version";

/**
 * Parse a Cloud version string of the kind's shape.
 * Production accepts production-vX.Y.Z or X.Y.Z and returns [major, minor, patch].
 * Staging accepts staging-N or N and returns [N], and staging-latest, which is the moving head of
 * staging and so newer than every numbered build: it returns [Infinity] and meets every numeric
 * floor. Only the full "staging-latest" is read; a bare "latest" is not a version.
 * Returns null when the string is not that kind.
 */
export function parseCloudVersion(kind, raw) {
  const text = String(raw ?? "").trim();
  if (kind === "production") {
    const m = text.match(/^(?:production-v)?(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  if (kind === "staging") {
    if (text === "staging-latest") return [Infinity];
    const m = text.match(/^(?:staging-)?(\d+)$/);
    if (!m) return null;
    return [Number(m[1])];
  }
  return null;
}

/** Compare two parsed versions of the same kind. Returns -1, 0 or 1. */
export function compareCloudVersion(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

/**
 * Verdict for a live payload against a minimum. `payload` is the JSON
 * object from /api/system/version. Does not fetch.
 */
export function assessCloudVersion({ kind, payload, min }) {
  const liveRaw = payload && typeof payload === "object" ? payload.version : undefined;
  const live = parseCloudVersion(kind, liveRaw);
  const expected = parseCloudVersion(kind, min);
  // A minimum is a build to reach, never the moving head: staging-latest would pass nothing but itself.
  if (!expected || !expected.every(Number.isFinite)) {
    return {
      ok: false,
      live: liveRaw,
      min,
      message: `minimum '${min}' is not a ${kind} Cloud version (production is X.Y.Z or production-vX.Y.Z; staging is N or staging-N, and a minimum must be numeric)`,
    };
  }
  if (liveRaw === undefined || liveRaw === "") {
    return { ok: false, live: liveRaw, min, message: "Cloud version response has no version field" };
  }
  if (!live) {
    return {
      ok: false,
      live: liveRaw,
      min,
      message: `live version '${liveRaw}' is not a ${kind} Cloud version`,
    };
  }
  if (compareCloudVersion(live, expected) < 0) {
    return {
      ok: false,
      live: liveRaw,
      min,
      message: `Cloud ${kind} version ${liveRaw} is below the minimum ${min}`,
    };
  }
  return {
    ok: true,
    live: liveRaw,
    min,
    message: `Cloud ${kind} version ${liveRaw} meets the minimum ${min}`,
  };
}

export function defaultUrl(kind) {
  return kind === "staging" ? STAGING_URL : PRODUCTION_URL;
}

/** Parse argv into { kind, min, url } or a usage error string. */
export function parseArgs(argv) {
  let kind = "production";
  let min;
  let url;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--kind") {
      kind = argv[++i];
    } else if (a === "--min") {
      min = argv[++i];
    } else if (a === "--url") {
      url = argv[++i];
    } else if (a === "--help" || a === "-h") {
      return { help: true };
    } else {
      return { error: `unknown argument: ${a}` };
    }
  }
  if (kind !== "production" && kind !== "staging") {
    return { error: `kind must be production or staging, not '${kind}'` };
  }
  if (!min) return { error: "--min is required" };
  return { kind, min, url: url || defaultUrl(kind) };
}

const USAGE = `usage: node hosted/scripts/check-cloud-version.js --min VERSION [--kind production|staging] [--url URL]
  production default URL: ${PRODUCTION_URL}
  staging default URL:    ${STAGING_URL}`;

export async function checkCloudVersion({ kind, min, url, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(url, { redirect: "error" });
  if (!res.ok) {
    return { ok: false, live: undefined, min, message: `GET ${url} returned HTTP ${res.status}` };
  }
  let payload;
  try {
    payload = await res.json();
  } catch {
    return { ok: false, live: undefined, min, message: `GET ${url} did not return JSON` };
  }
  return assessCloudVersion({ kind, payload, min });
}

async function main(argv = process.argv.slice(2), { write = (l) => process.stdout.write(`${l}\n`), fetchImpl = globalThis.fetch, exit = (c) => process.exit(c) } = {}) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    write(USAGE);
    return exit(0);
  }
  if (parsed.error) {
    write(`${parsed.error}\n${USAGE}`);
    return exit(1);
  }
  let result;
  try {
    result = await checkCloudVersion({ ...parsed, fetchImpl });
  } catch (err) {
    write(`could not reach ${parsed.url}: ${err?.message ?? err}`);
    return exit(1);
  }
  write(result.message);
  return exit(result.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
