// SPDX-License-Identifier: Apache-2.0
/*
 * The browser landing page: what a person sees when they open the public MCP
 * address (https://mcp.blowhorn.ai, or its /mcp alias) in a browser tab. It
 * is public, like the RFC 9728 metadata: no credential, no Cloud call, no
 * script and no external resource, and it is answered here only for a
 * navigation (see isBrowserNavigation). Every MCP client keeps the 401
 * challenge. Which paths and methods get it is the `landing` entry of the MCP
 * routes in ROUTES (src/proxy.js); this module holds no path list.
 */

/** The official logo (assets/blowhorn-logo.svg, held equal by test/landing.test.js), inlined so the page loads nothing. */
export const LOGO_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1024 1024\" role=\"img\" aria-label=\"Blowhorn app icon\"><title>Blowhorn app icon</title><rect width=\"1024\" height=\"1024\" rx=\"230\" fill=\"#3C494F\"/><g transform=\"translate(101.0 19.0) scale(7.386)\"><g transform=\"translate(56 50) rotate(-15) scale(0.8)\" fill=\"#EE5A44\"><path d=\"M-7.02 -2.66 L-26.50 -15.66 A3.0 3.0 0 0 0 -31.50 -12.34 L-26.98 10.66 Z M5.26 -0.33 L-15.89 -31.10 A3.3 3.3 0 0 0 -22.11 -28.90 L-19.26 8.33 Z M16.76 1.51 L-0.66 -37.65 A3.4 3.4 0 0 0 -7.34 -36.35 L-8.76 6.49 Z M26.37 2.18 L12.17 -30.47 A3.2 3.2 0 0 0 5.83 -29.53 L1.63 5.82 Z M31.00 6.00 L24.80 -16.00 A2.8 2.8 0 0 0 19.20 -16.00 L13.00 6.00 Z M-26 10 L28 10 L28 -4 Q28 -12 22 -12 L-18 -12 Q-26 -12 -26 -6 Z\"/></g><rect x=\"13\" y=\"59\" width=\"21\" height=\"20\" rx=\"6\" fill=\"#008F80\"/><path d=\"M32 57 C60 55 78 46 88 33 L88 105 C78 92 60 83 32 81 Z\" fill=\"#00B39F\" stroke=\"#00B39F\" stroke-width=\"6\" stroke-linejoin=\"round\"/><path d=\"M61 86.5 C56.5 97 57 110 64 113.5 C69 115.5 72.5 111 71.8 105.5 C75 111.5 80.5 112.5 82.2 107 C84 100.5 80.5 93.5 76 90 Z\" fill=\"#EE5A44\"/><ellipse cx=\"90\" cy=\"69\" rx=\"11\" ry=\"37.5\" fill=\"#EBC017\"/><ellipse cx=\"92.5\" cy=\"69\" rx=\"5.5\" ry=\"29.5\" fill=\"#1E2117\"/><circle cx=\"50\" cy=\"67\" r=\"7.2\" fill=\"#FFFFFF\"/><circle cx=\"52.6\" cy=\"68.2\" r=\"3.6\" fill=\"#1E2117\"/><path d=\"M39.5 55.2 L61.5 60.2 L60.6 65 L40 59.6 Z\" fill=\"#1E2117\" stroke=\"#1E2117\" stroke-width=\"1.2\" stroke-linejoin=\"round\"/></g></svg>";

export const DOCS_URL = "https://blowhorn.ai/docs/how-to/set-up/connect-mcp-client/";
export const SITE_URL = "https://blowhorn.ai";
export const REPO_URL = "https://github.com/blowhorn-ai/blowhorn-mcp";

/** The headers of a landing answer (GET and HEAD alike). No script is ever allowed. */
export const LANDING_HEADERS = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cache-Control": "public, max-age=60",
  Vary: "Accept",
  "X-Content-Type-Options": "nosniff",
});

/** The media types of an Accept header, lower-cased and without parameters. */
function mediaTypes(accept) {
  return String(accept ?? "")
    .split(",")
    .map((part) => part.split(";")[0].trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Whether `request` is a browser navigation that gets the landing page: no
 * Authorization header at all (a malformed one included), Accept names
 * text/html or Sec-Fetch-Mode is navigate, and Accept does not name
 * application/json or text/event-stream (an MCP or JSON client, which keeps
 * the 401 challenge even when it also lists text/html). curl with no Accept
 * or with a bare wildcard is not a navigation. Method and path are the
 * route's call (route.landing).
 */
export function isBrowserNavigation(request) {
  if (request.headers.has("Authorization")) return false;
  const types = mediaTypes(request.headers.get("Accept"));
  if (types.includes("application/json") || types.includes("text/event-stream")) return false;
  const navigate = String(request.headers.get("Sec-Fetch-Mode") ?? "").trim().toLowerCase() === "navigate";
  return types.includes("text/html") || navigate;
}

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The page for a deployment (`deployment(env)`): its own public origin, marked when it is staging. */
export function landingPage(d) {
  const staging = d.name === "staging";
  const url = escapeHtml(d.publicOrigin);
  const title = staging ? "Blowhorn MCP (staging)" : "Blowhorn MCP";
  const marker = staging
    ? `<p class="env-note" role="note"><strong>Staging.</strong> This is the staging server, for testing. Use https://mcp.blowhorn.ai for real work.</p>\n`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
:root{color-scheme:light dark;--ink:#3C494F;--bg:#fff;--card:#f4f6f6;--line:#d9dfe0;--accent:#00B39F;--link:#007a6c;--warn:#EBC017}
@media (prefers-color-scheme:dark){:root{--ink:#e8ecec;--bg:#1b2124;--card:#262e32;--line:#3a464b;--link:#33d1bf}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:40rem;margin:0 auto;padding:2.5rem 1.25rem}
.logo{width:72px;height:72px;display:block}
.logo svg{width:100%;height:100%;display:block}
h1{font-size:1.75rem;line-height:1.2;margin:1.25rem 0 .5rem}
p{margin:.75rem 0}
pre{margin:1rem 0 .5rem;padding:.9rem 1rem;background:var(--card);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:8px;overflow-x:auto}
code{font:.95rem/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;user-select:all;-webkit-user-select:all}
.note{font-size:.9rem;opacity:.85}
.env-note{padding:.6rem .9rem;border:1px solid var(--warn);border-left:4px solid var(--warn);border-radius:8px;background:var(--card)}
a{color:var(--link)}
ul{list-style:none;padding:0;margin:1.5rem 0 0;display:flex;flex-wrap:wrap;gap:.5rem 1.5rem}
</style>
</head>
<body>
<main>
<span class="logo">${LOGO_SVG}</span>
<h1>${title}</h1>
${marker}<p>This address is Blowhorn's hosted MCP server for AI assistants.</p>
<p>To connect an assistant, add this as its MCP server URL:</p>
<pre><code>${url}</code></pre>
<p class="note">${url}/mcp works too, as an alias. Your assistant signs you in with your Blowhorn account the first time it connects.</p>
<p><a href="${DOCS_URL}">Connect an MCP client: step by step</a></p>
<ul>
<li><a href="${SITE_URL}">blowhorn.ai</a></li>
<li><a href="${REPO_URL}">GitHub: blowhorn-ai/blowhorn-mcp</a></li>
</ul>
</main>
</body>
</html>
`;
}

/** The landing answer for GET, or for HEAD the same headers and an empty body. */
export function landingResponse(request, d) {
  return new Response(request.method === "HEAD" ? null : landingPage(d), { status: 200, headers: LANDING_HEADERS });
}
