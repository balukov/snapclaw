import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createStore } from '../ops/brain-access/store.mjs';
import { configure, daytimeTools, dreamingTools } from '../ops/brain-access/configure.mjs';
import plugin from '../ops/brain-access/index.mjs';

test('plugin binds memory to host context and refuses other agents', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-plugin-')));
  try {
    fs.mkdirSync(root + '/vault/wiki', { recursive: true });
    fs.writeFileSync(root + '/vault/wiki/index.md', 'Index');
    let factory;
    plugin.register({ pluginConfig: { vault: root + '/vault', state: root + '/state' },
      registerTool: value => { factory = value; } });
    assert.equal(factory({ agentId: 'brain-dreaming', sessionKey: 'other' }), null);
    await assert.rejects(factory({ agentId: 'main' }).find(t => t.name === 'brain_session').execute('id', { action: 'read' }));
    const tools = factory({ agentId: 'main', sessionKey: 'trusted-host-session' });
    const session = tools.find(t => t.name === 'brain_session');
    await session.execute('tool-call-id', { action: 'start', title: 'Scoped goal' });
    const restored = JSON.parse((await session.execute('id', { action: 'read' })).content[0].text);
    assert.equal(restored.title, 'Scoped goal');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('daytime tools are isolated; dreaming remains a separate role', () => {
  const cfg = configure({ plugins: { entries: { telegram: { enabled: true } } } });
  assert.equal(cfg.agents.entries.main.sandbox.mode, 'all');
  assert.equal(cfg.agents.entries.main.tools.exec.host, 'sandbox');
  assert.equal(cfg.agents.entries.main.tools.elevated.enabled, false);
  assert.equal(cfg.agents.entries['brain-dreaming'].sandbox.mode, 'off');
  for (const escape of ['gateway', 'cron', 'nodes', 'browser', 'sessions_spawn', 'message', 'web_fetch']) {
    assert.equal(daytimeTools.includes(escape), false);
    assert.equal(dreamingTools.includes(escape), false);
  }
  assert.equal(cfg.agents.entries['brain-dreaming'].tools.elevated.enabled, false);
  assert.equal(cfg.plugins.load.paths.includes('/data/.openclaw/extensions/brain-access'), false);
  assert.equal(cfg.plugins.entries.telegram.enabled, true);
  assert.deepEqual(configure(structuredClone(cfg)), cfg);
});

test('Brain capability confines reads and saves; restores only the host-bound goal', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-access-')));
  try {
    const vault = path.join(dir, 'vault'), state = path.join(dir, 'state');
    fs.mkdirSync(path.join(vault, 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(vault, 'wiki/index.md'), 'Wiki');
    fs.writeFileSync(path.join(vault, 'secret.md'), 'PRIVATE');
    const store = createStore(vault, state);
    assert.equal(store.wiki(), 'Wiki');
    assert.throws(() => store.wiki('../secret.md'));
    fs.symlinkSync(path.join(vault, 'secret.md'), path.join(vault, 'wiki/link.md'));
    assert.throws(() => store.wiki('link.md'));
    fs.linkSync(path.join(vault, 'secret.md'), path.join(vault, 'wiki/hard.md'));
    assert.throws(() => store.wiki('hard.md'));
    const initial = store.session('host-a', { action: 'start', title: 'Goal A' });
    const saved = store.session('host-a', { action: 'save', revision: initial.revision, body: `${initial.text}---\ndate: "x"\n---\n\nDecision A` });
    assert.equal((saved.text.match(/^---$/gm) || []).length, 2, 'exactly one frontmatter block');
    assert.match(saved.text, /^date: "\d{4}-\d{2}-\d{2}"\nupdated: ".+"\nagent: "snapclaw"\nsession: ".+"\ntitle: "Goal A"\nstatus: "active"\n---/m);
    assert.throws(() => store.session('host-a', { action: 'save', revision: saved.revision, body: 'x', status: 'archived' }));
    assert.throws(() => store.session('host-a', { action: 'save', revision: initial.revision, body: 'Lost update' }));
    const restarted = createStore(vault, state);
    assert.deepEqual(restarted.session('host-a', { action: 'read' }), saved);
    assert.throws(() => restarted.session('host-b', { action: 'read' }));
    const paused = restarted.session('host-a', { action: 'save', revision: saved.revision, body: 'Decision A', status: 'paused' });
    assert.match(paused.text, /status: "paused"/);
    const next = restarted.session('host-a', { action: 'start', title: 'Goal B' });
    assert.notEqual(next.path, saved.path);
    assert.equal(next.text, '');
    assert.match(fs.readFileSync(path.join(vault, saved.path), 'utf8'), /Decision A/);
    assert.equal(restarted.session('host-a', { action: 'start', title: 'Goal B' }).path, next.path);
    const resumed = restarted.session('host-a', { action: 'start', title: 'Goal A' });
    assert.deepEqual([resumed.path, resumed.text], [saved.path, paused.text], 'an unfinished goal is resumed');
    assert.deepEqual(restarted.session('host-a', { action: 'read' }), resumed);
    const done = restarted.session('host-a', { action: 'save', revision: resumed.revision, body: 'Decision A', status: 'done' });
    assert.notEqual(restarted.session('host-a', { action: 'start', title: 'Goal A' }).path, done.path, 'a done goal is not reopened');
    assert.equal(restarted.session('host-a', { action: 'start', title: 'Goal B' }).path, next.path);
    for (const f of fs.readdirSync(state)) { // mapping written before goals were kept as a list
      const { others, ...single } = JSON.parse(fs.readFileSync(path.join(state, f), 'utf8'));
      fs.writeFileSync(path.join(state, f), JSON.stringify(single));
    }
    assert.equal(restarted.session('host-a', { action: 'read' }).path, next.path);
    restarted.session('host-a', { action: 'start', title: 'Goal C' });
    assert.equal(restarted.session('host-a', { action: 'start', title: 'Goal B' }).path, next.path);
    fs.symlinkSync(path.join(vault, 'secret.md'), path.join(vault, next.path));
    assert.throws(() => restarted.session('host-a', { action: 'read' }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('configure --apply survives a note missing from the vault, not a broken config', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-configure-'));
  const apply = () => spawnSync(process.execPath, [new URL('../ops/brain-access/configure.mjs', import.meta.url).pathname, '--apply'],
    { env: { ...process.env, OPENCLAW_STATE_DIR: root }, encoding: 'utf8' });
  const seed = name => fs.readFileSync(root + '/daytime-seed/' + name, 'utf8');
  try {
    fs.mkdirSync(root + '/workspace/skills/save-session', { recursive: true });
    for (const name of ['AGENTS.md', 'SOUL.md', 'IDENTITY.md', 'skills/save-session/SKILL.md']) fs.writeFileSync(root + '/workspace/' + name, 'v1');
    fs.writeFileSync(root + '/openclaw.json', '{}');
    assert.equal(apply().status, 0);
    fs.rmSync(root + '/workspace/SOUL.md');
    fs.rmSync(root + '/workspace/AGENTS.md');
    fs.writeFileSync(root + '/workspace/IDENTITY.md', 'v2');
    const r = apply();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING: SOUL\.md not copied/);
    assert.equal(seed('SOUL.md'), 'v1');
    assert.equal(seed('IDENTITY.md'), 'v2');
    assert.equal(seed('AGENTS.md').split('## SnapClaw memory tools').length, 2, 'section is not appended twice');
    assert.equal(JSON.parse(fs.readFileSync(root + '/openclaw.json', 'utf8')).agents.entries.main.sandbox.mode, 'all');
    fs.writeFileSync(root + '/openclaw.json', '{');
    assert.notEqual(apply().status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
