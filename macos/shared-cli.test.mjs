import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const macTest = (name, fn) => test(name, { skip: process.platform !== 'darwin', timeout: 30000 }, fn);
const args = ['-c', 'features.code_mode_host=true', 'app-server', '--analytics-default-enabled', '-c', 'test="保留 空格"'];

function fixture(t) {
  const root = mkdtempSync('/private/tmp/cpa-cli-');
  const dir = root + '/shared';
  const runtime = root + '/runtime';
  const launcher = runtime + '/shared-cli';
  const fake = runtime + '/fake';
  const children = new Set();
  t.after(async () => {
    for (const ch of children) {
      if (ch.exitCode !== null || ch.signalCode !== null) continue;
      ch.kill('SIGTERM');
      await once(ch, 'exit');
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(runtime); mkdirSync(dir, { mode: 0o700 });
  symlinkSync(process.execPath, root + '/node');
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), runtime + '/node_modules');
  const script = readFileSync(new URL('shared-cli', import.meta.url), 'utf8');
  writeFileSync(launcher, script.replace(/^cli=.*$/m, 'cli=' + fake), { mode: 0o755 });
  copyFileSync(new URL('shared-cli.mjs', import.meta.url), launcher + '.mjs');
  writeFileSync(fake, '#!/bin/sh\nexec "' + root + '/node" "' + fake + '.mjs" "$@"\n', { mode: 0o755 });
  writeFileSync(fake + '.mjs', `
    import { createServer } from 'node:http';
    import { chmodSync, symlinkSync } from 'node:fs';
    import { WebSocketServer } from 'ws';
    const args = process.argv.slice(2);
    if (args.at(-2) !== '--listen') {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      console.log(JSON.stringify({args,raw:Buffer.concat(chunks).toString()}));
      process.exit(0);
    }
    if (process.env.FAIL_START) process.exit(1);
    const path = args.pop().slice(7);
    args.pop();
    process.umask(0o077);
    const server = createServer();
    const wss = new WebSocketServer({server});
    wss.on('connection', ws => ws.on('message', bytes => {
      if (bytes.toString()==='disconnect') return ws.close();
      ws.send(JSON.stringify({args,pid:process.pid,raw:bytes.toString()}));
    }));
    symlinkSync(path+'.real',path);
    setTimeout(() => {
      server.listen(path+'.real', () => chmodSync(path+'.real',0o600));
    }, 90);
  `);
  function start(argv = args, env = {}) {
    const ch = spawn(launcher, argv, { cwd: root, env: { PATH: '/usr/bin:/bin', CODEX_PHONE_SHARED_DIR: dir, ...env } });
    children.add(ch);
    const lines = createInterface({ input: ch.stdout })[Symbol.asyncIterator]();
    const stderr = [];
    ch.stderr.on('data', b => stderr.push(b));
    const exit = once(ch, 'exit').then(([code]) => {
      assert.equal(Buffer.concat(stderr).toString(), '');
      return code;
    });
    return { ch, exit, read: async () => JSON.parse((await lines.next()).value) };
  }
  return { dir, start };
}

macTest('mac launcher keeps original args and joins the same server through desktop stdio and the private socket', async t => {
  const { dir, start } = fixture(t);
  const desktop = start();
  desktop.ch.stdin.write('{"probe":"测试');
  desktop.ch.stdin.write('"}\r\nsecond\n');
  const first = await desktop.read();
  assert.deepEqual(first.args, args);
  assert.equal(first.raw, '{"probe":"测试"}');
  assert.equal((await desktop.read()).raw, 'second');
  assert.equal(readFileSync(dir + '/app.pid', 'utf8'), first.pid + '\n');
  const phone = new WebSocket('ws+unix://localhost' + dir + '/app.sock:/rpc');
  t.after(() => phone.terminate());
  await once(phone, 'open');
  phone.send('phone');
  const [message] = await once(phone, 'message');
  assert.deepEqual(JSON.parse(message), { args, pid: first.pid, raw: 'phone' });
  phone.close();
  await once(phone, 'close');
  const other = start();
  other.ch.stdin.end('unchanged');
  assert.deepEqual(await other.read(), { args, raw: 'unchanged' });
  assert.equal(await other.exit, 0);
  assert.equal(readFileSync(dir + '/app.pid', 'utf8'), first.pid + '\n');
  desktop.ch.stdin.write('still here\n');
  assert.equal((await desktop.read()).pid, first.pid);
  desktop.ch.stdin.end();
  assert.equal(await desktop.exit, 0);
  assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' });
  assert.deepEqual(readdirSync(dir), ['app.sock.real']);
});

macTest('mac launcher never intercepts other CLI calls or an explicitly selected transport', async t => {
  const { dir, start } = fixture(t);
  for (const argv of [['--version'], ['app-server','daemon','version'], ['app-server','--startup-oauth'], ['exec','app-server'], ['app-server','--stdio']]) {
    const run = start(argv);
    run.ch.stdin.end('direct');
    assert.deepEqual(await run.read(), { args: argv, raw: 'direct' });
    assert.equal(await run.exit, 0);
    assert.deepEqual(readdirSync(dir), []);
  }
});

macTest('mac launcher falls back before consuming input when launch fails or the directory is not private', async t => {
  const { dir, start } = fixture(t);
  for (const fail of [true, false]) {
    if (!fail) chmodSync(dir, 0o755);
    const run = start(args, fail ? { FAIL_START: '1' } : {});
    run.ch.stdin.end('before\nafter\n');
    assert.deepEqual(await run.read(), { args, raw: 'before\nafter\n' });
    assert.equal(await run.exit, 0);
    assert.deepEqual(readdirSync(dir), []);
  }
});

macTest('mac launcher never retries after a live channel drops and removes owned files on termination', async t => {
  for (const terminate of [false, true]) {
    const { dir, start } = fixture(t);
    const run = start();
    run.ch.stdin.write('first\n');
    const { pid } = await run.read();
    if (terminate) run.ch.kill('SIGTERM');
    else run.ch.stdin.write('disconnect\n');
    assert.equal(await run.exit, terminate ? 0 : 1);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(dir+'/app.pid'), false);
    assert.equal(existsSync(dir+'/app.sock'), false);
  }
});
