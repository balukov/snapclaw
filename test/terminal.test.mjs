// Runs the committed panel bundle against stand-in DOM, Terminal and WebSocket.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { setTimeout as sleep } from "node:timers/promises";

test("panel terminal: after two reconnects one key and one resize are sent once", async () => {
  const elements = {};
  const element = (id) =>
    (elements[id] ??= { append() {}, appendChild() {}, replaceChildren() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, dataset: {}, addEventListener() {}, querySelector: () => null });
  const terminal = { data: [], resize: [] };
  class Terminal {
    loadAddon() {} open() {} clear() {} writeln() {} write() {}
    onData(f) { terminal.data.push(f); }
    onResize(f) { terminal.resize.push(f); }
  }
  const sent = [];
  let socket;
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(d) { sent.push(d); }
  }
  const context = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, encodeURIComponent, Terminal, WebSocket,
    FitAddon: { FitAddon: class { fit() {} proposeDimensions() {} } },
    location: { protocol: "http:", host: "x" },
    document: { getElementById: element, createElement: () => element("new"), querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ token: "t" }), text: async () => '{"token":"t"}' }),
    addEventListener() {},
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(new URL("../public/setup.js", import.meta.url), "utf8"), context);

  for (let i = 0; i < 3; i++) {
    elements.dashShell.onclick();
    await sleep(20);
    if (i < 2) socket.readyState = 3;
  }
  sent.length = 0;
  terminal.data.forEach((f) => f("a"));
  terminal.resize.forEach((f) => f({ cols: 80, rows: 24 }));
  assert.deepEqual(sent, ["a", '{"type":"resize","cols":80,"rows":24}']);
});
