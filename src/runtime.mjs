import { EventEmitter } from 'node:events';
import { connectWindowsDesktop } from './desktop/windows-shared.mjs';
import { watchSharedDesktop } from './desktop/shared-link.mjs';
import { access } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPairingPanel } from './pairing/panel.mjs';
import { PairingConnector } from './pairing/connector.mjs';
import { createPairedDesktopConnector } from './pairing/paired-connector.mjs';
import { ImagePreview } from './media/image-preview.mjs';
import { createOwnerRuntime } from './desktop/owner-runtime.mjs';

if (process.platform === 'win32') {
  process.env.HUB_IMAGE_PREVIEW ??= '0';
  process.env.HUB_IMAGE_UPLOAD ??= '0';
}

const origin = process.env.HUB_ORIGIN || 'https://codex.air-inc.top';
const configPath = join(homedir(), '.config/codex-hub/host.json');
const manager = new PairingConnector({ origin, configPath });
let connector;
let ownerRuntime;
let stopping = false;
let stopChecking = false;
let startPromise;
let stopPromise;
let imagePreview = null;
if (process.env.HUB_IMAGE_PREVIEW === '1') {
  try {
    imagePreview = await ImagePreview.create({ roots: [homedir(), tmpdir(), '/private/tmp'], helperPath: fileURLToPath(new URL('../safe-media-open', import.meta.url)) });
    await access(fileURLToPath(new URL('../safe-media-open', import.meta.url)));
  } catch { imagePreview = null; console.error('图片预览不可用，文字聊天不受影响。'); }
}
const sharedLink = new EventEmitter();
sharedLink.current = null;
let reported;
function reportState(state) {
  if (state === reported || stopping) return;
  reported = state;
  console.log(state);
}
function reportDesktop(client) {
  if (windowsPipe && !client && sharedLink.current && !sharedLink.current.closed) {
    reportState('SHARED_WAIT=pending');
    return;
  }
  reportState('SHARED_READY=' + Number(Boolean(client && !client.closed)));
}
sharedLink.on('selected', reportDesktop);
sharedLink.on('shared-pending', reason => {
  if (windowsPipe) reportState('SHARED_WAIT=' + reason);
});
const windowsPipe = process.platform === 'win32' && process.env.CODEX_PHONE_WINDOWS_DESKTOP_EXE &&
  process.env.CODEX_BIN && process.env.CODEX_PHONE_WINDOWS_PIPE;
const endpoint = windowsPipe || (process.platform === 'darwin' && process.env.CODEX_PHONE_SHARED_DIR);
const sharedWatcher = endpoint
  ? watchSharedDesktop(endpoint, client => {
    sharedLink.current = client;
    sharedLink.emit('change');
    if (windowsPipe && client) reportState(connector || startPromise ? 'SHARED_WAIT=pending' : 'SHARED_WAIT=pair');
    else if (!connector || !client) reportDesktop(client);
  }, windowsPipe ? { open: connectWindowsDesktop } : {}) : null;
function startConnector() {
  if (connector || stopping || stopChecking) return Promise.resolve();
  if (startPromise) return startPromise;
  startPromise = startConnectorOnce().finally(() => { startPromise = undefined; });
  return startPromise;
}
async function startConnectorOnce() {
  const next = await createPairedDesktopConnector({ credentialPath: configPath, imagePreview,
    ...(sharedWatcher ? { sharedLink } : {}),
    imageUpload: process.env.HUB_IMAGE_UPLOAD === '1',
    async createOwnerRouter(hostId) {
      if (stopping) return undefined;
      if (ownerRuntime) return ownerRuntime.router;
      try {
        const runtime = await createOwnerRuntime({ hostId });
        if (stopping) { await runtime.close({ force: true }); return undefined; }
        ownerRuntime = runtime;
        return runtime.router;
      }
      catch { console.error('新聊天服务不可用，已有桌面聊天仍可查看。'); return undefined; }
    },
    modelRequest: (method, params) => { if (!ownerRuntime) throw new Error('Model catalog unavailable'); return ownerRuntime.owner.request(method, params); },
    modelJournal: { get: (...args) => ownerRuntime ? ownerRuntime.modelJournal.get(...args) : {}, begin: (...args) => ownerRuntime ? ownerRuntime.modelJournal.begin(...args) : false, dispatch: (...args) => ownerRuntime ? ownerRuntime.modelJournal.dispatch(...args) : false, cancelPrepared: (...args) => ownerRuntime ? ownerRuntime.modelJournal.cancelPrepared(...args) : false, complete: (...args) => ownerRuntime ? ownerRuntime.modelJournal.complete(...args) : false } });
  if (stopping) { await next.close(); return; }
  connector = next;
  connector.start();
}
const panelManager = {
  async enroll(options) { const result = await manager.enroll(options); await startConnector(); return result; },
  issuePairing: () => manager.issuePairing(),
  listPairRequests: () => manager.listPairRequests(),
  decidePairRequest: (id, approve) => manager.decidePairRequest(id, approve),
  listDevices: () => manager.listDevices(),
  revokeDevice: id => manager.revokeDevice(id),
};
const panel = createPairingPanel({ manager: panelManager });
try {
  await access(configPath);
  await startConnector();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
console.log(`PANEL_URL=${await panel.listen()}`);
async function stop() {
  if (stopPromise) return stopPromise;
  stopping = true;
  stopChecking = true;
  stopPromise = (async () => {
    try { await startPromise; } catch { /* Shutdown still closes anything already started. */ }
    // close() immediately stops connector input and its model observers. Give
    // pending replies a bounded drain before terminating this helper's writer.
    const closingConnector = Promise.resolve().then(() => connector?.close());
    let connectorDeadline, connectorFailed = false;
    try {
      await Promise.race([closingConnector, new Promise(resolve => { connectorDeadline = setTimeout(resolve, 1000); })]);
    } catch { connectorFailed = true; }
    finally { clearTimeout(connectorDeadline); }
    void closingConnector.catch(() => {});
    const results = await Promise.allSettled([
      Promise.resolve().then(() => panel.close()),
      Promise.resolve().then(() => ownerRuntime?.close({ force: true })),
    ]);
    if (connectorFailed || results.some(result => result.status === 'rejected')) console.error('助手退出时部分清理未完成。');
  })();
  return stopPromise;
}
function shutdownRuntime() {
  const deadline = setTimeout(() => process.exit(0), 5000);
  deadline.unref();
  void stop().finally(() => { void sharedWatcher?.close(); clearTimeout(deadline); process.exit(0); });
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdownRuntime);
if (process.platform === 'win32' && process.env.CODEX_PHONE_PARENT_STDIN === '1') {
  process.stdin.once('end', shutdownRuntime);
  process.stdin.once('error', shutdownRuntime);
  process.stdin.resume();
}
