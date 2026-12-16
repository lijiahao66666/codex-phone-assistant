import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function defaultProfile() {
  if (process.platform === 'darwin') return join(homedir(), 'Library/Application Support/Codex');
  if (process.platform === 'win32' && process.env.APPDATA) return join(process.env.APPDATA, 'Codex');
  return null;
}

export function readDesktopIdentity(codexHome) {
  const path = join(codexHome, '.codex-global-state.sqlite');
  let scope, value;
  if (statSync(path, { throwIfNoEntry: false })) {
    const settings = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = settings.prepare("SELECT scope, value FROM settings WHERE key='local-document-identity' AND scope GLOB 'electron-owner-atoms:*' LIMIT 2").all();
      if (rows.length !== 1) return null;
      scope = rows[0].scope;
      value = JSON.parse(rows[0].value);
    } finally { settings.close(); }
  } else {
    // Only pre-migration builds write the JSON file. Never use the stale
    // copy if a new Desktop database is present but missing/ambiguous.
    const state = JSON.parse(readFileSync(join(codexHome, '.codex-global-state.json'), 'utf8'));
    const scopes = Object.keys(state).filter(name => name.startsWith('electron-owner-atoms:'));
    if (scopes.length > 1) return null;
    scope = scopes[0];
    value = state[scope || 'electron-persisted-atom-state']?.['local-document-identity'];
  }
  const { accountId, userId } = value || {};
  if (typeof accountId !== 'string' || !accountId || typeof userId !== 'string' || !userId) return null;
  const hash = createHash('sha256').update(JSON.stringify([userId, accountId])).digest('hex');
  if (scope && scope !== 'electron-owner-atoms:' + hash) return null;
  return { accountId, userId };
}

// Newer Desktop builds persist the active set for restart recovery. This is
// presentation evidence only: it cannot establish an owner or permit writes.
export function createActiveChatReader({ codexHome = join(homedir(), '.codex'), profile = defaultProfile(), now = Date.now } = {}) {
  return allowed => {
    const result = new Set();
    if (!profile || !allowed?.size) return result;
    let desktop, state, history;
    try {
      desktop = new DatabaseSync(join(codexHome, 'sqlite/codex.db'), { readOnly: true });
      const rows = desktop.prepare('SELECT account_id, user_id, thread_id, launch_id, observed_at_ms FROM active_chat_turns WHERE profile = ? LIMIT 257').all(profile);
      if (!rows.length || rows.length > 256 || !rows[0].launch_id) return result;
      const owner = readDesktopIdentity(codexHome);
      if (!owner || rows.some(row => row.account_id !== owner.accountId || row.user_id !== owner.userId || row.launch_id !== rows[0].launch_id)) return result;
      state = new DatabaseSync(join(codexHome, 'state_5.sqlite'), { readOnly: true });
      history = new DatabaseSync(join(codexHome, 'thread_history_1.sqlite'), { readOnly: true });
      const metadata = state.prepare('SELECT updated_at_ms FROM threads WHERE id = ? AND archived = 0 AND creator_account_id = ? AND creator_user_id = ?');
      const latest = history.prepare('SELECT status, completed_at FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1');
      const time = now();
      for (const row of rows) {
        if (!allowed.has(row.thread_id)) continue;
        const thread = metadata.get(row.thread_id, owner.accountId, owner.userId);
        if (!thread || !Number.isSafeInteger(thread.updated_at_ms) || !Number.isSafeInteger(row.observed_at_ms)) continue;
        // Desktop only rewrites the set when membership changes. Long-running
        // turns also advance the thread index. Bound stale rows after a crash.
        const age = time - Math.max(thread.updated_at_ms, row.observed_at_ms);
        if (age < -5000 || age > 300000) continue;
        const turn = latest.get(row.thread_id);
        if (turn?.status === 'inProgress' && turn.completed_at === null) result.add(row.thread_id);
      }
      return result;
    } catch { return new Set(); }
    finally { history?.close(); state?.close(); desktop?.close(); }
  };
}
