#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/*
 * Live hosted smoke against every public origin in schemas/deployments.json
 * (production and staging) with the test account's headless sign-in. The
 * password comes from loadTestAccount: the environment if already set
 * (CI repo secrets), otherwise the Secrets spreadsheet, and stays in this
 * process's environment only. Nothing is written to disk or logged. Tokens
 * are not minted or stored. A failure means the release is failed and must
 * be fixed; do not recut a published version. CI runs this after deploy;
 * locally it is optional. Production signed-in initialize and tools/list
 * are a hard gate. On staging, sign-in uses BLOWHORN_MCP_TEST_PASSWORD_STAGING
 * at https://staging-cloud.layer5.io. When that secret is unset, the
 * signed-in step is a named skip (staging test account not provisioned)
 * and does not fail the release; when it is set, staging signed-in is a
 * hard gate. Every other staging check stays a hard gate.
 *
 *   make hosted-smoke-login
 *   node hosted/scripts/run-hosted-smoke-login.js
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEPLOYMENTS } from "../src/proxy.js";
import { run as runSmoke, STAGING_ACCOUNT_UNPROVISIONED as SMOKE_STAGING_UNPROVISIONED } from "./smoke-hosted.js";
import { loadTestAccount, SECRET_NAME, STAGING_SECRET_NAME } from "./secrets-sheet-password.js";

const FAIL_HINT =
  "hosted smoke failed; the release is failed and must be fixed. Do not recut the published version. Re-run: make hosted-smoke-login";

export function smokeBases(deployments = DEPLOYMENTS) {
  return deployments.map((d) => d.publicOrigin);
}

/** The local gate is the signed-in path (initialize and tools/list). */
export function signedInPassed(results) {
  return (results || []).some((r) => r.status === "pass" && /^user-token-(initialize|tools-list)$/.test(r.name));
}

/** Named skip when staging cannot run signed-in checks because BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset. */
export const STAGING_ACCOUNT_UNPROVISIONED = SMOKE_STAGING_UNPROVISIONED;

const STAGING_UNPROVISIONED = /BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset|staging test account not provisioned/;

/** True when the signed-in path was skipped because the staging test account is not provisioned. */
export function stagingSignedInNotProvisioned(results) {
  return (results || []).some(
    (r) => r.name === "user-token" && r.status === "skip" && STAGING_UNPROVISIONED.test(r.detail || ""),
  );
}

export async function runHostedSmokeLogin({
  env = process.env,
  deployments = DEPLOYMENTS,
  loadAccount = loadTestAccount,
  smoke = runSmoke,
  write = (l) => process.stdout.write(`${l}\n`),
} = {}) {
  let account;
  try {
    account = await loadAccount({ env });
  } catch (err) {
    write(`could not load ${SECRET_NAME}: ${err?.message ?? err}`);
    return 1;
  }
  write(`loaded test account from ${account.source} (password stays in the environment only)`);
  if (account.stagingError) {
    write(`staging secret could not be read from the Secrets spreadsheet: ${account.stagingError}`);
    return 1;
  }
  if (account.stagingPassword) {
    write(`loaded staging test account from ${account.stagingSource} (password stays in the environment only)`);
  } else {
    write(`${STAGING_SECRET_NAME} is unset; staging signed-in will be a named skip if the issuer is staging Cloud`);
  }

  const childEnv = {
    ...env,
    BLOWHORN_MCP_TEST_EMAIL: account.email,
    BLOWHORN_MCP_TEST_PASSWORD: account.password,
  };
  if (account.stagingPassword) childEnv.BLOWHORN_MCP_TEST_PASSWORD_STAGING = account.stagingPassword;
  else delete childEnv.BLOWHORN_MCP_TEST_PASSWORD_STAGING;
  // Headless sign-in is the local gate. A leftover token would win over the
  // test account and skip that path; do not carry one unless the caller is
  // already in a token-only session we are not using here.
  delete childEnv.SMOKE_HOSTED_TOKEN;
  delete childEnv.BLOWHORN_MCP_TOKEN;

  let failed = 0;
  for (const deployment of deployments) {
    const base = deployment.publicOrigin;
    write(`hosted-smoke-login: ${base}`);
    const result = await smoke({ base, env: childEnv, write });
    const code = result && typeof result === "object" && "code" in result ? result.code : result;
    const results = result && typeof result === "object" ? result.results : [];
    if (code !== 0) {
      write(`${FAIL_HINT} (${base})`);
      failed = 1;
      continue;
    }
    if (signedInPassed(results)) continue;
    if (
      deployment.name === "staging" &&
      !account.stagingPassword &&
      stagingSignedInNotProvisioned(results)
    ) {
      write(`SKIP signed-in initialize and tools/list on ${base}: ${STAGING_ACCOUNT_UNPROVISIONED}`);
      continue;
    }
    write(`signed-in initialize and tools/list did not pass on ${base}`);
    write(`${FAIL_HINT} (${base})`);
    failed = 1;
  }
  return failed;
}

async function main() {
  const code = await runHostedSmokeLogin();
  process.exit(code);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
