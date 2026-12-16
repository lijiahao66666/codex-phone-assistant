import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepareWindowsSharedQueue, createDesktopQueue, supportsDesktopQueue } from '../src/desktop/desktop-queue.mjs';

function fixture(t) {
  const root = String.raw`D:\Program Files\WindowsApps\OpenAI.Codex_123\app`;
  const codexHome = mkdtempSync(join(tmpdir(), 'win-queue-'));
  const id = randomUUID(), launches = [], methods = [], entries = [];
  const settings = new DatabaseSync(join(codexHome, '.codex-global-state.sqlite'));
  const db = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  const scope = 'electron-owner-atoms:' + createHash('sha256').update('["user","account"]').digest('hex');
  settings.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)');
  settings.prepare('INSERT INTO settings VALUES (?,?,?)').run(scope, 'local-document-identity', JSON.stringify({ userId: 'user', accountId: 'account' }));
  db.exec('CREATE TABLE threads(id TEXT, source TEXT, archived INTEGER, creator_account_id TEXT, creator_user_id TEXT, thread_source TEXT, model TEXT, reasoning_effort TEXT, attached_thread_parent_id TEXT)');
  db.prepare("INSERT INTO threads VALUES (?, 'vscode', 0, 'account', 'user', 'user', NULL, NULL, NULL)").run(id);
  settings.close(); db.close();
  writeFileSync(join(codexHome, 'queue_1.sqlite'), '');
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));

  const binary = win32.join(root, 'resources', 'codex.exe');
  const owner = { state: 'ready', options: { binary }, client: {
    child: { spawnfile: binary.toUpperCase() },
    async request(method, params) {
      methods.push(method);
      if (method === 'thread/queue/list') return { data: entries };
      assert.equal(method, 'thread/queue/add');
      const item = { id: randomUUID(), ...params };
      entries.push(item);
      return { queuedSubmission: item };
    },
  } };
  const windows = {
    executable: win32.join(root, 'Codex.exe'),
    isFile: () => true,
    launch(...args) {
      launches.push(args);
      const child = Object.assign(new EventEmitter(), { unref() {} });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  };
  const options = { owner, codexHome, platform: 'win32', windows, hostId: randomUUID(),
    journal: { listThreadIds: () => [], threadWritePending: () => false, recoveryPending: () => false } };
  const detect = (code = 'ENOENT') => supportsDesktopQueue({ ...options, createClient: () => ({
    async connect() { if (code) throw Object.assign(new Error(), { code }); }, close() {},
  }) });
  return { id, options, owner, windows, launches, methods, detect };
}

test('Windows prefers live IPC and probes only an absent IPC endpoint with a matching Desktop install', async t => {
  const f = fixture(t);
  for (const code of [null, 'EACCES', 'ETIMEDOUT', 'EPERM']) assert.equal(await f.detect(code), false);
  assert.deepEqual(f.methods, []);
  assert.equal(await f.detect(), true);
  assert.deepEqual(f.methods, ['thread/queue/list']);
  f.owner.client.request = async () => { throw { rpcError: { message: 'unknown method' } }; };
  assert.equal(await f.detect(), false);
  f.owner.client.request = async (_, { threadId }) => { throw { rpcError: { message: 'no rollout found for thread id ' + threadId } }; };
  assert.equal(await f.detect('ECONNREFUSED'), true);
  assert.deepEqual(f.launches, []);
});

test('Windows never chooses an unrelated protocol handler, a different CLI, or an incomplete installation', async t => {
  const f = fixture(t), original = f.windows.executable;
  for (const executable of ['', 'Codex.exe', 'D:\\Other\\Codex.exe', original.replace('Codex.exe', 'Other.exe')]) {
    f.windows.executable = executable;
    assert.equal(await f.detect(), false);
  }
  f.windows.executable = original;
  f.windows.isFile = path => !path.endsWith('app.asar');
  assert.equal(await f.detect(), false);
  f.windows.isFile = () => true;
  f.owner.client.child.spawnfile = 'D:\\Other\\codex.exe';
  assert.equal(await f.detect(), false);
  f.owner.options.binary = f.owner.client.child.spawnfile;
  assert.equal(await f.detect(), false);
  assert.deepEqual(f.methods, []);
  assert.deepEqual(f.launches, []);
});

test('Windows sends a single wake URI to the exact Desktop executable without exposing the message', async t => {
  const f = fixture(t);
  f.windows.executable = f.windows.executable.replace('Codex.exe', 'ChatGPT.exe');
  const queue = createDesktopQueue(f.options);
  await assert.rejects(queue.enqueue(f.id + '?prompt=forged', 'message'), { code: 'unavailable' });
  await queue.enqueue(f.id, 'hello & | " %PATH%');
  assert.deepEqual(f.methods, ['thread/queue/list', 'thread/queue/add']);
  assert.equal(f.launches.length, 1);
  const [target, args, opts] = f.launches[0];
  assert.equal(target, f.windows.executable);
  assert.deepEqual(args, ['codex://threads/wake/' + f.id]);
  assert.equal(opts.shell, false);
});

test('losing the selected Windows installation before dispatch prevents queue/add', async t => {
  const f = fixture(t), queue = createDesktopQueue(f.options);
  f.windows.isFile = () => false;
  await assert.rejects(queue.enqueue(f.id, 'message'), { code: 'unavailable' });
  assert.ok(!f.methods.includes('thread/queue/add'));
  assert.deepEqual(f.launches, []);
});

test('verified Windows sharing works after an IPC-first startup before the queue file exists', async t => {
  const { options, detect, id, methods, launches } = fixture(t);
  assert.equal(await detect(null), false);
  rmSync(join(options.codexHome, 'queue_1.sqlite'));
  assert.equal(await detect(), false);
  const seen = [];
  const client = { async request(method) { seen.push(method); return { data: [] }; } };
  const queue = await prepareWindowsSharedQueue(options, client);
  assert.ok(queue);
  assert.equal(queue.inspect(id).phone, false);
  assert.deepEqual(seen, ['thread/queue/list']);
  assert.deepEqual(methods, ['thread/queue/list']);
  assert.deepEqual(launches, []);
});

test('Windows sharing requires a live shared server, the matching installation, identity and queue support on both sides', async t => {
  const { options, methods, owner } = fixture(t);
  const good = { request: async () => ({ data: [] }) };
  assert.equal(await prepareWindowsSharedQueue(options, { ...good, closed: true }), null);
  const exe = options.windows.executable;
  options.windows.executable = 'C:\\Other\\ChatGPT.exe';
  assert.equal(await prepareWindowsSharedQueue(options, good), null);
  options.windows.executable = exe;
  assert.deepEqual(methods, []);
  assert.equal(await prepareWindowsSharedQueue(options, { request: async () => ({}) }), null);
  const request = owner.client.request;
  owner.client.request = async () => { throw new Error('unsupported'); };
  assert.equal(await prepareWindowsSharedQueue(options, good), null);
  owner.client.request = request;
  const settings = new DatabaseSync(join(options.codexHome, '.codex-global-state.sqlite'));
  settings.exec('DELETE FROM settings');
  settings.close();
  assert.equal(await prepareWindowsSharedQueue(options, good), null);
});
