# Installing the Blowhorn MCP server in Cline

These steps are for an agent (or a person) setting up Blowhorn's MCP server
in Cline. Each step has a check; do not go on until it passes.

Connect Cline to the hosted server at `https://mcp.blowhorn.ai`. Sign in
with a Blowhorn account through OAuth when Cline asks. There is no key to
copy and no program to start.

## 1. Add the server to cline_mcp_settings.json

Add this entry to the `mcpServers` object in Cline's
`cline_mcp_settings.json` (open it from Cline's MCP Servers view, Configure),
keeping any servers already there:

```json
{
  "mcpServers": {
    "blowhorn": {
      "url": "https://mcp.blowhorn.ai",
      "disabled": false
    }
  }
}
```

The URL is `https://mcp.blowhorn.ai`. `https://mcp.blowhorn.ai/mcp` still works. Do not add an `env` entry
for a password or token: Blowhorn needs none, and tool results never carry
secrets.

## 2. Restart and sign in

Restart Cline (or reload the editor window). When Cline asks you to sign in
to Blowhorn, do that. The `blowhorn` server should show as connected in
Cline's MCP Servers view, with its tools listed. At Cloud 1.0.405 and later
the hosted server lists 14 tools. Ten read: `getConnections`, `getEvents`,
`getContentItem`, `listContentItems`, `listSchedules`, `getScheduleById`,
`getPlatformSessions`, `getMediaAssetQuota`, `listMediaAssets` and
`getMediaAsset`. Four write, and need the `content:write` scope:
`insertContentItem` and `updateContentItem` save content, which goes out on
the person's own schedule from the Blowhorn desktop app (or waits for a
person's approval, where the organization's plan includes approval), and
`createMediaAsset` and `completeMediaAsset` upload an image or video. None of
them publish directly, approve or run a schedule. `updateContentItem`
requires `expectedFingerprint`.

`getConnections` answers a page with `connections`, `totalCount` and an
optional `statusSummary`. When `kind`, `status` or `type` is set,
`statusSummary` is counted over the same filtered set as `connections` and
`totalCount` (its values add up to `totalCount`), and a filter that matches
nothing returns `totalCount` 0 with a `statusSummary` of zeros or none.
Until Cloud ships that for every filter, a filtered `statusSummary` can still
count every kind (blowhorn-mcp#70): trust `totalCount` and `connections`.

## 3. Verify with a read-only prompt

Ask:

> Show my Blowhorn connections.

This only reads.

## 4. Optional: upload an image or video

Uploads need a Google Drive connection, which the person makes once in a
browser through `GET /api/integrations/gdrive/authorize` on the same Cloud
host they are signed in on. Do not try to sign in to Google or grant Drive
access for them. Then:

1. Call `getMediaAssetQuota`. `driveConnections` is the caller's own live Drive
   connections (an empty array when there is none); if it is empty, stop and
   ask the person to connect Drive. Read the limits there: images up to 20
   MiB and videos up to 2 GiB by default, and a pending-upload cap per OAuth
   client and per user (`429` `meshery_cloud-3882`, wait 60 seconds).
2. Call `createMediaAsset` (`contentType`, `bytes`, `sha256`,
   `locationStripped`, `backend` `gdrive`). `connectionId` is optional when
   there is one Drive connection; with several, pass one `id` from
   `driveConnections`.
3. `PUT` the bytes to `upload.url` in one request with the `Content-Type` from
   `upload.headers` and no `Authorization` header. Cloud is not in that path.
   The URL is a one-file grant: never store it or log it.
4. Call `completeMediaAsset`. Repeat it after a `409` `meshery_cloud-3881` (the
   file is not in Drive yet); completing a `ready` asset again is `200`.
5. Put the asset id in `mediaAssetIds` (at most 20 `ready` assets) of
   `insertContentItem` or `updateContentItem`.

The content item goes out on the person's schedule from the Blowhorn desktop
app, after a person's approval where the organization's plan includes it;
there is no hosted tool to approve or post. The limits and every error code, `meshery_cloud-3870` to
`meshery_cloud-3882`, are in
[the README](README.md#upload-images-and-video).

## If it does not connect

- Check the URL in `cline_mcp_settings.json` is `https://mcp.blowhorn.ai`.
- Finish the sign-in Cline opened. A password does not go in the config.
- Look at the `blowhorn` server's error in Cline's MCP Servers view.
- Setup guide: <https://blowhorn.ai/docs/how-to/set-up/connect-mcp-client/>
- Reference: <https://blowhorn.ai/docs/reference/mcp-server/>
