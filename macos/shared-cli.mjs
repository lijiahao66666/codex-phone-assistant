// Run as a child of ChatGPT, never as a child of the phone connector.
// Keep desktop RPC bytes off disk and forward the original CLI configuration.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [cli, ...args] = process.argv.slice(2);
const dir = process.env.CODEX_PHONE_SHARED_DIR;
delete process.env.CODEX_PHONE_SHARED_DIR;
const socket = join(dir, 'app.sock');
const pidFile = join(dir, 'app.pid');
const lock = join(dir, 'launcher.lock');
const uid = process.getuid();
let child, client, locked = false, stopping = false;
let socketInode;

function privateDirectory(path) {
  const st = lstatSync(path);
  return st.isDirectory() && st.uid === uid && (st.mode & 0o777) === 0o700;
}

function dead(pid) {
  if (!/^[1-9]\d*$/.test(pid)) return false;
  try { process.kill(Number(pid), 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function claim() {
  if (!isAbsolute(dir) || !privateDirectory(dir)) return false;
  try { symlinkSync(String(process.pid), lock); }
  catch (error) {
    if (error.code !== 'EEXIST' || !dead(readlinkSync(lock))) return false;
    unlinkSync(lock);
    symlinkSync(String(process.pid), lock);
  }
  locked = true;
  const pid = lstatSync(pidFile, { throwIfNoEntry: false });
  const endpoint = lstatSync(socket, { throwIfNoEntry: false });
  if (!pid) return !endpoint;
  // Do not attach the desktop to an existing listener or remove a live socket.
  if (!pid.isFile() || pid.uid !== uid || pid.size > 16 || !dead(readFileSync(pidFile, 'utf8').trim())) return false;
  if (endpoint) {
    if (endpoint.uid !== uid || !(endpoint.isSocket() || endpoint.isSymbolicLink())) return false;
    unlinkSync(socket);
  }
  unlinkSync(pidFile);
  return true;
}

function release() {
  if (!locked) return;
  locked = false;
  try { if (readlinkSync(lock) !== String(process.pid)) return; } catch { return; }
  try { if (socketInode && lstatSync(socket).ino === socketInode) unlinkSync(socket); } catch {}
  try { if (child?.pid && readFileSync(pidFile, 'utf8').trim() === String(child.pid)) unlinkSync(pidFile); } catch {}
  try { unlinkSync(lock); } catch {}
}

async function openDesktopChannel() {
  if (!claim()) throw new Error();
  const { WebSocket } = await import('ws');
  if (stopping) throw new Error();
  child = spawn(cli, [...args, '--listen', 'unix://' + socket], { stdio: 'ignore' });
  await once(child, 'spawn');
  for (let i = 0; i < 120; i++) {
    if (stopping || child.exitCode != null || child.signalCode != null) throw new Error();
    const entry = lstatSync(socket, { throwIfNoEntry: false });
    if (entry) {
      // Codex can redirect a Unix path to a hashed socket in its private directory.
      let actual;
      try { actual = realpathSync(socket); }
      catch (error) {
        // A symlink may be published slightly ahead of the listening socket.
        if (error.code !== 'ENOENT') throw error;
        await delay(40);
        continue;
      }
      const target = lstatSync(actual);
      if (entry.uid !== uid || !privateDirectory(dirname(actual)) || !target.isSocket() ||
          target.uid !== uid || (target.mode & 0o077)) throw new Error();
      socketInode = entry.ino;
      client = new WebSocket('ws://localhost/rpc', {
        createConnection: () => connect({ path: actual }),
        handshakeTimeout: 1500, perMessageDeflate: false,
      });
      try { await once(client, 'open'); }
      catch (error) {
        if (error.code !== 'ECONNREFUSED') throw error;
        await delay(40);
        continue;
      }
      const tmp = pidFile + '.' + process.pid;
      writeFileSync(tmp, child.pid + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, pidFile);
      return;
    }
    await delay(40);
  }
  throw new Error();
}

async function stopChild() {
  client?.terminate();
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 1800);
  try { await exited; } finally { clearTimeout(timeout); }
}
async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  try { await stopChild(); } finally { release(); process.exit(code); }
}

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown(0));
process.once('exit', release);

function bridge() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', line => {
    if (!line.trim() || stopping) return;
    if (client.readyState !== client.OPEN) return void shutdown(1);
    client.send(line, error => {
      if (error) void shutdown(1);
      else if (!stopping && client.bufferedAmount < 65536) lines.resume();
    });
    if (client.bufferedAmount > 1048576) lines.pause();
  });
  lines.once('close', () => void shutdown(0));
  process.stdin.on('error', () => void shutdown(1));
  process.stdout.on('error', () => void shutdown(1));
  client.on('message', bytes => {
    if (!process.stdout.write(bytes.toString() + '\n')) client.pause();
  });
  process.stdout.on('drain', () => client.resume());
  client.on('error', () => void shutdown(1));
  client.once('close', () => void shutdown(1));
  child.once('exit', () => void shutdown(1));
}

try {
  await openDesktopChannel();
  bridge();
} catch {
  // Fallback is only safe while the desktop input is still untouched.
  if (!stopping) {
    await stopChild();
    release();
    if (!stopping) {
      child = spawn(cli, args, { stdio: 'inherit' });
      child.once('error', () => process.exit(1));
      child.once('exit', code => process.exit(code ?? 1));
    }
  }
}
