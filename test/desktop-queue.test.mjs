import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopQueue } from '../src/desktop/desktop-queue.mjs';
import { openDesktopThread } from '../src/desktop/open-thread.mjs';

function fixture(t) {
  const id = randomUUID(), home = mkdtempSync(join(tmpdir(), 'queue-intent-'));
  const settings = new DatabaseSync(join(home, '.codex-global-state.sqlite'));
  const state = new DatabaseSync(join(home, 'state_5.sqlite'));
  t.after(() => { settings.close(); state.close(); rmSync(home, { recursive: true, force: true }); });
  const scope = 'electron-owner-atoms:' + createHash('sha256').update(JSON.stringify(['user','account'])).digest('hex');
  settings.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)');
  settings.prepare('INSERT INTO settings VALUES (?,?,?)').run(scope, 'local-document-identity', JSON.stringify({userId:'user',accountId:'account'}));
  state.exec('CREATE TABLE threads(id TEXT, source TEXT, archived INTEGER, creator_account_id TEXT, creator_user_id TEXT, thread_source TEXT, model TEXT, reasoning_effort TEXT, attached_thread_parent_id TEXT)');
  state.prepare("INSERT INTO threads VALUES (?, 'vscode', 0, 'account', 'user', 'user', NULL, NULL, NULL)").run(id);
  const items = [], wakes = [], methods = [];
  const owner = { state:'ready', client:{ async request(method, params) {
    methods.push(method);
    if (method === 'thread/queue/list') return { data:items };
    assert.equal(method,'thread/queue/add');
    const queuedSubmission = { id:randomUUID(), ...params };
    items.push(queuedSubmission);
    return { queuedSubmission };
  } } };
  const journal = { listThreadIds: () => [], threadWritePending: () => false, recoveryPending: () => false };
  const queue = createDesktopQueue({ owner, codexHome:home, hostId:randomUUID(), journal, wake:async thread => wakes.push(thread) });
  return { id, queue, state, settings, items, wakes, methods, owner, journal };
}

test('Desktop wake uses a validated ID and never passes message contents to open', async () => {
  const id = randomUUID(), calls = [];
  const opts = { wakeQueued:true, platform:'darwin', execute:async (...args) => calls.push(args) };
  await openDesktopThread(id, opts);
  await assert.rejects(openDesktopThread(id + '?message=text', opts));
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],'open');
  assert.deepEqual(calls[0][1],['-g','-a','/Applications/ChatGPT.app','codex://threads/wake/' + id]);
  assert.equal(calls[0][2].shell,false);
});

test('idle and active Desktop submissions use only the queue and reject a second pending copy', async t => {
  const f = fixture(t);
  const op = randomUUID();
  await f.queue.enqueue(f.id,'one',{ clientUserMessageId:op });
  await assert.rejects(f.queue.enqueue(f.id,'one'),{code:'unavailable'});
  await assert.rejects(f.queue.enqueue(f.id,'different',{clientUserMessageId:op}),{code:'unavailable'});
  assert.deepEqual(f.wakes,[f.id]);
  assert.equal(f.items.length,1);
  assert.equal(f.items[0].clientUserMessageId,op);
  assert.equal(f.methods.filter(m=>m==='thread/queue/add').length,1);
});

test('a lost enqueue reply is reconciled only by the exact client operation, without a retry', async t => {
  for (const persisted of [true,false]) {
    const f = fixture(t), request = f.owner.client.request;
    let count = 0;
    f.owner.client.request = async (method, params) => {
      if (method !== 'thread/queue/add') return request(method,params);
      count++;
      if (persisted) await request(method,params);
      throw new Error('timeout');
    };
    const send = f.queue.enqueue(f.id,'one');
    if (persisted) await send;
    else await assert.rejects(send,{code:'outcome-unknown'});
    assert.equal(count,1);
    assert.equal(f.wakes.length,persisted ? 1 : 0);
  }
});

test('cancelling one request during queue inspection prevents enqueue without closing the stream', async t => {
  const f = fixture(t);
  const session = f.queue.createSession(f.id);
  session.status = 'ready';
  let cancelled = false;
  const request = f.owner.client.request;
  f.owner.client.request = async (...args) => {
    const result = await request(...args);
    cancelled = true;
    return result;
  };
  await assert.rejects(session.sendText('cancel me', { isCancelled: () => cancelled }), { code: 'unavailable' });
  assert.deepEqual(f.methods, ['thread/queue/list']);
  assert.equal(session.status, 'ready');
  assert.equal(f.wakes.length, 0);
  await session.close();
});

test('selection alone cannot grant queue permission after archive, account change, or device cancellation', async t => {
  const f = fixture(t);
  await f.queue.recover(f.id);
  await assert.rejects(f.queue.enqueue(f.id,'one',{isCancelled:()=>true}),{code:'unavailable'});
  f.journal.recoveryPending = () => true;
  await assert.rejects(f.queue.enqueue(f.id,'one'),{code:'unavailable'});
  f.journal.recoveryPending = () => false;
  for (const sql of ["archived=1", "archived=0,creator_user_id='other'", "creator_user_id='user',attached_thread_parent_id='hidden'"]) {
    f.state.exec('UPDATE threads SET '+sql);
    await assert.rejects(f.queue.enqueue(f.id,'one'),{code:'unavailable'});
  }
  f.state.exec('UPDATE threads SET attached_thread_parent_id=NULL');
  const request = f.owner.client.request;
  f.owner.client.request = async (...args) => { f.settings.exec('DELETE FROM settings'); return request(...args); };
  await assert.rejects(f.queue.enqueue(f.id,'one'),{code:'unavailable'});
  assert.equal(f.items.length,0);
  assert.equal(f.wakes.length,0);
});
