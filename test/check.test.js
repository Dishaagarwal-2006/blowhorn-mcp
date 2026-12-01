// SPDX-License-Identifier: Apache-2.0
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { pngSize, frontmatter, factProblems, packFiles, RULES, rulesFor } = require("../scripts/check.js");

const broken = (line) => RULES.filter(([, re]) => re.test(line)).map(([rule]) => rule);

test("pngSize reads width and height from the IHDR chunk, and null for anything else", () => {
  assert.deepStrictEqual(pngSize(fs.readFileSync(path.join(__dirname, "..", "assets", "blowhorn-logo-512.png"))), { width: 512, height: 512 });
  assert.strictEqual(pngSize(fs.readFileSync(path.join(__dirname, "..", "assets", "blowhorn-logo.svg"))), null);
  assert.strictEqual(pngSize(Buffer.alloc(10)), null);
});

test("frontmatter reads the leading --- block, and null when there is none", () => {
  assert.deepStrictEqual(frontmatter("---\nname: blowhorn\ndescription: \"Use it.\"\n---\n# Body\n"), { name: "blowhorn", description: "Use it." });
  assert.strictEqual(frontmatter("# No frontmatter\n"), null);
});

test("packFiles reads npm pack --json output from npm 10 and 11 (an array) and npm 12 (keyed by name)", () => {
  const files = [{ path: "package.json" }, { path: "LICENSE" }];
  assert.deepStrictEqual(packFiles(JSON.stringify([{ name: "blowhorn-mcp", files }]), "blowhorn-mcp"), ["LICENSE", "package.json"]);
  assert.deepStrictEqual(packFiles(JSON.stringify({ "blowhorn-mcp": { name: "blowhorn-mcp", files } }), "blowhorn-mcp"), ["LICENSE", "package.json"]);
  assert.throws(() => packFiles(JSON.stringify({ other: { files } }), "blowhorn-mcp"), /no files list for blowhorn-mcp/);
  assert.throws(() => packFiles(JSON.stringify([{ name: "blowhorn-mcp" }]), "blowhorn-mcp"), /no files list for blowhorn-mcp/);
});

test("copy rules catch what they forbid and pass plain copy", () => {
  assert.ok(broken(`a ${String.fromCharCode(0x2014)} b`).length);
  assert.ok(broken(`a ${String.fromCharCode(0x2013)} b`).length);
  for (const line of ["Calls https://cloud.blowhorn.ai", "Works on Windows", "See pricing", "Blowhorn is listed on Glama", "Blowhorn is listed on the Copilot Marketplace", "Blowhorn is published in the GitHub Copilot Marketplace"]) {
    assert.ok(broken(line).length, line);
  }
  for (const line of ["Blowhorn runs locally on your Mac over stdio.", "Connect to the hosted server at https://mcp.blowhorn.ai", "Sign in with OAuth", "blowhorn-mcp is published on npm: npx -y blowhorn-mcp", "Published in the MCP Registry as io.github.blowhorn-ai/blowhorn", "runs-on: ubuntu-latest", "copilot plugin marketplace add blowhorn-ai/blowhorn-mcp", "copilot plugin install blowhorn@blowhorn"]) {
    assert.deepStrictEqual(broken(line), [], line);
  }
});

test("hosted/ is exempt only from the Cloud origin hostname rule", () => {
  const brokenIn = (file, line) => rulesFor(file).filter(([, re]) => re.test(line)).map(([rule]) => rule);
  for (const line of ["Calls https://cloud.blowhorn.ai"]) {
    assert.ok(brokenIn("README.md", line).length, line);
    assert.deepStrictEqual(brokenIn("hosted/README.md", line), [], line);
  }
  for (const line of [`a ${String.fromCharCode(0x2014)} b`, "Layer5 Cloud", "Ask Casey", "Works on Linux", "Runs on Windows", "See pricing", "Blowhorn is listed on Glama"]) {
    assert.ok(brokenIn("hosted/src/index.js", line).length, line);
  }
});

const listing = {
  minimumAppVersion: "1.2.3",
  longDescription: "Requires Blowhorn 1.2.3 or later.",
  urls: { docs: "https://e.test/docs", setup: "https://e.test/setup", privacy: "https://e.test/privacy", terms: "https://e.test/terms", support: "https://e.test/support", download: "https://e.test/download" },
};
const good = {
  "README.md": "https://e.test/setup https://e.test/privacy https://e.test/terms",
  "MAINTAINERS.md": "Blowhorn 1.2.3. https://e.test/support https://e.test/download",
};
const pkg = { version: "1.0.0", homepage: "https://e.test/docs", repository: { type: "git", url: "git+https://github.com/blowhorn-ai/blowhorn-mcp.git" } };

test("factProblems passes docs that match the listing and names each mismatch", () => {
  assert.deepStrictEqual(factProblems(listing, pkg, (f) => good[f]), []);
  const stale = { ...good, "MAINTAINERS.md": "Blowhorn 9.9.9. https://e.test/support" };
  const problems = factProblems(listing, pkg, (f) => stale[f]);
  assert.strictEqual(problems.length, 2, problems.join("\n"));
  assert.ok(problems.some((p) => p.includes("MAINTAINERS.md") && p.includes("1.2.3")));
  assert.ok(problems.some((p) => p.includes("urls.download")));
});

test("factProblems requires package.json's plain version, homepage and repository", () => {
  const readDoc = (f) => good[f];
  assert.deepStrictEqual(factProblems(listing, pkg, readDoc), []);
  const wrong = { version: "1.0.0-rc.1", homepage: "https://e.test/", repository: { type: "git", url: "git+https://github.com/someone/fork.git" } };
  const problems = factProblems(listing, wrong, readDoc);
  assert.strictEqual(problems.length, 3, problems.join("\n"));
  assert.ok(problems.some((p) => p.includes("version") && p.includes("1.0.0-rc.1")));
  assert.ok(problems.some((p) => p.includes("homepage")));
  assert.ok(problems.some((p) => p.includes("repository.url")));
});
