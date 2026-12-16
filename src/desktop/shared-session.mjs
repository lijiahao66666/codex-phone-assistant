import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { DesktopSession } from './session.mjs';
import adapter from './vendor/remodex/desktop-ipc-conversation-adapter.cjs';

const unavailable = () => Object.assign(new Error('Shared desktop unavailable'), { code: 'unavailable' });
const unknown = () => Object.assign(new Error('Desktop response not confirmed'), { code: 'outcome-unknown' });
const recentLimit = 3;

// Native request numbers can be reused after an app restart. A previously
// rendered card must never approve a new command with the same number.
function cardId({ method, id, params }) {
  return createHash('sha256').update(JSON.stringify([params.threadId, params.turnId, params.itemId,
    params.approvalId, method, id])).digest('hex');
}

// The desktop protocol uses Unix seconds and generates UUIDv7 turn IDs.
// A quick reply can start and finish in the observer's baseline second.
// Only refine that exact second; legacy IDs and clock mismatches stay coarse.
function startTime(turn, inputMs) {
  const seconds = adapter.timestampSecondsToMs(turn.startedAt);
  if (!seconds) return null;
  const matches = ms => Number.isSafeInteger(ms) && ms >= seconds && ms < seconds + 1000;
  if (matches(inputMs)) return inputMs;
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(turn.id)) {
    const ms = Number.parseInt(turn.id.slice(0, 13).replace('-', ''), 16);
    if (matches(ms)) return ms;
  }
  return seconds;
}

function initialState(threadId, response, queue) {
  const { thread, initialTurnsPage: page } = response;
  if (thread?.id !== threadId || !Array.isArray(page?.data)) throw unavailable();
  // Prefer bounded indexed items over the resume summaries (a summary may
  // contain only the final answer). Status always comes from the live server.
  let recorded;
  try { recorded = queue.snapshot(threadId); }
  catch (error) { if (!['history-unavailable', 'item-too-large'].includes(error.code)) throw error; }
  const turns = [...page.data].reverse().map(turn => {
    const indexed = recorded?.turns.find(item => item.turnId === turn.id);
    const complete = indexed && turn.items.every(item => indexed.items.some(other => other.id === item.id));
    const hydrated = complete ? { ...indexed, status: turn.status, error: turn.error }
      : adapter.buildConversationTurn(turn, { threadId, cwd: thread.cwd });
    const firstInput = (complete ? indexed.items : turn.items).find(item => item.type === 'userMessage');
    hydrated.turnStartedAtMs = startTime(turn, firstInput?.startedAtMs);
    return hydrated;
  });
  return {
    id: threadId, title: thread.name || recorded?.title || '', cwd: thread.cwd,
    resumeState: 'resumed', turns, turnsPagination: { hasLoadedOldest: page.nextCursor === null },
    requests: [], threadRuntimeStatus: thread.status,
    latestCollaborationMode: response.collaborationMode ?? {
      mode: 'default', settings: { model: response.model, reasoning_effort: response.reasoningEffort ?? null, developer_instructions: null },
    },
  };
}

// Multiple phone windows, model watchers and background notifications share
// one subscription per thread. Unsubscribe affects only this app-server client.
export function createSharedSessions({ owner, queue }) {
  const { client } = owner;
  const ownerId = 'desktop-shared:' + randomUUID();
  const entries = new Map(), detaching = new Map();
  const rpc = (method, params) => client.request(method, params, { observe: false });
  async function control(method, params) {
    try { return await rpc(method, params); }
    catch (error) {
      // Do not strand the model journal when the server explicitly rejects
      // a request. A lost ACK is ambiguous and must remain locked.
      if (error?.rpcError) throw unavailable();
      throw error;
    }
  }
  let closed = false, revision = 0;
  const live = entry => !closed && !client.closed && entries.get(entry.id) === entry;
  const inspect = entry => {
    if (!live(entry)) throw unavailable();
    try { queue.inspect(entry.id); } catch { throw unavailable(); }
  };

  function release(entry) {
    if (entries.get(entry.id) !== entry) return;
    entries.delete(entry.id);
    clearTimeout(entry.timer);
    for (const response of entry.responding.values()) response.reject(unknown());
    entry.responding.clear();
    if (!entry.resuming || closed || client.closed) return;
    // Finish any outstanding join before detaching, and serialize a quick
    // tab switch back behind this ACK so we cannot detach the new stream.
    const detached = entry.ready.catch(() => {}).then(() => {
      if (!closed && !client.closed) return rpc('thread/unsubscribe', { threadId: entry.id });
    }).catch(() => {}).finally(() => detaching.delete(entry.id));
    detaching.set(entry.id, detached);
  }

  function disconnect(entry) {
    release(entry);
    for (const member of entry.members) member.emit('disconnect');
  }

  function snapshot(entry, member) {
    member.published = true;
    const requests = entry.state.requests.map(request => ({ ...request, id: cardId(request) }));
    member.publish({ type: 'snapshot', revision: entry.revision, conversationState: { ...entry.state, requests } }, { ownerId });
  }

  function publish(entry) {
    clearTimeout(entry.timer);
    entry.timer = null;
    try {
      inspect(entry);
      entry.revision = ++revision;
      for (const member of entry.members) snapshot(entry, member);
    } catch { disconnect(entry); }
  }

  function apply(entry, message) {
    const { method, params } = message, state = entry.state;
    if (method === 'thread/settings/updated') {
      if (!params.threadSettings?.collaborationMode) return false;
      state.latestCollaborationMode = params.threadSettings.collaborationMode;
      if (params.threadSettings.cwd) state.cwd = params.threadSettings.cwd;
    } else if (method === 'serverRequest/resolved') {
      const id = params.requestId;
      state.requests = state.requests.filter(request => request.id !== id);
      entry.responding.get(id)?.resolve();
      entry.responding.delete(id);
    } else if (method === 'turn/completed') {
      // A completion summary replaces neither streamed tool results nor
      // prompts. Upsert the final answer by item identity to avoid echoes.
      const turn = state.turns.find(item => item.turnId === params.turn?.id);
      if (turn && params.turn.itemsView === 'summary') {
        for (const item of params.turn.items) adapter.upsertItem(turn, item);
        Object.assign(turn, { status: params.turn.status, error: params.turn.error, durationMs: params.turn.durationMs });
      } else adapter.upsertTurn(state, params.turn);
      state.requests = state.requests.filter(request => request.params?.turnId !== params.turn.id);
    } else {
      const change = adapter.applyAppServerMessageToConversationState({
        conversations: new Map([[entry.id, state]]), message,
        shouldOwnThread: id => id === entry.id && method !== 'thread/started',
      });
      if (!change?.changed) return false;
    }
    if (method === 'turn/started' || method === 'turn/completed') {
      const current = state.turns.find(turn => turn.turnId === params.turn?.id);
      if (current && params.turn.startedAt) current.turnStartedAtMs = startTime(params.turn);
    }
    if (state.turns.length > recentLimit) {
      state.turns.splice(0, state.turns.length - recentLimit);
      state.turnsPagination.hasLoadedOldest = false;
    }
    return true;
  }

  function onMessage(_raw, message) {
    // ws can dispatch several frames synchronously before the resume
    // promise continues. Do not lose the very first delta after its reply.
    if (message?.result?.initialTurnsPage) {
      const joining = entries.get(message.result.thread?.id);
      if (joining?.resuming) joining.receivedPage = true;
      return;
    }
    const entry = entries.get(message?.params?.threadId);
    if (!entry?.resuming || !message.method) return;
    if (['thread/closed', 'thread/archived'].includes(message.method)) return disconnect(entry);
    // Pending requests may be replayed alongside the resume response.
    if (!entry.state) {
      if (entry.receivedPage || message.id != null || ['serverRequest/resolved', 'thread/settings/updated', 'thread/goal/updated', 'thread/goal/cleared'].includes(message.method)) entry.buffer.push(message);
      return;
    }
    try {
      if (!apply(entry, message)) return;
      if (message.id != null || ['thread/settings/updated', 'serverRequest/resolved', 'turn/completed'].includes(message.method)) publish(entry);
      else if (!entry.timer) entry.timer = setTimeout(() => publish(entry), 75);
    } catch { disconnect(entry); }
  }

  async function join(entry) {
    const threadId = entry.id;
    await detaching.get(threadId);
    inspect(entry);
    if ([...entry.members].every(member => member.observeOnly)) {
      const { thread } = await rpc('thread/read', { threadId, includeTurns: false });
      inspect(entry);
      if (thread?.id !== threadId || !['active', 'idle'].includes(thread.status?.type)) throw unavailable();
    }
    entry.resuming = true;
    const response = await rpc('thread/resume', { threadId, excludeTurns: true,
      initialTurnsPage: { limit: recentLimit, itemsView: 'summary', sortDirection: 'desc' } });
    inspect(entry);
    entry.state = initialState(threadId, response, queue);
    for (const message of entry.buffer) apply(entry, message);
    entry.buffer.length = 0;
    entry.revision = ++revision;
  }

  class Lease extends EventEmitter {
    constructor(observeOnly) { super(); this.observeOnly = observeOnly; }
    async connect() { if (closed || client.closed) throw unavailable(); }
    async subscribe(id, publish) {
      if (this.closed || closed) throw unavailable();
      let entry = entries.get(id);
      if (!entry) {
        entry = { id, members: new Set(), responding: new Map(), buffer: [] };
        entries.set(id, entry);
      }
      this.entry = entry;
      this.publish = publish;
      entry.members.add(this);
      entry.ready ??= join(entry);
      await entry.ready;
      if (!this.closed && !this.published) {
        inspect(entry);
        snapshot(entry, this);
      }
    }
    async close() {
      this.closed = true;
      if (this.entry?.members.delete(this) && !this.entry.members.size) release(this.entry);
    }
    check(id, { expectedOwnerId, beforeWrite } = {}) {
      if (this.observeOnly || this.closed || this.entry?.id !== id || !this.entry.state ||
          expectedOwnerId !== ownerId || (beforeWrite && !beforeWrite())) throw unavailable();
      inspect(this.entry);
      return this.entry.state;
    }
    async enqueue(id, text, attachments, options = {}) {
      const state = this.check(id, options);
      const last = state.turns.at(-1);
      const interrupted = state.threadRuntimeStatus?.type === 'idle' && last?.status === 'interrupted';
      const isCancelled = () => Boolean(this.closed || !live(this.entry) || options.isCancelled?.());
      const result = await queue.enqueue(id, text, { ...options, attachments, isCancelled });
      if (!interrupted) return result;

      // Desktop pauses automatic dequeue after interrupt or "reject and stop".
      // Only Desktop's own connection may start this exact, already persisted
      // submission. Never resubmit the text, skip an older entry or restart
      // work that the user interrupted while we were waiting for the ACK.
      const item = result.queuedSubmission;
      const stillIdle = () => !isCancelled() && state.threadRuntimeStatus?.type === 'idle' &&
        state.turns.at(-1) === last && last.status === 'interrupted' && !state.requests.length;
      if (stillIdle() && item?.id && item.clientUserMessageId) {
        try {
          const { data } = await rpc('thread/queue/list', { threadId: id, limit: 1 });
          if (stillIdle() && data?.[0]?.id === item.id && data[0].clientUserMessageId === item.clientUserMessageId) {
            inspect(this.entry);
            await rpc('thread/queue/start', { threadId: id, queuedSubmissionId: item.id });
          }
        } catch {
          // queue/add has committed. An ambiguous start must not tell the
          // phone that the message is safe to resend or release attachments.
          throw unknown();
        }
      }
      return result;
    }
    async setCollaborationMode(id, mode, settings, options) {
      const state = this.check(id, options);
      if (state.threadRuntimeStatus?.type !== 'idle') throw unavailable();
      // The server returns expanded instructions for the previous mode.
      // Passing null on a switch loads the selected mode's own instructions.
      if (state.latestCollaborationMode?.mode !== mode) settings = { ...settings, developer_instructions: null };
      await control('thread/settings/update', { threadId: id, collaborationMode: { mode, settings } });
      return { applied: true };
    }
    async interruptTurn(id, turnId, options) {
      const state = this.check(id, options);
      if (state.threadRuntimeStatus?.type !== 'active' || !state.turns.some(turn => turn.turnId === turnId && turn.status === 'inProgress')) throw unavailable();
      return control('turn/interrupt', { threadId: id, turnId });
    }
    replyCommandApproval(id, requestId, decision, options) { return this.respond(id, requestId, { decision }, options); }
    replyFileApproval(id, requestId, decision, options) { return this.respond(id, requestId, { decision }, options); }
    replyUserInput(id, requestId, answers, options) { return this.respond(id, requestId, answers, options); }
    async respond(id, card, result, options) {
      const state = this.check(id, options), pending = this.entry.responding;
      const request = state.requests.find(candidate => cardId(candidate) === card);
      if (!request || request.params.threadId !== id || pending.has(request.id)) throw unavailable();
      const requestId = request.id;
      // A successful write to the socket alone does not confirm an answer.
      let timer;
      return new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(unknown()), client.timeout || 15000);
        pending.set(requestId, { resolve, reject });
        try { client.sendRaw(JSON.stringify({ id: requestId, result })); }
        catch { reject(unknown()); }
      }).finally(() => clearTimeout(timer));
    }
  }

  class SharedSession extends DesktopSession {
    sendText(text, options) { return this.sendAttachments(text, [], options); }
    async sendAttachments(text, attachments, options) {
      if (this.status !== 'ready' || !this.client) throw unavailable();
      return this.client.enqueue(this.conversationId, text, attachments, { ...options, expectedOwnerId: this.conversation.ownerId });
    }
  }

  function close() {
    closed = true;
    client.off('outbound', onMessage);
    client.off('unavailable', close);
    for (const entry of entries.values()) disconnect(entry);
  }
  client.on('outbound', onMessage);
  client.once('unavailable', close);
  return { createSession: (id, { observeOnly = false } = {}) => new SharedSession({
    conversationId: id, createClient: () => new Lease(observeOnly),
  }), close };
}
