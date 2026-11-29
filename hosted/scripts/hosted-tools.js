// SPDX-License-Identifier: Apache-2.0
/*
 * The exact tools/list the hosted smoke expects from Cloud, per environment
 * and Cloud version. The data is schemas/hosted-mcp-tools.json (the contract
 * is meshery/schemas docs/mcp-operation-contract.md, the x-mcp annotations).
 * Version parsing and comparison are check-cloud-version.js's, not repeated here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareCloudVersion, parseCloudVersion } from "./check-cloud-version.js";

const HOSTED = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TOOLS_CONTRACT = JSON.parse(readFileSync(path.join(HOSTED, "schemas", "hosted-mcp-tools.json"), "utf8"));

const freeze = (list) => Object.freeze([...list]);
/** The pre-U6 sets: the six reads, with getPlatformSessions optional. */
export const BELOW_FLOOR_REQUIRED = freeze(TOOLS_CONTRACT.belowFloor.required);
export const BELOW_FLOOR_OPTIONAL = freeze(TOOLS_CONTRACT.belowFloor.optional);
/** Tools that write: they need content:write and queue content for approval. */
export const WRITE_TOOLS = freeze(TOOLS_CONTRACT.operations.filter((o) => o.access === "write").map((o) => o.name));
/** The scope a write tool needs. */
export const WRITE_SCOPE = TOOLS_CONTRACT.operations.find((o) => o.access === "write")?.scope;

/**
 * { required, optional, atFloor, version } for `kind` ("production" or "staging") at the live
 * `versionRaw`, or { error } when the kind is unknown or the version cannot be parsed. There is
 * no loose default: an unreadable version is an error, never the pre-U6 or the U6 list.
 */
export function expectedToolsForCloudVersion(kind, versionRaw) {
  const floor = TOOLS_CONTRACT.floors[kind];
  if (!floor) return { error: `no tool floor is recorded for environment '${kind}'` };
  const live = parseCloudVersion(kind, versionRaw);
  if (!live) return { error: `Cloud ${kind} version ${JSON.stringify(versionRaw ?? null)} is not a ${kind} version (production is X.Y.Z or production-vX.Y.Z; staging is N or staging-N)` };
  const atFloor = compareCloudVersion(live, parseCloudVersion(kind, floor)) >= 0;
  const set = atFloor ? TOOLS_CONTRACT.atFloor : TOOLS_CONTRACT.belowFloor;
  return { required: freeze(set.required), optional: freeze(set.optional), atFloor, version: String(versionRaw).trim() };
}
