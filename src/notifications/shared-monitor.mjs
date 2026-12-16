import { EventEmitter } from 'node:events';

// Discover once per batch. Opening the activity list or enabling push must
// never resume every historical conversation in the desktop process.
export function sharedMonitorOptions(client, sessions, queue) {
  let pending, loaded = new Set(), refreshedAt = -Infinity;
  async function refresh() {
    const ids = new Set();
    let cursor = null;
    for (let i = 0; i < 20; i++) {
      const page = await client.request('thread/loaded/list', { limit: 500, cursor });
      if (!Array.isArray(page?.data)) throw new Error('Invalid loaded thread list');
      for (const id of page.data) ids.add(id);
      if (!page.nextCursor) {
        loaded = ids; refreshedAt = performance.now();
        return;
      }
      cursor = page.nextCursor;
    }
    throw new Error('Loaded thread list too large');
  }
  return {
    createProbeClient: () => ({
      async connect() {}, async close() {},
      async discover(id) {
        if (client.closed) throw new Error('Desktop disconnected');
        if (performance.now() - refreshedAt > 500) {
          pending ??= refresh().finally(() => { pending = null; });
          await pending;
        }
        return { ownerId: loaded.has(id) ? 'desktop' : 'history' };
      },
    }),
    createSession({ conversationId: id }) {
      if (loaded.has(id)) return sessions.createSession(id, { observeOnly: true });
      // Supply a non-notifying baseline even when no chats are loaded. The
      // next recency change will reprobe; do not subscribe to idle history.
      const session = new EventEmitter();
      session.start = () => {
        try {
          queue.inspect(id);
          session.value = { id, turns: [], requests: [] };
          session.emit('state', { status: 'ready' });
        } catch { session.emit('state', { status: 'unavailable' }); }
      };
      session.close = async () => {};
      return session;
    },
  };
}
