#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
"use strict";
/*
 * The npm launcher for blowhorn-mcp. The MCP server itself ships inside the
 * Blowhorn app as `blowhorn mcp-server` (the Rust binary); this launcher
 * finds it and runs it over stdio, handing every argument, stdin, stdout and
 * the exit code straight through. There is no Python path.
 *
 * Where it looks, first match wins:
 *   1. ~/.local/bin/blowhorn-mcp, the launcher the app writes (never this
 *      npm launcher, never a node script);
 *   2. the engine the app recorded in ~/Library/Application Support/Blowhorn/engine.json
 *      (its `checkout`, as EngineRecord names that field). The front door is
 *      the same one the desktop app resolves (`frontDoorBinary`):
 *      `<checkout>/engine/rust/target/release/blowhorn` for a source checkout,
 *      or `bin/blowhorn` for a bundled engine (BUNDLED_ENGINE at the code root);
 *   3. the app bundle: /Applications/Blowhorn.app, then ~/Applications/Blowhorn.app
 *      (the order the app-written shim uses). Its own `blowhorn` command serves
 *      MCP (`blowhorn mcp-server`) and is also the command every tool call runs.
 *
 * Routes 2 and 3 ask the binary once whether it can serve, with the server's
 * own coverage check (it reads only the tool list and exits 0 when it can);
 * a refusal, a failure or a hang past the bound is a clear error. An engine
 * or app with no `mcp-server` does not fall back to Python.
 *
 * A BLOWHORN_MCP_CLI the user set reaches the server as given; otherwise the
 * server runs its own binary for tool calls, so the launcher sets nothing.
 *
 * stdout belongs to the server's JSON-RPC: this launcher writes there only
 * for `--launcher-version`. Its own errors go to stderr as TOON, exit 1.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// The shared launcher core, which the private repo's blowhorn-axi launcher uses too.
const { INSTALL_URL, toon, isExecutable, findInstalledLauncher, passthrough } = require("../lib/launcher-common.js");

const PKG = require("../package.json");
/** Vendored from blowhorn-ai/blowhorn schemas/dist/EngineRecord.schema.json. Reads stay lenient, like the app's reader. */
const ENGINE_RECORD_SCHEMA = require("../lib/EngineRecord.schema.json");
/** How long a `blowhorn` may take to say whether it serves MCP. An older one starts its engine to refuse (about 1.5 s). */
const PROBE_TIMEOUT_MS = 15000;
const BUNDLED_MARKER = "BUNDLED_ENGINE";
const FRONT_DOOR_CHECKOUT = path.join("engine", "rust", "target", "release", "blowhorn");
const FRONT_DOOR_BUNDLED = path.join("bin", "blowhorn");
const ENGINE_RECORD_REL = path.join("Library", "Application Support", "Blowhorn", "engine.json");

/**
 * The checkout the app recorded in engine.json, or null when the file is
 * missing or is not a record. The field name comes from EngineRecord
 * (`checkout`); reads are lenient (a record that names a checkout still
 * reads, even if other required write fields are absent), matching
 * desktop/src/main/engine-record.ts.
 */
function recordedCheckout(home) {
  const checkoutProp = ENGINE_RECORD_SCHEMA.properties && ENGINE_RECORD_SCHEMA.properties.checkout;
  if (!checkoutProp || checkoutProp.type !== "string" || !(ENGINE_RECORD_SCHEMA.required || []).includes("checkout")) {
    throw new Error("lib/EngineRecord.schema.json no longer names checkout as a required string");
  }
  const record = path.join(home, ENGINE_RECORD_REL);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(record, "utf8"));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || typeof doc.checkout !== "string" || !doc.checkout) return null;
  try {
    if (!fs.statSync(doc.checkout).isDirectory()) return null;
  } catch {
    return null;
  }
  return doc.checkout;
}

/**
 * The front door of the engine at `checkout`, or null when it has none.
 * Same rule as desktop/src/main/checkout.ts `frontDoorBinary` and
 * engine/blowhorn/paths.py `front_door`: the code root is the folder holding
 * `<checkout>/engine` once links are resolved (the checkout itself, or, for
 * a bundled home whose `engine` links into the bundle, the bundle's
 * Contents/Resources/engine). A bundled engine carries `bin/blowhorn`; a
 * checkout builds `engine/rust/target/release/blowhorn`.
 */
function frontDoorBinary(checkout) {
  let codeRoot;
  try {
    codeRoot = path.dirname(fs.realpathSync(path.join(checkout, "engine")));
  } catch {
    return null;
  }
  const relative = fs.existsSync(path.join(codeRoot, BUNDLED_MARKER)) ? FRONT_DOOR_BUNDLED : FRONT_DOOR_CHECKOUT;
  const binary = path.join(codeRoot, relative);
  return isExecutable(binary) ? binary : null;
}

/**
 * `door` when it can serve MCP, else null. An app's or checkout's `blowhorn`
 * is no proof by itself: older ones have no `mcp-server`. It is asked once
 * with the server's own coverage check; a refusal, a failure or a hang past
 * the bound means it cannot.
 */
function servingFrontDoor(door, env) {
  if (!door) return null;
  const asked = spawnSync(door, ["mcp-server", "--check-coverage"], { env, stdio: "ignore", timeout: PROBE_TIMEOUT_MS });
  return asked.status === 0 ? door : null;
}

/** The first Blowhorn.app under `applicationsDirs`, in order, or null. */
function findBundle(applicationsDirs) {
  for (const dir of applicationsDirs) {
    const bundle = path.join(dir, "Blowhorn.app");
    if (fs.existsSync(bundle)) return bundle;
  }
  return null;
}

function mcpServerMissing(detail) {
  return {
    error: toon(
      [["error", { code: "blowhorn_mcp_server_missing", detail }]],
      [`Update or reinstall Blowhorn from ${INSTALL_URL}`, "Then open Blowhorn once and start your MCP client again"],
    ),
  };
}

/**
 * What to run for `argv`: `{ file, args, env }`, or `{ error }` (a TOON
 * record for stderr) when no Blowhorn app is found or the one found cannot
 * serve. The roots are parameters so a test can point them anywhere.
 */
function resolveServer(argv, { env = process.env, home = os.homedir(), applicationsDirs = ["/Applications", path.join(home, "Applications")], self = __filename } = {}) {
  const shim = findInstalledLauncher([path.join(home, ".local", "bin", "blowhorn-mcp")], self);
  if (shim) return { file: shim, args: argv, env };
  const checkout = recordedCheckout(home);
  if (checkout) {
    const door = servingFrontDoor(frontDoorBinary(checkout), env);
    if (door) return { file: door, args: ["mcp-server", ...argv], env };
    const record = path.join(home, ENGINE_RECORD_REL);
    return mcpServerMissing(`the engine recorded in ${record} (${checkout}) has no blowhorn mcp-server`);
  }
  const bundle = findBundle(applicationsDirs);
  const engineDir = bundle && path.join(bundle, "Contents", "Resources", "engine");
  const door = engineDir ? servingFrontDoor(path.join(engineDir, "bin", "blowhorn"), env) : null;
  if (door) return { file: door, args: ["mcp-server", ...argv], env };
  if (bundle) {
    return mcpServerMissing(`found ${bundle} but not a blowhorn mcp-server inside it; this Blowhorn is damaged or predates the Rust MCP server`);
  }
  const looked = applicationsDirs.map((dir) => path.join(dir, "Blowhorn.app")).join(" or ");
  return {
    error: toon(
      [["error", { code: "blowhorn_missing", detail: `the Blowhorn app was not found (${looked}); blowhorn-mcp runs the MCP server inside it` }]],
      [`Install Blowhorn from ${INSTALL_URL}`, "Open Blowhorn once so it finishes setting up", "Then start your MCP client again"],
    ),
  };
}

function main(argv) {
  if (argv[0] === "--launcher-version") {
    process.stdout.write(`${PKG.version}\n`);
    return;
  }
  const server = resolveServer(argv);
  if (server.error) {
    process.stderr.write(server.error);
    process.exit(1);
  }
  passthrough(server.file, server.args, {
    env: server.env,
    onError: (err) => process.stderr.write(toon([["error", { code: "launch_failed", detail: `${server.file}: ${err.message}` }]], [`Update or reinstall Blowhorn from ${INSTALL_URL}`])),
  });
}

module.exports = { resolveServer };

if (require.main === module) main(process.argv.slice(2));
