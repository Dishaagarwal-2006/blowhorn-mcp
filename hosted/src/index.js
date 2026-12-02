// SPDX-License-Identifier: Apache-2.0
/*
 * blowhorn-mcp-hosted: the public MCP edge at https://mcp.blowhorn.ai (the
 * origin root, the public MCP URL) and https://mcp.blowhorn.ai/mcp (its
 * alias), a transport proxy to Blowhorn Cloud's /mcp.
 *
 * This Worker is not an MCP server, not an OAuth authorization server, and
 * not a token gateway: it carries each MCP request on "/" or "/mcp" to
 * https://cloud.blowhorn.ai/mcp and the answer back, byte for byte
 * (src/proxy.js), except a GET with no usable Bearer token, which it answers
 * with the 401 challenge and does not forward, unless it is a browser
 * navigation with no Authorization header, which gets a small HTML landing
 * page (src/landing.js) instead. The two paths behave the same;
 * each is its own protected resource. Cloud owns token validation (it accepts
 * both resources as audiences) and the tools. The Worker serves one RFC 9728
 * document per path locally (src/metadata.js) pointing at Cloud's Blowhorn
 * issuer, and rewrites Cloud's 401 WWW-Authenticate so resource_metadata
 * names this origin's document for the path the client used. Nothing here
 * knows what a valid token is.
 *
 * What the Worker itself keeps, because it is the only browser-facing edge
 * and the only flood control in front of Cloud:
 *  - the Origin allowlist on "/" and "/mcp" (public metadata, the OpenAI
 *    apps challenge and the browser landing page are the exceptions),
 *  - the per-address rate limit on every request it would carry, and the
 *    per-caller limit on a tools/call (src/ratelimit.js, one Durable Object,
 *    exported below; a missing binding fails closed),
 *  - a 1 MB request body bound and one JSON-RPC message per POST.
 */
import { bearerToken } from "./auth.js";
import { isBrowserNavigation, landingResponse } from "./landing.js";
import { protectedResourceMetadata, publicChallenge } from "./metadata.js";
import { BodyTimeoutError, MAX_REQUEST_BYTES, REQUEST_HEADERS, ROUTES, UPSTREAM_MCP_PATH, VERSION, cloudBase, deployment, failureResponse, forward, forwardHeaders, readBounded, returnHeaders } from "./proxy.js";
import { MAX_CLASSIFY_BYTES, messageId, orgRequiredBody, orgRequiredResult, parseJson, peek, worthReading } from "./orgrequired.js";
import { RateLimiter, addressKey, callerKey, refusal, refuses, unavailable } from "./ratelimit.js";

// Workers treat every named export of the main module as an entrypoint.
// RateLimiter is the Durable Object class (wrangler.jsonc). Everything else
// stays module-private, including NAME.
const NAME = "blowhorn-mcp-hosted";
export { RateLimiter };

const MCP_METHODS = "POST, GET, DELETE, OPTIONS";
const METADATA_METHODS = "GET, HEAD, OPTIONS";

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function rpcError(status, code, message, headers) {
  return json(status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

/** The allowed origins from `env.ALLOWED_ORIGINS`, a comma-separated list; never a wildcard. */
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "*");
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": "Mcp-Protocol-Version, Mcp-Session-Id, WWW-Authenticate, Retry-After",
    Vary: "Origin",
  };
}

/** Public metadata documents (RFC 9728) are readable by any origin; they carry no credential and set no cookie. */
const METADATA_CORS = Object.freeze({ "Access-Control-Allow-Origin": "*" });

function log(fields) {
  console.log(JSON.stringify(fields));
}

/** Whether a parsed JSON-RPC message is a tools/call. Keys are matched without case, as lenient decoders do, so no spelling slips past the caller limit. */
function isToolsCall(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  return Object.entries(message).some(([key, value]) => key.toLowerCase() === "method" && value === "tools/call");
}

/**
 * The parsed JSON-RPC message of a request body when it is a tools/call from a caller with a
 * Bearer token, else null. A request with no token is an authentication failure, never an
 * organization one. Never throws.
 */
function toolsCallOf(request, body) {
  if (request.method !== "POST" || !body || !bearerToken(request.headers.get("Authorization"))) return null;
  try {
    const message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    return isToolsCall(message) ? message : null;
  } catch {
    return null;
  }
}

/**
 * Carries the request to Cloud's /mcp and returns its answer, or the
 * failure's response. `route` is the MCP route the client used; its
 * `resource` picks the metadata a rewritten 401 challenge names.
 */
async function carry({ env, base, request, headers, body, cors, route }) {
  const result = await forward({ base, path: UPSTREAM_MCP_PATH, method: request.method, headers, body });
  if (result.failure) {
    log({ event: "upstream_failed", outcome: result.failure, route: route.kind, error: result.error });
    return failureResponse(result.failure, cors);
  }
  const upstream = result.response;
  const out = returnHeaders(upstream.headers);
  let answer = upstream.body;
  // Cloud's organization-selection-required answer (HTTP 409 with a conforming body, never a
  // 401) becomes a tool error on a tools/call (src/orgrequired.js), keyed on Cloud's code and
  // shape, never on message text. Only a 409 or 401 answer to a tools/call is read; all else,
  // a 200 tool result included, streams through unread.
  const call = route.kind === "mcp" ? toolsCallOf(request, body) : null;
  if (call && worthReading(upstream)) {
    let seen;
    try {
      seen = await peek(upstream, MAX_CLASSIFY_BYTES);
    } catch (err) {
      const outcome = err instanceof BodyTimeoutError ? "upstream_timeout" : "upstream_unreachable";
      log({ event: "upstream_failed", outcome, route: route.kind, error: err?.name ?? "Error", upstreamStatus: upstream.status });
      // A real token 401 must keep its challenge even if the body could not be classified.
      if (upstream.status === 401) {
        out.set("WWW-Authenticate", publicChallenge(upstream.headers.get("WWW-Authenticate"), route.resource, env));
        for (const [k, v] of Object.entries(cors)) out.set(k, v);
        return new Response(null, { status: 401, headers: out });
      }
      return failureResponse(outcome, cors);
    }
    answer = seen.body;
    const doc = seen.bytes ? parseJson(seen.bytes) : undefined;
    if (orgRequiredBody(doc)) {
      log({ event: "org_required", upstreamStatus: upstream.status });
      out.delete("WWW-Authenticate");
      out.delete("Retry-After");
      out.set("Content-Type", "application/json");
      for (const [k, v] of Object.entries(cors)) out.set(k, v);
      return new Response(orgRequiredResult(messageId(call), doc), { status: 200, headers: out });
    }
  }
  // Point clients at this origin's RFC 9728 document for the path they used, not Cloud's tenant host string.
  if (route.kind === "mcp" && upstream.status === 401) {
    out.set("WWW-Authenticate", publicChallenge(upstream.headers.get("WWW-Authenticate"), route.resource, env));
  }
  for (const [k, v] of Object.entries(cors)) out.set(k, v);
  return new Response(request.method === "HEAD" ? null : answer, { status: upstream.status, headers: out });
}

/** One MCP route ("/" or "/mcp"): both are answered here identically, and both carry to Cloud's /mcp. */
async function mcp(request, env, origin, route) {
  const cors = corsHeaders(origin);
  if (request.method === "OPTIONS") {
    if (!origin) return rpcError(403, -32000, "Forbidden: preflight needs an allowed Origin.");
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        "Access-Control-Allow-Methods": "POST, GET, DELETE",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
        "Access-Control-Max-Age": "600",
      },
    });
  }
  // Before anything else, so a refused request gets no work and no Cloud call. Its 429
  // answers id null: the body is not read yet.
  const addressLimit = await refuses(env, "address", addressKey(request.headers.get("CF-Connecting-IP")));
  if (addressLimit.unavailable) return unavailable(cors);
  if (addressLimit.refused) {
    log({ outcome: "rate_limited", limit: "address" });
    return refusal("address", cors, null, addressLimit.retryAfter);
  }
  if (!route.methods.includes(request.method)) {
    return rpcError(405, -32000, "Method not allowed.", { Allow: MCP_METHODS, ...cors });
  }
  const base = cloudBase(env);
  if (!base) return rpcError(500, -32603, "Gateway misconfigured: CLOUD_API_BASE and PUBLIC_ORIGIN are not a known pair.", cors);

  let body;
  if (request.method === "POST") {
    // Read once, bounded, and sent on as the same bytes. A request without a Bearer token is
    // Cloud's to challenge, so its body is not looked at. With one, the body must be one
    // JSON-RPC message: a batch could hide any number of tools/call from the caller limit.
    try {
      body = await readBounded(request, MAX_REQUEST_BYTES);
    } catch (err) {
      if (!(err instanceof BodyTimeoutError)) throw err;
      log({ event: "request_failed", outcome: "request_timeout", route: "mcp" });
      return failureResponse("request_timeout", cors);
    }
    if (body === null) return rpcError(413, -32000, `Request body too large: the limit is ${MAX_REQUEST_BYTES} bytes.`, cors);
    const token = bearerToken(request.headers.get("Authorization"));
    if (token) {
      let message;
      try {
        message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      } catch {
        return rpcError(400, -32700, "Parse error: Invalid JSON", cors);
      }
      if (Array.isArray(message)) return rpcError(400, -32600, "Invalid Request: JSON-RPC batches are not supported; send one message per POST.", cors);
      // Only tools/call counts per caller, so a client's initialize, notifications,
      // tools/list and ping never spend its calls. Keyed by the token's hash, never the token.
      if (isToolsCall(message)) {
        const caller = await callerKey(token);
        const callerLimit = await refuses(env, "caller", caller);
        if (callerLimit.unavailable) return unavailable(cors);
        if (callerLimit.refused) {
          log({ outcome: "rate_limited", limit: "caller", caller: caller.slice(0, 8) });
          return refusal("caller", cors, message.id, callerLimit.retryAfter);
        }
      }
    }
  }
  // A browser GET sends Accept: text/html and no token. Cloud answers that
  // with a login redirect, which this gateway refuses (502, blowhorn-mcp-1013).
  // Answer 401 with the public Bearer challenge and do not call Cloud. A
  // usable Bearer token, and POST and DELETE, still go.
  if (request.method === "GET" && !bearerToken(request.headers.get("Authorization"))) {
    return json(
      401,
      {
        error: "unauthorized",
        error_description: "Bearer token required. Discover the authorization server via the resource_metadata URL in WWW-Authenticate.",
      },
      {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "WWW-Authenticate": publicChallenge("", route.resource, env),
        ...cors,
      },
    );
  }
  return carry({ env, base, request, headers: forwardHeaders(request.headers, REQUEST_HEADERS, env, route.resource), body, cors, route });
}

/** A public RFC 9728 document answered here (not forwarded to Cloud), readable by any origin. `route` names the MCP path the document is for. */
async function metadata(request, env, route) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...METADATA_CORS, "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Allow-Headers": "Accept", "Access-Control-Max-Age": "600" },
    });
  }
  // Same flood control as the MCP routes: an unauthenticated read still spends the address limit.
  const addressLimit = await refuses(env, "address", addressKey(request.headers.get("CF-Connecting-IP")));
  if (addressLimit.unavailable) return unavailable(METADATA_CORS);
  if (addressLimit.refused) {
    log({ outcome: "rate_limited", limit: "address" });
    return refusal("address", METADATA_CORS, null, addressLimit.retryAfter);
  }
  if (!route.methods.includes(request.method)) {
    return rpcError(405, -32000, "Method not allowed.", { Allow: METADATA_METHODS, ...METADATA_CORS });
  }
  if (!cloudBase(env)) return rpcError(500, -32603, "Gateway misconfigured: CLOUD_API_BASE and PUBLIC_ORIGIN are not a known pair.", METADATA_CORS);
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "public, max-age=300",
    ...METADATA_CORS,
  };
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(JSON.stringify(protectedResourceMetadata(route.resource, env)), { status: 200, headers });
}

/**
 * OpenAI apps domain verification. The body is the OPENAI_APPS_CHALLENGE
 * secret and nothing else. Unset or blank is the same 404 as an unknown
 * path. Public, like metadata: no Origin check, no Cloud call, and no
 * dependence on CLOUD_API_BASE. It spends the address limit the same way.
 */
async function openaiChallenge(request, env, route) {
  const addressLimit = await refuses(env, "address", addressKey(request.headers.get("CF-Connecting-IP")));
  if (addressLimit.unavailable) return unavailable();
  if (addressLimit.refused) {
    log({ outcome: "rate_limited", limit: "address" });
    return refusal("address", {}, null, addressLimit.retryAfter);
  }
  if (!route.methods.includes(request.method)) {
    return json(405, { error: "method not allowed" }, { Allow: route.methods.join(", ") });
  }
  const token = String(env.OPENAI_APPS_CHALLENGE ?? "").trim();
  if (!token) return json(404, { error: "not found" });
  const headers = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" };
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(token, { status: 200, headers });
}

/**
 * The public landing page for a browser navigation to an MCP path. Public like metadata: no
 * Origin check (a top-level navigation has none), no Cloud call; it still spends the address limit.
 */
async function landing(request, env) {
  const addressLimit = await refuses(env, "address", addressKey(request.headers.get("CF-Connecting-IP")));
  if (addressLimit.unavailable) return unavailable();
  if (addressLimit.refused) {
    log({ outcome: "rate_limited", limit: "address" });
    return refusal("address", {}, null, addressLimit.retryAfter);
  }
  const d = deployment(env);
  if (!d) return rpcError(500, -32603, "Gateway misconfigured: CLOUD_API_BASE and PUBLIC_ORIGIN are not a known pair.");
  return landingResponse(request, d);
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "method not allowed" }, { Allow: "GET, HEAD" });
      const ok = cloudBase(env) !== null;
      return json(ok ? 200 : 500, { ok, name: NAME, version: VERSION });
    }
    const route = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : null;
    if (!route) return json(404, { error: "not found" });
    if (route.kind === "metadata") return metadata(request, env, route);
    if (route.kind === "openai-challenge") return openaiChallenge(request, env, route);

    if (route.landing?.includes(request.method) && isBrowserNavigation(request)) return landing(request, env);

    const origin = request.headers.get("Origin");
    if (origin !== null && !allowedOrigins(env).includes(origin)) return rpcError(403, -32000, "Forbidden: this Origin is not allowed.");
    return mcp(request, env, origin, route);
  },
};
