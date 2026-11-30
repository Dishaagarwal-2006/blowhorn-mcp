#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/*
 * Part of `make hosted-check`: fails when a vendored schema's bytes differ
 * from hosted/schemas/vendor/SOURCES.json, or when hosted/errors/mcp.json
 * breaks the vendored ErrorDefinition construct or the gateway's own registry
 * rules (scripts/registry.js), or when the generated org-required JSON Schema
 * differs from what scripts/org-required-schema.js derives from the vendored YAML, or when
 * schemas/hosted-mcp-tools.json contradicts itself (scripts/tools-contract.js). Offline.
 */
import fs from "node:fs";
import { OUT, expected } from "./org-required-schema.js";
import { TOOLS_CONTRACT } from "./hosted-tools.js";
import { registryProblems } from "./registry.js";
import { toolsContractProblems } from "./tools-contract.js";
import { vendorProblems } from "./vendor.js";

function fail(lines) {
  process.stderr.write(`${[].concat(lines).join("\n")}\n`);
  process.exit(1);
}

try {
  const problems = vendorProblems();
  if (problems.length) fail(["Vendored schemas differ from hosted/schemas/vendor/SOURCES.json:", ...problems, "Refresh them only from their pinned commits, never by hand."]);
  const errors = registryProblems();
  if (errors.length) fail(["hosted/errors/mcp.json breaks the vendored ErrorDefinition construct or the gateway's registry rules:", ...errors]);
  if (!fs.existsSync(OUT) || fs.readFileSync(OUT, "utf8") !== expected()) fail("hosted/schemas/generated/org-required.schema.json differs from the vendored meshery/schemas YAML: run make hosted-schemas-refresh (or node hosted/scripts/org-required-schema.js) and commit it.");
  const tools = toolsContractProblems(TOOLS_CONTRACT);
  if (tools.length) fail(["hosted/schemas/hosted-mcp-tools.json contradicts itself or the served-tool rules:", ...tools]);
  process.stdout.write("ok hosted vendored schemas match SOURCES.json\n");
  process.stdout.write("ok hosted error registry validates against ErrorDefinition\n");
  process.stdout.write("ok hosted org-required schema matches the vendored YAML\n");
  process.stdout.write("ok hosted tool floors are consistent with the served operations\n");
} catch (err) {
  fail(`hosted check-drift: ${err.message}`);
}
