# blowhorn-mcp-hosted: the public MCP edge

`blowhorn-mcp-hosted` is a Cloudflare Worker, the permanent public MCP edge
at <https://mcp.blowhorn.ai>: a transport proxy to Blowhorn Cloud's `/mcp`
endpoint at <https://cloud.blowhorn.ai/mcp>. The public MCP URL is the
origin root, <https://mcp.blowhorn.ai>. <https://mcp.blowhorn.ai/mcp> is an
alias that keeps working and behaves the same; existing clients configured
with it need no change. The npm package elsewhere in this repo is the
desktop app's launcher, not a server clients should start.

> **Status: deployed.** Version 0.2.0 is live at `https://mcp.blowhorn.ai`
> (merged in blowhorn-mcp#30). It is a transport proxy for Cloud's `/mcp`,
> and serves RFC 9728 protected-resource metadata locally. Cloud dynamic
> client registration is on (layer5io/meshery-cloud#6402, shipped in Cloud
> v1.0.367): `POST https://cloud.blowhorn.ai/oauth2/register` returns 400
> asking for `redirect_uris`. Cloud accepts tokens whose audience is either
> public resource, `https://mcp.blowhorn.ai` or `https://mcp.blowhorn.ai/mcp`
> (layer5io/meshery-cloud#6588, live at production-v1.0.408). Bearer
> Cloud API tokens keep working. See [Cloud contract](#cloud-contract) and
> [Tests](#tests). After a release, run `make hosted-smoke` (see
> [Post-release smoke](#post-release-smoke)).

## What it does

Clients connect at `https://mcp.blowhorn.ai`, the public MCP URL, or at its
alias `https://mcp.blowhorn.ai/mcp`. The two answer Streamable HTTP MCP
identically: the same methods, Origin allowlist, rate limits (one shared
budget), body bounds and organization-required handling, and both are carried
to Cloud's `/mcp`. The Worker is a transport
proxy: it carries MCP requests to Cloud's `/mcp` and Cloud's answer back,
except a `GET` with no usable Bearer token, which is answered here (see the route table).
It is not an MCP server, not an OAuth authorization server, and not a token
gateway. It does not read, check, mint, exchange or store a credential, and it
never forwards one to a REST API.

Cloud owns the design-doc deployment URL and preferred token audience
`https://cloud.blowhorn.ai/mcp` (see `internal/design/hosted-mcp-server.md`),
token validation, and the tools. Each public URL is its own protected
resource, because the MCP OAuth client requires the metadata `resource` to
match the URL it connected to: `https://mcp.blowhorn.ai` (the bare origin, no
path, no trailing slash) for the root, and `https://mcp.blowhorn.ai/mcp` for
the alias. The Worker serves one RFC 9728 document for each locally
(`src/metadata.js`), both with `authorization_servers` naming
`https://cloud.blowhorn.ai`. It rewrites Cloud's `401` `WWW-Authenticate` so
`resource_metadata` points at this origin's document for the path the client
used, and forwards every Bearer token to Cloud's `/mcp` unchanged.
This Worker still serves no authorization server metadata, no registration, no
authorize and no token endpoint.

| Path | Methods | Goes to |
|------|---------|---------|
| `/healthz` | GET, HEAD | Answered here, no Cloud call: `{ ok, name, version }` |
| `/` | POST, GET, DELETE (OPTIONS answered here for allowed origins) | The public MCP URL. `https://cloud.blowhorn.ai/mcp` (Bearer forwarded; `WWW-Authenticate` rewritten to name `/.well-known/oauth-protected-resource`). A GET with no usable Bearer token is answered here and is not forwarded: the HTML [landing page](#browser-landing-page) for a browser navigation, else the 401 challenge. |
| `/mcp` | POST, GET, DELETE (OPTIONS answered here for allowed origins) | The alias, handled exactly as `/`: `https://cloud.blowhorn.ai/mcp` (Bearer forwarded; `WWW-Authenticate` rewritten to name `/.well-known/oauth-protected-resource/mcp`). A GET with no usable Bearer token is answered here and is not forwarded: the landing page for a browser navigation, else the 401 challenge |
| `/.well-known/oauth-protected-resource` | GET, HEAD (OPTIONS answered here) | Answered here (RFC 9728): the root resource, `resource` `https://mcp.blowhorn.ai` |
| `/.well-known/oauth-protected-resource/mcp` | GET, HEAD (OPTIONS answered here) | Answered here (RFC 9728): the alias, `resource` `https://mcp.blowhorn.ai/mcp` |
| `/.well-known/openai-apps-challenge` | GET, HEAD | Answered here from the `OPENAI_APPS_CHALLENGE` secret, or `404` when that secret is unset. See [OpenAI apps domain verification](#openai-apps-domain-verification) |

Every other path (`/mcp/`, `/mcp/extra`, `/foo`, `//` and so on) is a `404`
from the Worker and nothing is sent to Cloud. A query string does not change
the route, and is never sent to Cloud. Another method on these paths is a
`405` with `Allow`.

The two metadata documents differ only in `resource`:

```json
{ "resource": "https://mcp.blowhorn.ai", "authorization_servers": ["https://cloud.blowhorn.ai"], "bearer_methods_supported": ["header"], "resource_name": "Blowhorn MCP" }
{ "resource": "https://mcp.blowhorn.ai/mcp", "authorization_servers": ["https://cloud.blowhorn.ai"], "bearer_methods_supported": ["header"], "resource_name": "Blowhorn MCP" }
```

`schemas/protected-resource.schema.json` holds both, each deployment's two
resources to its own issuer.

What crosses the Worker, both ways, is filtered by an allowlist:

- **Request to Cloud (`/` and `/mcp`, both to Cloud's `/mcp`):** `Authorization`, `Content-Type`, `Accept`,
  `Mcp-Protocol-Version`, `Mcp-Session-Id`, `Last-Event-ID`, `traceparent`
  and `tracestate`, unchanged, plus the Worker's own
  `User-Agent: blowhorn-mcp-hosted/<version>` and
  `X-Forwarded-Mcp-Resource`, the public resource of the path the client
  used (`https://mcp.blowhorn.ai` on `/`, `https://mcp.blowhorn.ai/mcp` on
  `/mcp`; a client-supplied value is overwritten). Nothing else: no
  `Cookie`, no `Host`, `Forwarded` or other `X-Forwarded-*`, no `X-Real-IP`
  or other client identity, no `Origin` or `Referer`, no Cloudflare `CF-*`
  header. The metadata routes are answered locally and never reach Cloud.
- **Answer to the client:** `Content-Type`, `WWW-Authenticate`,
  `Mcp-Session-Id`, `Mcp-Protocol-Version`, `Allow`, `Retry-After`, `Cache-Control` and `Link`.
  Never `Set-Cookie`, `Location` or any `Access-Control-*` from Cloud; the
  Worker sets its own CORS.
- **The upstream URL** is the constant `https://cloud.blowhorn.ai` plus the
  route's own path. It is never built from the inbound host, path or query,
  and `CLOUD_API_BASE` must be exactly that origin or the Worker refuses to
  serve.
- **Redirects** from Cloud are never followed and never passed on: the Worker
  answers `502` (`blowhorn-mcp-1013`).
- **Unauthenticated GET.** A `GET /` or `GET /mcp` with no usable Bearer token is not
  forwarded; Cloud is not called. A browser navigation with no `Authorization`
  header gets the [landing page](#browser-landing-page). Every other such GET (an
  MCP or JSON client, curl, any `Authorization` header however malformed) is
  answered here with `401` and the public `WWW-Authenticate` Bearer challenge
  (`resource_metadata` for this origin's document for that path; see
  [Cloud contract](#cloud-contract)). A browser `Accept: text/html` therefore
  does not become a `502` (`blowhorn-mcp-1013`). A GET that carries a usable
  Bearer token, and every POST and DELETE, are still forwarded.
- **Bodies.** An answer is streamed to the client as it arrives, never
  buffered, and the 20 s timeout covers only the status and headers, so a
  long-lived event stream is not cut. A request body is read once, bounded at
  1 MB (else `413`, and the read stops at the cap) and in time (the whole read
  has the same 20 s; else `408`, `blowhorn-mcp-1014`, nothing sent to Cloud),
  and sent on as the exact bytes received. Bodies are uncompressed JSON only:
  `Content-Encoding` is not forwarded and the Worker does not decode, so a
  compressed body that carries a Bearer token is a `400` parse error, and one
  without is Cloud's to reject. It is read, rather than piped, because the per-caller rate
  limit must see the JSON-RPC method before anything goes to Cloud.
- **One JSON-RPC message per POST, when a Bearer token is present.** The
  caller limit counts `tools/call`, and a batch (a JSON array) could hide any
  number of them, so a request carrying a Bearer token whose body is a batch
  answers `400`, and one whose body is not JSON answers `400` (`-32700`). A
  request without a Bearer token is Cloud's to challenge, so its body is
  carried as is.
- **Browsers.** On `/` and `/mcp`, a request without an `Origin` header is allowed; one
  with it must match `ALLOWED_ORIGINS` exactly, else `403`, and the preflight
  is answered for allowed origins only. There is no wildcard CORS on either.
  The two protected resource metadata documents are public (RFC 9728) and
  are served to any origin with `Access-Control-Allow-Origin: *`; that does
  not loosen `/` or `/mcp`.
- **Rate limits.** Per network address on every request the Worker would
  carry (`/`, `/mcp`, the metadata documents, and the OpenAI apps challenge), and per caller on a `tools/call`;
  over either, `429` with `Retry-After`. See [Rate limits](#rate-limits).
- **Logs.** Workers Logs holds only the Worker's own lines:
  `upstream_failed` (the outcome, the route and the error's type, never a
  message), `rate_limited`, `ratelimit_failed`, `ratelimit_unbound` and
  `ratelimit_misconfigured`. Cloudflare's invocation logs, which record
  request metadata, are turned off in `wrangler.jsonc`. A credential never
  reaches a log line or a body the Worker writes.

When Cloud cannot be reached the Worker answers a JSON-RPC internal error
(`-32603`) whose `data` is the failure's ErrorDefinition: `502`
(`blowhorn-mcp-1011`) when the connection fails, `504` (`blowhorn-mcp-1012`)
when Cloud has not started to answer in 20 s, `502` (`blowhorn-mcp-1013`) for
a redirect.

### Connect a client

A client that supports MCP OAuth needs only the URL, `https://mcp.blowhorn.ai`:
it follows the `401` challenge to the root metadata and on to Cloud's
authorization server, and asks for a token for `https://mcp.blowhorn.ai`. A
client configured with `https://mcp.blowhorn.ai/mcp` keeps working the same
way with the `/mcp` resource. This relies on Cloud serving the contract in
[Cloud contract](#cloud-contract).

Clients that send a Cloud API token as a header keep working through either
URL, if Cloud accepts that token on `/mcp`:

```bash
claude mcp add --transport http blowhorn-cloud https://mcp.blowhorn.ai \
  --header "Authorization: Bearer $BLOWHORN_CLOUD_TOKEN"
```

The Worker treats both identically: it does not look inside the token.

### What changes for existing 0.1.x users

0.1.x answered four read-only tools from the Worker and recorded an activity
event for each call. Those now belong to Cloud, so:

- Tool results, tool errors and the activity events come from Cloud, not from
  `blowhorn-mcp-1000` to `blowhorn-mcp-1009`, which are
  [retired](#error-codes) and never reported again.
- A missing or bad token is a `401` with `WWW-Authenticate`, not the
  Worker's old `Bearer realm="blowhorn-mcp"`. An unauthenticated `GET` is
  answered here (the landing page for a browser navigation, else the `401`); a missing or bad token on any other method is still Cloud's
  `401`, with `resource_metadata` rewritten to this origin. An RFC 6750 client
  treats the extra `resource_metadata` parameter as part of an ordinary Bearer
  challenge.
- Cloud's organization-selection-required answer is a tool error, not a
  `401`. When a caller has several organizations and names none, Cloud
  answers `409` with the `OrganizationSelectionRequiredError` body published
  in meshery/schemas (pinned at v1.3.134, whose copy of that document is unchanged from v1.3.126): `code` (always `organization_selection_required`),
  a non-empty `message`, and `choices` (at least 2 items of `id` UUID, `name`
  and `description`, which is `""` when the organization has none). The
  caller retries with one `id` as the `organizationId` tool argument (Cloud
  sends it as `X-Current-Orgid`). A `401` would tell its client to sign in
  again, so on a `tools/call` (with a Bearer token) answered `409` with a
  body that has the schema's required shape (the code, a non-empty `message`,
  at least 2 `choices` each with string `id`, `name` and `description`), the
  Worker answers `200` with a JSON-RPC result: the request's id,
  `isError: true`, `structuredContent` equal to Cloud's body unchanged, one
  text block (Cloud's `message`, then one `- id: name` line per choice, then
  a line telling the caller to choose an organization and retry with
  `organizationId`), and no `WWW-Authenticate`. The
  Worker invents no gateway error code. A `401` whose body conforms the same
  way is mapped the same way (defensive only, so it cannot become a sign-in
  loop); every other `401` (token, audience, expiry, no Bearer, the
  message-only "Organization context not set", the code with a non-conforming
  body, other codes, non-JSON) stays a `401` with the public challenge.
  Cloud's own `200` tool result is streamed through unread, never buffered.
  `400`, `403`, `404`, a `409` with another code or with the code but a
  non-conforming body, and every other status pass through unchanged. The
  match is on `code` and shape only, never on message text. Only a `409` or
  `401` answer to a `tools/call` is read, up to 64 KB and within the 20 s
  budget (a stalled or failing `409` read is a `504` `blowhorn-mcp-1012` or
  `502` `blowhorn-mcp-1011`; a stalled or failing `401` read still stays a
  `401` with the public challenge); every other answer streams. The Worker filters and
  defaults no organization, and forwards the body (including
  `organizationId`) as sent.
- The code and shape come from the vendored OpenAPI document
  `schemas/vendor/meshery/schemas/constructs/v1beta2/core/api.yml`
  (`OrganizationSelectionRequiredError`, pinned in
  `schemas/vendor/SOURCES.json`). `make hosted-schemas-refresh` regenerates
  the JSON Schema `schemas/generated/org-required.schema.json` from it
  (`scripts/org-required-schema.js`; the `yaml` parser is a dev dependency
  only, the Worker imports the generated JSON), and `make hosted-check`
  fails when the two differ. Never edit either by hand.
- `DELETE /mcp`, a `GET` that carries a usable Bearer token, a batch without
  a token, the response size and timeout guards, argument validation and
  redaction are Cloud's decisions. A `GET` with no usable Bearer token is
  answered here.
- The Worker still refuses a batch or a non-JSON body that carries a Bearer
  token, bounds the request at 1 MB and keeps both rate limits.

## Browser landing page

A person who opens https://mcp.blowhorn.ai (or `/mcp`) in a browser tab gets a
small HTML page instead of a raw `401`: what this address is, the connector URL
to copy, and links to the docs, https://blowhorn.ai and the GitHub repository.
It is public, like the metadata documents.

- **Who gets it.** `GET` or `HEAD` on `/` or `/mcp` (the `landing` entry of
  those routes in `ROUTES`, `src/proxy.js`), with no `Authorization` header at
  all, from a browser navigation: `Accept` includes `text/html` or
  `Sec-Fetch-Mode` is `navigate`. If `Accept` also includes `application/json`
  or `text/event-stream` it is an MCP or JSON client and keeps the `401`.
  curl with no `Accept`, or `Accept: */*`, keeps the `401`. An `Authorization`
  header of any kind, `POST`, `DELETE` and `OPTIONS` are unchanged. A `HEAD`
  that is not a browser navigation is still `405` (`HEAD` is not carried to
  Cloud).
- **Before the Origin check.** A top-level navigation has no `Origin`, and the
  page is public, so it is answered ahead of the allowlist. It spends the
  per-address rate limit like any other unauthenticated read; a refusal is the
  usual `429`.
- **Headers.** `Content-Type: text/html; charset=utf-8`; a strict
  `Content-Security-Policy` (`default-src 'none'; style-src 'unsafe-inline';
  img-src 'self' data:; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'`, so no script and nothing from the network);
  `Cache-Control: public, max-age=60`; `Vary: Accept`;
  `X-Content-Type-Options: nosniff`. `HEAD` returns the same headers and no body.
- **Per deployment.** The connector URL is the deployment's `PUBLIC_ORIGIN`, so
  staging shows `https://mcp-staging.blowhorn.ai`. The staging page is marked
  as staging; production is not.
- **No script, no form, no external resource.** The logo is
  `assets/blowhorn-logo.svg` inlined; the copy block is selectable with one
  click. The Worker HTML has no script. The blowhorn.ai zone may append a
  Cloudflare Insights beacon to the HTML the browser receives; the page's
  CSP does not allow it to run, and the live smoke ignores only that beacon.

## Cloud contract

The Worker is deployed automatically on merge to `master`
(`.github/workflows/hosted-deploy.yml`). A proxy in front of a Cloud that does
not yet serve all of the following would take `https://mcp.blowhorn.ai` and
`https://mcp.blowhorn.ai/mcp` down for existing users. **Verify every item
against the deployed Cloud first; do not merge this change before.** The
Worker does not enforce any of it.

1. **Public resources vs Cloud deployment URL.** Clients of this Worker use
   `https://mcp.blowhorn.ai` (the public MCP URL: https, no userinfo, query,
   fragment, path or trailing slash) or its alias
   `https://mcp.blowhorn.ai/mcp` (path exactly `/mcp`). The MCP OAuth client
   requires metadata `resource` to match the connect URL, so each has its own
   RFC 9728 document. The Worker forwards every request on either path to
   Cloud at `https://cloud.blowhorn.ai/mcp` (the design-doc deployment URL)
   and always sets `X-Forwarded-Mcp-Resource` to the public resource of the
   path the client used, so Cloud can check the token against that resource
   (layer5io/meshery-cloud#6452). Cloud must accept tokens whose audience is
   either public resource, with the forwarded resource naming the one the
   client connected to. Both are in Cloud's `oauthMcpTrustedAudiences`
   (layer5io/meshery-cloud#6588, live at production-v1.0.408), in canonical
   form without a trailing slash. Never from `Host`, other `X-Forwarded-*`,
   `Forwarded`, `Origin` or any other client request header; the Worker
   forwards none of those, and overwrites a client-supplied
   `X-Forwarded-Mcp-Resource`.
2. **The unauthenticated challenge.** `POST /` with no `Authorization`
   answers `401` with `WWW-Authenticate: Bearer resource_metadata="https://mcp.blowhorn.ai/.well-known/oauth-protected-resource"`,
   and `POST /mcp` with `WWW-Authenticate: Bearer resource_metadata="https://mcp.blowhorn.ai/.well-known/oauth-protected-resource/mcp"`
   (the Worker rewrites Cloud's challenge to the path the client used).
3. **Metadata at both paths.** `GET /.well-known/oauth-protected-resource`
   answers `200` JSON with `resource` exactly `https://mcp.blowhorn.ai`, and
   `GET /.well-known/oauth-protected-resource/mcp` with `resource` exactly
   `https://mcp.blowhorn.ai/mcp`. Both name `authorization_servers`
   `https://cloud.blowhorn.ai`, which serves discovery, registration,
   authorize (S256, one `resource` equal to one of the two public resources,
   else `invalid_target`) and token. Neither redirects.
4. **Tokens.** Cloud's audiences for this Worker are
   `https://mcp.blowhorn.ai` and `https://mcp.blowhorn.ai/mcp`. A token bound
   to either must be accepted on Cloud's `/mcp` when forwarded from the path
   of its resource; Cloud's REST API rejects it. A token for any other
   resource is refused on `/mcp`. The Worker forwards the Bearer header
   unchanged.
5. **Legacy Cloud API tokens.** `/mcp` accepts them, serves the same
   tools (the seven reads and, from the U6 floor, the two content
   writes, then from the media floor the three media reads and the two media
   writes; see `schemas/hosted-mcp-tools.json`) and records the activity event for
   each `tools/call` itself, in the caller's name. This must be proven by a
   Cloud test; the Worker no longer does any of it. If Cloud cannot do it, do
   not deploy.
6. **No redirects** from `/mcp` or the metadata, and the whole MCP protocol
   (`initialize`, `notifications/*`, `tools/*`, `ping`, session headers, and
   any stream Cloud serves) handled on `/mcp`, whichever public path the
   request arrived on.
7. **Request parsing parity.** The Worker counts a `tools/call` by reading the
   JSON-RPC `method`, matching the key without regard to case. Cloud's decoder
   must read the same message the same way, or a call could skip the caller
   limit.
8. **Client address.** The Worker forwards no client address. Cloud must not
   trust `X-Forwarded-For`, and must limit by token, user or client. Whether
   `CF-Connecting-IP` at Cloud is the end user or the Worker's egress for a
   Worker subrequest depends on the zone; verify before relying on it.
9. Direct requests to `cloud.blowhorn.ai/mcp` bypass the Worker's Origin
   allowlist and address limit. Closing that (a secret header checked at
   Cloud's edge, or mTLS) is a follow-up, not part of the OAuth argument.

Also: the deploy workflow's smoke test checks `/healthz`, `401` on an
unauthenticated `/mcp`, and through `scripts/check-deployment.js` both
metadata documents' `resource` and issuer and both paths' `401`
`resource_metadata`. The fuller check, registration and, with a
token, the signed-in path, is the opt-in `make hosted-smoke`
([Post-release smoke](#post-release-smoke)); run it after every release.
Moving any of it into the workflow is a workflow change, so a separate
approval. Have a person sign in with a real MCP client against production
too: the smoke's signed-in checks have not yet run in production, because the
test account's email is not verified yet.

## OpenAI apps domain verification

OpenAI verifies an app's domain by fetching `/.well-known/openai-apps-challenge`.
The Worker answers `GET` and `HEAD` on that path with the `OPENAI_APPS_CHALLENGE`
secret: the trimmed value is the whole body, `Content-Type` is
`text/plain; charset=utf-8`, and `Cache-Control` is `no-store`. `HEAD` sends
those headers and no body. Any other method is `405` with `Allow: GET, HEAD`.
The route is public (no Origin check), spends the per-address rate limit, and
never calls Cloud, so it does not need `CLOUD_API_BASE`.

Set the secret from `hosted/` (it is a Worker secret, not a var in `wrangler.jsonc`):

```bash
npx wrangler secret put OPENAI_APPS_CHALLENGE
```

Remove it:

```bash
npx wrangler secret delete OPENAI_APPS_CHALLENGE
```

When the secret is unset, or empty after trim, the path answers `404` with
`{"error":"not found"}`, the same JSON as an unknown path.

## Rate limits

Two limits guard the Worker's routes. Cloudflare's simple Workers Rate Limiting bindings
(`ratelimits`) do not enforce on a live worker
([workers-sdk#16097](https://github.com/cloudflare/workers-sdk/issues/16097)),
so they are not used. The enforcer is one Durable Object, `RateLimiter`
(`src/ratelimit.js`), bound as `RATE_LIMITER` in `wrangler.jsonc`
(`durable_objects`, migrated with `new_sqlite_classes`). Each key is its own
object and a strict fixed window: an epoch-aligned counter in memory, written
to the object's storage on every check. The counts and periods are config,
the `RATE_LIMITS` var (a JSON string;
`schemas/rate-limits.schema.json`). `GET /healthz` and an `OPTIONS`
preflight are never limited.

| Limit | Config key | Key | Allowed | Checked |
|-------|------------|-----|---------|---------|
| Per network address | `address` | `CF-Connecting-IP`; an IPv6 address by its /64 | 1200 requests per 60 s | First, on every `/`, `/mcp`, metadata, and OpenAI apps challenge request, before the token is read |
| Per caller | `caller` | The hex SHA-256 of the bearer token, never the token | 60 tool calls per 60 s | Once the token and the body parse, before any Cloud call; only `tools/call` counts |

The address limit counts every `/` and `/mcp`, protected resource metadata, and
OpenAI apps challenge
request, with or without a token; `/` and `/mcp` share both budgets, so
switching path resets neither. It
is the only bound on a client that rotates through made-up tokens, since
each new token gets its own caller bucket. So one address can still send as
many requests a minute as the address limit allows (the table above) that
reach Cloud and are refused there with `401`. An unauthenticated `GET` (the
landing page included) is answered here and does not reach Cloud; it still
counts toward the address limit. The address limit caps that
flood, it does not cut it off before any work. It is
shared by everyone behind one egress address, so clients behind one NAT,
VPN or CI runner pool count together, and a hosted MCP client that calls
from its provider's shared addresses could reach it while each of its users
is well under the caller limit. A stateless client sends about 4 requests
per tool call (`initialize`, `notifications/initialized`, a `GET` and the
`tools/call`), so the address limit leaves room for several such clients at
the caller limit. The number lives only in `wrangler.jsonc`; raise it there
if shared addresses hit it.

The caller limit counts only `tools/call` messages: `initialize`,
notifications, `tools/list` and `ping` never count, so a stateless client
that sets up a session before each call spends one of its 60 per call. The
Worker, when a Bearer token is present, parses the JSON-RPC body once,
after the address limit, and refuses a batch (a JSON array) with a `400`
before the caller limit, so a batch counts nothing; a single `tools/call`
message counts one, however its `method` key is cased. A body that does not
parse counts nothing and gets the `-32700` parse error. A request without a
usable Bearer token spends no caller limit at all. On `GET` the Worker answers
the 401 challenge and does not call Cloud; on any other method Cloud
challenges it. A `Bearer` value that is not well-formed (over 4096 characters,
or with spaces or control characters) is the same: there is no caller to key,
so the address limit is its only bound.
A refused request answers HTTP
`429` with `Retry-After` set to the seconds left in the current window
(at least 1; the Durable Object returns it), the usual CORS headers for an
allowed `Origin`, and a JSON-RPC error. The caller limit's `429` answers the
refused `tools/call`'s `id`, as below; the address limit's answers `id`
`null`, since it refuses before the body is read:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "error": {
    "code": -32029,
    "message": "Too many requests: the gateway's rate limit refused this one.",
    "data": {
      "code": "blowhorn-mcp-1010",
      "moniker": "ErrRateLimited",
      "component": { "type": "blowhorn", "name": "mcp" },
      "numericCode": "1010",
      "severity": "warning",
      "shortDescription": "Too many requests: the gateway's rate limit refused this one.",
      "longDescription": "The gateway limits how many tool calls one token can make, and how many requests one network address can send, in a minute, so a runaway client cannot flood Blowhorn Cloud or the activity feed. This request was over a limit, so nothing was sent to Cloud and nothing was recorded in your activity. The Retry-After header says how many seconds to wait.",
      "probableCauses": [
        {
          "id": "too-many-calls",
          "description": "This token made more tool calls than the per-minute limit allows, often an agent calling a tool in a loop.",
          "remediations": [
            { "id": "wait-retry-after", "description": "Wait the number of seconds in the Retry-After header, then send the call again." },
            { "id": "batch-calls", "description": "Send fewer, larger calls: for example, ask for bigger pages instead of many small ones." }
          ]
        }
      ],
      "referenceUrl": "https://blowhorn.ai/docs/reference/error-codes/blowhorn-mcp-1010/"
    }
  }
}
```

`data` is an ErrorDefinition instance: blowhorn-mcp-1010 from
`errors/mcp.json`. It carries every field the construct requires (`code`,
`moniker`, `component`, `numericCode`) and the severity, both descriptions,
probable causes and reference URL the gateway records, and no other field,
with only the cause of the limit that refused, its remediations kept:
`too-many-calls` for the caller limit, as above, and `shared-address` for
the address limit ("Requests from every client on this network address
count together, and together they passed the per-address limit.", with the
remediations `wait-retry-after` and `fewer-requests-from-address`, which
suggests reusing one session instead of initializing before every call).
`test/ratelimit.test.js` validates the `data` of both limits' 429s
against the vendored ErrorDefinition construct. `-32029` is in JSON-RPC's
server-error range and echoes HTTP 429. A refused request is never sent to
Cloud. It logs one line,
`{"outcome":"rate_limited","limit":"address"}`, or for the caller limit
`"limit":"caller"` with `"caller"` set to the first 8 hex characters of the
token's hash, never the token or the whole hash.

The limiter fails closed. The simple bindings used to fail open, which is
how a limiter that never enforces got to production; this one does not. If
`RATE_LIMITER` is missing from `env`, or `RATE_LIMITS` is missing or not the
shape in `schemas/rate-limits.schema.json`, the request is refused with
HTTP `503` and a JSON-RPC `-32603` ("Gateway misconfigured: the rate limiter
is unavailable."), nothing is sent to Cloud, and the isolate logs one
`ratelimit_unbound` line naming the binding, or one
`ratelimit_misconfigured` line. If the Durable Object throws, the request
is refused the same way and every such failure logs `ratelimit_failed` with
the error's name only, never the message, the key or the token. `GET
/healthz` still answers, so a probe does not depend on the limiter. The
limits protect Cloud; they are not authentication, and the Worker
forwards no client address to Cloud. A fixed window is exact
inside the window and can still allow a full limit again as soon as the
next window starts.

Each limit lives only in `RATE_LIMITS` in `wrangler.jsonc`: edit it there,
and the table above to match (`test/ratelimit.test.js` fails when the two
differ, and it fails when `RATE_LIMITER` or its `new_sqlite_classes`
migration is missing). `LIMITS` in `src/ratelimit.js` holds only each
limit's cause. `period` is 10 or 60 seconds. Changing a limit does not keep
the old counter: the window id is `floor(now / period)`, so a new period is
a new window.

## Revoke a leaked token

Revoke a token at Cloud. No sign-in is needed: the token alone is enough.
The gateway keeps no copy, so the next tool call with that token fails.

```bash
read -rs TOKEN   # paste the token, then press Enter
printf '{"token": "%s"}' "$TOKEN" | curl -sS -X POST https://cloud.blowhorn.ai/revoke \
  -H 'Content-Type: application/json' --data-binary @- -w 'HTTP %{http_code}\n'
```

- `HTTP 200` means that if the token existed, it no longer works. It does
  not confirm the token existed.
- `400` means the body was malformed or the token was empty.
- `HTTP 503` means nothing was revoked. Run it again.
- Signed in? Delete the token by ID instead: list yours with
  `GET https://cloud.blowhorn.ai/api/identity/tokens`, then send
  `DELETE https://cloud.blowhorn.ai/api/identity/tokens?tokenId=<id>` with
  `Authorization: Bearer <a token you still trust>`.

## Error codes

The gateway's error codes are data, `errors/mcp.json`, in the shape of
blowhorn-ai/blowhorn's error code registry (`component`, `nextErrorCode`,
`definitions`). Each definition has a code, its `numericCode` (the digits at the end of
the code), a moniker, a severity, a short and a long description, a
reference URL, and probable causes that each carry the remediations that
answer them. None has an `action` or an `actionPolicy`: only a person or
their client can do any of them.

| Code | Moniker | Outcome |
|------|---------|---------|
| `blowhorn-mcp-1000` | `ErrUnknownTool` | `retired` |
| `blowhorn-mcp-1001` | `ErrInvalidArguments` | `retired` |
| `blowhorn-mcp-1002` | `ErrRequestRefused` | `retired` |
| `blowhorn-mcp-1003` | `ErrCloudRejected` | `retired` |
| `blowhorn-mcp-1004` | `ErrCloudFailed` | `retired` |
| `blowhorn-mcp-1005` | `ErrCloudTimeout` | `retired` |
| `blowhorn-mcp-1006` | `ErrCloudUnreachable` | `retired` |
| `blowhorn-mcp-1007` | `ErrCloudRedirect` | `retired` |
| `blowhorn-mcp-1008` | `ErrResponseTooLarge` | `retired` |
| `blowhorn-mcp-1009` | `ErrResponseNotJson` | `retired` |
| `blowhorn-mcp-1010` | `ErrRateLimited` | `rate_limited`, a [429](#rate-limits) |
| `blowhorn-mcp-1011` | `ErrUpstreamUnreachable` | `upstream_unreachable`, a 502 |
| `blowhorn-mcp-1012` | `ErrUpstreamTimeout` | `upstream_timeout`, a 504 |
| `blowhorn-mcp-1013` | `ErrUpstreamRedirect` | `upstream_redirect`, a 502 |
| `blowhorn-mcp-1014` | `ErrRequestBodyTimeout` | `request_timeout`, a 408 |

`retired` codes (1000 to 1009) are tombstones. The 0.1.x gateway ran four
tools itself and reported these; Cloud does that now, so nothing reports
them. Their definitions stay in `errors/mcp.json` and `RETIRED` in
`src/errors.js` lists them, so a number is never reused and an old reference
still resolves.

`make hosted-check` validates every definition against the vendored
ErrorDefinition construct (`schemas/vendor/blowhorn/`) and checks the
gateway's own rules (`scripts/registry.js`): the component is
`blowhorn`/`mcp`, a code is `blowhorn-mcp-NNNN` and its `numericCode` is
those digits, codes and monikers are unique, `nextErrorCode` is one past
the highest of those numbers, every definition has at least one probable
cause and every cause at least one remediation, every outcome
`src/errors.js` maps has a definition, and every definition is either
mapped or retired, never both.
`test/errors.test.js` holds the table above to the definitions, `CODES` and
`RETIRED`, both ways. blowhorn-ai/blowhorn's registry has further rules of
its own that are not copied here. To add a code: add its definition with the
number in `nextErrorCode`, bump `nextErrorCode`, then map its outcome in
`src/errors.js` and add its row above. Numbers are never reused.

## Tests

`make hosted-check` runs `node --import ./test/support/register.js --test`,
which resolves `cloudflare:workers` to the DurableObject stub in
`test/support/`. The tests run behavior, never grep source: they call
`worker.fetch` with a stand-in for Cloud behind `globalThis.fetch`.

| File | What it holds |
|------|---------------|
| `test/worker.test.js` | Routes and methods (`/` answering exactly as `/mcp`, and every other path a `404`), the Origin policy, the preflight, both public metadata documents, each path's challenge, the `CLOUD_API_BASE` guard |
| `test/metadata.test.js`, `test/deployments.test.js` | Each metadata document's `resource` and each challenge's `resource_metadata` per path, production and staging; the known pairs, the protected resource schema, `deployment()` and `scripts/check-deployment.js` |
| `test/openai-challenge.test.js` | The OpenAI apps challenge: the secret as `text/plain`, `404` when unset or blank, `HEAD` with no body, `405` on `POST`, no Cloud call |
| `test/proxy.test.js` | Cloud's challenge and metadata relayed verbatim, header filtering both ways, body fidelity, redirects, streaming, size bounds, 502 and 504 |
| `test/oauth-contract.test.js` | The official MCP SDK OAuth client through the Worker, at `/mcp` and at the root: 401, discovery, registration, code with S256 and the `resource` of the URL opened, token, `tools/list`, `tools/call`; a token for one path's resource refused on the other |
| `test/ratelimit.test.js` | Both Durable Object limits, their config and README tables, the fail-closed paths |
| `test/errors.test.js`, `test/vendor.test.js` | The error registry with its tombstones, and the vendored schema pin |
| `test/check-cloud-version.test.js` | Version shapes: `production-vX.Y.Z` and `X.Y.Z`; `staging-N`, `N` and `staging-latest` (newer than every numbered staging build, never accepted as a minimum); anything else is unreadable and fails closed |
| `test/require-node.test.js` | The deploy's Node check |
| `test/connections-summary.test.js` | The `getConnections` page contract run against fixture pages: an unfiltered and a filtered summary sum to `totalCount`, the empty match (the blowhorn-mcp#70 shape, `totalCount` 0 with a positive summary) is rejected and zeros or no summary accepted, a partial page still sums to `totalCount`, status and type filters follow the same rule |
| `test/landing.test.js` | What counts as a browser navigation, that the inlined logo is `assets/blowhorn-logo.svg`, and the page's escaping |
| `test/smoke-hosted.test.js` | The logic of `scripts/smoke-hosted.js` against a local mock server: both metadata documents' schema and `resource`, the 401 challenge and the browser landing page on `/` and `/mcp`, the root sign-in and its catalog checks, registration `201`, skip and exit 0 without tokens, exit 1 on a failed check, the test account's PKCE sign-in (skip without it, skip at `/verification` or a page that needs a browser, the code exchanged and the SDK checks run), the exact tool list at each floor, the write-scope refusals, the media quota, the `getConnections` summary checks (a correct page passes, the blowhorn-mcp#70 shape is a named skip, an unfiltered mismatch fails), the no-Drive create and the optional upload, no secret in the output |
| `scripts/smoke-hosted.js` | **Opt-in live smoke against the deployed origin**, not a fake-upstream contract test and not run by `make hosted-check` or CI. See [Post-release smoke](#post-release-smoke) |

**`test/oauth-contract.test.js` is a fake-upstream contract test.** Its Cloud is
a small fake (`test/support/harness.js`) that implements the contract in
[Cloud contract](#cloud-contract). It is **not** Blowhorn Cloud, not
Gemini CLI, and not an end-to-end test of anything
deployed. It shows that the Worker carries what the contract says, and that
the official SDK completes OAuth through it. It cannot show that Cloud serves
the contract. The real local-stack run of Cloud and its identity stack is a
separate gate owned by the Cloud change, and it, plus a person signing in
with a real client, must pass before a change to this contract ships.

## Layout

| Path | What it is |
|------|------------|
| `src/index.js` | The Worker: routes, Origin policy, rate limits, the one-message rule |
| `src/proxy.js` | Route table (`/` and `/mcp`, each with its resource), the deployments and their resources, header allowlists, bounded body read, the fetch to Cloud, failure answers |
| `src/metadata.js` | The RFC 9728 document for each MCP path, and the `WWW-Authenticate` rewrite naming the path's document |
| `src/landing.js` | The browser landing page: what is a navigation, the page, its headers |
| `src/auth.js` | Bearer token parsing, to key the caller limit |
| `src/errors.js` | Each reported outcome's code, and the retired codes |
| `src/ratelimit.js` | The RateLimiter Durable Object, its keys and the 429 |
| `schemas/rate-limits.schema.json` | The `RATE_LIMITS` config shape |
| `schemas/vendor/` | The ErrorDefinition construct and meshery/schemas' core `api.yml`, byte for byte, pinned in `SOURCES.json` (`make hosted-schemas-refresh`) |
| `schemas/generated/` | `org-required.schema.json`, generated from the vendored `api.yml` (never edited by hand) |
| `errors/mcp.json` | The error code registry |
| `scripts/` | check-drift, registry (the error registry check), tools-contract (the tool floors' consistency rules), vendor (the vendor check), schemas-refresh, require-node (the deploy's Node check), smoke-hosted (the opt-in live smoke) |
| `test/` | Behavior tests, above |
| `wrangler.jsonc` | Worker config, the rate limits included |
| `.nvmrc` | The Node major the deploy needs (22) |

## Configuration

| Var | Default | Meaning |
|-----|---------|---------|
| `CLOUD_API_BASE` | `https://cloud.blowhorn.ai` | Cloud base. With `PUBLIC_ORIGIN` it must be exactly one pair in `schemas/deployments.json` (see [Staging](#staging)), else the Worker refuses to serve (`/healthz` 500, no metadata, no Cloud call) |
| `PUBLIC_ORIGIN` | `https://mcp.blowhorn.ai` | The public origin clients connect to. Names both metadata `resource` values (`<origin>` for `/`, `<origin>/mcp` for `/mcp`), the `resource_metadata` URL in the 401 challenge for each path, and `X-Forwarded-Mcp-Resource`. Never taken from the inbound Host |
| `ALLOWED_ORIGINS` | empty | Comma-separated browser origins allowed to call `/` and `/mcp` |
| `RATE_LIMITS` | (required) | JSON string: `address` and `caller` limits, enforced by the `RATE_LIMITER` Durable Object. See [Rate limits](#rate-limits) |

## Deploy

CI deploys on every push to `master` that touches `hosted/**`
(`.github/workflows/hosted-deploy.yml`), as two independent jobs. The
production job (`production` environment) runs `make hosted-deploy`, then
smoke-tests `/healthz` (200), unauthenticated `/mcp` (401), and that the
metadata still names `https://cloud.blowhorn.ai` with `https://mcp.blowhorn.ai`
at the root document and `https://mcp.blowhorn.ai/mcp` at the `/mcp` one. The staging job (its own concurrency group, not
the `production` environment) runs `make hosted-deploy-staging`; see
[Staging](#staging). A failure in one never skips or undoes the other. Both
jobs run `scripts/check-deployment.js` (expected values from
`schemas/deployments.json`), which holds both metadata documents to their
own `resource`, and the unauthenticated `POST /` and `POST /mcp` challenges'
`resource_metadata` to that deployment's own metadata URL for each path. The staging job runs
only for `master` (a `workflow_dispatch` from another branch skips it). After
the deploy, run the fuller
[Post-release smoke](#post-release-smoke) by hand. The workflow can also be run
by hand with workflow_dispatch.

The sanctioned path is that workflow. The make targets are the emergency
manual path, run from a machine that has `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` in the environment:

```bash
make hosted-deploy          # production: Node check, npm ci, hosted-check, then the locked wrangler deploy --env "" (the top level)
make hosted-deploy-staging  # the same checks, then wrangler deploy --env staging
```

wrangler is a pinned devDependency (`package.json`, locked in
`package-lock.json`), so the deploy runs `./node_modules/.bin/wrangler` from
`make hosted-install` and never downloads one. `make hosted-deploy` always
runs `make hosted-install` (`npm ci`) first, so a `node_modules` left from
before a lockfile bump never deploys another wrangler. To run it by hand, use that
path or `npx --no-install wrangler`, never `npx --yes wrangler@...`; for
example, to build the bundle without credentials:

```bash
cd hosted && ./node_modules/.bin/wrangler deploy --dry-run --outdir /tmp/blowhorn-mcp-hosted-dry
```

Node versions are split:

- **Deploy: Node 22 or later**, the major in `.nvmrc` (`nvm use` in
  `hosted/`). wrangler 4.156 needs it. On an older Node, `make hosted-deploy`
  stops before wrangler runs, with one sentence naming the version
  (`scripts/require-node.js`, tested in `test/require-node.test.js`).
- **Everything else: Node 20 or later**, `engines.node` in `package.json`.
  `make hosted-install` and `make hosted-check` (the Worker tests) run on
  Node 20, and CI checks that. On Node 20, `npm ci`
  warns `EBADENGINE` for wrangler and two of its dependencies;
  `make hosted-install` keeps that a warning.

`wrangler.jsonc` has no routes at the top level (production); the
`mcp.blowhorn.ai` custom domain is attached through the Cloudflare API.
`workers_dev` and preview URLs are off in both environments.

### Staging

A second Worker, `blowhorn-mcp-hosted-staging` (`env.staging` in
`wrangler.jsonc`, the same code), serves **`https://mcp-staging.blowhorn.ai`**
(and its alias `https://mcp-staging.blowhorn.ai/mcp`) in front of staging
Cloud, so a client can be tested against the staging authorization server.
Its metadata at
`https://mcp-staging.blowhorn.ai/.well-known/oauth-protected-resource` has
`resource` `https://mcp-staging.blowhorn.ai`, and at
`https://mcp-staging.blowhorn.ai/.well-known/oauth-protected-resource/mcp`
`resource` `https://mcp-staging.blowhorn.ai/mcp`; both have
`authorization_servers` `["https://staging-cloud.layer5.io"]`. Its 401
challenge names the staging metadata URL for the path used, and the requests
it carries go to `https://staging-cloud.layer5.io/mcp` with
`X-Forwarded-Mcp-Resource` set to that path's staging resource.

- **Known pairs.** `schemas/deployments.json` (shape in
  `schemas/deployments.schema.json`) lists the only allowed
  (`CLOUD_API_BASE`, `PUBLIC_ORIGIN`) pairs: production and staging. A missing
  var is the production value. A mismatched pair, an unknown base or an unknown
  origin makes the Worker refuse to serve. `wrangler.jsonc` and the code are
  held to that file by `test/deployments.test.js`, and the protected resource
  schema allows only each deployment's two resources (root and `/mcp`), each
  pair with its own issuer.
- **Isolation.** The separate Worker name is a separate `RateLimiter` Durable
  Object namespace, so no rate limit state is shared with production. Vars,
  bindings and migrations are declared again in `env.staging` (wrangler does not
  inherit them); the limits equal production's. Production's `wrangler deploy`
  (`--env ""`, the top level) publishes exactly what it did before.
- **Deploy.** `make hosted-deploy-staging`, or the staging job above. The
  custom domain is attached by the deploy (`routes` with `custom_domain`), which
  needs the CI Cloudflare token to be allowed to edit DNS and Workers routes on
  the `blowhorn.ai` zone. If it is not, the staging job fails and production is
  unaffected.
- **Audience.** Token validation stays with Cloud. Cloud must accept tokens whose
  audience is `https://mcp-staging.blowhorn.ai` or
  `https://mcp-staging.blowhorn.ai/mcp` (a Cloud-side allowlist,
  `oauthMcpTrustedAudiences`); the Worker neither checks nor relaxes that.

### Post-release smoke

After every deploy or release, run the opt-in live smoke against the deployed
origin. It contacts the real `https://mcp.blowhorn.ai` and the authorization
server its metadata names; it is not a fake-upstream contract test, and
`make check`, `make hosted-check` and CI never run it.

```bash
make hosted-smoke                                # or: npm run smoke:hosted --prefix hosted
SMOKE_HOSTED_BASE=https://staging.example make hosted-smoke
node hosted/scripts/smoke-hosted.js --base https://staging.example
```

Every request sends `User-Agent: blowhorn-verify/1.0` (a default one can
draw a Cloudflare 1010 challenge) and follows no redirect by itself; only the
test account sign-in follows them, by hand. It prints one
`PASS`, `FAIL` or `SKIP` line per check with the HTTP status, and exits 1 on
any failure:

| Check | Expects |
|-------|---------|
| `prm`, `prm-root`, `prm-same` | Both metadata paths `200` and valid against `schemas/protected-resource.schema.json`, each with its own `resource`: `prm` is `/.well-known/oauth-protected-resource/mcp` with `<base>/mcp`, `prm-root` is `/.well-known/oauth-protected-resource` with `<base>` (no trailing slash). For a known origin, `authorization_servers` is that deployment's issuer. `prm-same`: the two documents differ only in `resource` |
| `as-metadata`, `as-metadata-root` | The issuer's RFC 8414 metadata at the path-inserted URL (`<origin>/.well-known/oauth-authorization-server/<issuer path>`) and at the origin root: `200`, valid against the SDK's RFC 8414 schema, `issuer` equal to the issuer the protected resource metadata names, with a `registration_endpoint` (for production `https://cloud.blowhorn.ai/oauth2/register`) |
| `healthz` | `200` |
| `mcp-get-401`, `mcp-post-401` | `GET /mcp` and `POST /mcp` `initialize` with no token: `401` and a Bearer challenge with `resource_metadata="<base>/.well-known/oauth-protected-resource/mcp"` |
| `mcp-get-401-root`, `mcp-post-401-root` | `GET /` and `POST /` `initialize` with no token: `401` and a Bearer challenge with `resource_metadata="<base>/.well-known/oauth-protected-resource"` |
| `mcp-get-landing`, `mcp-get-landing-root` | `GET /mcp` and `GET /` with a browser `Accept` (`text/html`) and no `Authorization`: `200` HTML with the landing page headers, the logo, the deployment origin as the connector URL, the docs, site and GitHub links, and no script of the Worker's own (a Cloudflare Insights beacon the zone may append is ignored); the page is marked staging exactly when the origin is the staging origin |
| `dcr`, `dcr-cleanup` | Registration of a public native client with a loopback redirect: `201`, a `client_id`, `token_endpoint_auth_method` `none` and no `client_secret`; then an RFC 7592 delete if the answer offers one |
| `mcp-token-*` | With a token: the official SDK client's `initialize` negotiates `2025-11-25`, `tools/list` is exactly the set `schemas/hosted-mcp-tools.json` names for the live Cloud version (read from Cloud's `/api/system/version`, never assumed; no "at least" and no ignored extras), and one read `tools/call` succeeds. The file holds two floors on top of the pre-U6 set, and a live version gets the highest it meets. **U6 floor** (production Cloud 1.0.397, staging 6560): the six reads, `getPlatformSessions`, `insertContentItem` and `updateContentItem`, nine tools with no optional ones. **Media floor** (production 1.0.405, staging 6568): those nine plus `getMediaAssetQuota`, `listMediaAssets`, `getMediaAsset`, `createMediaAsset` and `completeMediaAsset`, fourteen with no optional ones. Cloud 1.0.397 to 1.0.404 and staging 6560 to 6567 are the nine: the media tools are extras there and fail. Below the U6 floor: the six reads with `getPlatformSessions` optional. Staging reports `staging-latest` while it tracks its moving head; that is newer than every numbered build, so it must list the fourteen. A missing or extra tool fails, and so does a Cloud version that cannot be fetched or parsed. `getUser` and `getFeaturesByOrganization` are in the contract (meshery/schemas `docs/mcp-operation-contract.md`) but not served, so no floor requires them. `getPlatformSessions` and the write tools must take `organizationId` |
| `*-media-quota` | At the media floor, `getMediaAssetQuota` answers `200` with `driveConnections` as an array (empty, never null, when the caller has no Drive connection). The count is printed, never the connections. An empty array is the no-Drive signal that the next two checks read |
| `*-connections-summary`, `*-connections-summary-kind`, `*-connections-summary-status`, `*-connections-summary-type` | `getConnections` pages (blowhorn-mcp#70), each valid against `schemas/get-connections-page.schema.json` and `scripts/connections-summary.js`: `statusSummary`, when present, sums to `totalCount`, because it is counted over the same filtered set as `connections` and `totalCount`, not the current page and not the unfiltered connections. The first check calls with no filter and `pageSize` 50; the others add `kind` `["youtube"]` (the issue's reproduction), a `status` and a `type` the unfiltered list does not use (an unused enum value when the input lists its values, else a clearly absent one). A filter the tool's `inputSchema` does not list is a named skip and is never sent. An unfiltered summary that does not sum to `totalCount`, a page that breaks the schema, and an `isError` result fail. A **filtered** call that matched nothing, or whose summary equals the unfiltered one, yet reports a positive summary is the known Cloud defect (its summary still counts every kind): a named skip that cites blowhorn-mcp#70, never a failure, so it cannot block an unrelated release; the expected answer is zeros or an omitted summary. Cloud's `getConnectionsStatusSummary` has to take the same kind, status and type predicates as the list. Without `SMOKE_HOSTED_ORGANIZATION_ID` they skip. Only counts are printed, never a connection |
| `user-login`, `user-consent`, `user-authorize`, `user-token` | With the test account and no MCP token: an authorization code + PKCE (S256) grant for the client `dcr` registered, with no browser (see [Test account sign-in](#test-account-sign-in)). Sign-in sets a session cookie, consent is accepted, the code arrives on `http://127.0.0.1:8976/oauth/callback` with the `state` sent, and the `token_endpoint` answers `200` with a Bearer `access_token` (if it is a JWT, its `aud` includes `<base>/mcp`) |
| `user-token-root`, `user-token-root-initialize`, `user-token-root-tools-list` | After the `/mcp` checks, a second test-account sign-in mints a token with `resource=<base>` (the root resource) the same way; `user-token-root` is that mint (a skip when a step needs a person, else a pass or a fail, including an `invalid_target`). With it, `initialize` and the same exact `tools/list` catalog check run against `/`. No tool is called with it |
| `user-token-*` | The `mcp-token-*` checks with that access token. That token has the scopes `openid offline_access` only, so `user-token-write-scope` calls every write tool the live version lists (`insertContentItem` and `updateContentItem` from the U6 floor, plus `createMediaAsset` and `completeMediaAsset` from the media floor) with test-marked arguments and requires a real HTTP `403 insufficient_scope` for each; a success, or a `200` carrying an `isError` result, is a fail. Below the U6 floor it is a named skip. The smoke never sends a token with `content:write` unless `SMOKE_HOSTED_WRITE_TOKEN` is supplied, fails `user-token-write-scope` (calling no write tool) if the authorization server grants `content:write` to this token, and never signs in to Google or consents to Drive |
| `write-token-media-create-no-drive` | Only when `SMOKE_HOSTED_WRITE_TOKEN` is set (a token for the `/mcp` audience that holds `content:write`, declared by that name) and its account's `driveConnections` is empty: `createMediaAsset` naming no connection must answer HTTP `404` with `meshery_cloud-3880`, and a success fails. The default test token never runs this: `createMediaAsset` is refused with `403 insufficient_scope` by `user-token-write-scope` like the other writes |
| `write-token-media-upload` | The optional full upload, run only when `SMOKE_HOSTED_WRITE_TOKEN` is set **and** `driveConnections` is a non-empty array: `createMediaAsset` for a one-pixel PNG, a `PUT` of those bytes to the returned Drive session with the returned headers and no `Authorization` header, then `completeMediaAsset` must answer `ready`. The session URL is a one-file grant and is redacted from the output. When `SMOKE_HOSTED_WRITE_TOKEN` is unset no `write-token-*` step runs (the default test account has no Drive connection and no write scope); with a write token and no Drive connection the step is a named skip (`no Drive-connected test account`). It never attempts Google sign-in or Drive consent. A completed asset stays until its retention ends (30 days by default) because there is no hosted delete tool |
| `cloud-token-*` | The same through a legacy Cloud API token, labeled as that path |
| `invalid-target` | Staging only, with the test account: requesting `https://cloud.blowhorn.ai/mcp` must be refused by the authorization server with RFC 8707 `invalid_target`. That is a pass. A minted token, or any other authorize or token error, is a fail. Production does not run this check: it already mints that URI for `wrong-audience`. Do not add the production URI to staging audiences to make a mint succeed |
| `wrong-audience` | A token minted for another audience this authorization server does issue (production: `https://cloud.blowhorn.ai/mcp`; staging: `https://staging-cloud.layer5.io/mcp`) is refused at `<base>/mcp` with `401` and `error="invalid_token"` |

| Variable | Meaning |
|----------|---------|
| `SMOKE_HOSTED_BASE` | Origin to test (or `--base`); default `https://mcp.blowhorn.ai`. Discovery follows the issuer its metadata names |
| `SMOKE_HOSTED_TOKEN` or `BLOWHORN_MCP_TOKEN` | MCP OAuth user token bound to audience `<base>/mcp`; runs `mcp-token-*` |
| `BLOWHORN_CLOUD_TOKEN` | Legacy Cloud API token; runs `cloud-token-*` |
| `SMOKE_HOSTED_WRONG_AUD_TOKEN` | A real token minted for another audience; runs `wrong-audience` |
| `SMOKE_HOSTED_WRITE_TOKEN` | Optional token for the `/mcp` audience that holds `content:write`; runs the `write-token-media-*` steps. Never sent by default |
| `SMOKE_HOSTED_ORGANIZATION_ID` or `BLOWHORN_CLOUD_ORGANIZATION` | `organizationId` for the read `tools/call`; without it only the call is skipped |
| `BLOWHORN_MCP_TEST_EMAIL` and `BLOWHORN_MCP_TEST_PASSWORD` | The test account (`test+mcp@blowhorn.ai`) for production Cloud (`https://cloud.blowhorn.ai`). With both set and no `SMOKE_HOSTED_TOKEN` or `BLOWHORN_MCP_TOKEN`, runs `user-*` at that issuer; a provided MCP token wins |
| `BLOWHORN_MCP_TEST_PASSWORD_STAGING` | The same account on staging Cloud (`https://staging-cloud.layer5.io`). Unset, staging `user-*` is a named skip (`staging test account not provisioned`); when set, staging signed-in is a hard gate for `make hosted-smoke-login` |

Tokens and the test account are read from the environment only. Each
signed-in check whose input is unset is skipped with the variables it needs,
and the run still exits 0 if everything else passed. Nothing prints a token,
the password, a csrf or cookie value, the authorization code or PKCE
verifier, a `client_secret` or a `registration_access_token`: every line is
redacted of them. The test account email is printed, so the output says
whose inbox to check.

#### Test account sign-in

With `BLOWHORN_MCP_TEST_EMAIL` and `BLOWHORN_MCP_TEST_PASSWORD` set, the smoke
gets a user-bound token the way a native MCP client does, without a browser:

1. It listens on the registered redirect `http://127.0.0.1:8976/oauth/callback`
   and opens the issuer metadata's `authorization_endpoint`
   (`https://cloud.blowhorn.ai/oauth2/auth` in production) with
   `response_type=code`, PKCE S256, the `client_id` from `dcr`,
   `scope=openid offline_access` and `resource=<base>/mcp`, so the audience
   is bound at authorize and consent time. Client credentials are never
   used: Cloud refuses them by design.
2. At the login challenge it signs in through the same Cloud-brokered flow
   the product uses: `GET /api/auth/flow?type=login&login_challenge=...`,
   then `POST /api/auth/flow/submit` with `identifier`, `password`,
   `csrf_token` and `method=password`, forwarding the flow's cookies.
3. At a consent challenge it follows an auto-accept redirect, or submits a
   plain HTML `POST` form that carries `consent_challenge` and an accept
   button. When the page is Cloud's JavaScript consent widget (no plain
   form), it accepts through `POST /api/identity/oauth/consent-requests/accept`
   with `{ consentChallenge }`, using the consent binding cookie `/consent`
   set, and then navigates to the answer's `redirectTo`.
4. It catches the code on the loopback, exchanges it at the `token_endpoint`
   (`grant_type=authorization_code`, `code_verifier`, `client_id`,
   `redirect_uri`, `resource=<base>/mcp`), and runs `user-token-*` with the
   access token.
5. It repeats steps 1 to 4 once with `resource=<base>`, the root resource,
   and runs `user-token-root-initialize` and `user-token-root-tools-list`
   against `/` with that token. A run therefore signs in up to four times per
   origin: `/mcp`, the root, and the wrong-audience mint, plus the
   `invalid-target` probe on staging.

Redirects are followed with the smoke User-Agent and never off the
`authorization_endpoint`'s origin, except the loopback redirect. The test
account may sign in only at two issuers, plus a loopback `http` origin
(the mock tests). Production uses `https://cloud.blowhorn.ai` with
`BLOWHORN_MCP_TEST_PASSWORD`. Staging uses `https://staging-cloud.layer5.io`
with `BLOWHORN_MCP_TEST_PASSWORD_STAGING`. Any other `authorization_endpoint`
host is skipped and the password is never sent; those bases can still be
checked with `SMOKE_HOSTED_TOKEN` or `BLOWHORN_MCP_TOKEN`. `make
hosted-smoke-login` keeps production signed-in initialize and tools/list as
a hard gate. On staging, when `BLOWHORN_MCP_TEST_PASSWORD_STAGING` is unset,
that step is reported as `staging test account not provisioned` and does
not fail the release; when the secret is set, staging signed-in is a hard
gate. Every other staging check stays a hard gate. The `hosted-smoke.yml`
workflow runs this daily at 11:23 UTC against both origins, and on manual
dispatch.

Steps that need a person are skipped, never passed, and the run still exits
0 if everything else passed:

- **Email verification.** Production sign-in requires a verified address.
  While the test account's email is unverified, the login answers a redirect
  to `/verification`, and `user-login` is skipped with the account email and
  this step: a person who can read that inbox opens the verification link
  Cloud sent, then re-runs the smoke. The verification is never bypassed.
- **A Cloudflare challenge** (a `403`, `429` or `503` challenge page, or
  `cf-mitigated: challenge`) on any hop, a captcha in the login flow, or a
  consent page with no plain form whose consent-request API cannot be used
  (`401`, `403`, `404` or `503`, or no `redirectTo`). The skip prints the
  URL where it stopped and the authorize URL a person (or a browser driver)
  must open to sign in as the test account and accept consent.

The audience-bound negative case is a token minted for another audience,
`https://cloud.blowhorn.ai/mcp`, which is not on the production allowlist
for `https://mcp.blowhorn.ai/mcp`. When `SMOKE_HOSTED_WRONG_AUD_TOKEN` is
set, that token is used. When it is unset and the test account is available,
the smoke mints one the same way as the signed-in path, with
`resource=https://cloud.blowhorn.ai/mcp`, and presents it to `/mcp`, which
must answer `401`.

**Each run may leave one OAuth client in Cloud.** Cloud's registration
answer has no `registration_client_uri` or `registration_access_token`, so
the RFC 7592 delete is not available and `dcr-cleanup` says so (the script
deletes the client if those fields ever appear). Every client it registers is
named `blowhorn-mcp-hosted-smoke <UTC time>`, so they can be found and removed
in Cloud.

The signed-in checks have not run against production yet. The test account
exists, but its email is not verified, so `user-login` stops at
`/verification`; whether Cloud's consent page can be completed without a
browser is also unproven. Until a signed-in run passes, the smoke proves
discovery, the challenge and registration only.
