// SPDX-License-Identifier: Apache-2.0
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const L = require("../bin/blowhorn-mcp.js");

const BIN = path.join(__dirname, "..", "bin", "blowhorn-mcp.js");

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mcp-npm-"));
}

function write(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
  return file;
}

/**
 * A stand-in front door that serves MCP: it answers the launcher's coverage check with 0, and
 * otherwise prints its argv and the variables the launcher may set, echoes stdin and exits 6.
 */
function stubFrontDoor(file) {
  return write(file, '#!/bin/sh\n[ "$2" = "--check-coverage" ] && exit 0\necho "argv:$*"\necho "BLOWHORN_MCP_CLI:${BLOWHORN_MCP_CLI-unset}"\ncat\nexit 6\n', 0o755);
}

/** A front door from an older app: it has no `mcp-server`, so it refuses the word with a usage error (exit 2). */
function oldFrontDoor(file) {
  return write(file, '#!/bin/sh\necho "Error: No such command $1." >&2\nexit 2\n', 0o755);
}

/** A source checkout whose release blowhorn serves MCP. */
function checkoutWithFrontDoor(root = scratch()) {
  fs.mkdirSync(path.join(root, "engine"), { recursive: true });
  stubFrontDoor(path.join(root, "engine", "rust", "target", "release", "blowhorn"));
  return root;
}

/** An app bundle whose engine has its own `blowhorn` front door (a current app). */
function appBundleWithFrontDoor(appsDir) {
  const engine = path.join(appsDir, "Blowhorn.app", "Contents", "Resources", "engine");
  stubFrontDoor(path.join(engine, "bin", "blowhorn"));
  return engine;
}

/** engine.json as the app writes it. Reads need a checkout string (EngineRecord). */
function engineRecord(home, record) {
  write(path.join(home, "Library", "Application Support", "Blowhorn", "engine.json"), JSON.stringify(record));
}

/** A PATH that holds no blowhorn command, so the box's own PATH cannot leak in. */
const NO_BLOWHORN_PATH = "/usr/bin:/bin";

function run(args, env, input) {
  return spawnSync(process.execPath, [BIN, ...args], { env: { PATH: NO_BLOWHORN_PATH, ...env }, input, encoding: "utf8" });
}

/** Run what resolveServer chose, the way the launcher would, and capture it. */
function execute(server, input = "") {
  return spawnSync(server.file, server.args, { env: server.env, input, encoding: "utf8" });
}

test("no Blowhorn app: a TOON error with install help naming every place looked, nothing resolved to run", () => {
  const [system, user] = [scratch(), scratch()];
  const server = L.resolveServer([], { env: {}, home: scratch(), applicationsDirs: [system, user] });
  assert.strictEqual(server.file, undefined);
  assert.match(server.error, /^error:\n  code: blowhorn_missing\n/);
  assert.ok(server.error.includes(`${system}/Blowhorn.app or ${user}/Blowhorn.app`), server.error);
  assert.match(server.error, /help\[3\]:\n  Install Blowhorn from https:\/\/blowhorn.ai\/download\n  Open Blowhorn once/);
});

test("no Blowhorn app: the launcher writes its error to stderr only and exits 1", { skip: fs.existsSync("/Applications/Blowhorn.app") && "this machine has /Applications/Blowhorn.app" }, () => {
  const r = run(["--list-tools"], { HOME: scratch() });
  assert.strictEqual(r.status, 1);
  assert.strictEqual(r.stdout, "");
  assert.match(r.stderr, /code: blowhorn_missing/);
});

test("an app without a blowhorn mcp-server says update or reinstall, naming the bundle found", () => {
  const apps = scratch();
  fs.mkdirSync(path.join(apps, "Blowhorn.app", "Contents", "Resources", "engine", "bin"), { recursive: true });
  const server = L.resolveServer([], { env: {}, home: scratch(), applicationsDirs: [scratch(), apps] });
  assert.match(server.error, /code: blowhorn_mcp_server_missing/);
  assert.ok(server.error.includes(`found ${apps}/Blowhorn.app but`), server.error);
  assert.match(server.error, /Update or reinstall Blowhorn from https:\/\/blowhorn.ai\/download/);
});

test("delegates argv, stdin, stdout and the exit code to the app's blowhorn-mcp launcher", () => {
  const home = scratch();
  write(path.join(home, ".local", "bin", "blowhorn-mcp"), '#!/bin/sh\necho "args:$*"\ncat\nexit 3\n', 0o755);
  const r = run(["--list-tools", "--verbose"], { HOME: home }, '{"jsonrpc":"2.0"}\n');
  assert.strictEqual(r.status, 3);
  assert.strictEqual(r.stdout, 'args:--list-tools --verbose\n{"jsonrpc":"2.0"}\n');
  assert.strictEqual(r.stderr, "");
});

test("engine.json: runs the recorded checkout's Rust blowhorn mcp-server", () => {
  const home = scratch();
  const checkout = checkoutWithFrontDoor();
  engineRecord(home, { version: 1, checkout, python: "/unused/python" });
  const door = path.join(fs.realpathSync(checkout), "engine", "rust", "target", "release", "blowhorn");
  const r = run(["--version"], { HOME: home }, "ping\n");
  assert.strictEqual(r.status, 6);
  assert.strictEqual(r.stdout, "argv:mcp-server --version\nBLOWHORN_MCP_CLI:unset\nping\n");
  assert.strictEqual(r.stderr, "");
  const server = L.resolveServer(["--version"], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [scratch()] });
  assert.strictEqual(server.file, door);
  assert.deepStrictEqual(server.args, ["mcp-server", "--version"]);
});

test("engine.json: a BLOWHORN_MCP_CLI the user set reaches the recorded server as given", () => {
  const home = scratch();
  const checkout = checkoutWithFrontDoor();
  engineRecord(home, { checkout, python: "/unused/python" });
  const r = run([], { HOME: home, BLOWHORN_MCP_CLI: "/opt/mine/blowhorn" });
  assert.strictEqual(r.status, 6);
  assert.match(r.stdout, /^argv:mcp-server\nBLOWHORN_MCP_CLI:\/opt\/mine\/blowhorn\n/);
});

test("engine.json: a recorded checkout with no blowhorn mcp-server is a clear error, not a Python fallback and not the bundle", () => {
  const home = scratch();
  const checkout = scratch();
  fs.mkdirSync(path.join(checkout, "engine"), { recursive: true });
  const apps = scratch();
  appBundleWithFrontDoor(apps);
  engineRecord(home, { checkout, python: path.join(checkout, "venv", "bin", "python") });
  const server = L.resolveServer(["--list-tools"], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [apps] });
  assert.strictEqual(server.file, undefined);
  assert.match(server.error, /code: blowhorn_mcp_server_missing/);
  assert.ok(server.error.includes(checkout), server.error);
  assert.match(server.error, /has no blowhorn mcp-server/);
  const r = run(["--list-tools"], { HOME: home });
  assert.strictEqual(r.status, 1);
  assert.strictEqual(r.stdout, "");
  assert.match(r.stderr, /code: blowhorn_mcp_server_missing/);
});

test("engine.json: an older recorded blowhorn that has no mcp-server is asked once and refused", () => {
  const home = scratch();
  const checkout = scratch();
  fs.mkdirSync(path.join(checkout, "engine"), { recursive: true });
  oldFrontDoor(path.join(checkout, "engine", "rust", "target", "release", "blowhorn"));
  engineRecord(home, { checkout, python: "/unused/python" });
  const server = L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [scratch()] });
  assert.strictEqual(server.file, undefined);
  assert.match(server.error, /code: blowhorn_mcp_server_missing/);
});

test("/Applications: the app's own blowhorn when engine.json is missing or unusable", () => {
  const apps = scratch();
  const engine = appBundleWithFrontDoor(apps);
  const door = path.join(engine, "bin", "blowhorn");
  for (const record of [null, { checkout: "/nowhere", python: "/nowhere/python" }, { python: "/nowhere/python" }]) {
    const home = scratch();
    if (record) engineRecord(home, record);
    const server = L.resolveServer(["--list-tools"], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [apps] });
    assert.strictEqual(server.file, door);
    assert.deepStrictEqual(server.args, ["mcp-server", "--list-tools"]);
    const r = execute(server);
    assert.strictEqual(r.status, 6);
    assert.strictEqual(r.stdout, "argv:mcp-server --list-tools\nBLOWHORN_MCP_CLI:unset\n");
  }
});

test("~/Applications: found when /Applications has no Blowhorn.app", () => {
  const home = scratch();
  const engine = appBundleWithFrontDoor(path.join(home, "Applications"));
  const server = L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [scratch(), path.join(home, "Applications")] });
  assert.strictEqual(server.file, path.join(engine, "bin", "blowhorn"));
});

test("/Applications wins when both it and ~/Applications have a Blowhorn.app", () => {
  const home = scratch();
  const system = scratch();
  const engine = appBundleWithFrontDoor(system);
  appBundleWithFrontDoor(path.join(home, "Applications"));
  const server = L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [system, path.join(home, "Applications")] });
  assert.strictEqual(server.file, path.join(engine, "bin", "blowhorn"));
});

test("/Applications: a bundle with its own blowhorn serves MCP through it, with no blowhorn on PATH", () => {
  const apps = scratch();
  const engine = appBundleWithFrontDoor(apps);
  const server = L.resolveServer(["--list-tools"], { env: { PATH: NO_BLOWHORN_PATH }, home: scratch(), applicationsDirs: [apps] });
  assert.strictEqual(server.file, path.join(engine, "bin", "blowhorn"));
  assert.deepStrictEqual(server.args, ["mcp-server", "--list-tools"]);
  const r = execute(server, "ping\n");
  assert.strictEqual(r.status, 6);
  assert.strictEqual(r.stdout, "argv:mcp-server --list-tools\nBLOWHORN_MCP_CLI:unset\nping\n");
});

test("a bundle with its own blowhorn: a BLOWHORN_MCP_CLI the user set reaches it as given", () => {
  const apps = scratch();
  appBundleWithFrontDoor(apps);
  const server = L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH, BLOWHORN_MCP_CLI: "/opt/mine/blowhorn" }, home: scratch(), applicationsDirs: [apps] });
  assert.match(execute(server).stdout, /\nBLOWHORN_MCP_CLI:\/opt\/mine\/blowhorn\n/);
});

test("an older app's blowhorn that has no mcp-server is asked once and refused, with no Python fallback", () => {
  const apps = scratch();
  const engine = path.join(apps, "Blowhorn.app", "Contents", "Resources", "engine");
  oldFrontDoor(path.join(engine, "bin", "blowhorn"));
  write(path.join(engine, "bin", "python"), "#!/bin/sh\necho python-started\n", 0o755);
  const server = L.resolveServer(["--list-tools"], { env: { PATH: NO_BLOWHORN_PATH }, home: scratch(), applicationsDirs: [apps] });
  assert.strictEqual(server.file, undefined);
  assert.match(server.error, /code: blowhorn_mcp_server_missing/);
});

test("a bundle blowhorn that is not executable is ignored: a clear error, no Python fallback", () => {
  const apps = scratch();
  const engine = path.join(apps, "Blowhorn.app", "Contents", "Resources", "engine");
  write(path.join(engine, "bin", "blowhorn"), "#!/bin/sh\n", 0o644);
  write(path.join(engine, "bin", "python"), "#!/bin/sh\necho python-started\n", 0o755);
  const server = L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH }, home: scratch(), applicationsDirs: [apps] });
  assert.strictEqual(server.file, undefined);
  assert.match(server.error, /code: blowhorn_mcp_server_missing/);
});

test("engine.json still wins over a bundle's blowhorn: the recorded checkout serves", () => {
  const apps = scratch();
  appBundleWithFrontDoor(apps);
  const checkout = checkoutWithFrontDoor();
  const home = scratch();
  engineRecord(home, { checkout, python: "/unused/python" });
  const server = L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [apps] });
  assert.strictEqual(server.file, path.join(fs.realpathSync(checkout), "engine", "rust", "target", "release", "blowhorn"));
  assert.deepStrictEqual(server.args, ["mcp-server"]);
});

test("engine.json: a bundled engine home serves through the bundle's bin/blowhorn", () => {
  const bundle = fs.realpathSync(scratch());
  const resources = path.join(bundle, "Blowhorn.app", "Contents", "Resources", "engine");
  fs.mkdirSync(path.join(resources, "engine"), { recursive: true });
  write(path.join(resources, "BUNDLED_ENGINE"), "");
  const door = stubFrontDoor(path.join(resources, "bin", "blowhorn"));
  const checkout = scratch();
  fs.symlinkSync(path.join(resources, "engine"), path.join(checkout, "engine"));
  const home = scratch();
  engineRecord(home, { checkout, python: "/unused/python" });
  const server = L.resolveServer(["--version"], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [scratch()] });
  assert.strictEqual(server.file, door);
  assert.deepStrictEqual(server.args, ["mcp-server", "--version"]);
});

test("never runs itself, or any node script, as the app's launcher", () => {
  const home = scratch();
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(BIN, path.join(bin, "blowhorn-mcp"));
  const checkout = checkoutWithFrontDoor();
  engineRecord(home, { checkout, python: "/unused/python" });
  const r = run(["--list-tools"], { HOME: home });
  assert.strictEqual(r.status, 6);
  assert.match(r.stdout, /^argv:mcp-server --list-tools\n/);

  const other = scratch();
  write(path.join(other, ".local", "bin", "blowhorn-mcp"), "#!/usr/bin/env node\nprocess.stdout.write('npm copy');\n", 0o755);
  const server = L.resolveServer([], { env: {}, home: other, applicationsDirs: [scratch()] });
  assert.match(server.error, /code: blowhorn_missing/);
});

test("resolveServer never chooses python -m blowhorn.mcp_server", () => {
  const home = scratch();
  const checkout = checkoutWithFrontDoor();
  engineRecord(home, { checkout, python: "/usr/bin/python3" });
  const apps = scratch();
  appBundleWithFrontDoor(apps);
  for (const server of [
    L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH }, home, applicationsDirs: [apps] }),
    L.resolveServer([], { env: { PATH: NO_BLOWHORN_PATH }, home: scratch(), applicationsDirs: [apps] }),
  ]) {
    assert.ok(server.file, server.error);
    assert.ok(!server.args.some((a) => a === "-m" || a === "blowhorn.mcp_server" || a === "-P"), server.args);
    assert.ok(!String(server.file).includes("python"), server.file);
  }
});

test("--launcher-version prints the package version", () => {
  const r = run(["--launcher-version"], { HOME: scratch() });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, `${require("../package.json").version}\n`);
});

test("runs from the published tarball's layout: bin/ beside lib/launcher-common.js, lib/EngineRecord.schema.json and package.json", () => {
  const pkg = scratch();
  for (const file of ["package.json", "bin/blowhorn-mcp.js", "lib/launcher-common.js", "lib/EngineRecord.schema.json"]) {
    write(path.join(pkg, file), fs.readFileSync(path.join(__dirname, "..", file)), file.startsWith("bin/") ? 0o755 : 0o644);
  }
  const r = spawnSync(process.execPath, [path.join(pkg, "bin", "blowhorn-mcp.js"), "--launcher-version"], { env: { PATH: NO_BLOWHORN_PATH, HOME: scratch() }, encoding: "utf8" });
  assert.strictEqual(r.stderr, "");
  assert.strictEqual(r.stdout, `${require("../package.json").version}\n`);
});
