# Blowhorn MCP Server

[![M8ven Score](https://m8ven.ai/badge/mcp/blowhorn-ai-blowhorn-mcp-yv9x23)](https://m8ven.ai/mcp/blowhorn-ai-blowhorn-mcp-yv9x23?s=readme)

[Blowhorn](https://blowhorn.ai/) is an AI-native social media manager. Connect
your MCP client to the hosted server at <https://mcp.blowhorn.ai>. `https://mcp.blowhorn.ai/mcp` still works for setups saved before December 2026. It is
streamable HTTP. You sign in with your Blowhorn account through OAuth, and
the client registers itself, so there is no key to copy and nothing to run
on your own computer.

The hosted server lists 14 tools at Cloud 1.0.405 and later. Ten read:
`getConnections`, `getEvents`, `getContentItem`, `listContentItems`,
`listSchedules`, `getScheduleById`, `getPlatformSessions`,
`getMediaAssetQuota`, `listMediaAssets` and `getMediaAsset`. An agent can
review your connected profiles, your activity, your content, your schedules,
where each social account is signed in and your uploaded media. Four write,
and need the `content:write` scope: `insertContentItem` and
`updateContentItem` save content, which then goes out on your own schedule
from the Blowhorn desktop app, and `createMediaAsset` and `completeMediaAsset`
upload an image or video (see [Upload images and video](#upload-images-and-video)).
None of them publish directly, approve or run a schedule. If your
organization's plan includes approval before publishing, a written item waits
for a person to approve it. Tool results never carry secrets.

Reference: <https://blowhorn.ai/docs/reference/mcp-server/>.
Setup notes: <https://blowhorn.ai/docs/how-to/set-up/connect-mcp-client/>.

## Connect

### Claude Code

```bash
claude mcp add --transport http blowhorn https://mcp.blowhorn.ai
```

Or install it as a Claude Code plugin from this repo, which also adds the
[Blowhorn skill](skills/blowhorn/SKILL.md). The plugin connects to the same
hosted server:

```text
/plugin marketplace add blowhorn-ai/blowhorn-mcp
/plugin install blowhorn@blowhorn
```

### Claude Desktop

In `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "blowhorn": {
      "type": "http",
      "url": "https://mcp.blowhorn.ai"
    }
  }
}
```

### Cursor and Grok Bot

Without the plugin, add the server to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "blowhorn": {
      "url": "https://mcp.blowhorn.ai"
    }
  }
}
```

This repo is also a Cursor and Grok Bot plugin (`.cursor-plugin/plugin.json`
and `.cursor-plugin/mcp.json`). The plugin bundles the hosted MCP server and
the [Blowhorn skill](skills/blowhorn/SKILL.md).

- **Reads and guarded writes.** Ten read tools (`getConnections`,
  `getEvents`, `getContentItem`, `listContentItems`, `listSchedules`,
  `getScheduleById`, `getPlatformSessions`, `getMediaAssetQuota`,
  `listMediaAssets` and `getMediaAsset`) review profiles, activity, content,
  schedules, platform sessions and uploaded media. Two write tools
  (`insertContentItem` and `updateContentItem`) need the `content:write`
  scope and save content, which goes out on the person's own schedule from
  the Blowhorn desktop app (or waits for a person's approval, where the
  organization's plan includes approval). Two more (`createMediaAsset` and
  `completeMediaAsset`) need the same scope and upload an image or video
  through the person's Google Drive ([how](#upload-images-and-video)). The
  server cannot publish directly, approve or run a schedule. Writes are
  limited by a daily cap per organization on items created by AI apps
  (`429`), take idempotency keys, and `updateContentItem` requires
  `expectedFingerprint` in its input.
- **`getConnections` counts.** A page carries `connections`, `totalCount` and
  an optional `statusSummary` (connections counted by status). When you set
  `kind`, `status` or `type`, `statusSummary` is counted over the same
  filtered set as `connections` and `totalCount`, so its values add up to
  `totalCount`. A filter that matches nothing returns `totalCount` 0 and a
  `statusSummary` of zeros, or none at all, never the counts of other kinds.
  Until Cloud ships that for every filter, a filtered `statusSummary` can
  still count every kind (blowhorn-mcp#70): read `totalCount` and
  `connections` for the filtered answer.
- **Sign-in.** Sign in with your Blowhorn account through OAuth when the
  client asks. The plugin's MCP file is only the hosted URL: no API keys, no
  headers and no variables.
- **Usage.** Ask the agent things like "Show my Blowhorn connections." or
  "List my schedules."
- **Links.** [Docs](https://blowhorn.ai/docs/reference/mcp-server/),
  [setup](https://blowhorn.ai/docs/how-to/set-up/connect-mcp-client/),
  [privacy](https://blowhorn.ai/legal/privacy/),
  [terms](https://blowhorn.ai/legal/terms/) and
  [support](https://blowhorn.ai/docs/reference/support/).

To try the plugin locally, copy it (a real directory copy, not a symlink to
somewhere outside that folder) into Cursor's local plugins folder, then
reload the window:

```bash
mkdir -p ~/.cursor/plugins/local/blowhorn
cp -R .cursor-plugin skills assets ~/.cursor/plugins/local/blowhorn/
```

Installing from the Cursor Marketplace is planned, and Blowhorn is not listed
there yet.

### GitHub Copilot CLI

Install the plugin from this repo's marketplace. The install bundles the
hosted MCP server and the [Blowhorn skill](skills/blowhorn/SKILL.md):

```bash
copilot plugin marketplace add blowhorn-ai/blowhorn-mcp
copilot plugin install blowhorn@blowhorn
```

The catalog is `.github/plugin/marketplace.json` in this repository.
Enterprise managed settings can block the plugin. The Agent Plugins MCP
config is the repo-root `mcp.json`, with `type` `streamable-http` and the
hosted URL.

To try this repo before publishing it, run `copilot plugin install ./` from
the repo root. Copilot CLI caches plugin components, so run that install
again after you edit them. The install to share is the marketplace one above.

### VS Code

In your workspace's `.vscode/mcp.json`:

```json
{
  "servers": {
    "blowhorn": {
      "type": "http",
      "url": "https://mcp.blowhorn.ai"
    }
  }
}
```

### Gemini CLI

```bash
gemini extensions install https://github.com/blowhorn-ai/blowhorn-mcp
```

The extension's MCP entry is the hosted URL. Sign in when Gemini asks.

### Cline

Follow [llms-install.md](llms-install.md). Add the hosted URL, then sign in
when Cline asks.

### Arcade

Register the hosted server as a [Remote MCP](https://docs.arcade.dev/en/operate/governance/remote-mcp-servers) server. Arcade cannot proxy the stdio npm launcher, so use the hosted URL only.

1. Open [Arcade servers](https://app.arcade.dev/servers), choose Add Server, then Remote MCP.
2. Set the ID to `blowhorn` and the URI to `https://mcp.blowhorn.ai` (Streamable HTTP).
3. Under Advanced settings, choose OAuth2 authorization. Leave Client ID, Client Secret, Authorization URL and Token URL empty so Arcade uses dynamic client registration with PKCE, the same pattern as [Arcade's Atlassian remote MCP guide](https://docs.arcade.dev/en/operate/governance/remote-mcp-servers/atlassian).
4. Save, complete the Blowhorn OAuth sign-in, then pick the tools in an MCP Gateway.

The hosted reads are `getConnections`, `getEvents`, `getContentItem`, `listContentItems`, `listSchedules`, `getScheduleById`, `getPlatformSessions`, `getMediaAssetQuota`, `listMediaAssets` and `getMediaAsset`. `insertContentItem` and `updateContentItem` need the `content:write` scope and save content that goes out on the person's own schedule from the Blowhorn desktop app. `createMediaAsset` and `completeMediaAsset` need the same scope and upload a file through the person's Google Drive. This server offers tools only: no prompts, resources or sampling. This is a connection you add in your Arcade project. It is not a public Arcade catalog listing.

## Upload images and video

An agent can attach an image or video to a content item. The bytes go from
the agent straight to the person's own Google Drive; Cloud never carries
them. The five media tools are `getMediaAssetQuota`, `listMediaAssets` and
`getMediaAsset` (reads) and `createMediaAsset` and `completeMediaAsset`
(writes, `content:write`). Only the `gdrive` backend is served.

**Before the first upload.** The person connects Google Drive once, in a
browser, through `GET /api/integrations/gdrive/authorize` on the same Cloud
host they are signed in on (production and staging are different hosts, and a
connection on one is not on the other). The agent cannot do this step and
never signs in to Google.

**The flow.**

1. `getMediaAssetQuota` lists the limits below and `driveConnections`, the
   caller's own live Drive connections (an empty array, never null, when there
   is none). `connectionId` is optional on create: omitted, the caller's
   single live Drive connection is used. None named and none exist is `404`
   `meshery_cloud-3880`; several and none named is `400` `meshery_cloud-3871`,
   so pass one `id` from `driveConnections`.
2. `createMediaAsset` with `contentType`, `bytes`, `sha256`,
   `locationStripped` (`false` unless the agent removed location metadata
   before hashing) and `backend` `gdrive`. It answers a `pending` asset and an
   `upload` object: a Google resumable session `url`, `headers` and
   `expiresAt`.
3. `PUT` the bytes to that session URL in one request, with the `Content-Type`
   from `upload.headers` and **no `Authorization` header**. Cloud is not in
   this path. The session URL is a one-file grant: never store it, log it or
   put it in a content item.
4. `completeMediaAsset` checks the stored file against the declared size, type
   and SHA-256 and makes the asset `ready`. Completing a `ready` asset again
   is `200` and changes nothing, so a retry is safe. A `409`
   `meshery_cloud-3881` means the file is not in Drive yet: the asset stays
   `pending`, retry after the upload finishes.
5. `insertContentItem` or `updateContentItem` with `mediaAssetIds`: at most 20
   distinct `ready` assets of the organization, or the write is `400`
   `meshery_cloud-3879`.
6. **The item goes out on the person's schedule.** The Blowhorn desktop app
   posts it; there is no hosted approve or post tool. Where the
   organization's plan includes approval, a person approves it in the app
   first.

`updateMediaAsset`, delete, download and the signed content relay are not
hosted tools: changing retention can shorten it, which acts as a delete, and
a download URL is a bearer grant that an AI app must not hold. A `rejected`
or `expired` asset, or one past its `retainUntil`, answers `409`
`meshery_cloud-3874` to a complete.

**Limits** (defaults; `getMediaAssetQuota` is the source of truth for the
caller):

| Limit | Default |
|-------|---------|
| Content types | `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/heic`, `video/mp4`, `video/quicktime`, `video/webm` |
| Largest image | 20 MiB |
| Largest video | 2 GiB (the schema also caps one `PUT` at 5 GiB) |
| Upload window | 86400 seconds from create |
| Retention | 30 days by default, 90 days at most |
| Storage per organization | 50 GiB (`bytesLimit`; 0 means no limit). `bytesUsed` is `null` when it could not be measured, never a made-up 0 |
| Pending uploads | 10 per OAuth client and 25 per user (0 means no cap) |
| Request rate (`media_assets`) | 10 requests per second, burst 200 |

Past a pending cap, create answers `429` `meshery_cloud-3882` with
`Retry-After: 60`. Complete or wait out the pending assets, then retry.

**Errors** (`meshery_cloud-3870` to `meshery_cloud-3882`):

| Code | HTTP | Meaning |
|------|------|---------|
| `meshery_cloud-3870` | 400 | The id in the path is not a UUID |
| `meshery_cloud-3871` | 400 | Invalid payload, including several Drive connections with none named |
| `meshery_cloud-3872` | 404 | Not found, or the caller is not a member of the organization |
| `meshery_cloud-3873` | 409 | The upload would exceed `bytesLimit` |
| `meshery_cloud-3874` | 409 | The asset's status does not accept the call |
| `meshery_cloud-3875` | 409 | Complete rejected the file for its size, type or checksum (the file is trashed) |
| `meshery_cloud-3876` | 502 | Google Drive refused or failed |
| `meshery_cloud-3877` | 403 | The content URL signature is bad or has lapsed |
| `meshery_cloud-3878` | 500 | A database, key or `SERVER_BASE_URL` failure |
| `meshery_cloud-3879` | 400 | A `mediaAssetIds` entry is not a live `ready` asset of the organization |
| `meshery_cloud-3880` | 404 | `connectionId` is not the caller's live Drive connection, or none was named and the caller has none |
| `meshery_cloud-3881` | 409 | Complete while the file is not in Drive yet: retry |
| `meshery_cloud-3882` | 429 | Too many pending uploads |

A token without `content:write` is refused with `403` `insufficient_scope`
before any of these.

## Example prompts

These only read:

1. "Show my Blowhorn connections."
2. "List my content items."
3. "What events do I have?"
4. "Show one content item and tell me its state."

## If the client does not connect

Sign in when the client opens the Blowhorn login. The URL has to be
`https://mcp.blowhorn.ai`. Then restart the client and look at its MCP
log.

More help: <https://blowhorn.ai/docs/reference/support/>

## Privacy Policy

You sign in to the hosted server with your Blowhorn account. Tool results
never carry secrets, and tool arguments are never logged.

- Privacy policy: <https://blowhorn.ai/legal/privacy/>
- Terms: <https://blowhorn.ai/legal/terms/>
- Support: <https://blowhorn.ai/docs/reference/support/>

## Repository layout

Files marked generated are written by `make generate` from
[`listing/listing.json`](listing/listing.json) and `package.json`. Never
hand-edit them: change the source and regenerate. `make check` fails when
they drift.

| Path | What it is | Generated |
|------|------------|-----------|
| `bin/blowhorn-mcp.js` | The npm launcher | no |
| `lib/launcher-common.js` | Launcher core, shared with the private repo's blowhorn-axi launcher | no |
| `listing/listing.json` | The one source of truth for listing facts | no (source) |
| `server.json` | MCP Registry entry | yes |
| `.claude-plugin/plugin.json`, `.mcp.json` | Claude Code plugin | yes |
| `.claude-plugin/marketplace.json` | Claude Code marketplace `blowhorn` | yes |
| `.cursor-plugin/plugin.json`, `.cursor-plugin/mcp.json` | Cursor plugin. The MCP config is the hosted URL | yes |
| `mcp.json` | Agent Plugins 1.0 MCP config (GitHub Copilot CLI). Streamable HTTP to the hosted server | yes |
| `plugin.json` | Agent Plugins 1.0 manifest (GitHub Copilot CLI) | yes |
| `.github/plugin/marketplace.json` | Copilot CLI marketplace `blowhorn` | yes |
| `gemini-extension.json` | Gemini CLI extension | yes |
| `glama.json` | Glama maintainers | yes |
| `skills/blowhorn/SKILL.md` | Agent skill, found by the Claude, Cursor, Copilot and Gemini packages | no |
| `llms-install.md` | Install steps for Cline | no |
| `assets/` | Official Blowhorn app icon, SVG and 512x512 PNG | no |
| `schemas/*.schema.json` | Our schemas for listing.json, Cursor, Gemini, the Copilot marketplace and plugin mcp.json files | no |
| `schemas/vendor/` | Upstream schemas, byte for byte, with `SOURCES.json` | no (`make schemas-refresh`) |
| `scripts/` | generate, validate, check and schemas-refresh | no |
| `tools/` | Dev tooling package (Ajv), apart from the published package | no |
| `hosted/` | The public MCP edge, a transport proxy to Cloud's `/mcp`, its own package; see [hosted/README.md](hosted/README.md) | no |

The hosted/ folder holds the public MCP edge, a transport proxy for the hosted server's `/mcp`; see [hosted/README.md](hosted/README.md).

## Development

```bash
make install   # dev tooling into tools/node_modules and hosted/node_modules
make generate  # rewrite the generated files
make check     # what CI runs: drift, schemas, copy rules, skill, docs facts, logo, tests, tarball, hosted/
```

`npm test` runs the same tests as `make test`; `npm run check` runs
`make check`. The dev tooling lives in `tools/` because the root package's
`"os": ["darwin"]` makes npm refuse to install anything at the root on any
other platform, and CI runs there too.

## Maintainers

Releases, npm publishing and the MCP Registry: see [MAINTAINERS.md](MAINTAINERS.md).

The `version` in `server.json`, and in every plugin and extension manifest,
is this package's version from `package.json`. The registry entry points
clients at the hosted server.

## License

Apache-2.0. See [LICENSE](LICENSE).
