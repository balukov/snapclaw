// Stand-in for the obsidian-headless CLI. FAKE_OB_CONFIGURED=1 makes
// sync-status succeed, otherwise it exits 3 like the real client on a vault that was
// never set up. FAKE_OB_FAIL_ONCE names a file whose presence fails one check; `sync --continuous` stays up until signalled.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const state = process.env.OPENCLAW_STATE_DIR;
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `ob ${args.join(' ')}\n`);

if (args[0] === 'sync-status') {
  const failOnce = process.env.FAKE_OB_FAIL_ONCE;
  if (failOnce && fs.existsSync(failOnce)) {
    fs.rmSync(failOnce);
    console.error('Status check failed: fixture');
    process.exit(1);
  }
  process.exit(process.env.FAKE_OB_CONFIGURED === '1' ? 0 : 3);
} else if (args[0] === 'sync' && args.includes('--continuous')) {
  fs.writeFileSync(path.join(state, 'fake-ob.pid'), String(process.pid));
  setInterval(() => {}, 1000);
  process.on('SIGTERM', () => process.exit(0));
}
