import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { sharedOnlyConnector, windowsSharedConnector } from '../src/pairing/paired-connector.mjs';

function fixture(t, router, retryOwner) {
  const link = Object.assign(new EventEmitter(), { current: null });
  const created = [], selected = [];
  let active = 0;
  link.on('selected', client => selected.push(client));
  const result = {
    created, selected, link, busy: false,
    set(client) { link.current = client; link.emit('change'); },
  };
  result.connector = windowsSharedConnector(link, router, (client, activeRouter) => ({
    start() {
      assert.equal(++active, 1);
      created.push({ client, router: activeRouter, queue: activeRouter?.desktopQueue });
    },
    async beginShutdown() { if (result.busy) throw new Error('active write'); },
    cancelShutdown() {},
    async close() { active--; },
  }), { retryOwner, retryMs: 5 });
  t.after(async () => {
    await result.connector.close();
    assert.equal(active, 0);
    assert.equal(link.listenerCount('change'), 0);
  });
  return result;
}

async function until(check) {
  for (let i = 0; i < 200 && !check(); ++i) await delay(10);
  assert.ok(check());
}

test('shared-only connector stays offline until a shared desktop is available', async t => {
  const link = Object.assign(new EventEmitter(), { current: null });
  const selected = [], created = [];
  link.on('selected', client => selected.push(client));
  const connector = sharedOnlyConnector(link, client => ({
    start() { created.push(client); },
    async close() { this.closed = true; },
  }));
  t.after(() => connector.close());
  connector.start();
  assert.deepEqual(selected, [null]);
  assert.deepEqual(created, []);

  const client = {};
  link.current = client;
  link.emit('change');
  await until(() => created.length === 1);
  assert.equal(created[0], client);
  assert.equal(selected.at(-1), client);

  link.current = null;
  link.emit('change');
  await until(() => selected.at(-1) === null);
  assert.equal(created.length, 1);
});

test('a late Windows desktop can replace initial IPC without losing the journal or switching during a write', async t => {
  const ipc = {}, queue = {}, journal = {}, client = {};
  let attempts = 0;
  const router = {
    desktopQueue: null, createdThreadOwner: ipc, historicalThreadOwner: ipc, journal,
    async prepareSharedQueue() {
      if (!attempts++) throw new Error('identity not ready');
      return queue;
    },
  };
  const f = fixture(t, router);
  f.connector.start();
  f.busy = true;
  const pending = once(f.link, 'shared-pending');
  f.set(client);
  await pending;
  assert.deepEqual(f.selected, [null]);
  assert.equal(router.createdThreadOwner, ipc);
  f.busy = false;
  await until(() => f.selected.at(-1) === client);
  await until(() => attempts >= 2);
  for (const key of ['desktopQueue', 'createdThreadOwner', 'historicalThreadOwner']) assert.equal(router[key], queue);
  assert.equal(f.created[0].router, router);
  f.set(null);
  await until(() => f.selected.length === 3);
  assert.equal(router.journal, journal);
  assert.equal(router.desktopQueue, null);
  assert.equal(router.createdThreadOwner, ipc);
  assert.equal(router.historicalThreadOwner, ipc);
  assert.deepEqual(f.selected, [null, client, null]);
});

test('Windows reuses an in-flight runtime start when a replacement pipe arrives', async t => {
  let release, count = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const old = {}, current = {}, queue = {}, fallback = {};
  const probed = [];
  const router = { desktopQueue: fallback, async prepareSharedQueue(client) { probed.push(client); return queue; } };
  const f = fixture(t, undefined, async () => { count++; await gate; return router; });
  f.link.current = old;
  f.connector.start();
  await until(() => count === 1);
  f.set(null);
  f.set(current);
  release();
  await until(() => f.selected.at(-1) === current);
  assert.equal(count, 1);
  assert.equal(probed.length, 1);
  assert.equal(probed[0], current);
  assert.equal(f.created[0].queue, queue);
  f.set(null);
  await until(() => f.selected.length === 3);
  assert.equal(router.desktopQueue, fallback);
});

test('a closed Windows connection cannot win a late capability probe', async t => {
  let release, started;
  const start = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const router = { desktopQueue: null, async prepareSharedQueue() { started(); await gate; return {}; } };
  const f = fixture(t, router);
  f.connector.start();
  f.set({});
  await start;
  f.set(null);
  release();
  await delay(20);
  assert.deepEqual(f.selected, [null]);
  assert.equal(router.desktopQueue, null);
});
