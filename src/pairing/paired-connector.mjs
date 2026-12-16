import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { switchingConnector } from '../desktop/shared-link.mjs';
import { createPreviewConnector } from '../transport/preview-connector.mjs';
import { isCredentialStatSecure } from './credential-security.mjs';

// Do not permanently decide Windows transport availability from the first
// startup probe. The user can launch Desktop later from the assistant window.
// Reuse switchingConnector's write drain and the same owner and journal.
export function windowsSharedConnector(link, router, create, { retryMs = 2000, retryOwner } = {}) {
  let fallback, creating;
  function rememberFallback() {
    fallback = { desktopQueue: router.desktopQueue, createdThreadOwner: router.createdThreadOwner,
      historicalThreadOwner: router.historicalThreadOwner };
  }
  if (router) rememberFallback();
  async function ensureRouter() {
    if (!router && retryOwner) {
      creating ??= Promise.resolve().then(retryOwner).then(value => {
        if (value) { router = value; rememberFallback(); }
      }).finally(() => { creating = null; });
      await creating;
    }
  }
  const ready = Object.assign(new EventEmitter(), { current: null });
  ready.on('selected', route => link.emit('selected', route?.client ?? null));
  const inner = switchingConnector(ready, route => {
    const queue = route?.queue;
    if (router) Object.assign(router, queue ? { desktopQueue: queue, createdThreadOwner: queue, historicalThreadOwner: queue } : fallback);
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
  if (sharedLink && ownerRouter?.desktopQueue) return switchingConnector(sharedLink, create);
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
