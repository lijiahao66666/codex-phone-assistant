import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { openDesktopThread } from './open-thread.mjs';
import { createActiveChatReader, readDesktopIdentity } from './active-chat-turns.mjs';
import { createRecordedHistoryPager } from './recorded-history-page.mjs';
import { attachmentInput } from './session.mjs';

const unavailable = () => Object.assign(new Error('Desktop queue unavailable'), { code: 'unavailable' });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Never use the machine-wide codex: association for queued messages. A second
// installed client may own that association while using a different queue.
function windowsQueueTarget(owner, {
  executable = process.env.CODEX_PHONE_WINDOWS_DESKTOP_EXE,
  isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile(),
} = {}) {
  const binary = owner.options?.binary;
  const launched = owner.client?.child?.spawnfile;
  if (![executable, binary, launched].every(p => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p))) return null;
  const desktop = win32.normalize(executable);
  if (!/^(?:codex|chatgpt)\.exe$/i.test(win32.basename(desktop)) || win32.relative(binary, launched)) return null;
  const resources = win32.join(win32.dirname(desktop), 'resources');
  const relative = win32.relative(resources, binary).toLowerCase();
  if (!['codex.exe', 'app.asar.unpacked\\codex.exe', 'codex-cli\\bin\\codex.exe'].includes(relative)) return null;
  try { return [desktop, binary, win32.join(resources, 'app.asar')].every(isFile) ? desktop : null; }
  catch { return null; }
}

async function wakeWindowsQueue(executable, id, { launch = spawn } = {}) {
  if (!executable || typeof id !== 'string' || !uuid.test(id)) throw unavailable();
  // Desktop consumes a wake URI from the second instance's argv. Do not wait
  // for exit or kill on timeout: if Desktop closed meanwhile this may be the
  // main instance. A successful spawn is not a message delivery receipt.
  await new Promise((resolve, reject) => {
    const child = launch(executable, ['codex://threads/wake/' + id], {
      shell: false, windowsHide: true, stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// Prefer a functioning native IPC endpoint. Do not change transports for a
// timeout, a permissions error, or an unrecognized server response.
export async function supportsDesktopQueue({ owner, codexHome, createClient, platform = process.platform, windows }) {
  if (!existsSync(join(codexHome, '.codex-global-state.sqlite')) || !existsSync(join(codexHome, 'queue_1.sqlite'))) return false;
  if (platform === 'win32') {
    if (!windowsQueueTarget(owner, windows)) return false;
  } else if (platform !== 'darwin' || !existsSync('/Applications/ChatGPT.app')) return false;
  const client = createClient();
  try { await client.connect(); return false; }
  catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) return false; }
  finally { await client.close(); }
  return supportsQueueList(owner.client);
}

async function supportsQueueList(client) {
  const threadId = randomUUID();
  try {
    const response = await client.request('thread/queue/list', { threadId, limit: 1 }, { observe: false });
    return Array.isArray(response?.data);
  } catch (error) {
    // A recognized queue/list checks that the rollout exists, unlike an
    // unsupported RPC method. Never create a chat just to probe this feature.
    return error?.rpcError?.message?.includes('no rollout found for thread id ' + threadId) === true;
  }
}

// The Desktop pipe can arrive after the helper started, before the first
// queue file exists, or alongside a live legacy IPC listener. Only an actual
// shared connection can elect this route. Ordinary queue fallback continues
// to prefer native IPC and requires the persisted queue.
export async function prepareWindowsSharedQueue({ owner, codexHome, hostId, journal, trace, windows }, client, pending = () => {}) {
  if (!client || client.closed || owner.state !== 'ready' || !windowsQueueTarget(owner, windows)) return null;
  if (!existsSync(join(codexHome, '.codex-global-state.sqlite')) || !readDesktopIdentity(codexHome)) {
    pending('account');
    return null;
  }
  if (!await supportsQueueList(owner.client) || client.closed || !await supportsQueueList(client)) {
    pending('capability');
    return null;
  }
  if (client.closed || owner.state !== 'ready' || !windowsQueueTarget(owner, windows)) return null;
  return createDesktopQueue({ owner, codexHome, hostId, journal, trace, platform: 'win32', windows });
}

export function createDesktopQueue({ owner, hostId, codexHome, journal, trace = () => {},
  wake, platform = process.platform, windows, readActive = createActiveChatReader({ codexHome }) }) {
  const nativeWindows = platform === 'win32' && !wake;
  const target = nativeWindows && windowsQueueTarget(owner, windows);
  const ensureTarget = () => {
    if (nativeWindows && (!target || target !== windowsQueueTarget(owner, windows))) throw unavailable();
  };
  wake ??= nativeWindows ? id => wakeWindowsQueue(target, id, windows) : id => openDesktopThread(id, { wakeQueued: true });
  const pager = createRecordedHistoryPager({ codexHome });
  const initialIdentity = readDesktopIdentity(codexHome);
  let revision = 0;
  const identityValid = () => {
    const current = readDesktopIdentity(codexHome);
    return !!current && current.userId === initialIdentity?.userId && current.accountId === initialIdentity?.accountId;
  };
  function inspect(threadId) {
    if (!uuid.test(threadId) || owner.state !== 'ready' || !identityValid()) throw unavailable();
    const db = new DatabaseSync(join(codexHome, 'state_5.sqlite'), { readOnly: true });
    try {
      const row = db.prepare(`SELECT creator_account_id, creator_user_id, thread_source, model, reasoning_effort
        FROM threads WHERE id=? AND archived=0 AND source='vscode' AND attached_thread_parent_id IS NULL`).get(threadId);
      if (!row) throw unavailable();
      const phone = journal.listThreadIds(hostId).includes(threadId);
      if (!['user', 'agent_created_thread'].includes(row.thread_source) && !(phone && row.thread_source === null)) throw unavailable();
      const unassigned = row.creator_account_id === null && row.creator_user_id === null;
      if (!(phone && unassigned) && (row.creator_account_id !== initialIdentity.accountId ||
          row.creator_user_id !== initialIdentity.userId)) throw unavailable();
      return { row, phone };
    } finally { db.close(); }
  }

  // queue/* targets the shared store even after this helper has unsubscribed.
  // No resume, turn/start or queue/start is permitted on the helper process.
  async function list(threadId) {
    const result = await owner.client.request('thread/queue/list', { threadId, limit: 50 }, { observe: false });
    if (!Array.isArray(result?.data)) throw unavailable();
    return result.data;
  }
  async function wakeOnly(threadId, operation) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt) {
          await delay(1000);
          if (!(await list(threadId)).some(item => item.clientUserMessageId === operation)) return;
        }
        inspect(threadId);
        ensureTarget();
        await wake(threadId);
        return;
      } catch { /* A failed wake is never permission to enqueue a second time. */ }
    }
    trace('queue', 'wake-failed', { thread: threadId });
  }
  async function enqueue(threadId, text, { attachments = [], clientUserMessageId = randomUUID(), isCancelled = () => false } = {}) {
    let input;
    try {
      if (typeof text !== 'string' || !uuid.test(clientUserMessageId) || (!text.trim() && !attachments.length)) throw unavailable();
      input = attachments.length ? attachmentInput(text, attachments) : [{ type: 'text', text, text_elements: [] }];
      inspect(threadId);
      const queued = await list(threadId);
      if (queued.length >= 50 || queued.some(item => item.clientUserMessageId === clientUserMessageId ||
          (item.input?.length === input.length && input.every((part, i) =>
            item.input[i]?.type === part.type && item.input[i]?.text === part.text && item.input[i]?.path === part.path)))) throw unavailable();
      inspect(threadId);
      ensureTarget();
      if (isCancelled() || journal.threadWritePending(hostId, threadId) || journal.recoveryPending(hostId, threadId)) throw unavailable();
    } catch { throw unavailable(); }
    let result;
    try {
      result = await owner.client.request('thread/queue/add', { threadId, input, clientUserMessageId }, { observe: false });
    } catch (error) {
      if (error.rpcError) throw unavailable();
      // A lost response may mean that Desktop already owns this message.
      // Reconcile by identity only, never by matching the prompt or retrying.
      const found = await list(threadId).catch(() => []);
      result = { queuedSubmission: found.find(item => item.clientUserMessageId === clientUserMessageId) };
    }
    if (!result?.queuedSubmission?.id || result.queuedSubmission.clientUserMessageId !== clientUserMessageId)
      throw Object.assign(new Error('Queue outcome unknown'), { code: 'outcome-unknown' });
    trace('queue', 'accepted', { thread: threadId });
    void wakeOnly(threadId, clientUserMessageId);
    return result;
  }
  async function prepare(threadId, { title, model, effort } = {}) {
    if (!identityValid() || !journal.listThreadIds(hostId).includes(threadId)) throw unavailable();
    if (owner.threads.has(threadId)) {
      if (title) await owner.write('thread/name/set', { threadId, name: title });
      if (model && effort) await owner.write('thread/settings/update', { threadId, model, effort });
      // Only release a newly created, empty thread owned by this helper.
      await owner.owner.releaseThreadForHandoff(threadId);
    }
    inspect(threadId);
  }
  async function startTurn(threadId, text, options = {}) {
    if (owner.threads.has(threadId)) {
      const title = text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 80);
      await prepare(threadId, { ...options, title });
    }
    return enqueue(threadId, text, options);
  }
  async function recover(threadId) {
    inspect(threadId);
    await list(threadId);
    return { ownerId: 'desktop-queue:' + threadId };
  }
  function snapshot(id) {
    const { row, phone } = inspect(id);
    const page = pager.read(id, { phoneThreadIds: phone ? [id] : [], maxTurns: 3, maxItems: 200,
      maxBytes: 256 * 1024, maxSingleItemBytes: 3 * 1024 * 1024, onRecentTurns: recent => recent });
    if (!page) throw unavailable();
    const running = readActive(new Set([id])).has(id);
    for (const turn of page.turns) turn.itemsPagination = page.metadata.get(turn.turnId);
    const last = page.turns.at(-1);
    if (running && last?.status === 'unknown') last.status = 'inProgress';
    return { id, title: page.title, turns: page.turns, requests: [],
      resumeState: 'resumed', turnsPagination: { hasLoadedOldest: page.exhausted },
      threadRuntimeStatus: { type: running ? 'active' : 'idle' },
      latestCollaborationMode: { settings: { model: row.model, reasoning_effort: row.reasoning_effort } } };
  }
  return { prepare, startTurn, recover, enqueue, snapshot, inspect,
    createSession: id => new QueueSession(id, { recover, enqueue, snapshot, nextRevision: () => ++revision }) };
}

// Read only the recent indexed window. The paired connector handles pagination,
// rendering, uploads, revision guards and cancellation as for the IPC transport.
class QueueSession extends EventEmitter {
  constructor(id, queue) {
    super();
    this.conversationId = id; this.queue = queue; this.status = 'idle';
    this.conversation = { ownerId: 'desktop-queue:' + id };
  }
  start() { this.status = 'connecting'; void this.refresh(); }
  async refresh() {
    if (this.status === 'closed' || this.refreshing) return;
    this.refreshing = true;
    try {
      if (this.status !== 'ready') await this.queue.recover(this.conversationId);
      if (this.status === 'closed') return;
      const value = this.queue.snapshot(this.conversationId);
      const stamp = createHash('sha256').update(JSON.stringify(value)).digest('hex');
      this.misses = 0;
      if (this.status === 'ready' && stamp === this.stamp) return;
      this.value = value; this.stamp = stamp; this.revision = this.queue.nextRevision();
      this.status = 'ready';
      this.emit('state', { status: 'ready', value, revision: this.revision });
    } catch (error) {
      if (this.status === 'closed') return;
      // The rollout can briefly be ahead of the SQLite projection mid-turn.
      if (this.status === 'ready' && error.code === 'history-unavailable' && ++this.misses <= 3) return;
      this.status = 'unavailable'; this.value = undefined;
      this.emit('state', { status: 'unavailable' });
    } finally {
      this.refreshing = false;
      if (this.status !== 'closed') {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.refresh(), this.value?.threadRuntimeStatus.type === 'active' ? 700 : 1400);
        this.timer.unref?.();
      }
    }
  }
  recoveryAccepted() { void this.refresh(); }
  sendText(text, options) { return this.sendAttachments(text, [], options); }
  async sendAttachments(text, attachments, options) {
    if (this.status !== 'ready') throw unavailable();
    const result = await this.queue.enqueue(this.conversationId, text, {
      ...options, attachments, isCancelled: () => this.status !== 'ready' || options?.isCancelled?.(),
    });
    void this.refresh();
    return result;
  }
  async close() { clearTimeout(this.timer); this.status = 'closed'; this.value = undefined; }
}
