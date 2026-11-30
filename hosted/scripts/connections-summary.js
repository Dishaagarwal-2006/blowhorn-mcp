// SPDX-License-Identifier: Apache-2.0
/*
 * The getConnections page contract, as code (blowhorn-mcp#70).
 *
 * schemas/get-connections-page.schema.json holds the shape; JSON Schema cannot say that
 * statusSummary sums to totalCount, so this does. The invariant: when statusSummary is present,
 * its values sum to totalCount, because it is counted over the same filtered set as the list and
 * totalCount, not over the current page and not over the unfiltered connections. A kind, status
 * or type filter that matches nothing therefore answers totalCount 0 with the summary omitted or
 * all zeros.
 *
 * Cloud owns the fix for the known defect (its summary ignores the filters). This only judges
 * what the hosted surface returns; it never rewrites an answer.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Validator } from "@cfworker/json-schema";

const HOSTED = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONNECTIONS_PAGE_SCHEMA = JSON.parse(readFileSync(path.join(HOSTED, "schemas", "get-connections-page.schema.json"), "utf8"));
const validator = new Validator(CONNECTIONS_PAGE_SCHEMA);

/** The sum of a statusSummary's values; 0 for an omitted summary. */
export function summaryTotal(summary) {
  return Object.values(summary ?? {}).reduce((sum, n) => sum + n, 0);
}

/** The page's problems against the schema alone, as strings (empty when it is a valid page). */
export function pageShapeProblems(page) {
  if (page === undefined) return ["(root) the tool result carried no JSON page"];
  const result = validator.validate(page);
  return result.valid ? [] : result.errors.map((e) => `${e.instanceLocation} ${e.error}`);
}

/**
 * Whether `page` honors the contract. Returns { ok, problems, totalCount, summaryTotal, connections }:
 * `problems` is empty when the shape is valid and, with a statusSummary present, its values sum to
 * totalCount. totalCount, summaryTotal and connections are counts only, null when the page has no
 * usable value, and never carry a connection's fields.
 */
export function checkConnectionsPage(page) {
  const shape = pageShapeProblems(page);
  const summary = page?.statusSummary;
  const counts = {
    totalCount: Number.isInteger(page?.totalCount) ? page.totalCount : null,
    summaryTotal: summary && typeof summary === "object" && !Array.isArray(summary) ? summaryTotal(summary) : null,
    connections: Array.isArray(page?.connections) ? page.connections.length : null,
  };
  if (shape.length) return { ok: false, problems: [`not a valid getConnections page: ${shape.join("; ")}`], ...counts };
  const problems = [];
  if (counts.summaryTotal !== null && counts.summaryTotal !== counts.totalCount) {
    problems.push(`statusSummary sums to ${counts.summaryTotal} but totalCount is ${counts.totalCount}; the summary must count the same filtered set as totalCount`);
  }
  if (counts.connections > counts.totalCount) problems.push(`the page holds ${counts.connections} connections but totalCount is ${counts.totalCount}`);
  return { ok: problems.length === 0, problems, ...counts };
}

const sameSummary = (a, b) => {
  const left = Object.entries(a ?? {}).filter(([, n]) => n !== 0);
  const right = Object.entries(b ?? {}).filter(([, n]) => n !== 0);
  return left.length === right.length && left.every(([key, n]) => b?.[key] === n);
};

/**
 * Judges a page answered to a filtered call (kind, status or type set), given the page the same
 * caller got with no filter. verdict is:
 *   "pass"      the contract holds;
 *   "known-bug" a valid page whose summary does not sum to totalCount where the filter matched
 *               nothing (totalCount 0 or an empty list), or where the summary is the unfiltered one:
 *               the defect blowhorn-mcp#70 reports, which Cloud still has to fix;
 *   "fail"      any other shape or inconsistency.
 * The unfiltered page is judged by checkConnectionsPage alone: an inconsistency there is never "known".
 */
export function judgeFilteredPage(page, unfilteredPage) {
  const checked = checkConnectionsPage(page);
  if (checked.ok) return { verdict: "pass", ...checked };
  // A page that breaks the schema is never the known defect; only a valid page with a wrong summary can be.
  if (pageShapeProblems(page).length) return { verdict: "fail", ...checked };
  // The shape is valid, so what is wrong is the summary (or a list longer than totalCount).
  const summaryWrong = checked.summaryTotal !== checked.totalCount && checked.connections <= checked.totalCount;
  const matchedNothing = checked.totalCount === 0 || checked.connections === 0;
  const isUnfilteredSummary = Boolean(unfilteredPage?.statusSummary) && sameSummary(page.statusSummary, unfilteredPage.statusSummary);
  if (summaryWrong && checked.summaryTotal > 0 && (matchedNothing || isUnfilteredSummary)) return { verdict: "known-bug", ...checked };
  return { verdict: "fail", ...checked };
}
