import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// HOME must be a throwaway folder before anything touches the links.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "snapclaw-home-test-"));
const home = path.join(root, "home");
const stateDir = path.join(root, "state");
process.env.HOME = home;
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.SETUP_PASSWORD = "test-password";
delete process.env.SNAPCLAW_LINK_HOME;
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
assert.equal(os.homedir(), home);

const codex = path.join(home, ".codex");
fs.mkdirSync(codex, { recursive: true });
fs.writeFileSync(path.join(codex, "auth.json"), "mine");

const { ensurePersistentLinks } = await import("../dist/utils.js");

test("outside the container image the real home folders are left alone", () => {
  ensurePersistentLinks();
  assert.deepEqual(fs.readdirSync(home), [".codex"]);
  assert.equal(fs.readFileSync(path.join(codex, "auth.json"), "utf8"), "mine");
  assert.ok(!fs.lstatSync(codex).isSymbolicLink());
});

test("the container image turns the links on", () => {
  const dockerfile = fs.readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  assert.match(runtimeStage, /^ENV SNAPCLAW_LINK_HOME=1$/m);

  process.env.SNAPCLAW_LINK_HOME = "1";
  ensurePersistentLinks();
  assert.equal(fs.readlinkSync(codex), path.join(stateDir, "codex-home"));
  assert.equal(fs.readlinkSync(path.join(home, ".openclaw")), stateDir);
});
