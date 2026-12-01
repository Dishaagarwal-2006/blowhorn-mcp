// SPDX-License-Identifier: Apache-2.0
/*
 * RFC 9728 protected resource metadata for the public Worker origin, and the
 * WWW-Authenticate rewrite that points clients at it.
 *
 * Audience / resource note (design vs public edge):
 * internal/design/hosted-mcp-server.md makes Cloud's canonical resource and
 * token audience https://cloud.blowhorn.ai/mcp when clients talk to Cloud
 * directly. This Worker is the public edge, and it answers MCP at two URLs:
 * the origin root https://mcp.blowhorn.ai (the public MCP URL) and
 * https://mcp.blowhorn.ai/mcp (an alias). The official MCP OAuth client
 * requires the metadata `resource` to match the URL it connected to, so each
 * URL has its own RFC 9728 document: /.well-known/oauth-protected-resource
 * names the root resource (the bare origin, no path, no trailing slash), and
 * /.well-known/oauth-protected-resource/mcp names <origin>/mcp. A 401
 * challenge names the document for the path the client used. The Worker still
 * forwards every Bearer token to Cloud's /mcp unchanged; Cloud accepts both
 * resources as audiences (the Cloud contract in hosted/README.md).
 * authorization_servers always names Cloud's Blowhorn issuer.
 *
 * The documents are pinned by hosted/schemas/protected-resource.schema.json
 * and held by test/metadata.test.js and test/deployments.test.js.
 */
import { DEFAULT_BASE, MCP_PATHS, PUBLIC_ORIGIN, deployment } from "./proxy.js";

export { PUBLIC_ORIGIN };
/** Cloud's authorization server issuer on the Blowhorn host. */
export const AUTHORIZATION_SERVER = DEFAULT_BASE;
/** The RFC 9728 well-known prefix; the root resource's document lives here with no suffix. */
export const PRM_ROOT = "/.well-known/oauth-protected-resource";
/** The path-inserted RFC 9728 document for the /mcp resource. */
export const PRM_PATH = `${PRM_ROOT}/mcp`;

/**
 * The RFC 9728 document path for `mcpPath` (one of MCP_PATHS): the well-known
 * prefix with the resource's path inserted after it, so "/" is
 * /.well-known/oauth-protected-resource and "/mcp" is
 * /.well-known/oauth-protected-resource/mcp. Throws for any other path.
 */
export function metadataPath(mcpPath) {
  if (!MCP_PATHS.includes(mcpPath)) throw new Error(`metadataPath: ${JSON.stringify(mcpPath)} is not an MCP path`);
  return mcpPath === "/" ? PRM_ROOT : `${PRM_ROOT}${mcpPath}`;
}

/** The env's deployment (src/proxy.js deployment); throws when it is not a known pair, which callers have already refused. */
function resolve(env) {
  const d = deployment(env);
  if (!d) throw new Error("env is not a known deployment");
  return d;
}

/**
 * The protected resource metadata document for `mcpPath` (one of MCP_PATHS).
 * `resource` is the public Worker URL of that path; `authorization_servers`
 * is Cloud's Blowhorn issuer. Both come from the env's known pair; the
 * default env is production. The two documents differ only in `resource`.
 */
export function protectedResourceMetadata(mcpPath, env = {}) {
  const d = resolve(env);
  metadataPath(mcpPath);
  return Object.freeze({
    resource: d.resources[mcpPath],
    authorization_servers: Object.freeze([d.cloudBase]),
    bearer_methods_supported: Object.freeze(["header"]),
    resource_name: "Blowhorn MCP",
  });
}

/**
 * Rewrite a Cloud `WWW-Authenticate` value so `resource_metadata` names this
 * Worker's public RFC 9728 document for `mcpPath`, the MCP path the client
 * used (one of MCP_PATHS). Other Bearer params (error, scope, realm) are
 * kept. When the header is missing or not a Bearer challenge, returns a fresh
 * challenge that only names the metadata URL.
 */
export function publicChallenge(wwwAuthenticate, mcpPath, env = {}) {
  const prmUrl = `${resolve(env).publicOrigin}${metadataPath(mcpPath)}`;
  const value = String(wwwAuthenticate || "").trim();
  if (!value || !/^Bearer\b/i.test(value)) {
    return `Bearer resource_metadata="${prmUrl}"`;
  }
  if (/resource_metadata\s*=/i.test(value)) {
    return value.replace(
      /resource_metadata\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,]+)/i,
      `resource_metadata="${prmUrl}"`,
    );
  }
  return `${value}, resource_metadata="${prmUrl}"`;
}
