import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const hash = text => createHash('sha256').update(text).digest('hex');
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const STATUSES = ['active', 'paused', 'done'];
function safe(root, relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split('/').some(p => !p || p === '.' || p === '..')) throw Error('Invalid relative path');
  let target = root;
  if (fs.realpathSync(root) !== path.resolve(root)) throw Error('Root must not be a symlink');
  for (const part of relative.split('/')) {
    target = path.join(target, part);
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw Error('Symlinks are forbidden');
  }
  return target;
}
function read(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 200_000) throw Error('Unsafe or oversized file');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
function atomic(file, text) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}

export function createStore(vault, state, agent = 'snapclaw') {
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const records = safe(vault, 'raw/' + agent);
  fs.mkdirSync(records, { recursive: true });
  return {
    wiki(page = 'index.md') {
      if (!page.endsWith('.md')) throw Error('Only Markdown wiki pages are readable');
      return read(safe(vault, 'wiki/' + page));
    },
    session(key, args) {
      if (typeof key !== 'string' || !key) throw Error('Host session identity required');
      const mapping = safe(state, hash(key) + '.json');
      let goal = fs.existsSync(mapping) ? JSON.parse(read(mapping)) : null;
      if (args.action === 'start') {
        if (typeof args.title !== 'string' || !args.title.trim() || args.title.length > 200) throw Error('Goal title required (max 200 characters)');
        // Repeated start after reconnect is idempotent. An unfinished earlier goal is
        // resumed by title; any other title, or a done goal, gets a new note.
        if (!goal || goal.title !== args.title || goal.status === 'done') {
          // The current goal stays at the top level, so files with a single goal still read.
          const { others = [], ...current } = goal ?? {};
          const open = [current, ...others].filter(g => g.id && g.status !== 'done');
          const found = open.find(g => g.title === args.title);
          goal = { ...(found ?? { id: randomUUID(), title: args.title, date: today() }), status: 'active',
            // shortcut: 100 unfinished goals keep the file under read()'s size limit; raise both if that is ever too few.
            others: open.filter(g => g !== found).slice(0, 100) };
          atomic(mapping, JSON.stringify(goal));
        }
      }
      if (!goal) throw Error('Start a goal first');
      const slug = goal.title.toLowerCase().replace(/[^a-z0-9а-яё]+/gi, '-').replace(/^-|-$/g, '').slice(0, 50) || 'session';
      const relative = `raw/${agent}/${goal.date}-${slug}-${goal.id}.md`;
      const file = safe(vault, relative);
      let text = fs.existsSync(file) ? read(file) : '';
      if (args.action === 'save') {
        if (args.revision !== hash(text)) throw Error('Session changed: read it again and merge');
        // Models tend to send back the whole note; keep one frontmatter block, the store's.
        const body = typeof args.body === 'string' ? args.body.replace(/^\s*---\n[\s\S]*?\n---\n/, '').trim() : '';
        if (!body || body.length > 40_000) throw Error('Body required (max 40000 characters)');
        if (args.status !== undefined) {
          if (!STATUSES.includes(args.status)) throw Error('status must be active, paused or done');
          goal = { ...goal, status: args.status };
          atomic(mapping, JSON.stringify(goal));
        }
        const front = { date: goal.date, updated: new Date().toISOString(), agent, session: goal.id, title: goal.title, status: goal.status || 'active' };
        text = '---\n' + Object.entries(front).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n') + `\n---\n\n${body}\n`;
        atomic(file, text);
      } else if (!['start', 'read'].includes(args.action)) throw Error('Unknown session action');
      return { path: relative, title: goal.title, text, revision: hash(text) };
    },
  };
}
