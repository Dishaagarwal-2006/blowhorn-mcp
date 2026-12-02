# AGENTS.md

Notes for coding agents working in this repo.

- **Generated files**: `server.json`, `.claude-plugin/plugin.json`,
  `.claude-plugin/marketplace.json`, `.mcp.json`, `.cursor-plugin/plugin.json`,
  `.cursor-plugin/mcp.json`, `mcp.json`, `plugin.json`, `.github/plugin/marketplace.json`,
  `gemini-extension.json` and `glama.json` are written by
  `scripts/generate.js` from `listing/listing.json` and `package.json`. Never
  edit them by hand: change the source, run `make generate`, commit both.
- **Check before you finish**: run `make check`. It fails on drift between
  the sources and the generated files, schema errors, copy rule breaks, a bad
  skill frontmatter, docs that disagree with `listing/listing.json`'s
  `minimumAppVersion` or `urls`, a wrong logo size, failing tests, or a tarball holding
  anything but the launcher.
- **Copy rules** (all text files except `LICENSE`, `schemas/vendor/` and
  lock files): hyphens, never em or en dashes; say "Blowhorn"; no persona
  names. Clients connect to the hosted server at mcp.blowhorn.ai and may
  sign in with OAuth. The npm launcher runs on macOS only. Never name Cloud's
  origin hostname outside `hosted/`. The npm package
  and the official MCP Registry entry are published; other marketplace
  listings are future tense until they exist. A self-hosted repo marketplace
  install line (Claude Code or GitHub Copilot CLI) is fine. The
  full list, enforced by `make check`, is `RULES` in `scripts/check.js`.
- **`lib/launcher-common.js` is a stable API** shared with the private
  repo's blowhorn-axi launcher through a submodule. Add, never change.
- **`schemas/vendor/`** stays byte for byte; refresh it only with
  `make schemas-refresh`.
- **`hosted/`** is the permanent public MCP edge at
  `https://mcp.blowhorn.ai` (the root, the public MCP URL) and its alias
  `https://mcp.blowhorn.ai/mcp`, a transport proxy to Cloud's `/mcp`, a
  Cloudflare Worker with its own package. `/` and `/mcp` behave the same and
  both go to Cloud's `/mcp`; each is its own protected resource
  (`https://mcp.blowhorn.ai` and `https://mcp.blowhorn.ai/mcp`), with its own
  RFC 9728 document and its own 401 `resource_metadata`. The Worker carries
  MCP requests to Cloud's `/mcp` and the answers back.
  An unauthenticated GET on `/` or `/mcp` (no usable Bearer token) is answered here
  and is not forwarded: a browser navigation (GET or HEAD, no Authorization header,
  `Accept: text/html` or `Sec-Fetch-Mode: navigate`, and no JSON or event-stream
  Accept) gets the public HTML landing page (`hosted/src/landing.js`, declared by
  `landing` on the routes in `ROUTES`); everything else gets the 401 challenge. Cloud owns token validation
  (it accepts both resources as audiences), the authorization server, the
  tokens and the tools.
  Never make the Worker an MCP server, an authorization server, a token
  validator or a REST gateway, and never forward a token to a REST API. The
  upstream URL is a constant, never built from the inbound request; only the
  header allowlists in `hosted/src/proxy.js` plus the gateway's own
  `User-Agent` and `X-Forwarded-Mcp-Resource` (always the public resource of
  the path used) cross the Worker (no cookie, forwarded host or client
  identity); redirects are never followed; answers stream. Keep the Origin
  policy on `/` and `/mcp` and both rate limits. The vendored
  schema (`hosted/schemas/vendor/`) stays byte for byte; refresh it only with
  `make hosted-schemas-refresh`. Deploy is automatic on merge to master, so
  the "Cloud contract" list in `hosted/README.md` must be verified against
  Cloud first. The gateway's error codes (`blowhorn-mcp-NNNN`, never
  reused; a retired code stays as a tombstone in `RETIRED`) are data in
  `hosted/errors/mcp.json`, each definition valid against the vendored
  ErrorDefinition construct: add a code there first, bump `nextErrorCode`,
  then map its outcome in `hosted/src/errors.js` and add its row to the
  Error codes table in `hosted/README.md` (a test holds the table to
  both). Each rate limit lives
  only in the `RATE_LIMITS` var in `hosted/wrangler.jsonc` (and the table in
  `hosted/README.md`, which a test holds to it). The enforcer is the
  `RateLimiter` Durable Object bound as `RATE_LIMITER` (a missing binding
  fails closed); Cloudflare simple `ratelimits` bindings do not enforce
  live. `LIMITS` in `hosted/src/ratelimit.js` keeps only each limit's
  cause, and a test fails when the Durable Object binding, its
  `new_sqlite_classes` migration, or a period differs.
  `hosted/schemas/rate-limits.schema.json` is the config shape. hosted/ is exempt
  from the local-only copy rules, never from the others.
- **Cutting a release**: follow `.agents/skills/cut-release/SKILL.md`. The
  front door is `make cut-release MIN_CLOUD_VERSION=...` on master after the
  bump PR merges. `publish.yml` publishes npm and the MCP Registry, deploys
  the hosted gateway to production and staging, verifies Cloud's version,
  and runs signed-in hosted smoke (test account repo secrets, never
  printed). Production signed-in is a hard gate. Staging signed-in is a
  named skip (`staging test account not provisioned`) while
  `BLOWHORN_MCP_TEST_PASSWORD_STAGING` is unset, and a hard gate once
  that secret is set. `hosted-smoke.yml` also runs the same smoke on both
  origins daily (schedule) or on dispatch. Local `make hosted-smoke-login`
  is optional. Never cut a desktop
  DMG from this repository, and never trigger a Cloud or schemas release
  from here.
- **Tests** run behavior (execute scripts and the launcher, parse output);
  never grep source code.
- **Project MCP server**: the repo root is the Claude Code plugin root, so
  Claude Code in this repo offers a project `blowhorn` MCP server from
  `.mcp.json`. It is the hosted server at `https://mcp.blowhorn.ai`.
  Sign in with OAuth when the client asks.
