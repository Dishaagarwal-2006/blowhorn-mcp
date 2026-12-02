// SPDX-License-Identifier: Apache-2.0
/*
 * Drives scripts/smoke-hosted.js (the opt-in live smoke) against a local
 * mock HTTP server. Nothing here contacts mcp.blowhorn.ai or Cloud: the
 * production URLs the script builds are rewritten to the mock, and the CLI
 * run points --base at it.
 */
import test from "node:test";
import assert from "node:assert";
import http from "node:http";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_BASE } from "../src/proxy.js";
import { LANDING_HEADERS, landingPage } from "../src/landing.js";
import { AUTHORIZATION_SERVER, PRM_PATH, PRM_ROOT, PUBLIC_ORIGIN, protectedResourceMetadata } from "../src/metadata.js";
import { TOOLS_CONTRACT, WRITE_TOOLS, expectedToolsForCloudVersion } from "../scripts/hosted-tools.js";
import { toolsContractProblems } from "../scripts/tools-contract.js";
import { CLIENT_NAME_PREFIX, ENV_NAMES, EXPECTED_TOOLS, OPTIONAL_TOOLS, REDIRECT_URI, STAGING_ACCOUNT_UNPROVISIONED, USER_AGENT, WRONG_AUDIENCE_RESOURCE, run } from "../scripts/smoke-hosted.js";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "smoke-hosted.js");
const GOOD = "mcp-user-token-0123456789abcdef";
const LEGACY = "legacy-cloud-token-0123456789abcdef";
const WRONG = "other-audience-token-0123456789abcdef";
const SECRET = "dcr-client-secret-0123456789abcdef";
const RAT = "registration-access-token-0123456789abcdef";
const EMAIL = "smoke-account@example.test";
const PASSWORD = "test-account-password-0123456789";
const CSRF = "csrf-form-value-0123456789abcdef";
const CSRF_COOKIE = "csrf-cookie-value-0123456789abcdef";
const SESSION = "session-cookie-value-0123456789abcdef";
const CONSENT_BINDING = "consent-binding-value-0123456789abcdef";
const CODE = "authorization-code-0123456789abcdef";
const USER = "pkce-user-access-token-0123456789abcdef";
/** The token the mock mints for the root resource: accepted on "/" only. */
const ROOT_USER = "pkce-root-access-token-0123456789abcdef";
const REFRESH = "pkce-refresh-token-0123456789abcdef";
const ACCOUNT = { BLOWHORN_MCP_TEST_EMAIL: EMAIL, BLOWHORN_MCP_TEST_PASSWORD: PASSWORD };
const STAGING_PASSWORD = "staging-account-password-0123456789";
const STAGING_ACCOUNT = { BLOWHORN_MCP_TEST_EMAIL: EMAIL, BLOWHORN_MCP_TEST_PASSWORD_STAGING: STAGING_PASSWORD };
const STAGING_CLOUD = "https://staging-cloud.layer5.io";
const STAGING_ORIGIN = "https://mcp-staging.blowhorn.ai";

const U6_TOOLS = [...EXPECTED_TOOLS, "getPlatformSessions", "insertContentItem", "updateContentItem"];
const MEDIA_READ_TOOLS = ["getMediaAssetQuota", "listMediaAssets", "getMediaAsset"];
const MEDIA_WRITE_TOOLS = ["createMediaAsset", "completeMediaAsset"];
const MEDIA_TOOLS = [...U6_TOOLS, ...MEDIA_READ_TOOLS, ...MEDIA_WRITE_TOOLS];
const PRE_U6 = { production: "production-v1.0.396", staging: "staging-6559" };
const U6 = { production: "production-v1.0.397", staging: "staging-6560" };
/** The last build below the media floor, and the first at it. */
const PRE_MEDIA = { production: "production-v1.0.404", staging: "staging-6567" };
const MEDIA = { production: "production-v1.0.405", staging: "staging-6568" };
const WRITE_GRANT = "openid offline_access content:read content:write";
/** A Google resumable session URL: a one-file bearer grant that must never reach the output or carry a credential. */
const SESSION_URL = "https://upload.example.test/upload/drive/v3/files?upload_id=session-secret-0123456789";

const LOOPBACK_ORIGIN = new URL(REDIRECT_URI).origin;
const NO_TOKENS = Object.fromEntries(Object.values(ENV_NAMES).flat().map((n) => [n, ""]));

/** The input schemas of the two media writes, as Cloud derives them from the schema: the payload fields flat, beside the organization selector. */
const MEDIA_INPUTS = {
  createMediaAsset: {
    properties: { organizationId: { type: "string" }, contentType: { type: "string" }, bytes: { type: "integer" }, sha256: { type: "string" }, locationStripped: { type: "boolean" }, backend: { type: "string" }, name: { type: "string" }, connectionId: { type: "string" } },
    required: ["organizationId", "contentType", "bytes", "sha256", "locationStripped", "backend"],
  },
  completeMediaAsset: { properties: { organizationId: { type: "string" }, mediaAssetId: { type: "string" } }, required: ["organizationId", "mediaAssetId"] },
};

/** getConnections as Cloud derives it: the organization selector, the optional filters (arrays) and paging. */
const CONNECTIONS_INPUT = {
  properties: {
    organizationId: { type: "string" },
    kind: { type: "array", items: { type: "string" } },
    status: { type: "array", items: { type: "string" } },
    type: { type: "array", items: { type: "string" } },
    page: { type: "integer" },
    pageSize: { type: "integer" },
  },
  required: ["organizationId"],
};

const toolDefs = (names) =>
  names.map((name) => {
    if (typeof name === "object") return name;
    const media = MEDIA_INPUTS[name];
    if (name === "getConnections") return { name, inputSchema: { type: "object", ...CONNECTIONS_INPUT } };
    return { name, inputSchema: { type: "object", properties: media?.properties ?? { organizationId: { type: "string" } }, required: media?.required ?? ["organizationId"] } };
  });

const conn = (id, kind, status, type) => ({ id, kind, status, type });
/** The account's connections the mock serves: some youtube, so a kind filter has matches. */
const CONNECTIONS = [conn("c-1", "gdrive", "connected", "storage"), conn("c-2", "gdrive", "disconnected", "storage"), conn("c-3", "youtube", "connected", "social"), conn("c-4", "youtube", "connected", "social"), conn("c-5", "instagram", "not found", "social")];
/** The account the issue reproduces: connections, none of them youtube. */
const NO_YOUTUBE = CONNECTIONS.filter((c) => c.kind !== "youtube");
/** The summary production answered with in blowhorn-mcp#70 for kind ["youtube"]. */
const ISSUE_SUMMARY = { connected: 15, disconnected: 2, "not found": 1 };

const countByStatus = (list) => list.reduce((out, c) => ({ ...out, [c.status]: (out[c.status] ?? 0) + 1 }), {});

/**
 * What getConnections answers: a ConnectionPage cut from the mock's connections. The contract is the
 * default: the filters apply to the list, totalCount and statusSummary alike. `connectionsBug` breaks one
 * thing: "unfiltered-summary" (the #70 defect: the summary counts every connection whatever the filter),
 * "issue-summary" (that defect with the production counts), "no-sum" (even an unfiltered summary is off by
 * one), or "invalid" (not a page). `connections` replaces the account's connections.
 */
function connectionsResult(params, options) {
  const all = options.connections ?? CONNECTIONS;
  const args = params.arguments ?? {};
  const match = (c) => ["kind", "status", "type"].every((f) => !args[f]?.length || [].concat(args[f]).includes(c[f]));
  const matched = all.filter(match);
  const pageSize = args.pageSize ?? 25;
  const page = args.page ?? 0;
  const bug = options.connectionsBug;
  if (bug === "invalid") return { connections: "none" };
  let statusSummary = countByStatus(matched);
  if (bug === "unfiltered-summary") statusSummary = countByStatus(all);
  if (bug === "issue-summary" && matched.length !== all.length) statusSummary = ISSUE_SUMMARY;
  if (bug === "no-sum") statusSummary = { ...statusSummary, connected: (statusSummary.connected ?? 0) + 1 };
  return { connections: matched.slice(page * pageSize, (page + 1) * pageSize), totalCount: matched.length, page, pageSize, statusSummary };
}

/** What a media tool answers when it is let through: the quota with the mock's Drive connections, a pending asset with a session URL, a completed one. */
function mediaResult(params, options) {
  if (params.name === "getMediaAssetQuota") return { backends: ["gdrive"], contentTypes: ["image/png"], bytesUsed: null, driveConnections: "driveConnections" in options ? options.driveConnections : [] };
  if (params.name === "createMediaAsset") return { asset: { id: "asset-1", status: "pending" }, upload: { method: "PUT", url: SESSION_URL, headers: options.uploadHeaders ?? { "Content-Type": "image/png" }, expiresAt: "2026-11-13T17:00:00Z" } };
  if (params.name === "completeMediaAsset") return { id: params.arguments?.mediaAssetId, status: options.completeStatus ?? "ready" };
  return undefined;
}

async function mcpAnswer(req, res, body, tools, options = {}) {
  const server = new Server({ name: "mock-cloud-mcp", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolDefs(tools) }));
  const connectionsIsError = (params) => params.name === "getConnections" && options.connectionsIsError;
  const answerFor = (params) => (params.name.includes("MediaAsset") ? mediaResult(params, options) : params.name === "getConnections" ? connectionsResult(params, options) : params);
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({ ...(connectionsIsError(params) ? { isError: true } : {}), content: [{ type: "text", text: JSON.stringify(answerFor(params)) }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** GET /api/auth/flow as live Cloud answers it: the Kratos flow wrapped in `flow`, beside `org` and `config`. */
const cloudFlow = () => ({
  flow: {
    id: "cloud-flow-1",
    action: "/api/auth/flow/submit?id=cloud-flow-1&type=login",
    method: "POST",
    nodes: [
      { type: "input", group: "default", attributes: { name: "csrf_token", type: "hidden", value: CSRF }, messages: [] },
      { type: "input", group: "default", attributes: { name: "identifier", type: "text", required: true }, messages: [] },
      { type: "input", group: "password", attributes: { name: "password", type: "password", required: true }, messages: [] },
      { type: "input", group: "password", attributes: { name: "method", type: "submit", value: "password" }, messages: [] },
      { type: "input", group: "oidc", attributes: { name: "provider", type: "submit", value: "google" }, messages: [] },
      { type: "input", group: "oidc", attributes: { name: "provider", type: "submit", value: "github" }, messages: [] },
    ],
    messages: null,
  },
  org: { id: "org-cloud-1", name: "Blowhorn Service", hostResolved: true },
  config: { registrationEnabled: false },
});

/**
 * A mock of the deployed origin and the authorization server. `prm` and
 * `issuer` are what the metadata names; options break one thing at a time.
 * The sign-in mock follows Cloud's shape: authorize redirects to /login with
 * a login_challenge, the Cloud-brokered flow API signs in (or, with
 * `unverified`, redirects to /verification), then /consent answers as
 * `consent` says: "form" (a plain HTML form), "widget" (a JavaScript page
 * with no consent-request API), "api" (Cloud's widget: /consent binds a
 * cookie and redirects to /oauth/consent, then accept answers redirectTo)
 * or "cloudflare" (a 1010 block). `flowShape` picks the GET /api/auth/flow
 * answer: "kratos" (default, a raw Kratos flow), "cloud" (the wrapper live
 * Cloud answers with) or "unknown" (a 200 with no flow id).
 */
async function mockOrigin(t, options = {}) {
  const seen = [];
  const state = { deleted: [], calls: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const text = raw.toString();
    const url = new URL(req.url, "http://mock");
    seen.push({ method: req.method, path: url.pathname, ua: req.headers["user-agent"], authorization: req.headers.authorization });
    const json = (status, doc, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(doc));
    };
    const { prm, prmRoot, issuer, issuerPath, registration } = state.urls;
    const redirect = (status, location, headers = {}) => {
      res.writeHead(status, { Location: location, ...headers });
      res.end();
    };
    const html = (status, body) => {
      res.writeHead(status, { "Content-Type": "text/html" });
      res.end(body);
    };
    const cookie = req.headers.cookie ?? "";
    const signedIn = cookie.includes(`session_cookie=${SESSION}`);
    const challenge = options.challenge ?? `Bearer resource_metadata="${prm}"`;
    // asAppended serves only a non-standard path so the RFC 8414 origin-root fetch 404s.
    const asPath = options.asAppended ? "/.well-known/oauth-authorization-server/mcp" : `/.well-known/oauth-authorization-server${issuerPath}`;
    const asDoc = { issuer: options.asIssuer ?? issuer, authorization_endpoint: options.authorizeAt ?? `${issuer}/oauth2/auth`, token_endpoint: `${issuer}/oauth2/token`, response_types_supported: ["code"], registration_endpoint: registration };
    // The browser landing page, as the Worker answers a navigation with no Authorization.
    const isMcpPath = url.pathname === "/" || url.pathname === "/mcp";
    if (req.method === "GET" && isMcpPath && !req.headers.authorization && /text\/html/.test(req.headers.accept ?? "") && !/application\/json|text\/event-stream/.test(req.headers.accept)) {
      const origin = state.urls.rootResource;
      const name = origin === STAGING_ORIGIN ? "staging" : "production";
      if (options.landing === "missing") return json(401, { error: "unauthorized" }, { "WWW-Authenticate": `Bearer resource_metadata="${state.urls.prmRoot}"` });
      const body = options.landing === "script"
        ? landingPage({ name, publicOrigin: origin }).replace("</body>", "<script>1</script></body>")
        : landingPage({ name: options.landing === "unmarked" ? "production" : name, publicOrigin: options.landing === "wrongurl" ? "https://other.test" : origin }).replace("</body>", `<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/v-test" integrity="sha512-test" data-cf-beacon='{"version":"2024.11.0","token":"test"}' crossorigin="anonymous"></script></body>`);
      res.writeHead(200, { ...LANDING_HEADERS, ...(options.landing === "nocsp" ? { "Content-Security-Policy": "default-src *" } : {}) });
      return res.end(body);
    }
    switch (`${req.method} ${url.pathname}`) {
      case `GET ${issuerPath}/oauth2/auth`: {
        const q = url.searchParams;
        if (q.has("consent_verifier")) {
          const resource = state.authorize?.get("resource");
          const isForeign = resource === WRONG_AUDIENCE_RESOURCE;
          // Live staging refuses https://cloud.blowhorn.ai/mcp with RFC 8707 invalid_target.
          const refuseForeign = isForeign && !options.mintForeign && (options.foreignError || state.urls.origin === STAGING_CLOUD);
          if (refuseForeign) {
            const err = options.foreignError ?? "invalid_target";
            const desc = err === "invalid_target"
              ? "The requested resource is not a protected resource this server issues tokens for."
              : "denied";
            return redirect(302, `${REDIRECT_URI}?error=${err}&error_description=${encodeURIComponent(desc)}&state=${state.authorize.get("state")}`);
          }
          return redirect(302, `${REDIRECT_URI}?code=${CODE}&scope=openid+offline_access&state=${state.authorize.get("state")}`);
        }
        if (q.has("login_verifier")) return signedIn ? redirect(302, `${state.urls.origin}/consent?consent_challenge=consent-1`) : json(401, { error: "no session" });
        state.authorize = q;
        state.authorizes = [...(state.authorizes ?? []), q];
        return redirect(302, `${options.loginAt ?? state.urls.origin}/login?login_challenge=login-1`);
      }
      case "GET /api/auth/flow":
        state.flowQuery = url.searchParams;
        if (options.flowShape === "unknown") return json(200, { status: "ok", data: { csrf_token: CSRF } });
        if (options.flowShape === "cloud") return json(200, cloudFlow(), { "Set-Cookie": `csrf_token_1=${CSRF_COOKIE}; Path=/; HttpOnly` });
        return json(200, { id: "flow-1", ui: { nodes: [{ group: "default", attributes: { name: "csrf_token", type: "hidden", value: CSRF } }, { group: "password", attributes: { name: "identifier", type: "text" } }] } }, { "Set-Cookie": `csrf_token_1=${CSRF_COOKIE}; Path=/; HttpOnly` });
      case "POST /api/auth/flow/submit":
        state.login = { query: url.searchParams, form: new URLSearchParams(text), cookie };
        if (options.unverified) return redirect(303, `${state.urls.origin}/verification?flow=verify-1`);
        return redirect(303, `${issuer}/oauth2/auth?login_verifier=verifier-1`, { "Set-Cookie": `session_cookie=${SESSION}; Path=/; HttpOnly; Secure` });
      case "GET /consent":
        if (!signedIn) return json(401, { error: "no session" });
        if (options.consent === "cloudflare") return html(403, "<html><title>Access denied</title>error code: 1010</html>");
        if (options.consent === "widget") return html(200, '<html><div id="root"></div><script src="/app.js"></script></html>');
        if (options.consent === "api") {
          return redirect(302, `${state.urls.origin}/oauth/consent?consent_challenge=${url.searchParams.get("consent_challenge")}`, { "Set-Cookie": `oauth_consent_test=${CONSENT_BINDING}; Path=/api/identity/oauth/consent-requests; HttpOnly; Secure; SameSite=Strict` });
        }
        return html(200, `<html><form method="post" action="/consent"><input type="hidden" name="consent_challenge" value="${url.searchParams.get("consent_challenge")}"><input type="checkbox" name="grant_scope" value="openid" checked><button type="submit" name="submit" value="deny">Deny</button><button type="submit" name="submit" value="accept">Allow</button></form></html>`);
      case "GET /oauth/consent":
        return html(200, '<html><div id="root"></div><script src="/app.js"></script></html>');
      case "POST /api/identity/oauth/consent-requests/accept": {
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return json(400, { error: "invalid body" });
        }
        state.consentApi = { body, cookie, query: url.searchParams };
        if (options.consent !== "api") return json(404, { error: "not found" });
        if (!cookie.includes(`oauth_consent_test=${CONSENT_BINDING}`)) return json(401, { error: "unauthenticated" });
        if (body.consentChallenge !== "consent-1") return json(400, { error: "bad challenge" });
        return json(200, { redirectTo: `${issuer}/oauth2/auth?consent_verifier=consent-verifier-1` });
      }
      case "POST /consent":
        state.consent = new URLSearchParams(text);
        return redirect(302, `${issuer}/oauth2/auth?consent_verifier=consent-verifier-1`);
      case `POST ${issuerPath}/oauth2/token`: {
        const form = new URLSearchParams(text);
        state.token = form;
        state.tokens = [...(state.tokens ?? []), form];
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (form.get("code") !== CODE || challenge !== state.authorize.get("code_challenge")) return json(400, { error: "invalid_grant" });
        const resource = form.get("resource") ?? state.authorize.get("resource");
        const wrongMint = `${state.urls.origin}/mcp`;
        if (resource === state.urls.rootResource && options.refuseRoot) return json(400, { error: "invalid_target", error_description: "root resource not trusted" });
        const access = resource === wrongMint || (options.mintForeign && resource === WRONG_AUDIENCE_RESOURCE) ? WRONG : resource === state.urls.rootResource ? ROOT_USER : USER;
        return json(200, { access_token: access, token_type: "bearer", expires_in: 3600, scope: options.grantScope ?? "openid offline_access", refresh_token: REFRESH });
      }
      case `GET ${PRM_PATH}`:
        return json(200, { ...protectedResourceMetadata("/mcp"), resource: state.urls.resource, authorization_servers: [issuer], ...options.prm });
      case "GET /.well-known/oauth-protected-resource":
        return json(200, { ...protectedResourceMetadata("/"), resource: state.urls.rootResource, authorization_servers: [issuer], ...options.prm, ...options.prmRoot });
      case `GET ${asPath}`:
        return json(200, asDoc);
      case "GET /.well-known/oauth-authorization-server":
        if (options.asAppended) return json(404, { error: "not found" });
        return json(200, asDoc);
      case "GET /api/system/version": {
        // Cloud's version endpoint; pre-U6 unless a test says otherwise.
        const kind = state.urls.origin === STAGING_CLOUD ? "staging" : "production";
        if (options.versionStatus) return json(options.versionStatus, { error: "unavailable" });
        return json(200, options.versionBody ?? { version: options.version ?? PRE_U6[kind] });
      }
      case "GET /healthz":
        return json(200, { ok: true });
      case "POST /oauth2/register": {
        const asked = JSON.parse(text);
        state.registered = asked;
        const extra = options.leakSecrets ? { client_secret: SECRET, registration_access_token: RAT, registration_client_uri: `${state.urls.origin}/oauth2/register/client-1` } : {};
        return json(201, { ...asked, client_id: "client-1", ...extra });
      }
      case "DELETE /oauth2/register/client-1":
        state.deleted.push(req.headers.authorization);
        res.writeHead(204);
        return res.end();
      case "GET /":
      case "POST /":
      case "GET /mcp":
      case "POST /mcp": {
        const auth = req.headers.authorization;
        const root = url.pathname === "/";
        // Each path names its own metadata; options.challenge breaks both, options.rootChallenge only the root.
        const pathChallenge = root ? (options.rootChallenge ?? options.challenge ?? `Bearer resource_metadata="${prmRoot}"`) : challenge;
        if (!auth) {
          if (options.mcpOpen || (root && options.rootOpen)) return json(200, {});
          return json(401, { error: "unauthorized" }, { "WWW-Authenticate": pathChallenge });
        }
        if (auth === `Bearer ${WRONG}` && options.bareWrongAudience) return json(401, { error: "unauthorized" }, { "WWW-Authenticate": pathChallenge });
        if (auth === `Bearer ${WRONG}`) return json(401, { error: "invalid_token" }, { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${root ? prmRoot : prm}"` });
        // Audience-bound tokens: the root token on "/" only, the /mcp token on "/mcp" only (as the Worker names the path's resource to Cloud).
        const accepted = root ? [GOOD, LEGACY, ROOT_USER] : [GOOD, LEGACY, USER];
        if (!accepted.some((t) => auth === `Bearer ${t}`)) return json(401, { error: "unauthorized" }, { "WWW-Authenticate": pathChallenge });
        state.paths = [...(state.paths ?? []), `${req.method} ${url.pathname} ${auth === `Bearer ${ROOT_USER}` ? "root-token" : auth === `Bearer ${USER}` ? "user-token" : "other"}`];
        const body = text ? JSON.parse(text) : undefined;
        if (body?.method === "tools/call") state.calls.push(body.params);
        // Without content:write a write tool is refused as Cloud refuses it, unless a test makes it succeed.
        if (body?.method === "tools/call" && WRITE_TOOLS.includes(body.params?.name) && options.writeIsError) {
          return json(200, { jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "insufficient_scope: content:write is required" }] } });
        }
        if (body?.method === "tools/call" && body.params?.name === "createMediaAsset" && options.createNoDrive) {
          return json(404, { code: "meshery_cloud-3880", severity: "ERROR", short_description: ["No live Google Drive connection"] });
        }
        if (body?.method === "tools/call" && WRITE_TOOLS.includes(body.params?.name) && !options.writeSucceeds && !(options.writeSucceedsFor ?? []).includes(body.params.name)) {
          return json(403, { error: "insufficient_scope" }, { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="content:write", resource_metadata="${prm}"` });
        }
        if (req.method === "GET") return json(405, {});
        return mcpAnswer(req, res, body, options.tools ?? EXPECTED_TOOLS, options);
      }
      case "PUT /upload/drive/v3/files":
        state.puts = [...(state.puts ?? []), { contentType: req.headers["content-type"], authorization: req.headers.authorization, query: url.search, bytes: raw.length, sha256: createHash("sha256").update(raw).digest("hex") }];
        return json(options.putStatus ?? 200, {});
      default:
        return json(404, { error: "not found" });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, seen, state, server };
}

/** Production URLs as the script builds them, served by the mock. Records the host each request was for. */
async function production(t, options) {
  const mock = await mockOrigin(t, options);
  mock.state.urls = {
    origin: DEFAULT_BASE,
    resource: `${PUBLIC_ORIGIN}/mcp`,
    rootResource: PUBLIC_ORIGIN,
    prm: `${PUBLIC_ORIGIN}${PRM_PATH}`,
    prmRoot: `${PUBLIC_ORIGIN}${PRM_ROOT}`,
    issuer: AUTHORIZATION_SERVER,
    issuerPath: new URL(AUTHORIZATION_SERVER).pathname.replace(/\/+$/, ""),
    registration: `${DEFAULT_BASE}/oauth2/register`,
  };
  mock.hosts = new Set();
  mock.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    mock.hosts.add(url.origin);
    if (url.origin === LOOPBACK_ORIGIN) return fetch(input, init);
    return fetch(`${mock.origin}${url.pathname}${url.search}`, init);
  };
  return mock;
}

/** Staging Cloud URLs as the script builds them, served by the same mock rewrite. */
async function stagingCloud(t, options) {
  const mock = await mockOrigin(t, options);
  mock.state.urls = {
    origin: STAGING_CLOUD,
    resource: `${STAGING_ORIGIN}/mcp`,
    rootResource: STAGING_ORIGIN,
    prm: `${STAGING_ORIGIN}${PRM_PATH}`,
    prmRoot: `${STAGING_ORIGIN}${PRM_ROOT}`,
    issuer: STAGING_CLOUD,
    issuerPath: new URL(STAGING_CLOUD).pathname.replace(/\/+$/, ""),
    registration: `${STAGING_CLOUD}/oauth2/register`,
  };
  mock.hosts = new Set();
  mock.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    mock.hosts.add(url.origin);
    if (url.origin === LOOPBACK_ORIGIN) return fetch(input, init);
    return fetch(`${mock.origin}${url.pathname}${url.search}`, init);
  };
  return mock;
}

async function smoke(mock, env = {}) {
  const lines = [];
  const outcome = await run({ env: { ...NO_TOKENS, ...env }, fetch: mock.fetch, write: (l) => lines.push(l), now: () => new Date("2026-11-12T17:00:00.000Z") });
  return { ...outcome, out: lines.join("\n"), status: Object.fromEntries(outcome.results.map((r) => [r.name, r.status])) };
}

test("no tokens: discovery, the 401 challenge and registration pass, the signed-in checks skip with what is missing, exit 0", async (t) => {
  const mock = await production(t);
  const { code, status, out } = await smoke(mock);
  assert.strictEqual(code, 0, out);
  for (const name of ["prm", "prm-root", "prm-same", "as-metadata", "as-metadata-root", "healthz", "mcp-get-401", "mcp-post-401", "mcp-get-401-root", "mcp-post-401-root", "mcp-get-landing", "mcp-get-landing-root", "dcr"]) assert.strictEqual(status[name], "pass", `${name}\n${out}`);
  for (const name of ["dcr-cleanup", "mcp-token", "cloud-token", "wrong-audience"]) assert.strictEqual(status[name], "skip", `${name}\n${out}`);
  assert.match(out, /PASS prm: GET \/\.well-known\/oauth-protected-resource\/mcp 200 resource=https:\/\/mcp\.blowhorn\.ai\/mcp /);
  assert.match(out, /PASS prm-root: GET \/\.well-known\/oauth-protected-resource 200 resource=https:\/\/mcp\.blowhorn\.ai /);
  assert.match(out, /PASS prm-same: \/\.well-known\/oauth-protected-resource\/mcp and \/\.well-known\/oauth-protected-resource differ only in resource/);
  assert.match(out, /PASS mcp-post-401: POST \/mcp initialize 401 WWW-Authenticate: Bearer resource_metadata="https:\/\/mcp\.blowhorn\.ai\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.match(out, /PASS mcp-get-401-root: GET \/ 401 WWW-Authenticate: Bearer resource_metadata="https:\/\/mcp\.blowhorn\.ai\/\.well-known\/oauth-protected-resource"\n/);
  assert.match(out, /PASS mcp-post-401-root: POST \/ initialize 401 WWW-Authenticate: Bearer resource_metadata="https:\/\/mcp\.blowhorn\.ai\/\.well-known\/oauth-protected-resource"\n/);
  assert.match(out, /PASS mcp-get-landing: GET \/mcp \(Accept: text\/html\) 200 text\/html; charset=utf-8\n/);
  assert.match(out, /PASS mcp-get-landing-root: GET \/ \(Accept: text\/html\) 200 text\/html; charset=utf-8\n/);
  assert.ok(mock.seen.some((s) => s.method === "POST" && s.path === "/"), "the root was probed");
  assert.match(out, /PASS dcr: POST https:\/\/cloud\.blowhorn\.ai\/oauth2\/register 201 client_id=client-1 token_endpoint_auth_method=none/);
  assert.match(out, /RFC 7592 delete is not available; client "blowhorn-mcp-hosted-smoke 2026-11-12T17:00:00\.000Z"/);
  for (const n of [...ENV_NAMES.mcpToken, ...ENV_NAMES.cloudToken, ...ENV_NAMES.wrongAudToken]) assert.ok(out.includes(n), `names ${n}`);
  assert.match(out, /^OK: /m);

  assert.deepStrictEqual([...mock.hosts].sort(), [DEFAULT_BASE, PUBLIC_ORIGIN].sort(), "only the origin and the issuer the metadata named");
  assert.ok(mock.seen.every((s) => s.ua === USER_AGENT), "every request sends the smoke User-Agent");
  assert.ok(mock.seen.every((s) => !s.authorization), "no credential without a token");
  assert.deepStrictEqual(mock.state.registered, {
    client_name: `${CLIENT_NAME_PREFIX} 2026-11-12T17:00:00.000Z`,
    redirect_uris: ["http://127.0.0.1:8976/oauth/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "native",
  });
});

test("a live check that fails exits 1: wrong metadata resource, and an open /mcp", async (t) => {
  const wrong = await smoke(await production(t, { prm: { resource: "https://cloud.blowhorn.ai/mcp" } }));
  assert.strictEqual(wrong.code, 1);
  assert.strictEqual(wrong.status.prm, "fail");
  assert.match(wrong.out, /FAIL prm: .*schema: .*resource/);
  assert.strictEqual(wrong.status["as-metadata"], "skip", "nothing to follow");
  assert.match(wrong.out, /^FAILED: /m);

  const basic = await smoke(await production(t, { challenge: "Basic realm=\"mcp\"" }));
  assert.strictEqual(basic.code, 1);
  assert.match(basic.out, /FAIL mcp-get-401: .*WWW-Authenticate is not a Bearer-scheme challenge;/);

  const open = await smoke(await production(t, { mcpOpen: true }));
  assert.strictEqual(open.code, 1);
  assert.match(open.out, /FAIL mcp-get-401: GET \/mcp 200 WWW-Authenticate: \(none\) \(expected 401; /);
  assert.strictEqual(open.status["mcp-post-401"], "fail");
});

test("the landing checks fail on their own: a 401 for a browser, a missing page element, a script, a weakened CSP, a marker on the wrong origin", async (t) => {
  const missing = await smoke(await production(t, { landing: "missing" }));
  assert.strictEqual(missing.code, 1);
  assert.match(missing.out, /FAIL mcp-get-landing: GET \/mcp \(Accept: text\/html\) 401 .*expected 200/);
  assert.match(missing.out, /FAIL mcp-get-landing-root: /);
  assert.strictEqual(missing.status["mcp-get-401"], "pass", "the 401 checks do not depend on the landing");
  assert.strictEqual(missing.status["mcp-post-401-root"], "pass");

  const wrongUrl = await smoke(await production(t, { landing: "wrongurl" }));
  assert.match(wrongUrl.out, /FAIL mcp-get-landing: .*the page lacks the connector URL https:\/\/mcp\.blowhorn\.ai/);

  const script = await smoke(await production(t, { landing: "script" }));
  assert.match(script.out, /FAIL mcp-get-landing-root: .*the page has a script/);

  const csp = await smoke(await production(t, { landing: "nocsp" }));
  assert.match(csp.out, /FAIL mcp-get-landing: .*Content-Security-Policy is "default-src \*"/);

  const unmarked = await smoke(await stagingCloud(t, { landing: "unmarked" }), { SMOKE_HOSTED_BASE: STAGING_ORIGIN });
  assert.match(unmarked.out, /FAIL mcp-get-landing: .*the staging page is not marked staging/);
});

test("the root checks fail on their own: the /mcp document at the root, a root challenge naming the /mcp metadata, an open root", async (t) => {
  // The pre-root Worker answered the /mcp document at both metadata paths.
  const oldDoc = await smoke(await production(t, { prmRoot: { resource: `${PUBLIC_ORIGIN}/mcp` } }));
  assert.strictEqual(oldDoc.code, 1, oldDoc.out);
  assert.strictEqual(oldDoc.status.prm, "pass");
  assert.strictEqual(oldDoc.status["prm-root"], "fail");
  assert.match(oldDoc.out, /FAIL prm-root: .*resource https:\/\/mcp\.blowhorn\.ai\/mcp is not https:\/\/mcp\.blowhorn\.ai[;)]/);
  assert.ok(!("prm-same" in oldDoc.status), "prm-same needs both documents valid");

  const slash = await smoke(await production(t, { prmRoot: { resource: `${PUBLIC_ORIGIN}/` } }));
  assert.strictEqual(slash.status["prm-root"], "fail", "a trailing slash is not the root resource");

  const drift = await smoke(await production(t, { prmRoot: { scopes_supported: ["openid"] } }));
  assert.strictEqual(drift.status["prm-root"], "pass", drift.out);
  assert.strictEqual(drift.status["prm-same"], "fail", drift.out);
  assert.match(drift.out, /FAIL prm-same: \/\.well-known\/oauth-protected-resource\/mcp and \/\.well-known\/oauth-protected-resource differ in more than resource/);

  const wrongMeta = await smoke(await production(t, { rootChallenge: `Bearer resource_metadata="${PUBLIC_ORIGIN}${PRM_PATH}"` }));
  assert.strictEqual(wrongMeta.code, 1);
  assert.strictEqual(wrongMeta.status["mcp-post-401"], "pass");
  assert.match(wrongMeta.out, /FAIL mcp-get-401-root: GET \/ 401 .*lacks resource_metadata="https:\/\/mcp\.blowhorn\.ai\/\.well-known\/oauth-protected-resource"/);
  assert.strictEqual(wrongMeta.status["mcp-post-401-root"], "fail");

  const open = await smoke(await production(t, { rootOpen: true }));
  assert.strictEqual(open.code, 1);
  assert.strictEqual(open.status["mcp-get-401"], "pass");
  assert.match(open.out, /FAIL mcp-post-401-root: POST \/ initialize 200 WWW-Authenticate: \(none\) \(expected 401; /);
});

test("authorization server metadata: the RFC 8414 origin-root URL passes, and its issuer must be the one the metadata named", async (t) => {
  const ok = await smoke(await production(t));
  assert.match(ok.out, /PASS as-metadata: GET https:\/\/cloud\.blowhorn\.ai\/\.well-known\/oauth-authorization-server 200/);
  assert.match(ok.out, /PASS as-metadata-root: GET https:\/\/cloud\.blowhorn\.ai\/\.well-known\/oauth-authorization-server 200/);

  const appended = await smoke(await production(t, { asAppended: true }));
  assert.strictEqual(appended.code, 1);
  assert.match(appended.out, /FAIL as-metadata: GET https:\/\/cloud\.blowhorn\.ai\/\.well-known\/oauth-authorization-server 404/);

  const other = await smoke(await production(t, { asIssuer: "https://elsewhere.example" }));
  assert.strictEqual(other.code, 1);
  assert.strictEqual(other.status["as-metadata"], "fail");
  assert.strictEqual(other.status["as-metadata-root"], "fail");
  assert.match(other.out, /FAIL as-metadata: .*issuer https:\/\/elsewhere\.example is not https:\/\/cloud\.blowhorn\.ai/);
});

test("a wrong-audience token answered by a bare 401 without error=invalid_token fails", async (t) => {
  const mock = await production(t, { bareWrongAudience: true });
  const { code, status, out } = await smoke(mock, { SMOKE_HOSTED_WRONG_AUD_TOKEN: WRONG });
  assert.strictEqual(status["wrong-audience"], "fail", out);
  assert.notStrictEqual(code, 0, out);
});

test("with every token: SDK initialize at 2025-11-25, the six read tools below the U6 floor, a read call, the legacy path labeled, wrong audience refused, no token printed", async (t) => {
  const mock = await production(t);
  const { code, status, out } = await smoke(mock, { SMOKE_HOSTED_TOKEN: GOOD, BLOWHORN_CLOUD_TOKEN: LEGACY, SMOKE_HOSTED_WRONG_AUD_TOKEN: WRONG, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" });
  assert.strictEqual(code, 0, out);
  for (const p of ["mcp-token", "cloud-token"]) {
    assert.strictEqual(status[`${p}-initialize`], "pass", out);
    assert.strictEqual(status[`${p}-tools-list`], "pass", out);
    assert.strictEqual(status[`${p}-tools-call`], "pass", out);
  }
  assert.strictEqual(status["wrong-audience"], "pass", out);
  assert.match(out, /PASS mcp-token-initialize: initialize 200 protocolVersion=2025-11-25/);
  assert.match(out, new RegExp(`PASS mcp-token-tools-list: tools/list 200 tools=${EXPECTED_TOOLS.join(",")}`));
  assert.match(out, /PASS mcp-token-tools-call: tools\/call getEvents 200/);
  assert.match(out, /legacy Cloud API token, not an MCP OAuth audience-bound token/);
  assert.match(out, /PASS wrong-audience: POST \/mcp initialize 401 WWW-Authenticate: Bearer error="invalid_token"/);
  assert.deepStrictEqual(callsTo(mock, "getEvents"), [{ name: "getEvents", arguments: { organizationId: "org-1" } }, { name: "getEvents", arguments: { organizationId: "org-1" } }]);
  assert.ok(mock.state.calls.every((c) => ["getEvents", "getConnections"].includes(c.name)), "only the read calls are made");
  for (const p of ["mcp-token", "cloud-token"]) for (const check of ["", "-kind", "-status", "-type"]) assert.strictEqual(status[`${p}-connections-summary${check}`], "pass", `${p} ${check}\n${out}`);
  assert.ok(mock.seen.every((s) => s.ua === USER_AGENT), "the SDK traffic sends the smoke User-Agent too");
  for (const secret of [GOOD, LEGACY, WRONG]) assert.ok(!out.includes(secret), "no token in the output");
});

const CONNECTIONS_CHECKS = ["", "-kind", "-status", "-type"].map((c) => `mcp-token-connections-summary${c}`);
const ORG = { SMOKE_HOSTED_TOKEN: GOOD, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" };

test("getConnections summary: a correct unfiltered and filtered page pass, the filters are sent as arrays, counts only are printed (blowhorn-mcp#70)", async (t) => {
  const mock = await production(t);
  const { code, status, out } = await smoke(mock, ORG);
  assert.strictEqual(code, 0, out);
  for (const name of CONNECTIONS_CHECKS) assert.strictEqual(status[name], "pass", `${name}\n${out}`);
  assert.match(out, /PASS mcp-token-connections-summary: tools\/call getConnections pageSize=50 200 totalCount=5 connections=5 statusSummaryTotal=5/);
  assert.match(out, /PASS mcp-token-connections-summary-kind: tools\/call getConnections pageSize=50 kind=\["youtube"\] \(the reproduction in blowhorn-mcp#70\) totalCount=2 connections=2 statusSummaryTotal=2/);
  assert.match(out, /PASS mcp-token-connections-summary-status: .*status=\["blowhorn-smoke-absent"\].* totalCount=0 connections=0 statusSummaryTotal=0/);
  assert.match(out, /PASS mcp-token-connections-summary-type: .*type=\["blowhorn-smoke-absent"\].* totalCount=0 connections=0 statusSummaryTotal=0/);
  assert.deepStrictEqual(callsTo(mock, "getConnections").map((c) => c.arguments), [
    { organizationId: "org-1", pageSize: 50 },
    { organizationId: "org-1", pageSize: 50, kind: ["youtube"] },
    { organizationId: "org-1", pageSize: 50, status: ["blowhorn-smoke-absent"] },
    { organizationId: "org-1", pageSize: 50, type: ["blowhorn-smoke-absent"] },
  ]);
  for (const id of CONNECTIONS.map((c) => c.id)) assert.ok(!out.includes(id), `no connection id (${id}) in the output`);
});

test("getConnections summary: the empty match for the issue's account (no youtube) is zeros, which passes", async (t) => {
  const { code, status, out } = await smoke(await production(t, { connections: NO_YOUTUBE }), ORG);
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["mcp-token-connections-summary-kind"], "pass", out);
  assert.match(out, /PASS mcp-token-connections-summary-kind: .* totalCount=0 connections=0 statusSummaryTotal=0/);
});

test("getConnections summary: the #70 shape (empty youtube list, totalCount 0, the unfiltered summary) is a named skip, not a failure", async (t) => {
  for (const connectionsBug of ["unfiltered-summary", "issue-summary"]) {
    const { code, status, out } = await smoke(await production(t, { connections: NO_YOUTUBE, connectionsBug }), ORG);
    assert.strictEqual(code, 0, `${connectionsBug}\n${out}`);
    assert.strictEqual(status["mcp-token-connections-summary"], "pass", out);
    assert.strictEqual(status["mcp-token-connections-summary-kind"], "skip", out);
    assert.match(out, /SKIP mcp-token-connections-summary-kind: .* totalCount=0 connections=0 statusSummaryTotal=\d+: Cloud still counts every kind in statusSummary \(blowhorn-mcp#70\); the expected answer is zeros or an omitted summary/);
    assert.ok(!out.includes("FAIL"), out);
  }
});

test("getConnections summary: a youtube filter with matches whose summary is still the unfiltered one is the same known skip", async (t) => {
  const { code, status, out } = await smoke(await production(t, { connectionsBug: "unfiltered-summary" }), ORG);
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["mcp-token-connections-summary"], "pass", out);
  for (const f of ["kind", "status", "type"]) assert.strictEqual(status[`mcp-token-connections-summary-${f}`], "skip", f);
  assert.match(out, /SKIP mcp-token-connections-summary-kind: .* totalCount=2 connections=2 statusSummaryTotal=5: Cloud still counts every kind/);
});

test("getConnections summary: an unfiltered summary that does not sum to totalCount fails the run", async (t) => {
  const { code, status, out } = await smoke(await production(t, { connectionsBug: "no-sum" }), ORG);
  assert.strictEqual(code, 1, out);
  assert.strictEqual(status["mcp-token-connections-summary"], "fail", out);
  assert.match(out, /FAIL mcp-token-connections-summary: .*statusSummary sums to 6 but totalCount is 5/);
});

test("getConnections summary: a page that is not a ConnectionPage, and an isError result, fail", async (t) => {
  const invalid = await smoke(await production(t, { connectionsBug: "invalid" }), ORG);
  assert.strictEqual(invalid.code, 1, invalid.out);
  for (const name of CONNECTIONS_CHECKS) assert.strictEqual(invalid.status[name], "fail", `${name}\n${invalid.out}`);
  assert.match(invalid.out, /FAIL mcp-token-connections-summary: .*not a valid getConnections page/);
  const isError = await smoke(await production(t, { connectionsIsError: true }), ORG);
  assert.strictEqual(isError.code, 1, isError.out);
  assert.match(isError.out, /FAIL mcp-token-connections-summary: tools\/call getConnections returned isError/);
});

test("getConnections summary: a tool with no kind, status or type input skips those calls with the reason and sends no unknown argument", async (t) => {
  const bare = { name: "getConnections", inputSchema: { type: "object", properties: { organizationId: { type: "string" } }, required: ["organizationId"] } };
  const tools = [...EXPECTED_TOOLS.filter((n) => n !== "getConnections"), bare];
  const mock = await production(t, { tools });
  const { code, status, out } = await smoke(mock, ORG);
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["mcp-token-connections-summary"], "pass", out);
  for (const f of ["kind", "status", "type"]) {
    assert.strictEqual(status[`mcp-token-connections-summary-${f}`], "skip", f);
    assert.match(out, new RegExp(`SKIP mcp-token-connections-summary-${f}: getConnections has no ${f} input, so no filtered call is made`));
  }
  assert.deepStrictEqual(callsTo(mock, "getConnections").map((c) => c.arguments), [{ organizationId: "org-1" }]);
});

test("getConnections summary: an enum status or type picks a value the unfiltered list does not use, and skips when every value is used", async (t) => {
  const withEnums = (statusEnum, typeEnum) => ({
    name: "getConnections",
    inputSchema: { type: "object", required: ["organizationId"], properties: { ...CONNECTIONS_INPUT.properties, status: { type: "array", items: { type: "string", enum: statusEnum } }, type: { type: "array", items: { type: "string", enum: typeEnum } } } },
  });
  const tools = (def) => [...EXPECTED_TOOLS.filter((n) => n !== "getConnections"), def];
  const mock = await production(t, { tools: tools(withEnums(["connected", "disconnected", "not found", "registered"], ["storage", "social", "metrics"])) });
  const { status, out } = await smoke(mock, ORG);
  assert.strictEqual(status["mcp-token-connections-summary-status"], "pass", out);
  assert.strictEqual(status["mcp-token-connections-summary-type"], "pass", out);
  assert.deepStrictEqual(callsTo(mock, "getConnections").slice(2).map((c) => c.arguments), [{ organizationId: "org-1", pageSize: 50, status: ["registered"] }, { organizationId: "org-1", pageSize: 50, type: ["metrics"] }]);
  const used = await smoke(await production(t, { tools: tools(withEnums(["connected", "disconnected", "not found"], ["storage", "social"])) }), ORG);
  assert.strictEqual(used.status["mcp-token-connections-summary-status"], "skip", used.out);
  assert.match(used.out, /SKIP mcp-token-connections-summary-status: every listed status value is used by the unfiltered connections/);
  assert.strictEqual(used.code, 0, used.out);
});

test("getConnections summary: without an organization the checks skip with the reason, and make no call", async (t) => {
  const mock = await production(t);
  const { code, status, out } = await smoke(mock, { SMOKE_HOSTED_TOKEN: GOOD });
  assert.strictEqual(code, 0, out);
  for (const name of CONNECTIONS_CHECKS) assert.strictEqual(status[name], "skip", name);
  assert.match(out, /SKIP mcp-token-connections-summary: getConnections needs organizationId; only organizationId can be supplied \(SMOKE_HOSTED_ORGANIZATION_ID or BLOWHORN_CLOUD_ORGANIZATION\)/);
  assert.strictEqual(callsTo(mock, "getConnections").length, 0);
});

test("only the legacy token: that path runs and says the MCP OAuth path was skipped; no organization skips only the call", async (t) => {
  const { code, status, out } = await smoke(await production(t), { BLOWHORN_CLOUD_TOKEN: LEGACY });
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["mcp-token"], "skip");
  assert.match(out, /SKIP mcp-token: MCP OAuth token path skipped: SMOKE_HOSTED_TOKEN and BLOWHORN_MCP_TOKEN are unset/);
  assert.strictEqual(status["cloud-token-tools-list"], "pass");
  assert.strictEqual(status["cloud-token-tools-call"], "skip");
  assert.match(out, /SKIP cloud-token-tools-call: getEvents requires organizationId and SMOKE_HOSTED_ORGANIZATION_ID and BLOWHORN_CLOUD_ORGANIZATION are unset/);
});

test("an extra or missing tool fails tools/list", async (t) => {
  const { code, out } = await smoke(await production(t, { tools: [...EXPECTED_TOOLS.slice(1), "deleteEverything"] }), { BLOWHORN_MCP_TOKEN: GOOD });
  assert.strictEqual(code, 1);
  assert.match(out, /FAIL mcp-token-tools-list: .*\(missing listContentItems; extra deleteEverything; Cloud production production-v1\.0\.396\)/);
});

test("a tool Cloud may add (getPlatformSessions) passes tools/list, listed or not, if it takes the organization selector; another extra still fails", async (t) => {
  const withIt = await smoke(await production(t, { tools: [...EXPECTED_TOOLS, ...OPTIONAL_TOOLS] }), { BLOWHORN_MCP_TOKEN: GOOD });
  assert.match(withIt.out, new RegExp(`PASS mcp-token-tools-list: tools/list 200 tools=${[...EXPECTED_TOOLS, ...OPTIONAL_TOOLS].join(",")} \\(Cloud production`));
  const without = await smoke(await production(t, { tools: [...EXPECTED_TOOLS] }), { BLOWHORN_MCP_TOKEN: GOOD });
  assert.match(without.out, new RegExp(`PASS mcp-token-tools-list: tools/list 200 tools=${EXPECTED_TOOLS.join(",")} \\(Cloud production`));
  const other = await smoke(await production(t, { tools: [...EXPECTED_TOOLS, ...OPTIONAL_TOOLS, "deleteEverything"] }), { BLOWHORN_MCP_TOKEN: GOOD });
  assert.match(other.out, /FAIL mcp-token-tools-list: .*extra deleteEverything[;)]/);
  const bare = { name: "getPlatformSessions", inputSchema: { type: "object", properties: {} } };
  const noSelector = await smoke(await production(t, { tools: [...EXPECTED_TOOLS, bare] }), { BLOWHORN_MCP_TOKEN: GOOD });
  assert.match(noSelector.out, /FAIL mcp-token-tools-list: .*no organizationId on getPlatformSessions[;)]/);
});

test("registration secrets are never printed, and RFC 7592 cleanup runs when the answer offers it", async (t) => {
  const mock = await production(t, { leakSecrets: true });
  const { status, out } = await smoke(mock);
  assert.strictEqual(status.dcr, "fail", "a public client must not get a client_secret");
  assert.match(out, /client_secret was returned for a public client \(redacted\)/);
  assert.strictEqual(status["dcr-cleanup"], "pass", out);
  assert.deepStrictEqual(mock.state.deleted, [`Bearer ${RAT}`]);
  assert.ok(!out.includes(SECRET) && !out.includes(RAT), out);
});

test("CLI: --base points every check at that origin, follows the issuer its metadata names, and exits by the results", async (t) => {
  const mock = await mockOrigin(t);
  const origin = mock.origin;
  mock.state.urls = { origin, resource: `${origin}/mcp`, rootResource: origin, prm: `${origin}${PRM_PATH}`, prmRoot: `${origin}${PRM_ROOT}`, issuer: `${origin}/auth`, issuerPath: "/auth", registration: `${origin}/oauth2/register` };
  const env = { ...process.env, ...NO_TOKENS };
  const ok = await promisify(execFile)(process.execPath, [SCRIPT, "--base", origin], { env });
  assert.match(ok.stdout, new RegExp(`PASS as-metadata: GET ${origin}/\\.well-known/oauth-authorization-server/auth 200`));
  assert.match(ok.stdout, new RegExp(`PASS prm-root: GET /\\.well-known/oauth-protected-resource 200 resource=${origin} `));
  assert.match(ok.stdout, /^OK: 13 pass, 0 fail, 5 skip$/m);

  mock.state.urls.prm = "https://elsewhere.example/prm";
  await assert.rejects(promisify(execFile)(process.execPath, [SCRIPT, "--base", origin], { env }), (err) => {
    assert.strictEqual(err.code, 1);
    assert.match(err.stdout, /FAIL mcp-post-401: .*lacks resource_metadata=/);
    assert.match(err.stdout, /PASS mcp-post-401-root: /, "the root challenge is judged on its own");
    return true;
  });
  assert.ok(mock.seen.every((s) => s.ua === USER_AGENT));
});

test("test account unset: user-token skips naming both variables, and nothing signs in", async (t) => {
  const mock = await production(t);
  const { code, status, out } = await smoke(mock, { BLOWHORN_MCP_TEST_EMAIL: EMAIL });
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["user-token"], "skip");
  assert.match(out, /SKIP user-token: test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD is unset \(it needs both BLOWHORN_MCP_TEST_EMAIL and BLOWHORN_MCP_TEST_PASSWORD\)/);
  const none = await smoke(mock);
  assert.match(none.out, /SKIP user-token: test account sign-in skipped: BLOWHORN_MCP_TEST_EMAIL and BLOWHORN_MCP_TEST_PASSWORD are unset/);
  assert.ok(!mock.seen.some((s) => s.path.startsWith("/api/auth") || s.path.endsWith("/oauth2/auth")), "no sign-in without the test account");

  const withToken = await smoke(mock, { ...ACCOUNT, SMOKE_HOSTED_TOKEN: GOOD });
  assert.match(withToken.out, /SKIP user-token: test account sign-in not used: SMOKE_HOSTED_TOKEN is set/);
  assert.ok(!mock.seen.some((s) => s.path.startsWith("/api/auth")), "a provided MCP token wins");
});

test("test account unverified: the login redirect to /verification skips the signed-in checks with what a person must do, exit 0", async (t) => {
  const mock = await production(t, { unverified: true });
  const { code, status, out } = await smoke(mock, ACCOUNT);
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["user-login"], "skip", out);
  assert.match(out, /SKIP user-login: POST https:\/\/cloud\.blowhorn\.ai\/api\/auth\/flow\/submit\?type=login 303 Location: https:\/\/cloud\.blowhorn\.ai\/verification: email verification is required for BLOWHORN_MCP_TEST_EMAIL=smoke-account@example\.test\. A person who can read that inbox must open the verification link/);
  assert.match(out, /then re-run the smoke/);
  assert.ok(!Object.keys(status).some((n) => n.startsWith("user-token-")), "no signed-in check ran");
  assert.strictEqual(mock.state.flowQuery.get("type"), "login");
  assert.strictEqual(mock.state.flowQuery.get("login_challenge"), "login-1");
  for (const secret of [PASSWORD, CSRF, CSRF_COOKIE]) assert.ok(!out.includes(secret), "no password, csrf or cookie in the output");
});

test("test account against live Cloud's flow wrapper: the flow id, csrf and action come from flow.*, the unverified login skips, exit 0, no secret printed", async (t) => {
  const mock = await production(t, { unverified: true, flowShape: "cloud" });
  const { code, status, out } = await smoke(mock, ACCOUNT);
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["user-login"], "skip", out);
  assert.match(out, /SKIP user-login: POST https:\/\/cloud\.blowhorn\.ai\/api\/auth\/flow\/submit\?type=login 303 Location: https:\/\/cloud\.blowhorn\.ai\/verification: email verification is required for BLOWHORN_MCP_TEST_EMAIL=smoke-account@example\.test\./);
  assert.ok(!out.includes("FAIL"), out);
  assert.ok(!Object.keys(status).some((n) => n.startsWith("user-token-")), "no signed-in check ran");
  const login = mock.state.login;
  assert.deepStrictEqual(Object.fromEntries(login.query), { id: "cloud-flow-1", type: "login" });
  assert.deepStrictEqual(Object.fromEntries(login.form), { identifier: EMAIL, password: PASSWORD, method: "password", csrf_token: CSRF });
  assert.ok(login.cookie.includes(`csrf_token_1=${CSRF_COOKIE}`), "the flow's cookies are forwarded");
  for (const secret of [PASSWORD, CSRF, CSRF_COOKIE]) assert.ok(!out.includes(secret), "no password, csrf or cookie in the output");
});

test("test account: a 200 flow answer with no flow id fails naming its top-level keys, never its body", async (t) => {
  const mock = await production(t, { flowShape: "unknown" });
  const { code, status, out } = await smoke(mock, ACCOUNT);
  assert.strictEqual(code, 1, out);
  assert.strictEqual(status["user-login"], "fail", out);
  assert.match(out, /FAIL user-login: GET https:\/\/cloud\.blowhorn\.ai\/api\/auth\/flow\?type=login 200 \(expected 200 and a login flow id at flow\.id or id; top-level keys: status,data\)/);
  assert.strictEqual(mock.state.login, undefined, "the password was never submitted");
  for (const secret of [PASSWORD, CSRF]) assert.ok(!out.includes(secret));
});

test("test account verified: authorization code + PKCE through login and a plain consent form, code exchanged with the verifier, then initialize and the tools, no secret printed", async (t) => {
  const mock = await production(t, { consent: "form" });
  const { code, status, out } = await smoke(mock, { ...ACCOUNT, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" });
  assert.strictEqual(code, 0, out);
  for (const name of ["user-login", "user-consent", "user-authorize", "user-token", "user-token-initialize", "user-token-tools-list", "user-token-tools-call", "user-token-root", "user-token-root-initialize", "user-token-root-tools-list", "wrong-audience"]) assert.strictEqual(status[name], "pass", `${name}\n${out}`);
  assert.ok(!("invalid-target" in status), `production must not grow an invalid-target check\n${out}`);
  assert.match(out, /PASS user-token-initialize: initialize 200 protocolVersion=2025-11-25/);
  assert.match(out, new RegExp(`PASS user-token-tools-list: tools/list 200 tools=${EXPECTED_TOOLS.join(",")}`));
  assert.match(out, /PASS user-token: POST https:\/\/cloud\.blowhorn\.ai\/oauth2\/token 200 token_type="bearer" expires_in=3600 scope="openid offline_access"/);
  // The root pass: its own mint, then initialize and the same exact catalog on "/".
  assert.match(out, /PASS user-token-root: resource https:\/\/mcp\.blowhorn\.ai: POST https:\/\/cloud\.blowhorn\.ai\/oauth2\/token 200/);
  assert.match(out, /PASS user-token-root-initialize: initialize on \/ 200 protocolVersion=2025-11-25/);
  assert.match(out, new RegExp(`PASS user-token-root-tools-list: tools/list on / 200 tools=${EXPECTED_TOOLS.join(",")} \\(Cloud production`));
  for (const tail of ["-tools-call", "-write-scope", "-connections-summary", "-media-quota"]) assert.ok(!(`user-token-root${tail}` in status), `the root pass checks only the catalog: ${tail}`);
  assert.ok(mock.state.paths.includes("POST / root-token"), "the root token went to /");
  assert.ok(!mock.state.paths.includes("POST /mcp root-token") && !mock.state.paths.includes("POST / user-token"), "each token went only to its own path");

  const resources = (mock.state.authorizes ?? [mock.state.authorize]).map((a) => a.get("resource"));
  assert.deepStrictEqual(resources, ["https://mcp.blowhorn.ai/mcp", "https://mcp.blowhorn.ai", WRONG_AUDIENCE_RESOURCE]);
  const a = mock.state.authorizes[0];
  assert.deepStrictEqual(
    { response_type: a.get("response_type"), client_id: a.get("client_id"), redirect_uri: a.get("redirect_uri"), scope: a.get("scope"), resource: a.get("resource"), code_challenge_method: a.get("code_challenge_method") },
    { response_type: "code", client_id: "client-1", redirect_uri: REDIRECT_URI, scope: "openid offline_access", resource: "https://mcp.blowhorn.ai/mcp", code_challenge_method: "S256" },
  );
  const login = mock.state.login;
  assert.deepStrictEqual(Object.fromEntries(login.form), { identifier: EMAIL, password: PASSWORD, method: "password", csrf_token: CSRF });
  assert.strictEqual(login.query.get("id"), "flow-1");
  assert.ok(login.cookie.includes(`csrf_token_1=${CSRF_COOKIE}`), "the flow's cookies are forwarded");
  assert.deepStrictEqual(Object.fromEntries(mock.state.consent), { consent_challenge: "consent-1", grant_scope: "openid", submit: "accept" });
  const tokens = mock.state.tokens ?? [mock.state.token];
  assert.deepStrictEqual(tokens.map((tok) => tok.get("resource")), ["https://mcp.blowhorn.ai/mcp", "https://mcp.blowhorn.ai", WRONG_AUDIENCE_RESOURCE]);
  const tok = tokens[0];
  assert.deepStrictEqual(
    { grant_type: tok.get("grant_type"), code: tok.get("code"), client_id: tok.get("client_id"), redirect_uri: tok.get("redirect_uri"), resource: tok.get("resource") },
    { grant_type: "authorization_code", code: CODE, client_id: "client-1", redirect_uri: REDIRECT_URI, resource: "https://mcp.blowhorn.ai/mcp" },
  );
  assert.ok(mock.hosts.has(new URL(REDIRECT_URI).origin), "the code arrived on the loopback redirect");
  assert.ok(mock.seen.some((s) => s.authorization === `Bearer ${USER}`), "/mcp saw the obtained token");
  assert.ok(mock.seen.some((s) => s.authorization === `Bearer ${WRONG}`), "/mcp saw the wrong-audience token");
  assert.ok(mock.seen.every((s) => s.ua === USER_AGENT));
  for (const secret of [PASSWORD, CSRF, CSRF_COOKIE, SESSION, CODE, USER, ROOT_USER, REFRESH, WRONG, ...tokens.map((x) => x.get("code_verifier"))]) assert.ok(!out.includes(secret), `no secret in the output: ${secret.slice(0, 8)}`);
});

test("test account: a root mint the authorization server refuses fails user-token-root, and the /mcp checks and wrong-audience still run", async (t) => {
  const mock = await production(t, { consent: "form", refuseRoot: true });
  const { code, status, out } = await smoke(mock, { ...ACCOUNT, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" });
  assert.strictEqual(code, 1, out);
  assert.strictEqual(status["user-token-root"], "fail", out);
  assert.match(out, /FAIL user-token-root: resource https:\/\/mcp\.blowhorn\.ai: user-token fail: POST https:\/\/cloud\.blowhorn\.ai\/oauth2\/token 400 .*error=invalid_target/);
  assert.ok(!("user-token-root-initialize" in status), "no root token, no root checks");
  for (const name of ["user-token", "user-token-initialize", "user-token-tools-list", "wrong-audience"]) assert.strictEqual(status[name], "pass", `${name}\n${out}`);
});

test("test account against Cloud's consent-request API: the widget page is accepted with the binding cookie, then initialize and the tools, no secret printed", async (t) => {
  const mock = await production(t, { consent: "api" });
  const { code, status, out } = await smoke(mock, { ...ACCOUNT, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" });
  assert.strictEqual(code, 0, out);
  for (const name of ["user-login", "user-consent", "user-authorize", "user-token", "user-token-initialize", "user-token-tools-list", "user-token-tools-call", "wrong-audience"]) assert.strictEqual(status[name], "pass", `${name}\n${out}`);
  assert.match(out, /PASS user-consent: consent-request API at https:\/\/cloud\.blowhorn\.ai\/oauth\/consent accepted: POST https:\/\/cloud\.blowhorn\.ai\/api\/identity\/oauth\/consent-requests\/accept 200/);
  assert.deepStrictEqual(mock.state.consentApi.body, { consentChallenge: "consent-1" });
  assert.ok(mock.state.consentApi.cookie.includes(`oauth_consent_test=${CONSENT_BINDING}`), "the /consent binding cookie is forwarded to the accept API");
  for (const secret of [PASSWORD, CSRF, CSRF_COOKIE, SESSION, CONSENT_BINDING, CODE, USER, REFRESH, WRONG]) assert.ok(!out.includes(secret), "no secret in the output");
});

test("test account: a consent page that needs a browser, or a Cloudflare challenge, is a skip naming the URL and the step, never a pass", async (t) => {
  const widget = await smoke(await production(t, { consent: "widget" }), ACCOUNT);
  assert.strictEqual(widget.code, 0, widget.out);
  assert.strictEqual(widget.status["user-login"], "pass");
  assert.strictEqual(widget.status["user-consent"], "skip");
  assert.strictEqual(widget.status["wrong-audience"], "skip", widget.out);
  assert.match(widget.out, /SKIP user-consent: GET https:\/\/cloud\.blowhorn\.ai\/consent 200 has no plain HTML form, and POST https:\/\/cloud\.blowhorn\.ai\/api\/identity\/oauth\/consent-requests\/accept 404; a person \(or a browser driver\) must open https:\/\/cloud\.blowhorn\.ai\/oauth2\/auth\?/);

  const blocked = await smoke(await production(t, { consent: "cloudflare" }), ACCOUNT);
  assert.strictEqual(blocked.code, 0, blocked.out);
  assert.strictEqual(blocked.status["user-authorize"], "skip");
  assert.match(blocked.out, /SKIP user-authorize: GET https:\/\/cloud\.blowhorn\.ai\/consent\?consent_challenge=consent-1 403 is a Cloudflare challenge/);
  for (const r of [widget, blocked]) {
    assert.ok(!Object.keys(r.status).some((n) => n.startsWith("user-token")), "no token, no signed-in checks");
    for (const secret of [PASSWORD, CSRF, CSRF_COOKIE, SESSION]) assert.ok(!r.out.includes(secret));
  }
});

test("test account issuer allowlist: an authorization_endpoint off the two Cloud issuers, or a redirect off the issuer, skips and never receives the password", async (t) => {
  const staging = await production(t, { authorizeAt: "https://staging.example/oauth2/auth" });
  const pinned = await smoke(staging, ACCOUNT);
  assert.strictEqual(pinned.code, 0, pinned.out);
  assert.strictEqual(pinned.status["user-token"], "skip", pinned.out);
  assert.match(pinned.out, /SKIP user-token: test account sign-in skipped: the authorization_endpoint is at https:\/\/staging\.example, which is not on the test-account issuer allowlist \(https:\/\/cloud\.blowhorn\.ai, https:\/\/staging-cloud\.layer5\.io\); SMOKE_HOSTED_TOKEN or BLOWHORN_MCP_TOKEN can still check this base/);
  assert.ok(!staging.hosts.has("https://staging.example"), "nothing was sent to the other origin");
  assert.ok(!staging.seen.some((s) => s.path.startsWith("/api/auth") || s.path.endsWith("/oauth2/auth")), "no sign-in started");
  assert.strictEqual(staging.state.login, undefined);

  const away = await production(t, { loginAt: "https://elsewhere.example" });
  const off = await smoke(away, ACCOUNT);
  assert.strictEqual(off.code, 0, off.out);
  assert.strictEqual(off.status["user-authorize"], "skip", off.out);
  assert.match(off.out, /SKIP user-authorize: a redirect went to https:\/\/elsewhere\.example\/login, off https:\/\/cloud\.blowhorn\.ai, and is not followed/);
  assert.ok(!away.hosts.has("https://elsewhere.example"), "the redirect off the origin was not followed");
  assert.strictEqual(away.state.login, undefined, "the password was never submitted");
  for (const r of [pinned, off]) assert.ok(!r.out.includes(PASSWORD));
});

test("staging Cloud: a production-only password does not sign in; the skip names the unset staging secret and never sends the production password", async (t) => {
  const mock = await stagingCloud(t, { consent: "form" });
  const { code, status, out } = await smoke(mock, { ...ACCOUNT, SMOKE_HOSTED_BASE: STAGING_ORIGIN });
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["user-token"], "skip", out);
  assert.match(out, new RegExp(`SKIP user-token: test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD_STAGING is unset \\(${STAGING_ACCOUNT_UNPROVISIONED}\\)`));
  assert.strictEqual(mock.state.login, undefined, "the production password was never submitted");
  assert.ok(!out.includes(PASSWORD));
});

test("staging Cloud: BLOWHORN_MCP_TEST_PASSWORD_STAGING signs in at staging-cloud.layer5.io, and the production password is not required", async (t) => {
  const mock = await stagingCloud(t, { consent: "form" });
  const { code, status, out } = await smoke(mock, { ...STAGING_ACCOUNT, SMOKE_HOSTED_BASE: STAGING_ORIGIN, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" });
  assert.strictEqual(code, 0, out);
  for (const name of ["user-login", "user-consent", "user-authorize", "user-token", "user-token-initialize", "user-token-tools-list", "user-token-tools-call", "user-token-root", "user-token-root-initialize", "user-token-root-tools-list", "invalid-target", "wrong-audience"]) {
    assert.strictEqual(status[name], "pass", `${name}\n${out}`);
  }
  assert.match(out, /PASS user-token: POST https:\/\/staging-cloud\.layer5\.io\/oauth2\/token 200 token_type="bearer"/);
  assert.match(out, /PASS user-token-root: resource https:\/\/mcp-staging\.blowhorn\.ai: POST https:\/\/staging-cloud\.layer5\.io\/oauth2\/token 200/);
  assert.match(out, /PASS user-token-root-tools-list: tools\/list on \/ 200 .*\(Cloud staging /);
  assert.match(out, /PASS prm-root: GET \/\.well-known\/oauth-protected-resource 200 resource=https:\/\/mcp-staging\.blowhorn\.ai /);
  assert.match(out, /PASS mcp-get-landing: GET \/mcp \(Accept: text\/html\) 200 text\/html; charset=utf-8 marked staging\n/);
  assert.match(out, /PASS mcp-get-landing-root: GET \/ \(Accept: text\/html\) 200 text\/html; charset=utf-8 marked staging\n/);
  assert.match(out, /PASS mcp-post-401-root: POST \/ initialize 401 WWW-Authenticate: Bearer resource_metadata="https:\/\/mcp-staging\.blowhorn\.ai\/\.well-known\/oauth-protected-resource"\n/);
  assert.match(out, /PASS invalid-target: authorization server refused https:\/\/cloud\.blowhorn\.ai\/mcp with invalid_target/);
  assert.match(out, /PASS wrong-audience: POST \/mcp initialize 401 WWW-Authenticate: Bearer error="invalid_token"/);
  const resources = (mock.state.authorizes ?? []).map((a) => a.get("resource"));
  assert.deepStrictEqual(resources, [`${STAGING_ORIGIN}/mcp`, STAGING_ORIGIN, WRONG_AUDIENCE_RESOURCE, `${STAGING_CLOUD}/mcp`]);
  assert.ok(mock.state.paths.includes("POST / root-token"), "the staging root token went to /");
  assert.ok(mock.seen.some((s) => s.authorization === `Bearer ${WRONG}`), "/mcp saw the staging wrong-audience token");
  const login = mock.state.login;
  assert.deepStrictEqual(Object.fromEntries(login.form), { identifier: EMAIL, password: STAGING_PASSWORD, method: "password", csrf_token: CSRF });
  assert.ok(mock.hosts.has(STAGING_CLOUD));
  assert.ok(!mock.hosts.has("https://cloud.blowhorn.ai"), "production Cloud was not contacted");
  for (const secret of [STAGING_PASSWORD, CSRF, CSRF_COOKIE, SESSION, CODE, USER, REFRESH, WRONG]) assert.ok(!out.includes(secret), `no secret in the output: ${secret.slice(0, 8)}`);
});

test("staging Cloud: invalid_target is the only pass for the production MCP URI; a minted token or a different authorize error fails", async (t) => {
  const minted = await smoke(await stagingCloud(t, { consent: "form", mintForeign: true }), { ...STAGING_ACCOUNT, SMOKE_HOSTED_BASE: STAGING_ORIGIN });
  assert.strictEqual(minted.code, 1, minted.out);
  assert.strictEqual(minted.status["invalid-target"], "fail", minted.out);
  assert.match(minted.out, /FAIL invalid-target: the authorization server minted a token for https:\/\/cloud\.blowhorn\.ai\/mcp/);

  const other = await smoke(await stagingCloud(t, { consent: "form", foreignError: "access_denied" }), { ...STAGING_ACCOUNT, SMOKE_HOSTED_BASE: STAGING_ORIGIN });
  assert.strictEqual(other.code, 1, other.out);
  assert.strictEqual(other.status["invalid-target"], "fail", other.out);
  assert.match(other.out, /FAIL invalid-target: .*error=access_denied/);
  assert.ok(!other.out.includes("PASS invalid-target"), other.out);
});

test("production Cloud does not use the staging password when the production password is unset", async (t) => {
  const mock = await production(t, { consent: "form" });
  const { code, status, out } = await smoke(mock, STAGING_ACCOUNT);
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["user-token"], "skip", out);
  assert.match(out, /SKIP user-token: test account sign-in skipped: BLOWHORN_MCP_TEST_PASSWORD is unset \(it needs both BLOWHORN_MCP_TEST_EMAIL and BLOWHORN_MCP_TEST_PASSWORD\)/);
  assert.strictEqual(mock.state.login, undefined);
  assert.ok(!out.includes(STAGING_PASSWORD));
});

const SIGNED_IN = { BLOWHORN_MCP_TOKEN: GOOD };

test("the contract file: two floors above the pre-U6 set, getUser and getFeaturesByOrganization recorded as not yet served and never required", () => {
  const u6 = expectedToolsForCloudVersion("production", U6.production);
  assert.deepStrictEqual([...u6.required].sort(), [...U6_TOOLS].sort());
  assert.deepStrictEqual(u6.optional, []);
  assert.strictEqual(u6.floor, "U6");
  const media = expectedToolsForCloudVersion("production", MEDIA.production);
  assert.deepStrictEqual([...media.required].sort(), [...MEDIA_TOOLS].sort());
  assert.strictEqual(media.required.length, 14);
  assert.deepStrictEqual(media.optional, []);
  assert.strictEqual(media.floor, "media");
  // 1.0.397 to 1.0.404 and staging 6560 to 6567 are the U6 nine: not the pre-U6 six, and not yet the media tools.
  for (const v of ["1.0.397", "production-v1.0.400", PRE_MEDIA.production]) assert.deepStrictEqual(expectedToolsForCloudVersion("production", v).required, u6.required, v);
  for (const v of ["6560", U6.staging, "staging-6564", PRE_MEDIA.staging]) assert.deepStrictEqual(expectedToolsForCloudVersion("staging", v).required, u6.required, v);
  const below = expectedToolsForCloudVersion("production", PRE_U6.production);
  assert.strictEqual(below.floor, null);
  assert.deepStrictEqual([...below.required].sort(), [...EXPECTED_TOOLS].sort());
  assert.deepStrictEqual([...below.optional], [...OPTIONAL_TOOLS]);
  for (const v of ["1.0.405", "production-v1.0.406", "production-v1.1.0", "production-v2.0.0"]) assert.deepStrictEqual(expectedToolsForCloudVersion("production", v).required, media.required, v);
  for (const v of ["6568", MEDIA.staging, "staging-6569", "staging-latest"]) assert.deepStrictEqual(expectedToolsForCloudVersion("staging", v).required, media.required, v);
  assert.strictEqual(expectedToolsForCloudVersion("staging", "staging-6559").floor, null);
  for (const name of ["getUser", "getFeaturesByOrganization"]) {
    for (const v of [PRE_U6.production, U6.production, MEDIA.production]) {
      const e = expectedToolsForCloudVersion("production", v);
      assert.ok(![...e.required, ...e.optional].includes(name), `${name} is not required at ${v}`);
    }
    assert.strictEqual(TOOLS_CONTRACT.operations.find((o) => o.name === name).served, false);
  }
  // Every write tool the contract lists is a content:write tool, the media writes included, and the media reads are not.
  assert.deepStrictEqual([...WRITE_TOOLS].sort(), ["completeMediaAsset", "createMediaAsset", "insertContentItem", "updateContentItem"]);
  for (const name of MEDIA_READ_TOOLS) assert.ok(!WRITE_TOOLS.includes(name));
  // Fail closed: no kind, no version and no unreadable version gets a list.
  for (const [kind, version] of [["production", "garbage"], ["production", "staging-latest"], ["staging", undefined], ["staging", "latest"], ["staging", "staging-"], ["name", "6568"], ["other", "1.0.405"], [undefined, "1.0.405"]]) {
    const e = expectedToolsForCloudVersion(kind, version);
    assert.ok(e.error, `${kind} ${version}`);
    assert.strictEqual(e.required, undefined);
  }
});

test("the contract file rules: a served-false tool in a floor, floors out of order, a dropped tool and a write with no scope are all caught", () => {
  assert.deepStrictEqual(toolsContractProblems(TOOLS_CONTRACT), []);
  const copy = () => JSON.parse(JSON.stringify(TOOLS_CONTRACT));
  const problems = (mutate) => {
    const c = copy();
    mutate(c);
    return toolsContractProblems(c).join("\n");
  };
  assert.match(problems((c) => c.floors[1].required.push("getUser")), /floor media names getUser, which Cloud does not serve/);
  assert.match(problems((c) => c.belowFloor.optional.push("getFeaturesByOrganization")), /belowFloor names getFeaturesByOrganization, which Cloud does not serve/);
  assert.match(problems((c) => c.floors[1].required.push("deleteEverything")), /floor media names deleteEverything, which is not an operation/);
  assert.match(problems((c) => (c.floors[1].production = "1.0.397")), /floor media production 1\.0\.397 is not above the floor before it/);
  assert.match(problems((c) => (c.floors[1].staging = "staging-latest")), /floor media has no numeric staging version/);
  assert.match(problems((c) => (c.floors[1].required = c.floors[1].required.filter((n) => n !== "insertContentItem"))), /floor media drops insertContentItem/);
  assert.match(problems((c) => (c.floors[1].required = c.floors[1].required.filter((n) => n !== "getMediaAsset"))), /getMediaAsset is served but the highest floor \(media\) lists it/);
  assert.match(problems((c) => delete c.operations.find((o) => o.name === "createMediaAsset").scope), /write operation createMediaAsset names no scope/);
  assert.match(problems((c) => c.floors[0].required.push("listContentItems")), /floor U6 lists a tool twice/);
});

test("U6 production Cloud: exactly the nine tools pass, writes are refused without content:write, and a read still works", async (t) => {
  const { code, out } = await smoke(await production(t, { version: U6.production, tools: U6_TOOLS }), SIGNED_IN);
  assert.match(out, new RegExp(`PASS mcp-token-tools-list: tools/list 200 tools=${U6_TOOLS.join(",")} \\(Cloud production production-v1\\.0\\.397\\)`));
  assert.strictEqual(code, 0, out);
});

test("U6 staging Cloud: the same nine tools pass at staging-6560", async (t) => {
  const mock = await stagingCloud(t, { version: U6.staging, tools: U6_TOOLS });
  const { out, status } = await smoke(mock, { ...STAGING_ACCOUNT, BLOWHORN_MCP_TOKEN: GOOD, SMOKE_HOSTED_BASE: STAGING_ORIGIN });
  assert.strictEqual(status["mcp-token-tools-list"], "pass", out);
  assert.match(out, /Cloud staging staging-6560/);
});

test("at the U6 floor a missing write tool or getPlatformSessions fails, and an unknown extra still fails", async (t) => {
  for (const gone of ["insertContentItem", "updateContentItem", "getPlatformSessions"]) {
    const { code, out } = await smoke(await production(t, { version: U6.production, tools: U6_TOOLS.filter((n) => n !== gone) }), SIGNED_IN);
    assert.strictEqual(code, 1, gone);
    assert.match(out, new RegExp(`FAIL mcp-token-tools-list: .*missing ${gone}[;)]`));
  }
  const extra = await smoke(await production(t, { version: U6.production, tools: [...U6_TOOLS, "deleteEverything"] }), SIGNED_IN);
  assert.strictEqual(extra.code, 1);
  assert.match(extra.out, /FAIL mcp-token-tools-list: .*extra deleteEverything/);
  const bare = { name: "insertContentItem", inputSchema: { type: "object", properties: {} } };
  const noSelector = await smoke(await production(t, { version: U6.production, tools: [...U6_TOOLS.filter((n) => n !== "insertContentItem"), bare] }), SIGNED_IN);
  assert.match(noSelector.out, /FAIL mcp-token-tools-list: .*no organizationId on insertContentItem/);
});

test("below the U6 floor the write tools are extras and fail, on production and on staging", async (t) => {
  const prod = await smoke(await production(t, { version: PRE_U6.production, tools: U6_TOOLS }), SIGNED_IN);
  assert.strictEqual(prod.code, 1);
  assert.match(prod.out, /FAIL mcp-token-tools-list: .*extra insertContentItem,updateContentItem/);
  const stg = await smoke(await stagingCloud(t, { version: PRE_U6.staging, tools: U6_TOOLS }), { ...STAGING_ACCOUNT, BLOWHORN_MCP_TOKEN: GOOD, SMOKE_HOSTED_BASE: STAGING_ORIGIN });
  assert.strictEqual(stg.status["mcp-token-tools-list"], "fail");
  const ok = await smoke(await production(t, { version: PRE_U6.production, tools: [...EXPECTED_TOOLS] }), SIGNED_IN);
  assert.strictEqual(ok.status["mcp-token-tools-list"], "pass");
});

test("a Cloud version that cannot be fetched or parsed fails tools/list instead of loosening it", async (t) => {
  for (const options of [{ versionStatus: 503 }, { versionBody: {} }, { versionBody: { version: "not-a-version" } }, { versionBody: { version: "staging-6560" } }]) {
    const { code, status, out } = await smoke(await production(t, { ...options, tools: U6_TOOLS }), SIGNED_IN);
    assert.strictEqual(code, 1, JSON.stringify(options));
    assert.strictEqual(status["mcp-token-tools-list"], "fail");
    assert.match(out, /FAIL mcp-token-tools-list: .*cannot tell which tools to expect/);
  }
});

test("the test-account token has no content:write: a write tool is refused with 403 insufficient_scope; a success fails hard; below the floor it is a named skip", async (t) => {
  const account = { ...ACCOUNT, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" };
  const refused = await smoke(await production(t, { version: U6.production, tools: U6_TOOLS }), account);
  assert.strictEqual(refused.status["user-token-write-scope"], "pass", refused.out);
  assert.match(refused.out, /PASS user-token-write-scope: tools\/call insertContentItem, updateContentItem without content:write each refused with 403 insufficient_scope/);
  assert.strictEqual(refused.code, 0, refused.out);

  const mock = await production(t, { version: U6.production, tools: U6_TOOLS, writeSucceeds: true });
  const created = await smoke(mock, account);
  assert.strictEqual(created.code, 1);
  assert.match(created.out, /FAIL user-token-write-scope: tools\/call insertContentItem SUCCEEDED without content:write/);
  assert.ok(mock.state.calls.every((c) => c.name !== "insertContentItem" || c.arguments.organizationId === "org-1"));

  const inBand = await smoke(await production(t, { version: U6.production, tools: U6_TOOLS, writeIsError: true }), account);
  assert.strictEqual(inBand.code, 1, inBand.out);
  assert.strictEqual(inBand.status["user-token-write-scope"], "fail");
  assert.match(inBand.out, /FAIL user-token-write-scope: tools\/call insertContentItem returned HTTP 200 with an isError result, not a 403/);

  const below = await smoke(await production(t, { version: PRE_U6.production }), account);
  assert.strictEqual(below.status["user-token-write-scope"], "skip");
  assert.match(below.out, /SKIP user-token-write-scope: Cloud production production-v1\.0\.396 is below the write-tool floor 1\.0\.397/);
  assert.ok(below.code === 0, below.out);

  const token = await smoke(await production(t, { version: U6.production, tools: U6_TOOLS }), SIGNED_IN);
  assert.strictEqual(token.status["mcp-token-write-scope"], "skip", "a supplied token's scopes are unknown, so no write is attempted");
  assert.ok(!token.status["mcp-token-write-scope"] || token.code === 0);
});

const REFUSE_ACCOUNT = { ...ACCOUNT, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" };
const callsTo = (mock, name) => mock.state.calls.filter((c) => c.name === name);

test("media floor production Cloud: exactly the fourteen tools pass, and the nine U6 tools are not enough there", async (t) => {
  const { code, out } = await smoke(await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS }), SIGNED_IN);
  assert.match(out, new RegExp(`PASS mcp-token-tools-list: tools/list 200 tools=${MEDIA_TOOLS.join(",")} \\(Cloud production production-v1\\.0\\.405\\)`));
  assert.strictEqual(code, 0, out);
  for (const gone of MEDIA_READ_TOOLS.concat(MEDIA_WRITE_TOOLS)) {
    const missing = await smoke(await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS.filter((n) => n !== gone) }), SIGNED_IN);
    assert.strictEqual(missing.code, 1, gone);
    assert.match(missing.out, new RegExp(`FAIL mcp-token-tools-list: .*missing ${gone}[;)]`));
  }
  const u6 = await smoke(await production(t, { version: MEDIA.production, tools: U6_TOOLS }), SIGNED_IN);
  assert.strictEqual(u6.code, 1);
  assert.match(u6.out, /FAIL mcp-token-tools-list: .*missing getMediaAssetQuota,listMediaAssets,getMediaAsset,createMediaAsset,completeMediaAsset/);
  const extra = await smoke(await production(t, { version: MEDIA.production, tools: [...MEDIA_TOOLS, "updateMediaAsset"] }), SIGNED_IN);
  assert.match(extra.out, /FAIL mcp-token-tools-list: .*extra updateMediaAsset/);
});

test("1.0.397 to 1.0.404 and staging 6560 to 6567 still list exactly the nine: the media tools are extras there", async (t) => {
  for (const version of [U6.production, PRE_MEDIA.production]) {
    const ok = await smoke(await production(t, { version, tools: U6_TOOLS }), SIGNED_IN);
    assert.strictEqual(ok.status["mcp-token-tools-list"], "pass", `${version}\n${ok.out}`);
    assert.ok(!("mcp-token-media-quota" in ok.status), "no media checks below the media floor");
    const withMedia = await smoke(await production(t, { version, tools: MEDIA_TOOLS }), SIGNED_IN);
    assert.strictEqual(withMedia.code, 1);
    assert.match(withMedia.out, /FAIL mcp-token-tools-list: .*extra getMediaAssetQuota,listMediaAssets,getMediaAsset,createMediaAsset,completeMediaAsset/);
  }
  const stg = await smoke(await stagingCloud(t, { version: PRE_MEDIA.staging, tools: MEDIA_TOOLS }), { ...STAGING_ACCOUNT, BLOWHORN_MCP_TOKEN: GOOD, SMOKE_HOSTED_BASE: STAGING_ORIGIN });
  assert.strictEqual(stg.status["mcp-token-tools-list"], "fail");
});

test("staging-latest meets every numeric floor: the fourteen tools pass, and fewer fail", async (t) => {
  const env = { ...STAGING_ACCOUNT, BLOWHORN_MCP_TOKEN: GOOD, SMOKE_HOSTED_BASE: STAGING_ORIGIN };
  const ok = await smoke(await stagingCloud(t, { version: "staging-latest", tools: MEDIA_TOOLS }), env);
  assert.strictEqual(ok.status["mcp-token-tools-list"], "pass", ok.out);
  assert.match(ok.out, /Cloud staging staging-latest/);
  const nine = await smoke(await stagingCloud(t, { version: "staging-latest", tools: U6_TOOLS }), env);
  assert.strictEqual(nine.status["mcp-token-tools-list"], "fail");
  assert.match(nine.out, /missing getMediaAssetQuota/);
  const media = await smoke(await stagingCloud(t, { version: MEDIA.staging, tools: MEDIA_TOOLS }), env);
  assert.strictEqual(media.status["mcp-token-tools-list"], "pass", media.out);
  // staging-latest is a staging version only: production never reads it.
  const prod = await smoke(await production(t, { version: "staging-latest", tools: MEDIA_TOOLS }), SIGNED_IN);
  assert.strictEqual(prod.status["mcp-token-tools-list"], "fail");
  assert.match(prod.out, /cannot tell which tools to expect/);
});

test("the test account at the media floor: every write tool is refused with 403, the quota shows no Drive, and the upload is a named skip", async (t) => {
  const mock = await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS });
  const { code, status, out } = await smoke(mock, REFUSE_ACCOUNT);
  assert.strictEqual(code, 0, out);
  assert.match(out, /PASS user-token-write-scope: tools\/call insertContentItem, updateContentItem, createMediaAsset, completeMediaAsset without content:write each refused with 403 insufficient_scope/);
  for (const name of WRITE_TOOLS) assert.strictEqual(callsTo(mock, name).length, 1, `${name} was called once`);
  assert.match(out, /PASS user-token-media-quota: tools\/call getMediaAssetQuota 200 backends=gdrive driveConnections=0 \(no Drive connection\)/);
  assert.ok(!("user-token-media-upload" in status), "the upload needs the supplied write token");
  assert.ok(!("user-token-media-create-no-drive" in status), "without content:write the create is the 403 write-scope check, not a 404");
  assert.strictEqual(mock.state.puts, undefined, "no bytes are sent without a Drive connection and content:write");
  assert.ok(!out.includes(SESSION_URL));
});

test("a media write that succeeds without content:write fails the write-scope check, naming the tool", async (t) => {
  for (const name of MEDIA_WRITE_TOOLS) {
    const { code, status, out } = await smoke(await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS, writeSucceedsFor: [name] }), REFUSE_ACCOUNT);
    assert.strictEqual(code, 1, name);
    assert.strictEqual(status["user-token-write-scope"], "fail");
    assert.match(out, new RegExp(`FAIL user-token-write-scope: tools/call ${name} SUCCEEDED without content:write \\(expected 403 insufficient_scope\\)`));
  }
  const inBand = await smoke(await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS, writeIsError: true }), REFUSE_ACCOUNT);
  assert.strictEqual(inBand.status["user-token-write-scope"], "fail");
  assert.match(inBand.out, /FAIL user-token-write-scope: .*createMediaAsset returned HTTP 200 with an isError result, not a 403/);
});

test("getMediaAssetQuota must answer driveConnections as an array: null or absent fails, a list is counted and never printed", async (t) => {
  for (const driveConnections of [null, undefined, "none"]) {
    const { code, out } = await smoke(await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS, driveConnections }), REFUSE_ACCOUNT);
    assert.strictEqual(code, 1, out);
    assert.match(out, new RegExp(`FAIL user-token-media-quota: .*driveConnections is ${driveConnections === "none" ? '"none"' : "null"}, not an array`));
  }
  const connected = await smoke(await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS, driveConnections: [{ id: "conn-secret-1", name: "Person's Drive" }] }), REFUSE_ACCOUNT);
  assert.match(connected.out, /PASS user-token-media-quota: tools\/call getMediaAssetQuota 200 backends=gdrive driveConnections=1\n/);
  assert.ok(!connected.out.includes("conn-secret-1") && !connected.out.includes("Person's Drive"));
});

const WRITE_ENV = { SMOKE_HOSTED_WRITE_TOKEN: GOOD, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" };

test("the supplied content:write token and no Drive connection: createMediaAsset must answer 404 meshery_cloud-3880, and nothing else passes", async (t) => {
  const options = { version: MEDIA.production, tools: MEDIA_TOOLS };
  const ok = await smoke(await production(t, { ...options, createNoDrive: true }), WRITE_ENV);
  assert.strictEqual(ok.code, 0, ok.out);
  assert.match(ok.out, /SKIP write-token-write-scope: this is the supplied content:write token/);
  assert.match(ok.out, /PASS write-token-media-create-no-drive: tools\/call createMediaAsset with no Drive connection refused with 404 meshery_cloud-3880/);
  assert.match(ok.out, /SKIP write-token-media-upload: full upload skipped: no Drive-connected test account \(driveConnections is empty\)\n/);

  const created = await smoke(await production(t, { ...options, writeSucceeds: true }), WRITE_ENV);
  assert.strictEqual(created.code, 1, created.out);
  assert.match(created.out, /FAIL write-token-media-create-no-drive: tools\/call createMediaAsset SUCCEEDED with no Drive connection \(expected 404 meshery_cloud-3880\)/);

  const refused = await smoke(await production(t, options), WRITE_ENV);
  assert.strictEqual(refused.code, 1, refused.out);
  assert.match(refused.out, /FAIL write-token-media-create-no-drive: .*HTTP 403 .*\(expected 404 meshery_cloud-3880\)/);
});

test("with a Drive connection and content:write the full upload runs: create, PUT with no Authorization header, complete; the session URL is never printed", async (t) => {
  const drive = [{ id: "conn-1", name: "Drive" }];
  const mock = await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS, writeSucceeds: true, driveConnections: drive });
  const { code, status, out } = await smoke(mock, WRITE_ENV);
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["write-token-media-upload"], "pass", out);
  assert.match(out, /PASS write-token-media-upload: createMediaAsset, PUT to the Drive session \(no Authorization header\), completeMediaAsset: asset ready/);
  assert.ok(!("write-token-media-create-no-drive" in status));
  assert.strictEqual(mock.state.puts.length, 1);
  assert.strictEqual(mock.state.puts[0].authorization, undefined, "Cloud's token never goes to the session URL");
  assert.strictEqual(mock.state.puts[0].contentType, "image/png");
  assert.strictEqual(mock.state.puts[0].bytes, callsTo(mock, "createMediaAsset")[0].arguments.bytes, "the PUT carries exactly the declared bytes");
  assert.strictEqual(mock.state.puts[0].sha256, callsTo(mock, "createMediaAsset")[0].arguments.sha256, "and the declared checksum");
  const create = callsTo(mock, "createMediaAsset")[0].arguments;
  assert.strictEqual(create.backend, "gdrive");
  assert.strictEqual(create.locationStripped, true);
  assert.strictEqual(create.connectionId, undefined, "a single Drive connection is not named");
  assert.strictEqual(callsTo(mock, "completeMediaAsset")[0].arguments.mediaAssetId, "asset-1");
  assert.ok(!out.includes(SESSION_URL) && !out.includes("session-secret"), "the one-file session URL is not printed");
  assert.ok(mock.seen.filter((s) => s.path === "/upload/drive/v3/files").every((s) => !s.authorization));

  const several = await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS, writeSucceeds: true, driveConnections: [...drive, { id: "conn-2", name: "Other" }] });
  await smoke(several, WRITE_ENV);
  assert.strictEqual(callsTo(several, "createMediaAsset")[0].arguments.connectionId, "conn-1", "with several connections the first of the caller's own is named");
});

test("the full upload fails closed: a session that refuses the PUT, a header that carries Authorization, an incomplete asset", async (t) => {
  const base = { version: MEDIA.production, tools: MEDIA_TOOLS, writeSucceeds: true, driveConnections: [{ id: "conn-1", name: "Drive" }] };
  const put = await smoke(await production(t, { ...base, putStatus: 403 }), WRITE_ENV);
  assert.strictEqual(put.code, 1);
  assert.match(put.out, /FAIL write-token-media-upload: PUT of the bytes to the upload session answered HTTP 403/);
  const header = await smoke(await production(t, { ...base, uploadHeaders: { "Content-Type": "image/png", Authorization: "Bearer leaked" } }), WRITE_ENV);
  assert.strictEqual(header.code, 1);
  assert.match(header.out, /FAIL write-token-media-upload: the upload headers carry an Authorization header/);
  const rejected = await smoke(await production(t, { ...base, completeStatus: "rejected" }), WRITE_ENV);
  assert.strictEqual(rejected.code, 1);
  assert.match(rejected.out, /FAIL write-token-media-upload: tools\/call completeMediaAsset answered status "rejected", not ready/);
  for (const o of [put, header, rejected]) assert.ok(!o.out.includes("session-secret") && !o.out.includes("leaked"));
});

test("a supplied token has unknown scopes: the quota is read, no write tool is called, and no media write step runs", async (t) => {
  const mock = await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS });
  const { code, status, out } = await smoke(mock, { ...SIGNED_IN, SMOKE_HOSTED_ORGANIZATION_ID: "org-1" });
  assert.strictEqual(code, 0, out);
  assert.strictEqual(status["mcp-token-media-quota"], "pass");
  assert.strictEqual(status["mcp-token-write-scope"], "skip");
  assert.ok(!("mcp-token-media-upload" in status) && !("mcp-token-media-create-no-drive" in status));
  assert.ok(!("write-token" in status));
  assert.strictEqual(mock.state.calls.filter((c) => WRITE_TOOLS.includes(c.name)).length, 0);
  assert.strictEqual(callsTo(mock, "getMediaAssetQuota")[0].arguments.organizationId, "org-1");
});

test("a test-account token that is granted content:write fails and no write tool is called", async (t) => {
  const mock = await production(t, { version: MEDIA.production, tools: MEDIA_TOOLS, grantScope: WRITE_GRANT, writeSucceeds: true, driveConnections: [{ id: "conn-1", name: "Drive" }] });
  const { code, status, out } = await smoke(mock, REFUSE_ACCOUNT);
  assert.strictEqual(code, 1, out);
  assert.strictEqual(status["user-token-write-scope"], "fail");
  assert.match(out, /FAIL user-token-write-scope: the authorization server granted content:write to a token minted without it/);
  assert.ok(!("user-token-media-upload" in status) && !("user-token-media-create-no-drive" in status));
  assert.strictEqual(mock.state.calls.filter((c) => WRITE_TOOLS.includes(c.name)).length, 0);
  assert.strictEqual(mock.state.puts, undefined);
});
