// SPDX-License-Identifier: Apache-2.0
/*
 * The landing page module on its own: what counts as a browser navigation,
 * and that the inlined logo is the official asset. The page through the
 * Worker, with headers and routes, is in test/worker.test.js.
 */
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { LANDING_HEADERS, LOGO_SVG, isBrowserNavigation, landingPage } from "../src/landing.js";
import { deployment } from "../src/proxy.js";

const req = (headers) => new Request("https://mcp.blowhorn.ai/", { headers });
const squash = (svg) => svg.trim().replace(/>\s+</g, "><");

test("the inlined logo is assets/blowhorn-logo.svg", () => {
  const asset = readFileSync(new URL("../../assets/blowhorn-logo.svg", import.meta.url), "utf8");
  assert.strictEqual(LOGO_SVG, squash(asset));
});

test("what is a browser navigation", () => {
  const yes = [{ Accept: "text/html" }, { Accept: "TEXT/HTML;q=0.9" }, { "Sec-Fetch-Mode": "navigate" }, { Accept: "*/*", "Sec-Fetch-Mode": "Navigate" }];
  const no = [{}, { Accept: "*/*" }, { Accept: "application/json" }, { Accept: "text/event-stream" }, { Accept: "text/html, application/json" }, { Accept: "text/html;q=0.5, text/event-stream" }, { "Sec-Fetch-Mode": "cors" }, { "Sec-Fetch-Mode": "navigate", Accept: "application/json" }, { Accept: "text/html", Authorization: "Bearer" }, { Accept: "text/html", Authorization: "" }];
  for (const h of yes) assert.strictEqual(isBrowserNavigation(req(h)), true, JSON.stringify(h));
  for (const h of no) assert.strictEqual(isBrowserNavigation(req(h)), false, JSON.stringify(h));
});

test("the page escapes its origin and carries no script permission in its headers", () => {
  const page = landingPage({ name: "production", publicOrigin: 'https://x.test/"><b>' });
  assert.ok(!page.includes("<b>"));
  assert.ok(!/script-src/.test(LANDING_HEADERS["Content-Security-Policy"]));
  assert.ok(landingPage(deployment({ CLOUD_API_BASE: "https://staging-cloud.layer5.io", PUBLIC_ORIGIN: "https://mcp-staging.blowhorn.ai" })).includes("Staging."));
});
