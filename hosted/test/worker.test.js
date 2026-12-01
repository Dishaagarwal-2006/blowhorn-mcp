// SPDX-License-Identifier: Apache-2.0
/*
 * The Worker's own surface: which paths and methods it serves at all, its
 * Origin policy, its config guard, and that no credential ever lands in a log
 * line or a body it wrote. What it carries to and from Cloud is in
 * test/proxy.test.js; the OAuth flow through it is in test/oauth-contract.test.js.
 */
import test from "node:test";
import assert from "node:assert";
import worker, * as main from "../src/index.js";
import { VERSION } from "../src/proxy.js";
import { ACCEPT, CLOUD, ENV, INIT, MCP, MCP_ORIGIN, PRM, PRM_PATH, ROOT, ROOT_PRM, ROOT_PRM_PATH, fakeCloud, mockFetch } from "./support/harness.js";

const TOKEN = "fake-test-token-0123456789";
const ALLOWED = "https://app.example.test";
const FOREIGN = "https://evil.example.test";
const auth = { Authorization: `Bearer ${TOKEN}` };

/** Every body and log line the Worker wrote in this file, to check the token never appears. */
const bodies = [];
const logs = [];

async function call(request, env = ENV) {
  const res = await worker.fetch(request, env, {});
  const text = await res.clone().text();
  bodies.push(text);
  return { res, text };
}

function rpc(method, params = {}, headers = {}, url = MCP) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: ACCEPT, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

const originalLog = console.log;
test.before(() => {
  console.log = (...args) => logs.push(args.join(" "));
});
test.after(() => {
  console.log = originalLog;
  for (const text of [...bodies, ...logs]) assert.ok(!text.includes(TOKEN), "the token appeared in a response or a log line");
  assert.ok(bodies.length > 10);
});

test("the main module exports the default handler and the RateLimiter Durable Object", () => {
  assert.deepStrictEqual(Object.keys(main).sort(), ["RateLimiter", "default"]);
  assert.strictEqual(typeof main.default.fetch, "function");
  assert.strictEqual(typeof main.RateLimiter, "function");
});

test("GET /healthz answers without calling Cloud", async (t) => {
  const calls = mockFetch(t, () => assert.fail("Cloud was called"));
  const { res, text } = await call(new Request("https://mcp.blowhorn.ai/healthz"));
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(JSON.parse(text), { ok: true, name: "blowhorn-mcp-hosted", version: VERSION });
  assert.ok(!("interim" in JSON.parse(text)), "healthz reports no interim key");
  assert.strictEqual(calls.length, 0);
  const post = await call(new Request("https://mcp.blowhorn.ai/healthz", { method: "POST" }));
  assert.strictEqual(post.res.status, 405);
  assert.strictEqual(post.res.headers.get("Allow"), "GET, HEAD");
});

test("paths outside the route table are a 404 and Cloud is never called", async (t) => {
  const calls = mockFetch(t, () => assert.fail("Cloud was called"));
  const paths = [
    "//",
    "/foo",
    "/index.html",
    "/favicon.ico",
    "/mcp/",
    "/mcp/extra",
    "/mcp//",
    "/MCP",
    "/sse",
    "/api/content-items",
    // The Worker invents no authorization server: Cloud's issuer is the only one.
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/mcp",
    "/.well-known/openid-configuration",
    "/.well-known/openid-configuration/mcp",
    "/.well-known/oauth-protected-resource/",
    "/.well-known/oauth-protected-resource/other",
    "/.well-known/oauth-protected-resource/mcp/",
    "/oauth/register",
    "/oauth/token",
    "/authorize",
    "/token",
    "/register",
    "/oauth2/auth",
    "/__proto__",
    "/constructor",
  ];
  for (const p of paths) {
    for (const method of ["GET", "POST"]) {
      const { res, text } = await call(new Request(`${MCP_ORIGIN}${p}`, { method, headers: auth, body: method === "POST" ? "{}" : undefined }));
      assert.strictEqual(res.status, 404, `${method} ${p}`);
      assert.ok(JSON.parse(text).error);
    }
  }
  assert.strictEqual(calls.length, 0);
});

test("unsupported methods are 405 with Allow on both MCP paths and both metadata paths, and Cloud is never called", async (t) => {
  const calls = mockFetch(t, () => assert.fail("Cloud was called"));
  for (const url of [ROOT, MCP]) {
    for (const method of ["PUT", "PATCH", "HEAD"]) {
      const { res } = await call(new Request(url, { method, headers: auth }));
      assert.strictEqual(res.status, 405, `${method} ${url}`);
      assert.strictEqual(res.headers.get("Allow"), "POST, GET, DELETE, OPTIONS");
    }
  }
  for (const url of [ROOT_PRM, PRM]) {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const { res } = await call(new Request(url, { method, body: method === "PUT" || method === "POST" || method === "PATCH" ? "{}" : undefined }));
      assert.strictEqual(res.status, 405, `${method} ${url}`);
      assert.strictEqual(res.headers.get("Allow"), "GET, HEAD, OPTIONS");
    }
  }
  assert.strictEqual(calls.length, 0);
});

test("the root answers MCP exactly as /mcp: the same status, headers and body for every method, each carried to Cloud's /mcp with its own resource", async (t) => {
  const cloud = fakeCloud({ legacyTokens: [TOKEN] });
  const calls = mockFetch(t, (url, init) => cloud.handle(url, init));
  const sends = [
    ["POST initialize", (url) => rpc("initialize", INIT, auth, url)],
    ["POST tools/list", (url) => rpc("tools/list", {}, auth, url)],
    ["POST tools/call", (url) => rpc("tools/call", { name: "getEvents", arguments: {} }, auth, url)],
    ["POST no token", (url) => rpc("initialize", INIT, {}, url)],
    ["POST bad token", (url) => rpc("initialize", INIT, { Authorization: "Bearer nope" }, url)],
    ["POST batch", (url) => new Request(url, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "[]" })],
    ["POST not JSON", (url) => new Request(url, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{" })],
    ["POST too large", (url) => new Request(url, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "x".repeat(1024 * 1024 + 1) })],
    ["GET token", (url) => new Request(url, { method: "GET", headers: { ...auth, Accept: "text/event-stream" } })],
    ["GET no token", (url) => new Request(url, { method: "GET", headers: { Accept: "text/html" } })],
    ["DELETE", (url) => new Request(url, { method: "DELETE", headers: auth })],
    ["OPTIONS allowed", (url) => new Request(url, { method: "OPTIONS", headers: { Origin: ALLOWED } })],
    ["OPTIONS foreign", (url) => new Request(url, { method: "OPTIONS", headers: { Origin: FOREIGN } })],
    ["POST foreign Origin", (url) => rpc("initialize", INIT, { ...auth, Origin: FOREIGN }, url)],
    ["POST allowed Origin", (url) => rpc("initialize", INIT, { ...auth, Origin: ALLOWED }, url)],
  ];
  // The challenge names each path's own metadata; everything else is the same byte for byte.
  // PRM extends ROOT_PRM, so it is replaced first.
  const normalize = (h) => Object.fromEntries([...h].map(([k, v]) => [k, v.replace(PRM, "<prm>").replace(ROOT_PRM, "<prm>")]));
  for (const [label, make] of sends) {
    const before = calls.length;
    const root = await call(make(ROOT));
    const rootCalls = calls.slice(before);
    const mid = calls.length;
    const alias = await call(make(MCP));
    const aliasCalls = calls.slice(mid);
    assert.strictEqual(root.res.status, alias.res.status, label);
    assert.deepStrictEqual(normalize(root.res.headers), normalize(alias.res.headers), label);
    assert.strictEqual(root.text, alias.text, label);
    assert.strictEqual(rootCalls.length, aliasCalls.length, `${label}: the same Cloud calls`);
    for (const c of [...rootCalls, ...aliasCalls]) assert.strictEqual(c.url, `${CLOUD}/mcp`, `${label}: carried to Cloud's /mcp`);
    for (const c of rootCalls) assert.strictEqual(new Headers(c.init.headers).get("X-Forwarded-Mcp-Resource"), MCP_ORIGIN, `${label}: root resource`);
    for (const c of aliasCalls) assert.strictEqual(new Headers(c.init.headers).get("X-Forwarded-Mcp-Resource"), MCP, `${label}: /mcp resource`);
    const challenge = root.res.headers.get("WWW-Authenticate");
    if (challenge) {
      assert.match(challenge, new RegExp(`resource_metadata="${ROOT_PRM.replaceAll(".", "\\.")}"$`), `${label}: root challenge names the root metadata`);
      assert.match(alias.res.headers.get("WWW-Authenticate"), new RegExp(`resource_metadata="${PRM.replaceAll(".", "\\.")}"$`), `${label}: /mcp challenge names the /mcp metadata`);
    }
  }
  assert.ok(sends.length >= 15);
});

test("a query string on the root is still the root route; the upstream URL never carries it", async (t) => {
  const cloud = fakeCloud({ legacyTokens: [TOKEN] });
  const calls = mockFetch(t, (url, init) => cloud.handle(url, init));
  const { res } = await call(rpc("initialize", INIT, auth, `${MCP_ORIGIN}/?x=1`));
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(calls.map((c) => c.url), [`${CLOUD}/mcp`]);
});

test("/mcp Origin: absent is allowed, an allowed origin is allowed, a foreign or unlisted one is 403 before Cloud", async (t) => {
  const cloud = fakeCloud({ legacyTokens: [TOKEN] });
  const calls = mockFetch(t, (url, init) => cloud.handle(url, init));
  assert.strictEqual((await call(rpc("initialize", INIT, auth))).res.status, 200);
  const allowed = await call(rpc("initialize", INIT, { ...auth, Origin: ALLOWED }));
  assert.strictEqual(allowed.res.status, 200);
  assert.strictEqual(allowed.res.headers.get("Access-Control-Allow-Origin"), ALLOWED);
  assert.strictEqual(allowed.res.headers.get("Vary"), "Origin");
  const upstream = calls.length;

  for (const method of ["POST", "GET", "DELETE"]) {
    const foreign = await call(new Request(MCP, { method, headers: { ...auth, Origin: FOREIGN, Accept: ACCEPT, "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined }));
    assert.strictEqual(foreign.res.status, 403, method);
    assert.strictEqual(JSON.parse(foreign.text).jsonrpc, "2.0");
    assert.strictEqual(foreign.res.headers.get("Access-Control-Allow-Origin"), null);
  }
  for (const Origin of ["null", "https://app.example.test.evil.test", "http://app.example.test", "https://app.example.test:8443", "*"]) {
    assert.strictEqual((await call(rpc("initialize", INIT, { ...auth, Origin }))).res.status, 403, Origin);
  }
  const noList = await call(rpc("initialize", INIT, { ...auth, Origin: ALLOWED }), { ...ENV, ALLOWED_ORIGINS: "" });
  assert.strictEqual(noList.res.status, 403);
  const wildcard = await call(rpc("initialize", INIT, { ...auth, Origin: FOREIGN }), { ...ENV, ALLOWED_ORIGINS: "*" });
  assert.strictEqual(wildcard.res.status, 403, "a wildcard in ALLOWED_ORIGINS allows nothing");
  assert.strictEqual(calls.length, upstream, "no refused request reached Cloud");
});

test("OPTIONS /mcp is 204 only for an allowed origin, and never reaches Cloud", async (t) => {
  const calls = mockFetch(t, () => assert.fail("Cloud was called"));
  const ok = await call(new Request(MCP, { method: "OPTIONS", headers: { Origin: ALLOWED } }));
  assert.strictEqual(ok.res.status, 204);
  assert.strictEqual(ok.res.headers.get("Access-Control-Allow-Origin"), ALLOWED);
  assert.strictEqual(ok.res.headers.get("Access-Control-Allow-Methods"), "POST, GET, DELETE");
  const allowHeaders = ok.res.headers.get("Access-Control-Allow-Headers").split(/,\s*/);
  for (const h of ["Authorization", "Content-Type", "Accept", "Mcp-Protocol-Version", "Mcp-Session-Id", "Last-Event-ID"]) assert.ok(allowHeaders.includes(h), h);
  assert.match(ok.res.headers.get("Access-Control-Expose-Headers"), /\bMcp-Session-Id\b/);
  assert.match(ok.res.headers.get("Access-Control-Expose-Headers"), /\bWWW-Authenticate\b/);
  assert.strictEqual((await call(new Request(MCP, { method: "OPTIONS", headers: { Origin: FOREIGN } }))).res.status, 403);
  assert.strictEqual((await call(new Request(MCP, { method: "OPTIONS" }))).res.status, 403);
  assert.strictEqual(calls.length, 0);
});

test("public metadata is readable from any origin, each document names its own path's resource, and that does not loosen / or /mcp", async (t) => {
  const cloud = fakeCloud();
  const calls = mockFetch(t, (url, init) => cloud.handle(url, init));
  for (const [prm, resource, mcpUrl] of [[ROOT_PRM, MCP_ORIGIN, ROOT], [PRM, MCP, MCP]]) {
    for (const Origin of [undefined, ALLOWED, FOREIGN, "null"]) {
      const { res, text } = await call(new Request(prm, { headers: Origin ? { Origin } : {} }));
      assert.strictEqual(res.status, 200, `${prm} ${Origin}`);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "*");
      assert.strictEqual(res.headers.get("Cache-Control"), "public, max-age=300");
      assert.deepStrictEqual(JSON.parse(text), { resource, authorization_servers: ["https://cloud.blowhorn.ai"], bearer_methods_supported: ["header"], resource_name: "Blowhorn MCP" });
      const head = await call(new Request(prm, { method: "HEAD" }));
      assert.strictEqual(head.res.status, 200);
      assert.strictEqual(head.text, "");
      // The MCP path with that very Origin is judged by the allowlist as before.
      const mcpStatus = (await call(rpc("initialize", INIT, Origin ? { Origin } : {}, mcpUrl))).res.status;
      assert.strictEqual(mcpStatus, Origin === FOREIGN || Origin === "null" ? 403 : 401, `${mcpUrl} ${Origin}`);
    }
    const pre = await call(new Request(prm, { method: "OPTIONS", headers: { Origin: FOREIGN, "Access-Control-Request-Method": "GET" } }));
    assert.strictEqual(pre.res.status, 204);
    assert.strictEqual(pre.res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.strictEqual(pre.res.headers.get("Access-Control-Allow-Methods"), "GET, HEAD");
    assert.ok(!pre.res.headers.has("Access-Control-Allow-Credentials"));
  }
  assert.ok(calls.every((c) => !c.url.endsWith("/mcp") || c.init.headers.get("Authorization") === null));
  assert.ok(!calls.some((c) => c.url.includes("/.well-known/")), "metadata is answered here, never fetched from Cloud");
});

test("a CLOUD_API_BASE other than https://cloud.blowhorn.ai is refused on /mcp, metadata and /healthz", async (t) => {
  const calls = mockFetch(t, () => assert.fail("Cloud was called"));
  for (const CLOUD_API_BASE of ["http://cloud.blowhorn.ai", "https://evil.example.test", "https://cloud.blowhorn.ai.evil.example.test", "https://cloud.blowhorn.ai/api", "https://cloud.blowhorn.ai:8443"]) {
    const env = { ...ENV, CLOUD_API_BASE };
    assert.strictEqual((await call(rpc("initialize", INIT, auth), env)).res.status, 500, CLOUD_API_BASE);
    assert.strictEqual((await call(new Request(PRM), env)).res.status, 500, CLOUD_API_BASE);
    assert.strictEqual((await call(new Request("https://mcp.blowhorn.ai/healthz"), env)).res.status, 500, CLOUD_API_BASE);
  }
  assert.strictEqual(calls.length, 0);
  const cloud = fakeCloud({ legacyTokens: [TOKEN] });
  mockFetch(t, (url, init) => cloud.handle(url, init));
  assert.strictEqual((await call(rpc("initialize", INIT, auth), { ...ENV, CLOUD_API_BASE: "https://cloud.blowhorn.ai/" })).res.status, 200);
});

test("the metadata path constants are the RFC 9728 path-inserted forms of the two resources", () => {
  assert.strictEqual(PRM, `${MCP_ORIGIN}/.well-known/oauth-protected-resource${new URL(MCP).pathname}`);
  assert.strictEqual(PRM_PATH, "/.well-known/oauth-protected-resource/mcp");
  // The root resource has no path, so nothing is inserted.
  assert.strictEqual(ROOT_PRM, `${MCP_ORIGIN}/.well-known/oauth-protected-resource`);
  assert.strictEqual(ROOT_PRM_PATH, "/.well-known/oauth-protected-resource");
});

test("an unauthenticated GET on / or /mcp is the 401 challenge naming that path's metadata, and never calls Cloud", async (t) => {
  const calls = mockFetch(t, () => new Response("from-cloud", { status: 200 }));
  const body = {
    error: "unauthorized",
    error_description: "Bearer token required. Discover the authorization server via the resource_metadata URL in WWW-Authenticate.",
  };
  for (const [url, prm] of [[ROOT, ROOT_PRM], [MCP, PRM]]) {
    const challenge = `Bearer resource_metadata="${prm}"`;
    for (const headers of [{ Accept: "text/html" }, undefined, { Accept: "text/html", Authorization: "Bearer" }]) {
      const at = `${url} ${JSON.stringify(headers)}`;
      const { res, text } = await call(new Request(url, { method: "GET", headers }));
      assert.strictEqual(res.status, 401, at);
      assert.strictEqual(res.headers.get("WWW-Authenticate"), challenge, at);
      assert.strictEqual(res.headers.get("Content-Type"), "application/json; charset=utf-8", at);
      assert.strictEqual(res.headers.get("Cache-Control"), "no-store", at);
      assert.deepStrictEqual(JSON.parse(text), body, at);
    }
  }
  assert.strictEqual(calls.length, 0, "no unauthenticated GET reached Cloud");

  for (const url of [ROOT, MCP]) {
    const before = calls.length;
    const authed = await call(new Request(url, { method: "GET", headers: { Accept: "text/html", Authorization: `Bearer ${TOKEN}` } }));
    assert.strictEqual(authed.res.status, 200, url);
    assert.strictEqual(calls.length, before + 1, `a GET with a usable Bearer token is still forwarded: ${url}`);
    assert.strictEqual(calls.at(-1).url, `${CLOUD}/mcp`);
  }
});

test("a Cloud 401 to a POST names the metadata of the path the client used", async (t) => {
  mockFetch(t, () => new Response("{}", { status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token", resource_metadata="https://cloud.layer5.io/x"' } }));
  for (const [url, prm] of [[ROOT, ROOT_PRM], [MCP, PRM]]) {
    for (const method of ["initialize", "tools/call"]) {
      const { res } = await call(rpc(method, method === "tools/call" ? { name: "getEvents", arguments: {} } : INIT, auth, url));
      assert.strictEqual(res.status, 401, `${url} ${method}`);
      assert.strictEqual(res.headers.get("WWW-Authenticate"), `Bearer error="invalid_token", resource_metadata="${prm}"`, `${url} ${method}`);
    }
  }
});
