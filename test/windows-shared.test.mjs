import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, connect } from 'node:net';
import { createInterface } from 'node:readline';
import { connectWindowsDesktop } from '../src/desktop/windows-shared.mjs';

const name = 'codex-phone-' + '1'.repeat(32);

async function endpoint(t, accept) {
  const peers = new Set();
  const server = createServer(socket => {
    peers.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => peers.delete(socket));
    accept(socket);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of peers) socket.destroy();
    server.close();
  });
  return ({ path }) => {
    assert.equal(path, '\\\\.\\pipe\\' + name);
    return connect(server.address().port, '127.0.0.1');
  };
}

test('Windows pipe handles split frames, UTF-8, reconnects and server identity', async t => {
  const methods = [];
  const dial = await endpoint(t, socket => {
    socket.write('{"p');
    socket.write('id":140}\r\n');
    const lines = createInterface({ input: socket });
    lines.on('line', line => {
      const { id, method } = JSON.parse(line);
      methods.push(method);
      if (!id) return;
      const result = method === 'server/diagnostics' ? { process: { id: 140 } }
        : method === 'thread/loaded/list' ? { data: [] } : { status: '正在等待回答' };
      const frame = Buffer.from(JSON.stringify({ id, result }) + '\n');
      socket.write(frame.subarray(0, -7));
      socket.write(frame.subarray(-7));
    });
  });
  for (let i = 0; i < 2; i++) {
    const client = await connectWindowsDesktop(name, { dial });
    assert.deepEqual(await client.request('status', {}), { status: '正在等待回答' });
    await client.close();
    assert.equal(client.closed, true);
  }
  assert.deepEqual(methods, Array(2).fill(['initialize','initialized','server/diagnostics','thread/loaded/list','status']).flat());
});

test('Windows pipe rejects other names, missing PID, stale PID and blocked handshakes', async t => {
  for (const bad of ['codex-ipc', '../other', name + '/nested', '', null]) {
    await assert.rejects(connectWindowsDesktop(bad, { dial: () => assert.fail('unexpected connection') }), /Invalid pipe name/);
  }
  for (const hello of ['bogus', '{"pid":-1}', '{"pid":"10"}']) {
    const dial = await endpoint(t, s => s.write(hello + '\n'));
    await assert.rejects(connectWindowsDesktop(name, { dial }), /Invalid desktop process/);
  }
  const silent = await endpoint(t, () => {});
  await assert.rejects(connectWindowsDesktop(name, { dial: silent, timeout: 50 }), /timeout/);
  const stale = await endpoint(t, s => {
    s.write('{"pid":11}\n');
    createInterface({ input: s }).on('line', line => {
      const { id } = JSON.parse(line);
      if (id) s.write(JSON.stringify({ id, result: { process: { id: 12 } } }) + '\n');
    });
  });
  await assert.rejects(connectWindowsDesktop(name, { dial: stale }), /process changed/);
});

test('losing Windows pipe while sending produces only one write and invalidates the session', async t => {
  let writes = 0;
  const dial = await endpoint(t, socket => {
    socket.write('{"pid":77}\n');
    createInterface({ input: socket }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (method === 'thread/queue/add') { writes++; socket.end(); return; }
      if (id) socket.write(JSON.stringify({ id, result: { process: { id: 77 }, data: [] } }) + '\n');
    });
  });
  const client = await connectWindowsDesktop(name, { dial });
  const gone = once(client, 'unavailable');
  await assert.rejects(client.request('thread/queue/add', {}));
  await gone;
  assert.equal(client.closed, true);
  assert.equal(writes, 1);
});
