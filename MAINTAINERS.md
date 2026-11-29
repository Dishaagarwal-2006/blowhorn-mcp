# Maintainers

- [@yi-nuo426](https://github.com/yi-nuo426)
- [@leecalcote](https://github.com/leecalcote)

The same list is in `listing/listing.json`, from which `glama.json` is generated.

## What gets released

One version number, `version` in `package.json`, is the npm launcher's
version and is copied by `make generate` into `server.json`, both Claude
Code manifests, the Cursor plugin, `plugin.json`, the Copilot marketplace
and `gemini-extension.json`. It is not the
Blowhorn desktop app's version: the npm launcher works with any Blowhorn 2.18.1
or later (the first whose engine binary serves `blowhorn mcp-server`; the
launcher runs no interpreter), from <https://blowhorn.ai/download/>. Clients connect to the hosted
server instead. Every MCP Registry publish pairs with an npm publish of the
same version.

Versions are plain `X.Y.Z`, never a prerelease, so a publish can never make
a prerelease npm's `latest`. `make check`, `make release`, `make publish`
and the publish workflow all refuse any other version.

A release is one `publish.yml` run for that version, after the git tag
exists, and it always includes the hosted deploy and verification:

1. A git tag `vX.Y.Z` and its GitHub release (`make release`, or the first
   half of `make cut-release`). The Gemini CLI extensions gallery installs
   from releases, and the tag must equal the `version` in
   `gemini-extension.json`.
2. The `blowhorn-mcp` npm package, published by `.github/workflows/publish.yml`
   with provenance through npm trusted publishing (OIDC). No npm token is
   stored anywhere.
3. The MCP Registry entry from `server.json`, published by the same workflow
   right after the npm publish, with GitHub OIDC. `server.json` is
   remote-only: it lists the hosted Streamable HTTP remote and does not
   need a `packages` array.
4. Deploy of the hosted gateway Worker to production and staging, each
   with `/healthz` and the deployment check.
5. Verification that production Cloud's `/api/system/version` meets
   `MIN_CLOUD_VERSION`, then signed-in hosted smoke (`make
   hosted-smoke-login`) on production and staging. The test account
   password and email are repo secrets `BLOWHORN_MCP_TEST_PASSWORD` and
   `BLOWHORN_MCP_TEST_EMAIL`, sourced from the Secrets spreadsheet and
   never printed. Production signed-in initialize and tools/list are a
   hard gate. Staging sign-in uses `BLOWHORN_MCP_TEST_PASSWORD_STAGING`
   at `https://staging-cloud.layer5.io`: when the secret is unset, that
   step is a named skip (`staging test account not provisioned`) and
   does not fail the release; when it is set, staging signed-in is a
   hard gate. Every other staging check stays a hard gate. A missing
   production password or a red smoke fails the release.
   The workflow verifies Cloud; it does not trigger a Cloud or schemas
   release.

The procedure an agent follows is `.agents/skills/cut-release/SKILL.md`.

## One-time setup (done for 0.1.0)

### a. First publish of 0.1.0, by hand

npm requires a package to exist before a trusted publisher can be added to
it, so the first version is published once by an npm owner of the Blowhorn
org, by hand:

```bash
git clone https://github.com/blowhorn-ai/blowhorn-mcp.git
cd blowhorn-mcp
git checkout v0.1.0          # a clean checkout of the release tag (make release creates it)
make install
make check
npm login
npm publish --access public
```

That one manual publish has no provenance, since npm makes a provenance
statement only from a supported CI run. `package.json` sets no
`publishConfig`; the workflow passes `--provenance --access public` itself,
so every later version is published by the workflow, with provenance.

### b. Add the trusted publisher

On npmjs.com, open the `blowhorn-mcp` package's Settings, Trusted Publisher,
and add:

| Field | Value |
|-------|-------|
| Publisher | GitHub Actions |
| Organization or user | `blowhorn-ai` |
| Repository | `blowhorn-mcp` |
| Workflow filename | `publish.yml` |
| Environment | `npm` |
| Allow npm publish | ticked |

Tick "allow npm publish". Trusted publisher configs created after
September 3, 2026 allow only `npm stage publish` by default, and this
workflow runs `npm publish`, so without the tick the publish fails with
E404.

Then create the `npm` environment in this repo's GitHub settings
(Settings, Environments) and set both of these:

- Deployment branches: selected branches only, `master`. A dispatch runs
  the workflow file from the branch it names, so this is what stops a
  workflow edited on another branch from publishing.
- Required reviewers: at least one maintainer, who approves each publish
  run before it starts.

While there, in the package's npm settings, consider requiring two-factor
authentication and disallowing tokens for publishing, so only the workflow
can publish.

## Every release

1. Confirm the chain in `.agents/skills/cut-release/SKILL.md`: any `x-mcp`
   schemas release and the Cloud bump are already out, and production Cloud
   meets the floor you will pass as `MIN_CLOUD_VERSION`. Check with
   `make check-cloud-version MIN_CLOUD_VERSION=...`.
2. Bump `version` in `package.json`.
3. `make generate`, then `make check`. Never hand-edit `server.json`.
4. Add the version to `CHANGELOG.md`, open a PR (DCO `Signed-off-by`, no
   tool attribution) and merge it to `master` on green.
5. On an up-to-date `master`: `make cut-release MIN_CLOUD_VERSION=X.Y.Z`.
   That runs `make release` (check, refuse a dirty tree or an existing tag,
   create tag `vX.Y.Z` and its GitHub release with `gh`) and then
   `make publish`, which starts `publish.yml` with `version` and
   `min_cloud_version`. `MIN_CLOUD_VERSION` is required; there is no default.
   Optional: `MIN_STAGING_CLOUD_VERSION` for staging Cloud.
6. Follow the run (`gh run watch --repo blowhorn-ai/blowhorn-mcp`). A
   maintainer may need to approve the `npm` environment. The workflow
   fails unless it runs from `master` and the version is plain `X.Y.Z`.
   It checks out tag `vX.Y.Z` (and fails if it is missing or is not
   an ancestor of `origin/master`), installs the npm version pinned in the
   workflow (11.5.1 or newer, needed for trusted publishing), checks that
   `package.json` says `X.Y.Z`, runs `make install`
   (with lifecycle scripts disabled) and `make check`, holds Cloud to
   `min_cloud_version`, and publishes with
   `npm publish --provenance --access public`, skipped when the version is
   already on npm. It then publishes `server.json` to the MCP Registry,
   deploys both gateways, re-checks Cloud, and runs signed-in hosted
   smoke on both origins. Production signed-in is a hard gate. Staging
   signed-in is a named skip (`staging test account not provisioned`)
   while `BLOWHORN_MCP_TEST_PASSWORD_STAGING` is unset, and a hard gate
   once that secret is set. A red smoke means the release is failed and
   must be fixed. Local `make hosted-smoke-login` is optional. Report
   the release as the skill lists.

## MCP Registry

The publish workflow publishes `server.json` right after the npm publish. It
installs `mcp-publisher` at a pinned version, verified by sha256, checks that
`server.json`'s `version` equals the release version, and that each entry of
`packages` equals it only when `packages` is a non-empty array (a remote-only
listing has no `packages` and is accepted), then runs
`mcp-publisher login github-oidc` and `mcp-publisher publish` with the job's
GitHub OIDC token. No registry secret is stored.

When `server.json` lists an npm package, the registry also checks that the
package's `mcpName` (in `package.json`) equals `server.json`'s `name`,
`io.github.blowhorn-ai/blowhorn`, which is why the npm publish comes first.
A remote-only listing is still published after npm, because this package is
the launcher and the version stays aligned.

The workflow waits for npm to serve the new version (up to 10 minutes)
before the registry publish, since the registry rejects a version npm does
not serve yet.

If the workflow's registry, deploy, Cloud-version or hosted-smoke step
fails after npm succeeded, run `make publish MIN_CLOUD_VERSION=...` again
for the same version. The workflow sees the version already on npm, skips
the npm publish, and continues from the registry onward. A red smoke does
not recut the version. The same smoke can also be run anytime with the
`hosted-smoke.yml` workflow_dispatch.

As a last resort, an owner of the `blowhorn-ai` GitHub org publishes by hand
from the repo root:

```bash
mcp-publisher login github
mcp-publisher publish
```

## The private Blowhorn repo

The private Blowhorn repo mounts this repo as a git submodule at
`release/npm/blowhorn-mcp`, so its blowhorn-axi launcher requires
`release/npm/blowhorn-mcp/lib/launcher-common.js`. After changing `lib/`
here, bump that submodule there and run blowhorn-axi's tests. Keep
`lib/launcher-common.js`'s exported API stable: add, never change.

## Vendored schemas

`schemas/vendor/` holds upstream JSON Schemas byte for byte, with their
URLs and sha256 in `schemas/vendor/SOURCES.json`. `make schemas-refresh`
downloads them again and rewrites `SOURCES.json`; review the diff and run
`make check` before committing.

## GitHub Actions pins

Third-party actions are pinned to full commit SHAs with the version in a
comment: `actions/checkout` v7.0.1 and `actions/setup-node` v7.1.0.
Dependabot proposes updates weekly. It does not bump the npm version
the publish workflow installs (`npm install --global npm@X.Y.Z`) or the
`mcp-publisher` version and sha256, so a maintainer raises those pins by
hand.

## Contributors

This repo's root is the Claude Code plugin root, so Claude Code opened in
this repo offers a project `blowhorn` MCP server from `.mcp.json`. That
server is the hosted one at `https://mcp.blowhorn.ai/mcp`. Sign in with
OAuth when the client asks.
