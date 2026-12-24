import { test } from "node:test";
import assert from "node:assert/strict";
import { clientIp, lockoutRemaining, loginAttempts, recordLoginFail } from "../dist/login.js";

test("clientIp: X-Real-IP, else the socket; X-Forwarded-For is ignored", () => {
  const socket = { remoteAddress: "10.0.0.1" };
  assert.equal(clientIp({ headers: { "x-real-ip": "203.0.113.1", "x-forwarded-for": "1.1.1.1" }, socket }), "203.0.113.1");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "1.1.1.1" }, socket }), "10.0.0.1");
});

test("lockout ends after 15 minutes and expired entries are dropped", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  for (let i = 0; i < 5; i++) recordLoginFail("a");
  recordLoginFail("b");
  assert.ok(lockoutRemaining("a") > 0);
  t.mock.timers.tick(15 * 60_000 + 1);
  assert.equal(lockoutRemaining("a"), 0);
  recordLoginFail("c");
  assert.deepEqual([...loginAttempts.keys()], ["c"]);
});
