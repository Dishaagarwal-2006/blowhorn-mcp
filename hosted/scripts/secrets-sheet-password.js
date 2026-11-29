#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/*
 * Load BLOWHORN_MCP_TEST_PASSWORD (production Cloud) and, when present,
 * BLOWHORN_MCP_TEST_PASSWORD_STAGING (staging Cloud) for the hosted-smoke
 * test account into memory. Prefer a password already in the environment.
 * Otherwise read the named rows from the shared Secrets spreadsheet (tab
 * "secrets", column "Secret Name") using Application Default Credentials.
 * A missing staging row is not an error: staging signed-in stays a named
 * skip until that secret exists. Values are never written to disk and must
 * not be printed or logged. Callers keep them in the environment of the
 * smoke child only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SECRETS_SPREADSHEET_ID = "1J5fvJPciuGpzMGBvaomx87QLKqP3fzlPmyneRavDT2M";
export const SECRETS_TAB = "secrets";
export const SECRET_NAME = "BLOWHORN_MCP_TEST_PASSWORD";
export const STAGING_SECRET_NAME = "BLOWHORN_MCP_TEST_PASSWORD_STAGING";
export const DEFAULT_TEST_EMAIL = "test+mcp@blowhorn.ai";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SHEETS_VALUES_URL = `https://sheets.googleapis.com/v4/spreadsheets/${SECRETS_SPREADSHEET_ID}/values/${encodeURIComponent(`${SECRETS_TAB}!A:G`)}`;

const ADC_PATH = path.join(os.homedir(), ".config", "gcloud", "application_default_credentials.json");

export function defaultAdcPath() {
  return process.env.GOOGLE_APPLICATION_CREDENTIALS || ADC_PATH;
}

/** Header names to column indexes. */
export function headerIndex(headerRow) {
  const idx = {};
  for (let i = 0; i < headerRow.length; i++) {
    const key = String(headerRow[i] || "").trim().toLowerCase();
    if (key) idx[key] = i;
  }
  return idx;
}

/**
 * Find the Secret and User cells for `secretName` in a Sheets values grid
 * (first row is the header). Returns null when the name is absent.
 */
export function pickSecretRow(rows, secretName = SECRET_NAME) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const idx = headerIndex(rows[0]);
  const nameCol = idx["secret name"];
  const secretCol = idx["secret"];
  const userCol = idx["user"];
  if (nameCol == null || secretCol == null) {
    throw new Error("Secrets spreadsheet is missing the Secret Name or Secret column");
  }
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (String(row[nameCol] || "").trim() === secretName) {
      const password = String(row[secretCol] || "");
      const email = userCol != null ? String(row[userCol] || "").trim() : "";
      return { password, email: email || undefined, row: r + 1 };
    }
  }
  return null;
}

function redact(err) {
  const text = err && err.message ? err.message : String(err);
  return new Error(text.replace(/[A-Za-z0-9._~+/=-]{20,}/g, "[redacted]"));
}

async function accessTokenFromAdc({ adcPath = defaultAdcPath(), fetchImpl = globalThis.fetch, readFile = (p) => fs.readFileSync(p, "utf8") } = {}) {
  let raw;
  try {
    raw = readFile(adcPath);
  } catch {
    throw new Error(`no Application Default Credentials at ${adcPath}; export BLOWHORN_MCP_TEST_PASSWORD from the Secrets spreadsheet into the environment only, or place ADC where Google clients look`);
  }
  let creds;
  try {
    creds = JSON.parse(raw);
  } catch {
    throw new Error("Application Default Credentials are not JSON");
  }
  if (creds.type !== "authorized_user" || !creds.refresh_token || !creds.client_id || !creds.client_secret) {
    throw new Error("Application Default Credentials are not a user refresh token and cannot read the Secrets spreadsheet");
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: creds.refresh_token,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
  });
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    redirect: "error",
  });
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error(`token endpoint returned HTTP ${res.status} without JSON`);
  }
  if (!res.ok || !payload.access_token) {
    throw new Error(`could not refresh Application Default Credentials (HTTP ${res.status})`);
  }
  return payload.access_token;
}

async function fetchSheetRows({ token, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(SHEETS_VALUES_URL, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
  });
  if (!res.ok) {
    throw new Error(`Secrets spreadsheet read failed (HTTP ${res.status})`);
  }
  const payload = await res.json();
  return payload.values || [];
}

async function loadSheetRows({ fetchImpl, readFile, adcPath }) {
  const token = await accessTokenFromAdc({ adcPath, fetchImpl, readFile });
  return fetchSheetRows({ token, fetchImpl });
}

/**
 * Resolve the production (and, when present, staging) test password and
 * email. `source` is "env" or "sheet". `stagingSource` is "env", "sheet",
 * or undefined when the staging secret is not set. The sheet is consulted
 * for staging only when production came from the sheet; with a production
 * password in the environment, staging comes from the environment only.
 * `stagingError` is the redacted reason the staging lookup failed. Never
 * includes a password in thrown messages.
 */
export async function loadTestAccount({ env = process.env, fetchImpl = globalThis.fetch, readFile, adcPath } = {}) {
  const emailFromEnv = env.BLOWHORN_MCP_TEST_EMAIL && String(env.BLOWHORN_MCP_TEST_EMAIL).trim();
  const productionFromEnv = env.BLOWHORN_MCP_TEST_PASSWORD ? String(env.BLOWHORN_MCP_TEST_PASSWORD) : "";
  const stagingFromEnv = env.BLOWHORN_MCP_TEST_PASSWORD_STAGING ? String(env.BLOWHORN_MCP_TEST_PASSWORD_STAGING) : "";

  let rows;
  async function sheetRows() {
    if (rows) return rows;
    rows = await loadSheetRows({ fetchImpl, readFile, adcPath });
    return rows;
  }

  let password, email, source;
  if (productionFromEnv) {
    password = productionFromEnv;
    email = emailFromEnv || DEFAULT_TEST_EMAIL;
    source = "env";
  } else {
    let loaded;
    try {
      loaded = await sheetRows();
    } catch (err) {
      throw redact(err);
    }
    const picked = pickSecretRow(loaded, SECRET_NAME);
    if (!picked || !picked.password) {
      throw new Error(`Secrets spreadsheet has no ${SECRET_NAME} row with a Secret value`);
    }
    password = picked.password;
    email = emailFromEnv || picked.email || DEFAULT_TEST_EMAIL;
    source = "sheet";
  }

  let stagingPassword, stagingSource, stagingError;
  if (stagingFromEnv) {
    stagingPassword = stagingFromEnv;
    stagingSource = "env";
  } else if (source === "sheet") {
    try {
      const picked = pickSecretRow(await sheetRows(), STAGING_SECRET_NAME);
      if (picked && picked.password) {
        stagingPassword = picked.password;
        stagingSource = "sheet";
      }
    } catch (err) {
      stagingError = redact(err).message;
    }
  }

  return { password, email, source, stagingPassword, stagingSource, stagingError };
}
