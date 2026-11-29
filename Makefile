# SPDX-License-Identifier: Apache-2.0
# blowhorn-mcp: the npm launcher and every marketplace listing file.
# `make check` is what CI runs; run it before every PR.

REPO    := blowhorn-ai/blowhorn-mcp
VERSION := $(shell node -p "require('./package.json').version")
TAG     := v$(VERSION)

# Versions are plain X.Y.Z, never a prerelease, so nothing published can
# land on npm's `latest` tag by accident.
REQUIRE_PLAIN_VERSION = @printf '%s' "$(VERSION)" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$$' || { echo "$@: version $(VERSION) in package.json is not plain X.Y.Z"; exit 1; }

.PHONY: install generate check check-drift validate check-copy check-skill check-facts check-logo test check-pack schemas-refresh release publish \
	cut-release check-cloud-version hosted-install hosted-check hosted-smoke hosted-smoke-login hosted-schemas-refresh hosted-require-node hosted-deploy hosted-deploy-staging

## install: dev tooling (Ajv) into tools/node_modules. The root package has
## "os": ["darwin"], which makes npm refuse any install at the root on other
## platforms, so the tooling lives in its own private package in tools/.
## Ajv and ajv-formats need no lifecycle scripts, so none run.
## hosted/ is its own package too (the interim transport proxy), so install covers it.
install: hosted-install
	npm ci --prefix tools --ignore-scripts --no-audit --no-fund

tools/node_modules/ajv/package.json:
	$(MAKE) install

## generate: write every listing file from listing/listing.json and package.json.
generate: tools/node_modules/ajv/package.json
	node scripts/generate.js

## check: everything CI checks.
check: check-drift validate check-copy check-skill check-facts check-logo test check-pack hosted-check
	@echo "make check: all checks passed"

check-drift: tools/node_modules/ajv/package.json
	node scripts/check.js drift

validate: tools/node_modules/ajv/package.json
	node scripts/validate.js

check-copy:
	node scripts/check.js copy

check-skill:
	node scripts/check.js skill

check-facts:
	node scripts/check.js facts

check-logo:
	node scripts/check.js logo

test: tools/node_modules/ajv/package.json
	npm test --silent

check-pack:
	node scripts/check.js pack

## schemas-refresh: re-download schemas/vendor/* and rewrite SOURCES.json (network).
schemas-refresh:
	node scripts/schemas-refresh.js
	$(MAKE) validate

## hosted-install: the interim gateway's packages into hosted/node_modules,
## wrangler included, at the versions in hosted/package-lock.json.
## No lifecycle scripts run. The only ones in the tree are esbuild's and
## workerd's postinstall, which check that the locked platform binary package
## (@esbuild/<platform>, @cloudflare/workerd-<platform>) is there, fetch one
## unlocked from npm if it is not, and swap the JS shim for the binary as a
## speedup; npm ci already installs the locked one, and both packages find it
## at run time. The third, fsevents (macOS only, for file watching), ships
## fsevents.node prebuilt; its install script only rebuilds it.
## Engines stay a warning, never an error, even if your npm config says
## otherwise: wrangler and two of its dependencies want Node 22, but only
## the deploy targets run them, and the Worker tests run on Node 20 (CI has a Node 20 leg).
hosted-install:
	npm ci --prefix hosted --ignore-scripts --engine-strict=false --no-audit --no-fund

hosted/node_modules/@modelcontextprotocol/sdk/package.json:
	$(MAKE) hosted-install

## hosted-check: vendored schema and error registry drift, then the proxy's tests.
hosted-check: hosted/node_modules/@modelcontextprotocol/sdk/package.json
	node hosted/scripts/check-drift.js
	cd hosted && node --import ./test/support/register.js --test test/*.test.js

## hosted-smoke: the opt-in live smoke of the deployed origin (network). Not part
## of check or hosted-check. Each run registers one OAuth client named
## blowhorn-mcp-hosted-smoke <UTC time>. Signed-in checks need a token or the
## test account (BLOWHORN_MCP_TEST_EMAIL, BLOWHORN_MCP_TEST_PASSWORD) in the
## environment and are skipped without one; see hosted/README.md.
## Point it elsewhere with SMOKE_HOSTED_BASE=<url>.
hosted-smoke: hosted/node_modules/@modelcontextprotocol/sdk/package.json
	cd hosted && node scripts/smoke-hosted.js

## hosted-smoke-login: live smoke against production and staging with the
## test account's headless sign-in (test+mcp@blowhorn.ai). The password is
## used from BLOWHORN_MCP_TEST_PASSWORD if it is already set, otherwise
## read from the Secrets spreadsheet into the environment only. It is never
## written to disk or logged. CI runs this after deploy (repo secrets);
## locally it is optional. Production signed-in initialize and tools/list
## are a hard gate. On staging, sign-in uses
## BLOWHORN_MCP_TEST_PASSWORD_STAGING at https://staging-cloud.layer5.io.
## When that secret is unset, the signed-in step is a named skip (staging
## test account not provisioned) and does not fail the release; when it
## is set, staging signed-in is a hard gate. Every other staging check
## stays a hard gate. A red smoke in CI fails the release; do not recut.
hosted-smoke-login: hosted/node_modules/@modelcontextprotocol/sdk/package.json
	@node hosted/scripts/run-hosted-smoke-login.js

## hosted-schemas-refresh: re-download hosted/schemas/vendor/ at the pinned commit (network).
## blowhorn-ai/blowhorn is private: run it with GITHUB_TOKEN=$(gh auth token).
hosted-schemas-refresh: hosted/node_modules/@modelcontextprotocol/sdk/package.json
	node hosted/scripts/schemas-refresh.js

## hosted-require-node: refuse unless Node is at least the major in
## hosted/.nvmrc, which is what the locked wrangler needs. Every target that
## runs wrangler depends on it first. The logic is hosted/scripts/require-node.js.
hosted-require-node:
	@node hosted/scripts/require-node.js

## hosted-deploy: deploy the production interim transport proxy Worker with the
## locked wrangler in hosted/node_modules, never a download. It always
## reinstalls from hosted/package-lock.json first, so a node_modules left from
## before a lock bump never deploys another wrangler. Production only: wrangler
## deploy --env "" (the top level), so a CLOUDFLARE_ENV left in the environment
## can never turn this target into another Worker's deploy. The sanctioned path is .github/workflows/hosted-deploy.yml
## on merge to master (or workflow_dispatch); this target is the emergency
## manual path and needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the
## environment.
hosted-deploy: hosted-require-node
	$(MAKE) hosted-install
	$(MAKE) hosted-check
	cd hosted && ./node_modules/.bin/wrangler deploy --env ""

## hosted-deploy-staging: the same checks, then wrangler deploy --env staging
## (the blowhorn-mcp-hosted-staging Worker in front of staging Cloud). Same
## paths and credentials as hosted-deploy; it never touches production.
hosted-deploy-staging: hosted-require-node
	$(MAKE) hosted-install
	$(MAKE) hosted-check
	cd hosted && ./node_modules/.bin/wrangler deploy --env staging

## check-cloud-version: compare live Cloud /api/system/version to MIN_CLOUD_VERSION
## (production, required). Pass MIN_STAGING_CLOUD_VERSION to also check staging.
## The URLs live in hosted/scripts/check-cloud-version.js. Network. Not part of
## make check; the publish workflow runs this before npm and again in the
## verify job after deploy. No secret is required.
check-cloud-version:
	@test -n "$(MIN_CLOUD_VERSION)" || { echo "check-cloud-version: MIN_CLOUD_VERSION is required, e.g. 1.0.394"; exit 1; }
	node hosted/scripts/check-cloud-version.js --kind production --min "$(MIN_CLOUD_VERSION)"
ifneq ($(strip $(MIN_STAGING_CLOUD_VERSION)),)
	node hosted/scripts/check-cloud-version.js --kind staging --min "$(MIN_STAGING_CLOUD_VERSION)"
endif

## release: tag $(TAG) on master and create its GitHub release. The Gemini
## extensions gallery reads releases, and the tag must equal gemini-extension.json's version.
## Deploy and publish are not this target: run make cut-release, or make publish
## after this, so one publish.yml run does npm, the registry, the gateway
## deploy, the Cloud version floor, and signed-in hosted smoke.
release: check
	$(REQUIRE_PLAIN_VERSION)
	@test -z "$$(git status --porcelain)" || { echo "release: the working tree is not clean"; exit 1; }
	@test "$$(git rev-parse --abbrev-ref HEAD)" = master || { echo "release: check out master first"; exit 1; }
	@git fetch --quiet origin master --tags
	@test "$$(git rev-parse HEAD)" = "$$(git rev-parse origin/master)" || { echo "release: local master is not origin/master; pull or push first"; exit 1; }
	@! git rev-parse -q --verify "refs/tags/$(TAG)" >/dev/null || { echo "release: tag $(TAG) already exists; bump the version in package.json and run make generate"; exit 1; }
	gh release create "$(TAG)" --repo $(REPO) --target "$$(git rev-parse HEAD)" --title "$(TAG)" --generate-notes

# MIN_CLOUD_VERSION is required for publish and cut-release, including
# under make -n, so a release cannot start without the Cloud floor.
ifneq ($(filter publish cut-release,$(MAKECMDGOALS)),)
  ifeq ($(strip $(MIN_CLOUD_VERSION)),)
    $(error MIN_CLOUD_VERSION is not set. Pass the minimum production Cloud version, e.g. make publish MIN_CLOUD_VERSION=1.0.394 (production-v1.0.394 is also fine); there is no default)
  endif
endif

## publish: start publish.yml for $(VERSION) (needs the $(TAG) release).
## That workflow publishes npm and the MCP Registry, deploys the hosted
## gateway to production and staging, checks Cloud's version against
## MIN_CLOUD_VERSION, and runs make hosted-smoke-login (test-account
## headless sign-in; repo secrets BLOWHORN_MCP_TEST_PASSWORD and
## BLOWHORN_MCP_TEST_EMAIL). A red smoke fails the release.
## MIN_CLOUD_VERSION is required. MIN_STAGING_CLOUD_VERSION is optional.
publish:
	$(REQUIRE_PLAIN_VERSION)
	gh workflow run publish.yml --repo $(REPO) --ref master -f version=$(VERSION) -f min_cloud_version=$(MIN_CLOUD_VERSION) $(if $(strip $(MIN_STAGING_CLOUD_VERSION)),-f min_staging_cloud_version=$(MIN_STAGING_CLOUD_VERSION),)
	@echo "publish: started; follow it with: gh run watch --repo $(REPO)"

## cut-release: tag and create the GitHub release, start publish.yml, and
## wait for it (npm, registry, both deploys, Cloud floor, and hosted smoke).
## Local make hosted-smoke-login is optional after that. A red CI smoke
## means the release is failed and must be fixed; do not recut the published
## version. MIN_CLOUD_VERSION is required.
cut-release: release
	@started=$$(date -u +%Y-%m-%dT%H:%M:%SZ); \
	$(MAKE) publish VERSION=$(VERSION) MIN_CLOUD_VERSION=$(MIN_CLOUD_VERSION) MIN_STAGING_CLOUD_VERSION=$(MIN_STAGING_CLOUD_VERSION) && \
	node hosted/scripts/wait-for-publish-workflow.js --repo $(REPO) --version $(VERSION) --since $$started
