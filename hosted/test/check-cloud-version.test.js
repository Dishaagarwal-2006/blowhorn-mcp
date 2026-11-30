// SPDX-License-Identifier: Apache-2.0
/*
 * Holds hosted/scripts/check-cloud-version.js to its version shapes and
 * verdicts. Network is a mock fetch; nothing here contacts Cloud.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  assessCloudVersion,
  checkCloudVersion,
  compareCloudVersion,
  defaultUrl,
  parseArgs,
  parseCloudVersion,
} from "../scripts/check-cloud-version.js";

test("parseCloudVersion accepts production-v and plain X.Y.Z", () => {
  assert.deepEqual(parseCloudVersion("production", "production-v1.0.394"), [1, 0, 394]);
  assert.deepEqual(parseCloudVersion("production", "1.0.394"), [1, 0, 394]);
  assert.equal(parseCloudVersion("production", "staging-6547"), null);
  assert.equal(parseCloudVersion("production", "v1.0.394"), null);
  assert.equal(parseCloudVersion("production", ""), null);
});

test("parseCloudVersion accepts staging-N and plain N", () => {
  assert.deepEqual(parseCloudVersion("staging", "staging-6547"), [6547]);
  assert.deepEqual(parseCloudVersion("staging", "6547"), [6547]);
  assert.equal(parseCloudVersion("staging", "production-v1.0.394"), null);
  assert.equal(parseCloudVersion("staging", "1.0.394"), null);
});

test("parseCloudVersion reads staging-latest as newer than every numbered staging build, and nothing else like it", () => {
  assert.deepEqual(parseCloudVersion("staging", "staging-latest"), [Infinity]);
  assert.deepEqual(parseCloudVersion("staging", " staging-latest\n"), [Infinity]);
  assert.equal(compareCloudVersion(parseCloudVersion("staging", "staging-latest"), parseCloudVersion("staging", "staging-999999")), 1);
  assert.equal(compareCloudVersion(parseCloudVersion("staging", "staging-latest"), parseCloudVersion("staging", "staging-latest")), 0);
  for (const bad of ["latest", "staging-Latest", "staging-latest2", "staging-latest-1", "staging-", "staging-1.0", "staging-latestt", "", undefined, null]) {
    assert.equal(parseCloudVersion("staging", bad), null, String(bad));
  }
  assert.equal(parseCloudVersion("production", "staging-latest"), null, "production never reads staging-latest");
  assert.equal(parseCloudVersion("production", "production-vlatest"), null);
});

test("compareCloudVersion orders by component", () => {
  assert.equal(compareCloudVersion([1, 0, 394], [1, 0, 394]), 0);
  assert.equal(compareCloudVersion([1, 0, 395], [1, 0, 394]), 1);
  assert.equal(compareCloudVersion([1, 0, 393], [1, 0, 394]), -1);
  assert.equal(compareCloudVersion([1, 1, 0], [1, 0, 999]), 1);
  assert.equal(compareCloudVersion([6547], [6546]), 1);
});

test("assessCloudVersion meets, misses and rejects a bad payload", () => {
  const meet = assessCloudVersion({ kind: "production", payload: { version: "production-v1.0.394" }, min: "1.0.394" });
  assert.equal(meet.ok, true);
  assert.match(meet.message, /meets the minimum/);

  const above = assessCloudVersion({ kind: "production", payload: { version: "production-v1.0.400" }, min: "production-v1.0.394" });
  assert.equal(above.ok, true);

  const below = assessCloudVersion({ kind: "production", payload: { version: "production-v1.0.390" }, min: "1.0.394" });
  assert.equal(below.ok, false);
  assert.match(below.message, /below the minimum/);

  const badMin = assessCloudVersion({ kind: "production", payload: { version: "production-v1.0.394" }, min: "staging-1" });
  assert.equal(badMin.ok, false);
  assert.match(badMin.message, /is not a production Cloud version/);

  const missing = assessCloudVersion({ kind: "production", payload: {}, min: "1.0.394" });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /no version field/);

  const stagingOk = assessCloudVersion({ kind: "staging", payload: { version: "staging-6547" }, min: "6540" });
  assert.equal(stagingOk.ok, true);

  const latest = assessCloudVersion({ kind: "staging", payload: { version: "staging-latest" }, min: "6568" });
  assert.equal(latest.ok, true);
  assert.match(latest.message, /staging-latest meets the minimum 6568/);

  // The minimum is a build to reach: the moving head is not one, so it is refused rather than passing nothing but itself.
  const latestMin = assessCloudVersion({ kind: "staging", payload: { version: "staging-6547" }, min: "staging-latest" });
  assert.equal(latestMin.ok, false);
  assert.match(latestMin.message, /minimum 'staging-latest' is not a staging Cloud version/);

  // Unreadable live versions still fail closed.
  for (const version of ["latest", "staging-", "staging-latest-2", "production-v1.0.405"]) {
    const bad = assessCloudVersion({ kind: "staging", payload: { version }, min: "6568" });
    assert.equal(bad.ok, false, version);
    assert.match(bad.message, /is not a staging Cloud version/);
  }
  const prod = assessCloudVersion({ kind: "production", payload: { version: "staging-latest" }, min: "1.0.405" });
  assert.equal(prod.ok, false);
});

test("parseArgs requires --min and defaults the production URL", () => {
  assert.equal(parseArgs([]).error, "--min is required");
  assert.deepEqual(parseArgs(["--min", "1.0.394"]), {
    kind: "production",
    min: "1.0.394",
    url: defaultUrl("production"),
  });
  assert.equal(parseArgs(["--kind", "staging", "--min", "12"]).url, defaultUrl("staging"));
  assert.equal(parseArgs(["--kind", "other", "--min", "1"]).error.includes("kind must be"), true);
  assert.equal(parseArgs(["--help"]).help, true);
});

test("checkCloudVersion uses the mock fetch and does not follow redirects", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ version: "production-v1.0.394", commitsha: "abc" }),
    };
  };
  const result = await checkCloudVersion({ kind: "production", min: "1.0.390", url: "https://example.test/version", fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.test/version");
  assert.equal(calls[0].init.redirect, "error");

  const missing = await checkCloudVersion({
    kind: "production",
    min: "1.0.394",
    url: "https://example.test/version",
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /HTTP 503/);
});
