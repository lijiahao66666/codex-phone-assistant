import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function fileStamp(path) {
  try {
    const info = await stat(path, { bigint: true });
    return [info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.size].join(':');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// A migrated Desktop keeps the old JSON file, but no longer updates it.
// Inspect the WAL too: committed changes need not update the main file yet.
export async function projectStateStamp(home) {
  const path = join(home, '.codex-global-state.sqlite');
  const database = await fileStamp(path);
  if (database) return `sqlite:${database}:${await fileStamp(path + '-wal')}`;
  return `json:${await fileStamp(join(home, '.codex-global-state.json'))}`;
}

function readUi(db, state) {
  const owners = db.prepare("SELECT scope, value FROM settings WHERE scope GLOB 'electron-owner-atoms:*' AND key='local-document-identity' LIMIT 2").all();
  if (owners.length !== 1) return;
  const { accountId, userId } = JSON.parse(owners[0].value) || {};
  if (typeof accountId !== 'string' || !accountId || typeof userId !== 'string' || !userId) return;
  const hash = createHash('sha256').update(JSON.stringify([userId, accountId])).digest('hex');
  if (owners[0].scope !== 'electron-owner-atoms:' + hash) return;
  const ui = { 'local-document-identity': { accountId, userId } };
  const expanded = db.prepare("SELECT key, value FROM settings WHERE scope=? AND key GLOB 'sidebar-project-expanded-v1-codex:*' ORDER BY key").all(owners[0].scope);
  for (const { key, value } of expanded) ui[key] = JSON.parse(value);
  state['electron-persisted-atom-state'] = ui;
  const receipts = db.prepare("SELECT value FROM settings WHERE scope='global' AND key='electron-thread-read-state-v1'").get();
  if (receipts) state['electron-thread-read-state-v1'] = JSON.parse(receipts.value);
}

export async function readProjectState(home, { includeUi = false } = {}) {
  const path = join(home, '.codex-global-state.sqlite');
  if (!await fileStamp(path)) return JSON.parse(await readFile(join(home, '.codex-global-state.json'), 'utf8'));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const state = {};
    const rows = db.prepare(`SELECT key, value FROM settings WHERE scope='global'
      AND key IN ('local-projects','thread-project-assignments','project-order','projectless-thread-ids')`).all();
    for (const { key, value } of rows) state[key] = JSON.parse(value);
    if (includeUi) readUi(db, state);
    return state;
  } finally { db.close(); }
}
