// SPDX-License-Identifier: Apache-2.0
/*
 * Holds the RFC 9728 documents the Worker serves, one per MCP URL (the root
 * and the /mcp alias), and the WWW-Authenticate rewrite, to
 * hosted/schemas/protected-resource.schema.json.
 */
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Validator } from "@cfworker/json-schema";
import { AUTHORIZATION_SERVER, PRM_PATH, PRM_ROOT, metadataPath, protectedResourceMetadata, publicChallenge } from "../src/metadata.js";
import { MCP_PATHS, publicResource } from "../src/proxy.js";

const HOSTED = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const schema = JSON.parse(readFileSync(path.join(HOSTED, "schemas", "protected-resource.schema.json"), "utf8"));
const STAGING = { CLOUD_API_BASE: "https://staging-cloud.layer5.io", PUBLIC_ORIGIN: "https://mcp-staging.blowhorn.ai" };

/** Each MCP path with its production resource and metadata URL, spelled out. */
const PRODUCTION = [
  { mcpPath: "/", resource: "https://mcp.blowhorn.ai", prm: "https://mcp.blowhorn.ai/.well-known/oauth-protected-resource" },
  { mcpPath: "/mcp", resource: "https://mcp.blowhorn.ai/mcp", prm: "https://mcp.blowhorn.ai/.well-known/oauth-protected-resource/mcp" },
];
const STAGING_PATHS = [
  { mcpPath: "/", resource: "https://mcp-staging.blowhorn.ai", prm: "https://mcp-staging.blowhorn.ai/.well-known/oauth-protected-resource" },
  { mcpPath: "/mcp", resource: "https://mcp-staging.blowhorn.ai/mcp", prm: "https://mcp-staging.blowhorn.ai/.well-known/oauth-protected-resource/mcp" },
];

test("the MCP paths are the root and /mcp, and each maps to its RFC 9728 path-inserted document", () => {
  assert.deepStrictEqual([...MCP_PATHS], ["/", "/mcp"]);
  assert.strictEqual(metadataPath("/"), PRM_ROOT);
  assert.strictEqual(metadataPath("/mcp"), PRM_PATH);
  assert.strictEqual(PRM_ROOT, "/.well-known/oauth-protected-resource");
  assert.strictEqual(PRM_PATH, "/.well-known/oauth-protected-resource/mcp");
  assert.strictEqual(publicResource("https://mcp.blowhorn.ai", "/"), "https://mcp.blowhorn.ai", "the root resource has no path and no trailing slash");
  assert.strictEqual(publicResource("https://mcp.blowhorn.ai", "/mcp"), "https://mcp.blowhorn.ai/mcp");
  for (const bad of ["", "/mcp/", "/MCP", "/foo", "/mcp/extra", "/.well-known/oauth-protected-resource", undefined]) {
    assert.throws(() => metadataPath(bad), /is not an MCP path/, String(bad));
    assert.throws(() => publicResource("https://mcp.blowhorn.ai", bad), /is not an MCP path/, String(bad));
    assert.throws(() => protectedResourceMetadata(bad), /is not an MCP path/, String(bad));
    assert.throws(() => publicChallenge("", bad), /is not an MCP path/, String(bad));
  }
});

test("each production document matches the checked-in schema and names the resource of its own path", () => {
  const validator = new Validator(schema);
  for (const { mcpPath, resource } of PRODUCTION) {
    const doc = protectedResourceMetadata(mcpPath);
    const result = validator.validate(doc);
    assert.strictEqual(result.valid, true, `${mcpPath}: ${JSON.stringify(result.errors)}`);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(doc)), {
      resource,
      authorization_servers: [AUTHORIZATION_SERVER],
      bearer_methods_supported: ["header"],
      resource_name: "Blowhorn MCP",
    });
    assert.strictEqual(AUTHORIZATION_SERVER, "https://cloud.blowhorn.ai");
  }
  const [root, alias] = PRODUCTION.map((p) => protectedResourceMetadata(p.mcpPath));
  assert.deepStrictEqual({ ...root, resource: undefined }, { ...alias, resource: undefined }, "the two documents differ only in resource");
});

test("the schema refuses a root resource with a trailing slash or a path other than /mcp", () => {
  const validator = new Validator(schema);
  for (const resource of ["https://mcp.blowhorn.ai/", "https://mcp.blowhorn.ai/mcp/", "https://mcp.blowhorn.ai/foo", "https://mcp-staging.blowhorn.ai/"]) {
    assert.strictEqual(validator.validate({ ...protectedResourceMetadata("/"), resource }).valid, false, resource);
  }
});

test("publicChallenge names the metadata for the path the client used, production and staging", () => {
  for (const [env, paths] of [[{}, PRODUCTION], [STAGING, STAGING_PATHS]]) {
    for (const { mcpPath, prm } of paths) {
      const at = `${JSON.stringify(env)} ${mcpPath}`;
      assert.strictEqual(publicChallenge("", mcpPath, env), `Bearer resource_metadata="${prm}"`, at);
      assert.strictEqual(publicChallenge(null, mcpPath, env), `Bearer resource_metadata="${prm}"`, at);
      assert.strictEqual(publicChallenge('Basic realm="x"', mcpPath, env), `Bearer resource_metadata="${prm}"`, at);
      assert.strictEqual(
        publicChallenge('Bearer resource_metadata="https://cloud.layer5.io/.well-known/oauth-protected-resource/mcp"', mcpPath, env),
        `Bearer resource_metadata="${prm}"`,
        at,
      );
      assert.strictEqual(
        publicChallenge('Bearer error="invalid_token", resource_metadata="https://example.test/prm"', mcpPath, env),
        `Bearer error="invalid_token", resource_metadata="${prm}"`,
        at,
      );
      assert.strictEqual(publicChallenge('Bearer realm="mcp"', mcpPath, env), `Bearer realm="mcp", resource_metadata="${prm}"`, at);
    }
  }
});

test("staging documents name the staging resources and issuer", () => {
  for (const { mcpPath, resource } of STAGING_PATHS) {
    const doc = protectedResourceMetadata(mcpPath, STAGING);
    assert.strictEqual(new Validator(schema).validate(doc).valid, true, mcpPath);
    assert.strictEqual(doc.resource, resource);
    assert.deepStrictEqual(doc.authorization_servers, ["https://staging-cloud.layer5.io"]);
  }
});
