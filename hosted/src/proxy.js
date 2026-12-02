// SPDX-License-Identifier: Apache-2.0
/*
 * The transport half of the gateway: carries one MCP request to Blowhorn
 * Cloud's /mcp and the answer back, and does nothing else. The Worker and
 * Cloud's /mcp are one MCP service edge, answered at two public URLs: the
 * origin root (https://mcp.blowhorn.ai, the public MCP URL) and /mcp
 * (https://mcp.blowhorn.ai/mcp, kept as an alias). Each is its own protected
 * resource identifier, and Cloud accepts both as token audiences. Cloud owns
 * the tokens and the tools; this module never reads, mints or checks a
 * credential, and never decides what a token is audience for. RFC 9728
 * metadata is served by src/metadata.js.
 *
 * The rules, each held by test/proxy.test.js:
 *  - The upstream URL is the constant base (cloudBase) plus /mcp, whichever
 *    public path the client used. It is never built from the inbound host,
 *    path or query.
 *  - Only the headers in REQUEST_HEADERS go to Cloud, plus the gateway's
 *    own User-Agent and X-Forwarded-Mcp-Resource (the public resource of
 *    the path the client used, from the deployment, never a client-supplied
 *    value). No cookie, no forwarded host, address or protocol, no client
 *    identity, no Origin.
 *  - Only the headers in RESPONSE_HEADERS come back. No Set-Cookie, no
 *    Location, no Access-Control-*: the Worker applies its own CORS.
 *  - A redirect from Cloud is never followed and never passed on: 502.
 *  - The answer's body is streamed, never buffered. The 20 s timeout covers
 *    the status and headers only, so a long-lived SSE stream is not cut.
 *  - The request body goes out as the exact bytes received.
 */
import pkg from "../package.json" with { type: "json" };
import { definition } from "./errors.js";
import deployments from "../schemas/deployments.json" with { type: "json" };

export const VERSION = pkg.version;
export const USER_AGENT = `blowhorn-mcp-hosted/${VERSION}`;
/**
 * The known (Cloud base, public origin) pairs, from schemas/deployments.json
 * (shape: schemas/deployments.schema.json, held by test/deployments.test.js).
 * A deploy picks its pair with CLOUD_API_BASE and PUBLIC_ORIGIN; the default
 * pair, used when a var is missing, is production.
 */
export const DEPLOYMENTS = Object.freeze(deployments.deployments.map((d) => Object.freeze({ ...d })));
const PRODUCTION = DEPLOYMENTS.find((d) => d.default);
export const DEFAULT_BASE = PRODUCTION.cloudBase;
/** Production public origin clients connect to (custom domain on this Worker). */
export const PUBLIC_ORIGIN = PRODUCTION.publicOrigin;
/** Cloud's path every MCP request is carried to, whichever public path it arrived on. */
export const UPSTREAM_MCP_PATH = "/mcp";
export const TIMEOUT_MS = 20_000;
export const MAX_REQUEST_BYTES = 1024 * 1024;

/**
 * The public paths that answer Streamable HTTP MCP: the origin root, the
 * public MCP URL, and /mcp, its alias. Each names its own protected resource
 * (publicResource) and its own RFC 9728 document (src/metadata.js).
 */
export const MCP_PATHS = Object.freeze(["/", "/mcp"]);

/**
 * The protected resource identifier of `mcpPath` (one of MCP_PATHS) at
 * `origin`: the bare origin for "/" (no path, no trailing slash) and
 * `<origin>/mcp` for "/mcp". Throws for any other path, so a caller can
 * never name a resource the Worker does not serve.
 */
export function publicResource(origin, mcpPath) {
  if (!MCP_PATHS.includes(mcpPath)) throw new Error(`publicResource: ${JSON.stringify(mcpPath)} is not an MCP path`);
  return mcpPath === "/" ? origin : `${origin}${mcpPath}`;
}

const MCP_METHODS = Object.freeze(["POST", "GET", "DELETE"]);
const METADATA_METHODS = Object.freeze(["GET", "HEAD"]);
/** The methods a browser navigation may use on an MCP path to get the landing page (src/landing.js). Not carried to Cloud: HEAD stays a 405 for any other request. */
const LANDING_METHODS = Object.freeze(["GET", "HEAD"]);

/**
 * The only paths the gateway serves. "/" and "/mcp" are both carried to
 * Cloud's /mcp (UPSTREAM_MCP_PATH), identically; `resource` names the MCP
 * path whose resource the route answers for. Everything else in this table is
 * answered here, and every path not in it is a 404 from the Worker.
 * `methods` on the MCP routes are the ones carried to Cloud; the Worker
 * answers OPTIONS itself, and src/index.js answers a GET with no usable
 * Bearer token. `landing` on the MCP routes lists the methods for which a
 * browser navigation with no Authorization header gets the HTML landing page
 * instead (src/landing.js decides what a navigation is). The metadata routes are public RFC 9728 documents answered
 * locally by src/metadata.js (not forwarded), one per MCP path, so a client
 * that starts at https://mcp.blowhorn.ai learns Cloud's Blowhorn issuer and
 * the resource it connected to without depending on Cloud's tenant host
 * strings. The OpenAI apps challenge is a public text body from the
 * OPENAI_APPS_CHALLENGE secret (src/index.js); it is not forwarded either.
 */
export const ROUTES = Object.freeze({
  "/": Object.freeze({ kind: "mcp", resource: "/", methods: MCP_METHODS, landing: LANDING_METHODS }),
  "/mcp": Object.freeze({ kind: "mcp", resource: "/mcp", methods: MCP_METHODS, landing: LANDING_METHODS }),
  "/.well-known/oauth-protected-resource": Object.freeze({ kind: "metadata", resource: "/", methods: METADATA_METHODS }),
  "/.well-known/oauth-protected-resource/mcp": Object.freeze({ kind: "metadata", resource: "/mcp", methods: METADATA_METHODS }),
  "/.well-known/openai-apps-challenge": Object.freeze({ kind: "openai-challenge", methods: METADATA_METHODS }),
});

/** Request headers carried to Cloud on /mcp. Anything not listed is dropped. */
export const REQUEST_HEADERS = Object.freeze(["Authorization", "Content-Type", "Accept", "Mcp-Protocol-Version", "Mcp-Session-Id", "Last-Event-ID", "traceparent", "tracestate"]);
/** Answer headers carried back to the client. Content-Length is not: the runtime frames the streamed body. */
export const RESPONSE_HEADERS = Object.freeze(["Content-Type", "WWW-Authenticate", "Mcp-Session-Id", "Mcp-Protocol-Version", "Allow", "Retry-After", "Cache-Control", "Link"]);

/**
 * The deployment `env` names: `{ name, cloudBase, publicOrigin, resources }`,
 * where `resources` maps each MCP path to its protected resource identifier
 * (`"/"` to `<publicOrigin>`, `"/mcp"` to `<publicOrigin>/mcp`), or null
 * unless `CLOUD_API_BASE` and `PUBLIC_ORIGIN` together are exactly one known
 * pair (a missing var is the production value). The gateway then refuses to
 * serve, so a changed variable can never send credentials to another host,
 * advertise a guessed host, or mix one environment's Cloud with another's
 * public origin. The public origin is only ever this env value, never the
 * inbound Host.
 */
export function deployment(env = {}) {
  const base = String(env.CLOUD_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
  const origin = String(env.PUBLIC_ORIGIN || PUBLIC_ORIGIN).replace(/\/+$/, "");
  const found = DEPLOYMENTS.find((d) => d.cloudBase === base && d.publicOrigin === origin);
  if (!found) return null;
  const resources = Object.freeze(Object.fromEntries(MCP_PATHS.map((p) => [p, publicResource(found.publicOrigin, p)])));
  return Object.freeze({ name: found.name, cloudBase: found.cloudBase, publicOrigin: found.publicOrigin, resources });
}

/** The deployment's Cloud base URL, or null when the env is not a known pair (see deployment). */
export function cloudBase(env = {}) {
  return deployment(env)?.cloudBase ?? null;
}

/**
 * The headers to send Cloud: `names` from `inbound`, plus the gateway's own
 * User-Agent and X-Forwarded-Mcp-Resource, the env's public resource for
 * `mcpPath` (the MCP path the client used, one of MCP_PATHS).
 */
export function forwardHeaders(inbound, names, env, mcpPath) {
  const d = deployment(env);
  if (!d) throw new Error("forwardHeaders: env is not a known deployment");
  if (!Object.hasOwn(d.resources, mcpPath)) throw new Error(`forwardHeaders: ${JSON.stringify(mcpPath)} is not an MCP path`);
  const out = new Headers();
  for (const name of names) {
    const value = inbound.get(name);
    if (value !== null) out.set(name, value);
  }
  out.set("User-Agent", USER_AGENT);
  out.set("X-Forwarded-Mcp-Resource", d.resources[mcpPath]);
  return out;
}

/** The headers to return to the client: RESPONSE_HEADERS from Cloud's answer. */
export function returnHeaders(upstream) {
  const out = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

/** The client did not finish sending its body within the read budget. */
export class BodyTimeoutError extends Error {}

/**
 * The request body as the exact bytes received, or null when it is over
 * `max`. Reads at most max + 1 bytes: a body over the cap is never held. The
 * whole read has `timeoutMs` (the same 20 s budget as the trip to Cloud), so
 * a client that trickles bytes cannot hold the request open; past it the
 * body is cancelled and a BodyTimeoutError is thrown.
 */
export async function readBounded(request, max = MAX_REQUEST_BYTES, timeoutMs = TIMEOUT_MS) {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BodyTimeoutError("request body read timed out")), timeoutMs);
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), expired]);
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof BodyTimeoutError) await reader.cancel().catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
    expired.catch(() => {});
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out.buffer;
}

/**
 * Carries one request to Cloud. Resolves to `{ response }` (Cloud's answer,
 * its body still a stream) or `{ failure }`, one of the outcomes in
 * src/errors.js: upstream_unreachable, upstream_timeout or upstream_redirect.
 * Never throws for a network failure.
 */
export async function forward({ base, path, method, headers, body, fetchImpl = globalThis.fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetchImpl(`${base}${path}`, { method, headers, body, redirect: "manual", signal: controller.signal });
  } catch (err) {
    return { failure: controller.signal.aborted ? "upstream_timeout" : "upstream_unreachable", error: err?.name ?? "Error" };
  } finally {
    clearTimeout(timer);
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    // Release the connection; nothing from a redirect is read or passed on.
    await upstream.body?.cancel().catch(() => {});
    return { failure: "upstream_redirect", error: String(upstream.status) };
  }
  if (upstream.status < 200 || upstream.status > 599) {
    await upstream.body?.cancel().catch(() => {});
    return { failure: "upstream_unreachable", error: "status" };
  }
  return { response: upstream };
}

const FAILURE_STATUS = Object.freeze({ upstream_unreachable: 502, upstream_timeout: 504, upstream_redirect: 502, request_timeout: 408 });

/**
 * The answer for a failed trip to Cloud (502 or 504), or for a client body that
 * did not arrive in time (408), a JSON-RPC internal
 * error whose message is the code's short description and whose data is its
 * ErrorDefinition (src/errors.js), with the given CORS headers.
 */
export function failureResponse(outcome, headers = {}) {
  const d = definition(outcome);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: d.shortDescription, data: d } }), {
    status: FAILURE_STATUS[outcome],
    headers: { "Content-Type": "application/json", ...headers },
  });
}
