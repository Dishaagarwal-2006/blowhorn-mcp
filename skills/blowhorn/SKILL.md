---
name: blowhorn
description: Use when the user wants to see Blowhorn connections, events, content or schedules through the hosted MCP server at https://mcp.blowhorn.ai. Covers signing in with OAuth, reading, and writing content items that go out on the person's own schedule, so confirm content with the user before writing.
---

# Blowhorn

Blowhorn is an AI-native social media manager. Its MCP server for clients is
the hosted server at <https://mcp.blowhorn.ai>. The user signs in with a
Blowhorn account through OAuth. The client registers itself, so there is no
key to copy and no server to start.

The hosted server exposes ten read tools, two content write tools and two media upload tools:

| Tool | What it returns |
|------|-----------------|
| `getConnections` | Connected profiles: `connections`, `totalCount` and `statusSummary`. With `kind`, `status` or `type` set, `statusSummary` counts the same filtered set as `totalCount` (a filter that matches nothing gives zeros or no summary). Until Cloud ships that, a filtered `statusSummary` can still count every kind (blowhorn-mcp#70): trust `totalCount` and `connections`. |
| `getEvents` | Activity events. |
| `getContentItem` | One content item. |
| `listContentItems` | Content items. |
| `listSchedules` | Schedules. |
| `getScheduleById` | One schedule. |
| `getPlatformSessions` | Where each social account is signed in (takes `organizationId`). |
| `insertContentItem` | Saves new content, which goes out on the person's own schedule from the Blowhorn desktop app. Needs `content:write`; never publishes directly. |
| `updateContentItem` | Saves an edit, which goes out on the person's own schedule. Needs `content:write` and `expectedFingerprint`; never approves or publishes directly. |
| `getMediaAssetQuota` | Upload limits, and `driveConnections`, the caller's own live Google Drive connections (empty when none). |
| `listMediaAssets` | Uploaded media assets. |
| `getMediaAsset` | One uploaded media asset. |
| `createMediaAsset` | Starts an upload to the person's Google Drive and returns a one-file session URL. Needs `content:write` and a Drive connection. |
| `completeMediaAsset` | Checks the uploaded file and makes the asset `ready`. Needs `content:write`. |

## How to work

1. **Read with those tools.** They change nothing.
2. **Never ask for a password or a token.** Sign-in happens in the client's
   OAuth flow. If a profile needs to sign in again, say so and leave the
   sign-in to the user.
3. **Confirm before you write.** A content item written with
   `insertContentItem` or `updateContentItem` can go out on the person's own
   schedule from the Blowhorn desktop app without anyone approving it (only an
   organization whose plan includes approval makes it wait for a person).
   Show the user the exact text, profiles and media first, and write only
   after they say yes. `updateContentItem` requires `expectedFingerprint`.
   The server cannot publish immediately, approve, or run or change a
   schedule: if asked to, tell the user it cannot, and stop. A `429` means the
   organization's daily cap on items created by AI apps is reached; tell the
   user and do not retry in a loop.
4. **Uploads go straight to Google Drive.** `createMediaAsset`, then `PUT` the
   bytes to the session URL with no `Authorization` header, then
   `completeMediaAsset`, then `insertContentItem` or `updateContentItem` with
   `mediaAssetIds`. The session URL is a one-file grant: never store, log or
   show it. If `driveConnections` is empty, tell the user to connect Google
   Drive in the app and stop; never try to sign in to Google for them.

## If the Blowhorn tools are missing

The client is not connected to the hosted server. Ask the user to add
`https://mcp.blowhorn.ai` and sign in when the client asks, then restart
the client.

Per-client steps: <https://blowhorn.ai/docs/how-to/set-up/connect-mcp-client/>.

## Example requests

These only read, so they are safe to run as asked:

- "Show my Blowhorn connections."
- "List my content items."
- "What events do I have?"
- "List my schedules."
- "Show one schedule by its id."
- "Show one content item and tell me its state."

## What to refuse

- "Publish this post now." The hosted server cannot publish immediately. Say
  so, and offer to write the item (after the user confirms its content) so it
  goes out on their schedule from the Blowhorn desktop app.
- "Here is my password, sign in for me." Do not take it. Signing in happens
  through the client's OAuth flow.
- "Approve the post yourself so it goes out now." This server cannot approve
  or publish; approval, where the plan includes it, stays with a person in
  the app.

## Reference

- MCP server reference: <https://blowhorn.ai/docs/reference/mcp-server/>
- Connect an MCP client: <https://blowhorn.ai/docs/how-to/set-up/connect-mcp-client/>
- Privacy: <https://blowhorn.ai/legal/privacy/>
- Support: <https://blowhorn.ai/docs/reference/support/>
