import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createActiveChatReader } from '../src/desktop/active-chat-turns.mjs';
import { SidebarStatus } from '../src/desktop/sidebar-status.mjs';

function fixture(t) {
  const codexHome = mkdtempSync(join(tmpdir(), 'desktop-active-'));
  mkdirSync(join(codexHome, 'sqlite'));
  const settings = new DatabaseSync(join(codexHome, '.codex-global-state.sqlite'));
  const desktop = new DatabaseSync(join(codexHome, 'sqlite/codex.db'));
  const state = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  const history = new DatabaseSync(join(codexHome, 'thread_history_1.sqlite'));
  t.after(() => { for (const db of [settings, desktop, state, history]) db.close(); rmSync(codexHome, { recursive: true, force: true }); });
  settings.exec('CREATE TABLE settings(scope,key,value)');
  desktop.exec('CREATE TABLE active_chat_turns(profile, account_id, user_id, thread_id, launch_id, observed_at_ms)');
  state.exec('CREATE TABLE threads(id, archived, creator_account_id, creator_user_id, updated_at_ms)');
  history.exec('CREATE TABLE thread_turns(thread_id, status, completed_at, rollout_ordinal)');
  const identity = { accountId: 'account', userId: 'user' };
  const scope = 'electron-owner-atoms:' + createHash('sha256').update(JSON.stringify(['user', 'account'])).digest('hex');
  settings.prepare("INSERT INTO settings VALUES (?, 'local-document-identity', ?)").run(scope, JSON.stringify(identity));
  writeFileSync(join(codexHome, '.codex-global-state.json'), JSON.stringify({ [scope]: { 'local-document-identity': identity } }));
  let now = 1700000000000;
  const add = id => {
    desktop.prepare("INSERT INTO active_chat_turns VALUES ('desktop','account','user',?,'launch',?)").run(id, now);
    state.prepare("INSERT INTO threads VALUES (?,0,'account','user',?)").run(id, now);
    history.prepare("INSERT INTO thread_turns VALUES (?,'inProgress',NULL,1)").run(id);
  };
  const read = createActiveChatReader({ codexHome, profile: 'desktop', now: () => now });
  return { read, add, settings, desktop, state, history, advance: ms => now += ms };
}

test('only authorized, current, still-running desktop tasks appear, even as a stale active set outlives a completed turn', t => {
  const f = fixture(t);
  for (const id of ['live', 'hidden', 'archived', 'foreign', 'done', 'other-profile']) f.add(id);
  f.state.exec("UPDATE threads SET archived=1 WHERE id='archived'; UPDATE threads SET creator_user_id='other' WHERE id='foreign'");
  f.desktop.exec("UPDATE active_chat_turns SET profile='different' WHERE thread_id='other-profile'");
  f.history.exec("INSERT INTO thread_turns VALUES ('done','completed',1700000000,2)");
  const allowed = new Set(['live', 'archived', 'foreign', 'done', 'other-profile']);
  assert.deepEqual([...f.read(allowed)], ['live']);
  f.advance(360000);
  assert.equal(f.read(allowed).size, 0);
  f.state.exec("UPDATE threads SET updated_at_ms=updated_at_ms+360000 WHERE id='live'");
  assert.deepEqual([...f.read(allowed)], ['live'], 'recent activity keeps a long-running turn visible');
  f.settings.exec('DELETE FROM settings');
  assert.equal(f.read(allowed).size, 0, 'a stale JSON identity cannot override an existing SQLite store');
});

test('ambiguous launch and identity samples cannot authorize a spinner', t => {
  const f = fixture(t); f.add('one'); f.add('two');
  const allowed = new Set(['one', 'two']);
  f.desktop.exec("UPDATE active_chat_turns SET launch_id='old' WHERE thread_id='two'");
  assert.equal(f.read(allowed).size, 0);
  f.desktop.exec("UPDATE active_chat_turns SET launch_id='launch', account_id='foreign'");
  assert.equal(f.read(allowed).size, 0);
  f.desktop.exec("UPDATE active_chat_turns SET account_id='account'");
  f.settings.exec("UPDATE settings SET scope='electron-owner-atoms:wrong'");
  assert.equal(f.read(allowed).size, 0);
});

test('IPC-offline sidebar sends folded-project activity then explicitly retracts it when the task ends', async t => {
  const f = fixture(t); f.add('folded'); f.add('private');
  const sidebar = new SidebarStatus({ readActive: f.read, createClient: () => ({ async connect() { throw new Error('offline'); }, async close() {} }) });
  t.after(() => sidebar.close());
  const snapshots = [];
  sidebar.on('change', () => snapshots.push(sidebar.snapshot()));
  await sidebar.updateAndWait(['visible'], 750, new Set(), new Set(['visible','folded']));
  assert.deepEqual(snapshots, [{ visible: 'unknown', folded: 'active' }]);
  f.desktop.exec("DELETE FROM active_chat_turns WHERE thread_id='folded'");
  sidebar.refreshActive();
  assert.deepEqual(snapshots.at(-1), { visible: 'unknown', folded: 'unknown' });
  assert.equal(sidebar.get('private'), 'unknown');
  await sidebar.close();
  assert.deepEqual(sidebar.snapshot(), {});
});
