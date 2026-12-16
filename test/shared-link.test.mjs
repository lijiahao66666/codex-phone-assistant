import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, chmod, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { switchingConnector, watchSharedDesktop, connectSharedDesktop } from '../src/desktop/shared-link.mjs';
import { sharedMonitorOptions } from '../src/notifications/shared-monitor.mjs';

test('desktop link only trusts a private socket whose diagnostics match the current PID', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp('/tmp/cpa-shared-');
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  t.after(async () => {
    for (const peer of ws.clients) peer.terminate();
    ws.close(); http.close();
    await rm(dir, { recursive: true, force: true });
  });
  let wrong = true;
  ws.on('connection', peer => peer.on('message', data => {
    const { id, method } = JSON.parse(data);
    if (id === undefined) return;
    const result = method === 'server/diagnostics' ? { process: { id: wrong ? process.pid + 1 : process.pid } } : { data: [] };
    peer.send(JSON.stringify({ id, result }));
  }));
  const path = join(dir, 'app.sock');
  http.listen(path); await once(http, 'listening');
  await chmod(path, 0o600);
  await writeFile(join(dir, 'app.pid'), String(process.pid), { mode: 0o600 });
  await assert.rejects(connectSharedDesktop(dir), /process changed/);
  wrong = false;
  const link = await connectSharedDesktop(dir);
  await link.close();
  assert.equal(http.listening, true);
  await chmod(dir, 0o755);
  await assert.rejects(connectSharedDesktop(dir), /Insecure/);
});

test('watcher discovers a late startup, reports one disconnect, reconnects and only closes its own channel', async t => {
  const changes = [];
  const available = new EventEmitter();
  const second = new EventEmitter();
  second.close = () => { second.closed = true; };
  const clients = [null, null, available, second];
  const watcher = watchSharedDesktop('', client => changes.push(client), { interval: 5, open: async () => clients.shift() });
  t.after(() => watcher.close());
  for (let i = 0; i < 100 && changes.length < 2; i++) await delay(5);
  assert.deepEqual(changes, [null, available]);
  available.emit('unavailable');
  for (let i = 0; i < 100 && changes.length < 4; i++) await delay(5);
  assert.deepEqual(changes, [null, available, null, second]);
  await watcher.close();
  assert.ok(second.closed);
});

test('switching waits for pending writes and never runs two relay connectors', async () => {
  const link = Object.assign(new EventEmitter(), { current: null });
  let busy = true, count = 0;
  const selected = [];
  const connector = switchingConnector(link, client => ({
    start() { count++; assert.equal(count, 1); selected.push(client); },
    async beginShutdown() { if (busy) throw new Error('busy'); },
    async close() { count--; },
  }), 5);
  connector.start();
  link.current = 'shared'; link.emit('change');
  await delay(20);
  assert.deepEqual(selected, [null]);
  busy = false;
  for (let i = 0; i < 100 && selected.length < 2; i++) await delay(5);
  link.current = null; link.emit('change');
  for (let i = 0; i < 100 && selected.length < 3; i++) await delay(5);
  await connector.close();
  assert.deepEqual(selected, [null, 'shared', null]);
  assert.equal(count, 0);
  assert.equal(link.listenerCount('change'), 0);
});

test('shared monitor probes a paged loaded list once and never resumes dormant history', async () => {
  let calls = 0;
  const client = { async request(method, { cursor }) {
    assert.equal(method, 'thread/loaded/list'); calls++;
    return cursor ? { data: ['running'] } : { data: [], nextCursor: 'next' };
  } };
  const options = sharedMonitorOptions(client, { createSession: (id, opts) => ({id, ...opts}) }, { inspect() {} });
  const probe = options.createProbeClient();
  await Promise.all(['running','asleep'].map(id => probe.discover(id)));
  assert.equal(calls, 2);
  assert.deepEqual(options.createSession({conversationId:'running'}), { id:'running', observeOnly:true });
  const passive = options.createSession({conversationId:'asleep'});
  passive.start();
  assert.deepEqual(passive.value.turns, []);
});
