import { EventEmitter, once } from 'node:events';
import { connect } from 'node:net';
import { AppServerClient } from './app-server-client.mjs';

// The desktop launcher accepts only connections from this Windows user.
// The phone connector never receives the desktop server's bearer token.
export async function connectWindowsDesktop(name, { dial = connect, timeout = 2500 } = {}) {
  if (!/^codex-phone-[0-9a-f]{32}$/.test(name) || typeof name !== 'string') throw new Error('Invalid pipe name');
  const pipe = dial({ path: '\\\\.\\pipe\\' + name });
  const wire = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 0,
    send(line) {
      if (pipe.destroyed || !pipe.writable || /[\r\n]/.test(line)) throw new Error('Desktop disconnected');
      pipe.write(line + '\n');
    },
    terminate() { pipe.destroy(); },
  });
  const client = new AppServerClient({ socket: wire });
  const ready = once(wire, 'ready');
  const timer = setTimeout(() => pipe.destroy(new Error('Desktop pipe timeout')), timeout);
  let buffer = '';
  pipe.setEncoding('utf8');
  pipe.on('error', error => wire.emit('error', error));
  pipe.once('close', () => {
    if (!wire.readyState) wire.emit('error', new Error('Desktop pipe closed before handshake'));
    wire.readyState = 3;
    wire.emit('close');
  });
  pipe.on('data', data => {
    buffer += data;
    let pos;
    while ((pos = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, pos).trimEnd();
      buffer = buffer.slice(pos + 1);
      if (wire.readyState === 0) {
        let pid;
        try { if (line.length <= 128) pid = JSON.parse(line)?.pid; } catch { /* invalid hello */ }
        if (!Number.isSafeInteger(pid) || pid < 2 || pid > 0xffffffff) return pipe.destroy(new Error('Invalid desktop process'));
        wire.readyState = 1;
        wire.emit('ready', pid);
      } else if (line) wire.emit('message', line);
    }
    if (buffer.length > (wire.readyState ? 64 * 1024 * 1024 : 128)) pipe.destroy(new Error('Invalid desktop frame'));
  });
  try {
    const [pid] = await ready;
    clearTimeout(timer);
    await client.initialize();
    const diagnostics = await client.request('server/diagnostics', {});
    if (diagnostics?.process?.id !== pid) throw new Error('Desktop process changed');
    const loaded = await client.request('thread/loaded/list', { limit: 1 });
    if (!Array.isArray(loaded?.data) || client.closed) throw new Error('Desktop session unavailable');
    return client;
  } catch (error) {
    await client.close();
    throw error;
  } finally { clearTimeout(timer); }
}
