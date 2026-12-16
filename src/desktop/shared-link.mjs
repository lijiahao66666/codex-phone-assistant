import { once } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import WebSocket from 'ws';
import { AppServerClient } from './app-server-client.mjs';

async function endpoint(directory) {
  const uid = process.getuid();
  const privateDir = async path => {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) throw new Error('Insecure shared directory');
  };
  if (!isAbsolute(directory)) throw new Error('Invalid shared directory');
  await privateDir(directory);
  const pidFile = join(directory, 'app.pid');
  const stat = await lstat(pidFile);
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.size > 16) throw new Error('Invalid shared process record');
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  if (!Number.isSafeInteger(pid) || pid < 2 || pid > 2147483647) throw new Error('Invalid shared process');
  process.kill(pid, 0);
  // The bundled CLI may publish a symlink into a per-user socket directory.
  const path = await realpath(join(directory, 'app.sock'));
  await privateDir(dirname(path));
  const target = await lstat(path);
  if (!target.isSocket() || target.uid !== uid || (target.mode & 0o077)) throw new Error('Invalid shared socket');
  return { pid, path };
}

export async function connectSharedDesktop(directory) {
  const { pid, path } = await endpoint(directory);
  const socket = new WebSocket('ws://localhost/rpc', {
    createConnection: () => connect({ path }), perMessageDeflate: false, handshakeTimeout: 1800,
  });
  const client = new AppServerClient({ socket });
  try {
    await once(socket, 'open');
    await client.initialize();
    const diagnostics = await client.request('server/diagnostics', {});
    if (diagnostics?.process?.id !== pid) throw new Error('Desktop process changed');
    const loaded = await client.request('thread/loaded/list', { limit: 1 });
    if (!Array.isArray(loaded?.data) || client.closed) throw new Error('Desktop session unavailable');
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

// Reconnect only the phone subscriber. ChatGPT owns the server and all of its
// tasks; losing a connection never launches an app or retries a user action.
export function watchSharedDesktop(directory, onChange, { interval = 2000, open = connectSharedDesktop } = {}) {
  let current, timer, stopped = false, announced = false;
  const notify = client => {
    if (stopped || (announced && client === current)) return;
    current = client;
    announced = true;
    onChange(client);
  };
  const schedule = () => {
    clearTimeout(timer);
    if (!stopped) { timer = setTimeout(check, interval); timer.unref(); }
  };
  async function check() {
    let client;
    try { client = await open(directory); } catch { /* No shared server yet. */ }
    if (stopped) return client?.close();
    if (!client || client.closed) { notify(null); schedule(); return; }
    client.once('unavailable', () => {
      if (current !== client) return;
      notify(null);
      schedule();
    });
    notify(client);
  }
  void check();
  return { close() { stopped = true; clearTimeout(timer); return current?.close(); } };
}

// A relay capability negotiation belongs to one transport. Replace just the
// connector when Desktop starts/exits; keep the creation journal and the
// queue writer alive. Never switch in the middle of an upload or a reply.
export function switchingConnector(link, create, retryMs = 500) {
  let active, selected, timer, switching, stopped = false, paused = false;
  function start() {
    const candidate = link.current;
    const next = create(candidate);
    next.start();
    active = next;
    selected = candidate;
    link.emit('selected', selected);
  }
  function update() {
    clearTimeout(timer);
    if (switching || stopped || paused || selected === link.current) return;
    switching = (async () => {
      try { await active.beginShutdown(); }
      catch { return; }
      if (stopped) return;
      if (selected === link.current) { active.cancelShutdown(); return; }
      await active.close();
      active = null;
      if (!stopped) start();
    })().catch(() => {
      link.emit('selected', null);
      if (!active && !stopped) {
        active = create(null);
        active.start();
        selected = null;
      }
    }).finally(() => {
      switching = null;
      if (!stopped && !paused && selected !== link.current) timer = setTimeout(update, retryMs);
    });
  }
  return {
    start() {
      if (active || stopped) throw new Error('Connector already started');
      start();
      link.on('change', update);
    },
    async beginShutdown() {
      paused = true;
      try { await switching; await active.beginShutdown(); }
      catch (error) { paused = false; update(); throw error; }
    },
    cancelShutdown() { paused = false; active.cancelShutdown(); update(); },
    async close() {
      stopped = true;
      link.off('change', update);
      clearTimeout(timer);
      await switching;
      await active?.close();
    },
  };
}
