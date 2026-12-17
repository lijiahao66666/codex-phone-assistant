import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPreviewConnector } from '../transport/preview-connector.mjs';
import { isCredentialStatSecure } from './credential-security.mjs';

// A paired helper only exposes the desktop when ChatGPT has opened the
// assistant's shared endpoint. Keeping this state disconnected avoids a
// second queue transport with different control permissions.
export function sharedOnlyConnector(link, create, retryMs = 500) {
  let active, selected, timer, switching, stopped = false, paused = false;
  function start() {
    const client = link.current;
    if (!client || client.closed) {
      selected = null;
      link.emit('selected', null);
      return;
    }
    active = create(client);
    active.start();
    selected = client;
    link.emit('selected', selected);
  }
  function update() {
    clearTimeout(timer); timer = undefined;
    if (switching || stopped || paused || selected === link.current) return;
    switching = (async () => {
      if (active) {
        try { await active.beginShutdown?.(); }
        catch { timer = setTimeout(update, retryMs); timer.unref(); return; }
      }
      if (stopped) return;
      if (selected === link.current) { active?.cancelShutdown?.(); return; }
      await active?.close?.();
      active = null;
      if (!stopped && link.current && !link.current.closed) start();
      else if (!stopped) { selected = null; link.emit('selected', null); }
    })().catch(() => {
      if (!stopped) { selected = null; link.emit('selected', null); timer = setTimeout(update, retryMs); timer.unref(); }
    }).finally(() => {
      switching = null;
      if (!stopped && !paused && selected !== link.current && !timer) {
        timer = setTimeout(update, retryMs); timer.unref();
      }
    });
  }
  return {
    start() { if (active || stopped) throw new Error('Connector already started or closed'); start(); link.on('change', update); },
    async beginShutdown() { paused = true; try { await switching; await active?.beginShutdown?.(); } catch (error) { paused = false; update(); throw error; } },
    cancelShutdown() { paused = false; active?.cancelShutdown?.(); update(); },
    async close() { stopped = true; link.off('change', update); clearTimeout(timer); await switching; await active?.close?.(); active = null; },
  };
}

// Do not permanently decide Windows transport availability from the first
// startup probe. The user can launch Desktop later from the assistant window.
// Reuse the same owner and journal after shared mode becomes available.
export function windowsSharedConnector(link, router, create, { retryMs = 2000, retryOwner } = {}) {
  let creating;
  let base = router ? { desktopQueue: router.desktopQueue, createdThreadOwner: router.createdThreadOwner,
    historicalThreadOwner: router.historicalThreadOwner } : null;
  async function ensureRouter() {
    if (!router && retryOwner) {
      creating ??= Promise.resolve().then(retryOwner).then(value => {
        if (value) {
          router = value;
          base = { desktopQueue: router.desktopQueue, createdThreadOwner: router.createdThreadOwner, historicalThreadOwner: router.historicalThreadOwner };
        }
      }).finally(() => { creating = null; });
      await creating;
    }
  }
  const ready = Object.assign(new EventEmitter(), { current: null });
  ready.on('selected', route => link.emit('selected', route?.client ?? null));
  ready.on('change', () => {
    if (!ready.current && router && base) Object.assign(router, base);
  });
  const inner = sharedOnlyConnector(ready, route => {
    if (router && route?.queue) Object.assign(router, { desktopQueue: route.queue, createdThreadOwner: route.queue, historicalThreadOwner: route.queue });
    return create(route?.client ?? null, router);
  });
  let timer, generation = 0, closed = false;
  function change() {
    const client = link.current;
    const token = ++generation;
    clearTimeout(timer);
    if (ready.current?.client === client && client && !client.closed) return;
    if (ready.current) { ready.current = null; ready.emit('change'); }
    if (!client || client.closed) return;
    const current = () => !closed && generation === token && client === link.current && !client.closed;
    async function probe() {
      if (!current()) return;
      let queue, reason;
      try {
        await ensureRouter();
        if (current()) queue = await router?.prepareSharedQueue(client, status => { reason = status; });
      }
      catch { /* Identity and SQLite files may still be initializing. */ }
      if (!current()) return;
      if (!queue) {
        link.emit('shared-pending', router ? reason || 'pending' : 'owner');
        timer = setTimeout(probe, retryMs);
        timer.unref();
        return;
      }
      ready.current = { client, queue };
      ready.emit('change');
    }
    void probe();
  }
  return {
    ...inner,
    start() {
      inner.start();
      link.on('change', change);
      change();
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      link.off('change', change);
      await inner.close();
      await creating?.catch(() => {});
    },
  };
}

// Read the credential produced by pairing-cli without exposing it to logs.
export async function createPairedDesktopConnector({ credentialPath, allowInsecureForTests = false, createOwnerRouter, sharedLink, ...options }) {
  if (typeof credentialPath !== 'string' || !isAbsolute(credentialPath)) throw new TypeError('Absolute credential path required');
  const file = await open(credentialPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  let config;
  try {
    const info = await file.stat();
    if (!isCredentialStatSecure(info) || info.size > 4096) {
      throw new Error('Invalid credential file permissions');
    }
    config = JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
  if (!config || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(config.hostId) ||
      typeof config.secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.secret)) throw new Error('Invalid credential file');
  const origin = new URL(config.origin);
  if ((origin.protocol !== 'https:' && !(allowInsecureForTests && origin.protocol === 'http:' && origin.hostname === '127.0.0.1')) ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) throw new Error('Invalid relay origin');
  const url = new URL('/connector', origin);
  url.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  const ownerRouter = createOwnerRouter ? await createOwnerRouter(config.hostId) : options.ownerRouter;
  const create = (sharedClient, activeRouter = ownerRouter) => createPreviewConnector({ ...options, ownerRouter: activeRouter, sharedClient,
    hostId: config.hostId, url: url.href, secret: config.secret, allowInsecureForTests });
  if (sharedLink && (ownerRouter?.prepareSharedQueue || (!ownerRouter && createOwnerRouter && process.platform === 'win32'))) {
    return windowsSharedConnector(sharedLink, ownerRouter, create, { retryOwner: () => createOwnerRouter(config.hostId) });
  }
  if (sharedLink) return sharedOnlyConnector(sharedLink, create);
  sharedLink?.emit('selected', null);
  return create(null);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const connector = await createPairedDesktopConnector({ credentialPath: process.argv[2] });
    connector.start();
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void connector.close().then(() => process.exit(0)); });
  } catch {
    console.error('Unable to start paired connector; check its credential file and relay configuration.');
    process.exitCode = 1;
  }
}
