// SPDX-License-Identifier: Apache-2.0
/*
 * The getConnections page contract (blowhorn-mcp#70): statusSummary is counted over the same
 * filtered set as connections and totalCount. Each case runs the helper against a fixture page.
 */
import test from "node:test";
import assert from "node:assert";
import { checkConnectionsPage, judgeFilteredPage, pageShapeProblems, summaryTotal } from "../scripts/connections-summary.js";

const conn = (id, kind, status) => ({ id, kind, status });
const ALL = [conn("1", "gdrive", "connected"), conn("2", "gdrive", "disconnected"), conn("3", "youtube", "connected"), conn("4", "youtube", "connected"), conn("5", "instagram", "not found")];
const BUG_SUMMARY = { connected: 15, disconnected: 2, "not found": 1 };

/** A page built the way the contract says: filter, count the filtered set, then cut the page. */
function page(connections, { filter = () => true, page: pageNo = 0, pageSize = 50 } = {}) {
  const matched = connections.filter(filter);
  const statusSummary = {};
  for (const c of matched) statusSummary[c.status] = (statusSummary[c.status] ?? 0) + 1;
  return { connections: matched.slice(pageNo * pageSize, (pageNo + 1) * pageSize), totalCount: matched.length, page: pageNo, pageSize, statusSummary };
}

test("unfiltered: statusSummary sums to totalCount", () => {
  const result = checkConnectionsPage(page(ALL));
  assert.deepStrictEqual(result, { ok: true, problems: [], totalCount: 5, summaryTotal: 5, connections: 5 });
  assert.strictEqual(summaryTotal({ connected: 3, disconnected: 2 }), 5);
});

test("filtered with matches: statusSummary sums to totalCount, the filtered set only", () => {
  const filtered = page(ALL, { filter: (c) => c.kind === "youtube" });
  assert.deepStrictEqual(filtered.statusSummary, { connected: 2 });
  assert.strictEqual(checkConnectionsPage(filtered).ok, true);
  const unfiltered = page(ALL);
  assert.strictEqual(judgeFilteredPage(filtered, unfiltered).verdict, "pass");
});

test("a filtered page whose summary is the unfiltered one is rejected", () => {
  const unfiltered = page(ALL);
  const buggy = { ...page(ALL, { filter: (c) => c.kind === "youtube" }), statusSummary: unfiltered.statusSummary };
  const result = checkConnectionsPage(buggy);
  assert.strictEqual(result.ok, false);
  assert.match(result.problems[0], /statusSummary sums to 5 but totalCount is 2/);
  assert.strictEqual(judgeFilteredPage(buggy, unfiltered).verdict, "known-bug");
});

test("status and type filters follow the same rule", () => {
  const typed = ALL.map((c) => ({ ...c, type: c.kind === "gdrive" ? "storage" : "social" }));
  for (const filter of [(c) => c.status === "disconnected", (c) => c.type === "storage"]) {
    const filtered = page(typed, { filter });
    assert.strictEqual(checkConnectionsPage(filtered).ok, true);
    assert.strictEqual(summaryTotal(filtered.statusSummary), filtered.totalCount);
    const buggy = { ...filtered, statusSummary: page(typed).statusSummary };
    assert.strictEqual(checkConnectionsPage(buggy).ok, false);
    assert.strictEqual(judgeFilteredPage(buggy, page(typed)).verdict, "known-bug");
  }
});

test("empty match, the #70 shape: totalCount 0 with a non-zero summary is rejected", () => {
  const buggy = { connections: [], totalCount: 0, page: 0, pageSize: 50, statusSummary: BUG_SUMMARY };
  const result = checkConnectionsPage(buggy);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.summaryTotal, 18);
  assert.match(result.problems[0], /statusSummary sums to 18 but totalCount is 0/);
  const unfiltered = { connections: [], totalCount: 18, page: 0, pageSize: 50, statusSummary: BUG_SUMMARY };
  assert.strictEqual(judgeFilteredPage(buggy, unfiltered).verdict, "known-bug");
  assert.strictEqual(judgeFilteredPage(buggy, undefined).verdict, "known-bug", "an empty match with a positive summary is the bug even with no unfiltered page to compare");
});

test("an empty list with totalCount above 0 and a wrong summary fails, it is not the #70 skip", () => {
  const odd = { connections: [], totalCount: 3, page: 0, pageSize: 50, statusSummary: { connected: 18 } };
  assert.strictEqual(judgeFilteredPage(odd, undefined).verdict, "fail");
});

test("empty match: totalCount 0 with an omitted or all-zero summary is accepted", () => {
  const empty = { connections: [], totalCount: 0, page: 0, pageSize: 50 };
  for (const doc of [empty, { ...empty, statusSummary: {} }, { ...empty, statusSummary: { connected: 0, disconnected: 0 } }]) {
    const result = checkConnectionsPage(doc);
    assert.strictEqual(result.ok, true, JSON.stringify(doc));
    assert.strictEqual(judgeFilteredPage(doc, page(ALL)).verdict, "pass");
  }
  assert.strictEqual(page(ALL, { filter: (c) => c.kind === "tiktok" }).totalCount, 0);
  assert.strictEqual(checkConnectionsPage(page(ALL, { filter: (c) => c.kind === "tiktok" })).ok, true);
});

test("partial page: the summary sums to totalCount, not to the page length", () => {
  const first = page(ALL, { pageSize: 2 });
  assert.strictEqual(first.connections.length, 2);
  assert.strictEqual(checkConnectionsPage(first).ok, true);
  const second = page(ALL, { pageSize: 2, page: 1 });
  assert.strictEqual(summaryTotal(second.statusSummary), 5);
  assert.strictEqual(checkConnectionsPage(second).ok, true);
  // A summary counted from the current page alone is wrong whenever the page is partial.
  const fromPage = { ...first, statusSummary: { connected: 1, disconnected: 1 } };
  const result = checkConnectionsPage(fromPage);
  assert.strictEqual(result.ok, false);
  assert.match(result.problems[0], /sums to 2 but totalCount is 5/);
  assert.strictEqual(judgeFilteredPage(fromPage, page(ALL)).verdict, "fail", "a page-only summary is not the known Cloud defect");
});

test("a summary that does not sum to totalCount is never excused on an unfiltered page", () => {
  const bad = { ...page(ALL), statusSummary: { connected: 3 } };
  assert.strictEqual(checkConnectionsPage(bad).ok, false);
});

test("pages that break the schema are rejected, and the verdict is fail", () => {
  const good = page(ALL);
  const cases = {
    "no connections": (({ connections, ...rest }) => rest)(good),
    "no JSON at all": undefined,
    "negative totalCount": { ...good, totalCount: -1 },
    "fractional totalCount": { ...good, totalCount: 1.5 },
    "pageSize 0": { ...good, pageSize: 0 },
    "negative page": { ...good, page: -1 },
    "a non-integer count": { ...good, statusSummary: { connected: "5" } },
    "a negative count": { ...good, statusSummary: { connected: -1, disconnected: 6 } },
    "an array summary": { ...good, statusSummary: [5] },
    "not an object": "a string",
    "null": null,
  };
  for (const [name, doc] of Object.entries(cases)) {
    assert.strictEqual(checkConnectionsPage(doc).ok, false, name);
    assert.ok(pageShapeProblems(doc).length > 0, name);
    assert.strictEqual(judgeFilteredPage(doc, good).verdict, "fail", name);
  }
});

test("more connections on the page than totalCount fails", () => {
  const result = checkConnectionsPage({ connections: [conn("1", "a", "connected"), conn("2", "a", "connected")], totalCount: 1, page: 0, pageSize: 50 });
  assert.strictEqual(result.ok, false);
  assert.match(result.problems[0], /holds 2 connections but totalCount is 1/);
});

test("the result carries counts only, never a connection's fields", () => {
  const result = checkConnectionsPage(page([{ id: "secret-id", name: "secret name", kind: "youtube", status: "connected" }]));
  assert.ok(!JSON.stringify(result).includes("secret"));
});
