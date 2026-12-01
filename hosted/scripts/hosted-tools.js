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
/** Tools that write: they need content:write (a content item saved for the person's schedule, or a file upload). */
export const WRITE_TOOLS = freeze(TOOLS_CONTRACT.operations.filter((o) => o.access === "write").map((o) => o.name));
/** The scope a write tool needs. */
export const WRITE_SCOPE = TOOLS_CONTRACT.operations.find((o) => o.access === "write")?.scope;
/** The tool that publishes the media limits and the caller's Drive connections. */
export const MEDIA_QUOTA_TOOL = "getMediaAssetQuota";
/** The tool that starts a media upload. */
export const MEDIA_CREATE_TOOL = "createMediaAsset";

/**
 * { required, optional, floor, version } for `kind` ("production" or "staging") at the live
 * `versionRaw`, or { error } when the kind is unknown or the version cannot be parsed. `floor` is
 * the name of the highest floor the live version meets, or null below the first one. There is no
 * loose default: an unreadable version is an error, never one of the lists. staging-latest is
 * newer than every numbered staging build, so it gets the highest floor.
 */
export function expectedToolsForCloudVersion(kind, versionRaw) {
  const floors = kind === "production" || kind === "staging" ? TOOLS_CONTRACT.floors : [];
  if (!floors.length) return { error: `no tool floor is recorded for environment '${kind}'` };
  const live = parseCloudVersion(kind, versionRaw);
  if (!live) return { error: `Cloud ${kind} version ${JSON.stringify(versionRaw ?? null)} is not a ${kind} version (production is X.Y.Z or production-vX.Y.Z; staging is N, staging-N or staging-latest)` };
  const met = floors.filter((f) => compareCloudVersion(live, parseCloudVersion(kind, f[kind])) >= 0).at(-1);
  const set = met ?? TOOLS_CONTRACT.belowFloor;
  return { required: freeze(set.required), optional: freeze(set.optional), floor: met?.name ?? null, version: String(versionRaw).trim() };
}

/** The lowest version of `kind` at which a tool is required, as the floor lists it, or undefined when no floor requires it. */
export function floorVersionRequiring(kind, tool) {
  return TOOLS_CONTRACT.floors.find((f) => f.required.includes(tool))?.[kind];
}
