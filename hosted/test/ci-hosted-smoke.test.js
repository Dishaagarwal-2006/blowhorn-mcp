// SPDX-License-Identifier: Apache-2.0
/*
 * Holds the hosted-smoke-login gate and sheet-backed password loader to
 * observable behavior. Network and make are mocked; no live secrets.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { headerIndex, loadTestAccount, pickSecretRow, SECRET_NAME, STAGING_SECRET_NAME, DEFAULT_TEST_EMAIL } from "../scripts/secrets-sheet-password.js";
import { signedInPassed, runHostedSmokeLogin, smokeBases, stagingSignedInNotProvisioned, STAGING_ACCOUNT_UNPROVISIONED } from "../scripts/run-hosted-smoke-login.js";
import { parseArgs, pickRun, runIsDone, runSucceeded } from "../scripts/wait-for-publish-workflow.js";

const HEADER = ["Environment", "Provider", "Type", "User", "Secret", "Secret Name", "Purpose"];

test("pickSecretRow reads the named Secret and User cells", () => {
  const rows = [
    HEADER,
    ["production", "blowhorn", "user account", "test+mcp@blowhorn.ai", "not-the-real-password", SECRET_NAME, "hosted smoke"],
    ["other", "x", "x", "other@example.test", "other-secret", "OTHER_NAME", ""],
  ];
  const picked = pickSecretRow(rows);
  assert.equal(picked.password, "not-the-real-password");
  assert.equal(picked.email, "test+mcp@blowhorn.ai");
  assert.equal(picked.row, 2);
  assert.equal(pickSecretRow(rows, "MISSING"), null);
});

test("headerIndex is case-insensitive on the header labels", () => {
  const idx = headerIndex(["environment", "Secret Name", "SECRET"]);
  assert.equal(idx["secret name"], 1);
  assert.equal(idx["secret"], 2);
});

test("loadTestAccount uses the environment and does not fetch", async () => {
  let fetches = 0;
  const account = await loadTestAccount({
    env: {
      BLOWHORN_MCP_TEST_PASSWORD: "from-env",
      BLOWHORN_MCP_TEST_PASSWORD_STAGING: "from-staging",
      BLOWHORN_MCP_TEST_EMAIL: "custom@example.test",
    },
    fetchImpl: async () => {
      fetches += 1;
      throw new Error("network should not run");
    },
  });
  assert.equal(account.source, "env");
  assert.equal(account.stagingSource, "env");
  assert.equal(account.password, "from-env");
  assert.equal(account.stagingPassword, "from-staging");
  assert.equal(account.email, "custom@example.test");
  assert.equal(fetches, 0);
});

test("loadTestAccount fills the default email when only the password is in the environment", async () => {
  const account = await loadTestAccount({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    fetchImpl: async () => { throw new Error("no network"); },
  });
  assert.equal(account.email, DEFAULT_TEST_EMAIL);
});

test("loadTestAccount reads the sheet through a mocked token and values API", async () => {
  const adc = JSON.stringify({
    type: "authorized_user",
    client_id: "client",
    client_secret: "secret",
    refresh_token: "refresh",
  });
  const fetchImpl = async (url, init) => {
    if (String(url).includes("oauth2.googleapis.com/token")) {
      assert.equal(init.method, "POST");
      return { ok: true, status: 200, json: async () => ({ access_token: "adc-access-token" }) };
    }
    if (String(url).includes("spreadsheets")) {
      assert.equal(init.headers.authorization, "Bearer adc-access-token");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          values: [
            HEADER,
            ["production", "blowhorn", "user account", "test+mcp@blowhorn.ai", "sheet-password", SECRET_NAME, ""],
          ],
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };
  const account = await loadTestAccount({
    env: {},
    fetchImpl,
    readFile: () => adc,
    adcPath: "/dev/null",
  });
  assert.equal(account.source, "sheet");
  assert.equal(account.password, "sheet-password");
  assert.equal(account.email, "test+mcp@blowhorn.ai");
});

test("loadTestAccount errors do not include the password", async () => {
  await assert.rejects(
    () => loadTestAccount({
      env: {},
      fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ error: "nope-super-long-token-value-abcdefghij" }) }),
      readFile: () => JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" }),
      adcPath: "/dev/null",
    }),
    (err) => {
      assert.doesNotMatch(String(err.message), /nope-super-long-token-value-abcdefghij/);
      assert.match(err.message, /HTTP 403|redacted|refresh/i);
      return true;
    },
  );
});

test("signedInPassed requires a passing user-token initialize or tools/list", () => {
  assert.equal(signedInPassed([]), false);
  assert.equal(signedInPassed([{ name: "healthz", status: "pass" }]), false);
  assert.equal(signedInPassed([{ name: "user-token-initialize", status: "skip" }]), false);
  assert.equal(signedInPassed([{ name: "user-token-initialize", status: "pass" }]), true);
  assert.equal(signedInPassed([{ name: "user-token-tools-list", status: "pass" }]), true);
});

test("runHostedSmokeLogin runs each public origin and fails when signed-in checks do not pass", async () => {
  const bases = [];
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env" }),
    smoke: async ({ base, env }) => {
      bases.push(base);
      assert.equal(env.BLOWHORN_MCP_TEST_PASSWORD, "from-env");
      assert.equal(env.SMOKE_HOSTED_TOKEN, undefined);
      return { code: 0, results: [{ name: "healthz", status: "pass" }] };
    },
    write: (l) => lines.push(l),
  });
  assert.deepEqual(bases, ["https://mcp.example.test", "https://mcp-staging.example.test"]);
  assert.equal(code, 1);
  assert.ok(lines.some((l) => /release is failed/.test(l)));
});

test("runHostedSmokeLogin exits 0 when signed-in checks pass on every origin", async () => {
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    deployments: [{ name: "production", publicOrigin: "https://mcp.example.test" }],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env" }),
    smoke: async () => ({
      code: 0,
      results: [
        { name: "user-token-initialize", status: "pass" },
        { name: "user-token-tools-list", status: "pass" },
      ],
    }),
    write: () => {},
  });
  assert.equal(code, 0);
});

test("stagingSignedInNotProvisioned is only the unset staging-password skip", () => {
  assert.equal(stagingSignedInNotProvisioned([]), false);
  assert.equal(stagingSignedInNotProvisioned([{ name: "user-token", status: "pass" }]), false);
  assert.equal(stagingSignedInNotProvisioned([{ name: "user-token", status: "skip", detail: "test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD is unset" }]), false);
  assert.equal(
    stagingSignedInNotProvisioned([{ name: "user-token", status: "skip", detail: 'test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset (staging test account not provisioned)' }]),
    true,
  );
});

test("runHostedSmokeLogin skips staging signed-in when the test account is not provisioned there, and still requires it on production", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env" }),
    smoke: async ({ base }) => {
      if (base === "https://mcp.example.test") {
        return {
          code: 0,
          results: [
            { name: "user-token-initialize", status: "pass" },
            { name: "user-token-tools-list", status: "pass" },
          ],
        };
      }
      return {
        code: 0,
        results: [
          { name: "healthz", status: "pass" },
          { name: "user-token", status: "skip", detail: 'test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset (staging test account not provisioned)' },
        ],
      };
    },
    write: (l) => lines.push(l),
  });
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.includes(STAGING_ACCOUNT_UNPROVISIONED)));
  assert.ok(!lines.some((l) => /release is failed/.test(l)));
});

test("runHostedSmokeLogin still fails production when signed-in checks do not pass, even if staging is unprovisioned", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env" }),
    smoke: async ({ base }) => {
      if (base === "https://mcp-staging.example.test") {
        return {
          code: 0,
          results: [{ name: "user-token", status: "skip", detail: 'test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset (staging test account not provisioned)' }],
        };
      }
      return { code: 0, results: [{ name: "healthz", status: "pass" }] };
    },
    write: (l) => lines.push(l),
  });
  assert.equal(code, 1);
  assert.ok(lines.some((l) => /signed-in initialize and tools\/list did not pass on https:\/\/mcp\.example\.test/.test(l)));
  assert.ok(lines.some((l) => /release is failed/.test(l) && l.includes("https://mcp.example.test")));
});

test("runHostedSmokeLogin still fails staging when other checks fail, even if signed-in was skipped as unprovisioned", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env" }),
    smoke: async ({ base }) => {
      if (base === "https://mcp.example.test") {
        return { code: 0, results: [{ name: "user-token-initialize", status: "pass" }] };
      }
      return {
        code: 1,
        results: [
          { name: "healthz", status: "fail", detail: "GET /healthz 500" },
          { name: "user-token", status: "skip", detail: 'test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset (staging test account not provisioned)' },
        ],
      };
    },
    write: (l) => lines.push(l),
  });
  assert.equal(code, 1);
  assert.ok(lines.some((l) => /release is failed/.test(l) && l.includes("https://mcp-staging.example.test")));
  assert.ok(!lines.some((l) => l.includes(STAGING_ACCOUNT_UNPROVISIONED)));
});

test("runHostedSmokeLogin still fails staging when signed-in is skipped for a reason other than an unprovisioned account", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env" }),
    smoke: async ({ base }) => {
      if (base === "https://mcp.example.test") {
        return { code: 0, results: [{ name: "user-token-initialize", status: "pass" }] };
      }
      return {
        code: 0,
        results: [
          { name: "healthz", status: "pass" },
          { name: "user-token", status: "skip", detail: "test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD is unset" },
        ],
      };
    },
    write: (l) => lines.push(l),
  });
  assert.equal(code, 1);
  assert.ok(lines.some((l) => /signed-in initialize and tools\/list did not pass on https:\/\/mcp-staging\.example\.test/.test(l)));
  assert.ok(!lines.some((l) => l.includes(STAGING_ACCOUNT_UNPROVISIONED)));
});

test("runHostedSmokeLogin exits 0 without the unprovisioned skip when staging signed-in also passes", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env" }),
    smoke: async () => ({
      code: 0,
      results: [{ name: "user-token-initialize", status: "pass" }, { name: "user-token-tools-list", status: "pass" }],
    }),
    write: (l) => lines.push(l),
  });
  assert.equal(code, 0);
  assert.ok(!lines.some((l) => l.includes(STAGING_ACCOUNT_UNPROVISIONED)));
  assert.ok(!lines.some((l) => /release is failed/.test(l)));
});

test("runHostedSmokeLogin makes staging signed-in a hard gate when the staging password is set", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env", BLOWHORN_MCP_TEST_PASSWORD_STAGING: "from-staging" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env", stagingPassword: "from-staging", stagingSource: "env" }),
    smoke: async ({ base, env }) => {
      if (base === "https://mcp.example.test") {
        assert.equal(env.BLOWHORN_MCP_TEST_PASSWORD, "from-env");
        return { code: 0, results: [{ name: "user-token-initialize", status: "pass" }] };
      }
      assert.equal(env.BLOWHORN_MCP_TEST_PASSWORD_STAGING, "from-staging");
      return {
        code: 0,
        results: [
          { name: "healthz", status: "pass" },
          { name: "user-token", status: "skip", detail: "test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset (staging test account not provisioned)" },
        ],
      };
    },
    write: (l) => lines.push(l),
  });
  assert.equal(code, 1);
  assert.ok(lines.some((l) => /release is failed/.test(l) && l.includes("https://mcp-staging.example.test")));
  assert.ok(!lines.some((l) => l.includes(`SKIP signed-in initialize and tools/list on https://mcp-staging.example.test`)));
});

test("runHostedSmokeLogin exits 0 when staging signed-in passes with the staging password", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env", BLOWHORN_MCP_TEST_PASSWORD_STAGING: "from-staging" },
    deployments: [
      { name: "production", publicOrigin: "https://mcp.example.test" },
      { name: "staging", publicOrigin: "https://mcp-staging.example.test" },
    ],
    loadAccount: async () => ({ password: "from-env", email: DEFAULT_TEST_EMAIL, source: "env", stagingPassword: "from-staging", stagingSource: "env" }),
    smoke: async () => ({
      code: 0,
      results: [{ name: "user-token-initialize", status: "pass" }, { name: "user-token-tools-list", status: "pass" }],
    }),
    write: (l) => lines.push(l),
  });
  assert.equal(code, 0);
  assert.ok(!lines.some((l) => l.includes(STAGING_ACCOUNT_UNPROVISIONED)));
  assert.ok(!lines.some((l) => /release is failed/.test(l)));
});

test("loadTestAccount leaves staging unset without touching the sheet when production is in the environment", async () => {
  let fetches = 0;
  const account = await loadTestAccount({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env" },
    fetchImpl: async () => { fetches += 1; throw new Error("no network"); },
  });
  assert.equal(account.password, "from-env");
  assert.equal(account.stagingPassword, undefined);
  assert.equal(account.stagingError, undefined);
  assert.equal(fetches, 0);
});

test("runHostedSmokeLogin skips unprovisioned staging with the real account loader and a CI-style environment", async () => {
  const lines = [];
  const code = await runHostedSmokeLogin({
    env: { BLOWHORN_MCP_TEST_PASSWORD: "from-env", BLOWHORN_MCP_TEST_PASSWORD_STAGING: "" },
    deployments: [{ name: "staging", publicOrigin: "https://mcp-staging.example.test" }],
    smoke: async () => ({
      code: 0,
      results: [{ name: "user-token", status: "skip", detail: "BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset (staging test account not provisioned)" }],
    }),
    write: (l) => lines.push(l),
  });
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.includes(STAGING_ACCOUNT_UNPROVISIONED)));
});

test("runHostedSmokeLogin fails, not skips, when the staging secret could not be read", async () => {
  const lines = [];
  let smoked = 0;
  const code = await runHostedSmokeLogin({
    loadAccount: async () => ({ password: "p", email: DEFAULT_TEST_EMAIL, source: "env", stagingError: "boom" }),
    smoke: async () => { smoked += 1; return 0; },
    write: (l) => lines.push(l),
  });
  assert.equal(code, 1);
  assert.equal(smoked, 0);
  assert.ok(lines.some((l) => /staging secret could not be read from the Secrets spreadsheet: boom/.test(l)));
});

test("loadTestAccount reads the staging secret from the sheet when production also comes from the sheet", async () => {
  const adc = JSON.stringify({
    type: "authorized_user",
    client_id: "client",
    client_secret: "secret",
    refresh_token: "refresh",
  });
  const fetchImpl = async (url, init) => {
    if (String(url).includes("oauth2.googleapis.com/token")) {
      return { ok: true, status: 200, json: async () => ({ access_token: "adc-access-token" }) };
    }
    if (String(url).includes("spreadsheets")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          values: [
            HEADER,
            ["production", "blowhorn", "user account", "test+mcp@blowhorn.ai", "prod-sheet", SECRET_NAME, ""],
            ["staging", "blowhorn", "user account", "test+mcp@blowhorn.ai", "staging-sheet", STAGING_SECRET_NAME, ""],
          ],
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };
  const account = await loadTestAccount({
    env: {},
    fetchImpl,
    readFile: () => adc,
    adcPath: "/dev/null",
  });
  assert.equal(account.source, "sheet");
  assert.equal(account.password, "prod-sheet");
  assert.equal(account.stagingSource, "sheet");
  assert.equal(account.stagingPassword, "staging-sheet");
});

test("smokeBases follows deployments.json public origins", () => {
  const bases = smokeBases([
    { name: "production", publicOrigin: "https://mcp.blowhorn.ai" },
    { name: "staging", publicOrigin: "https://mcp-staging.blowhorn.ai" },
  ]);
  assert.deepEqual(bases, ["https://mcp.blowhorn.ai", "https://mcp-staging.blowhorn.ai"]);
});

test("wait-for-publish parseArgs and pickRun", () => {
  assert.equal(parseArgs([]).error.includes("version"), true);
  const ok = parseArgs(["--version", "1.2.0", "--repo", "blowhorn-ai/blowhorn-mcp"]);
  assert.equal(ok.version, "1.2.0");
  const runs = [
    { databaseId: 1, createdAt: "2026-11-28T00:00:00Z", displayTitle: "old", status: "completed", conclusion: "success" },
    { databaseId: 2, createdAt: "2026-11-28T02:00:00Z", displayTitle: "Publish, deploy and verify", status: "completed", conclusion: "success" },
  ];
  const picked = pickRun(runs, { version: "1.2.0", since: "2026-11-28T01:00:00Z" });
  assert.equal(picked.databaseId, 2);
  assert.equal(runIsDone(picked), true);
  assert.equal(runSucceeded(picked), true);
  assert.equal(runSucceeded({ status: "completed", conclusion: "failure" }), false);
});
