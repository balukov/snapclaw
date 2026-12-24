import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "snapclaw-replace-test-"));
process.env.OPENCLAW_STATE_DIR = root;
process.env.SETUP_PASSWORD = "test-password";
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
const { replaceFile } = await import("../dist/utils.js");

test("replaceFile: keeps the mode, leaves no temp file, and a failed write keeps the old file", (t) => {
  const dir = path.join(root, "state");
  const file = path.join(dir, "openclaw.json");
  fs.mkdirSync(dir);
  fs.writeFileSync(file, "old");
  fs.chmodSync(file, 0o640);
  replaceFile(file, "new");
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(dir), ["openclaw.json"]);

  // Disk full halfway through the write.
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (f, text, options) => {
    write(f, text.slice(0, 2), options);
    throw new Error("ENOSPC");
  });
  assert.throws(() => replaceFile(file, "newer"), /ENOSPC/);
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(dir), ["openclaw.json"]);
});
