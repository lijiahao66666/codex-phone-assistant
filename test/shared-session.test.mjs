import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { createSharedSessions } from '../src/desktop/shared-session.mjs';
import { createModelService } from '../src/desktop/model-service.mjs';
import { desktopView } from '../src/desktop/view.mjs';

const threadId = '10000000-0000-0000-0000-000000000000';
const turnId = '20000000-0000-0000-0000-000000000000';
const mode = { mode: 'default', settings: { model: 'one', reasoning_effort: 'low', developer_instructions: 'Default mode only' } };
const prompt = { type: 'userMessage', id: 'prompt', startedAtMs: 1797401809130, content: [{ type: 'text', text: 'hello' }] };
const question = { id: 0, method: 'item/tool/requestUserInput', params: {
  threadId, turnId, itemId: 'q', questions: [{ id: 'choose', header: 'choice', question: 'Proceed?' }],
} };

function fixture(t, { initialStatus = 'idle', lastStatus, replay, control } = {}) {
  const client = new EventEmitter();
  let authorized = true;
  const calls = [], writes = [], queued = [], sessions = [];
  const notify = msg => client.emit('outbound', JSON.stringify(msg), msg);
  const update = (method, params) => notify({ method, params: { threadId, ...params } });
  const thread = { id: threadId, status: { type: initialStatus }, cwd: '/project' };
  client.timeout = 500;
  client.request = async (method, params) => {
    calls.push([method, params]);
    const override = control?.(method, params);
    if (override) return override;
    if (method === 'thread/read') return { thread };
    if (method === 'thread/resume') {
      if (replay) notify(replay);
      return { thread, collaborationMode: mode,
        initialTurnsPage: { data: [{ id: turnId, status: lastStatus ?? (initialStatus === 'active' ? 'inProgress' : 'completed'),
          itemsView: 'summary', startedAt: 1797401809, items: [prompt] }], nextCursor: 'older' } };
    }
    if (method === 'thread/settings/update') update('thread/settings/updated', { threadSettings: params });
    return {};
  };
  client.sendRaw = raw => writes.push(JSON.parse(raw));
  const queue = {
    inspect(id) { if (!authorized || id !== threadId) throw Object.assign(new Error('mismatch'), { code: 'unavailable' }); },
    snapshot() { return { title: 'Sample', turns: [{ turnId, status: 'unknown', items: [prompt, { type: 'commandExecution', id: 'tool', command: 'echo test' }] }] }; },
    enqueue(id, text, options) { queued.push({ id, text, options }); return {}; },
  };
  const shared = createSharedSessions({ owner: { client }, queue });
  function session(options) {
    const s = shared.createSession(threadId, options);
    sessions.push(s);
    return s;
  }
  async function open(options) {
    const s = session(options);
    const change = once(s, 'state');
    s.start();
    assert.equal((await change)[0].status, 'ready');
    return s;
  }
  t.after(async () => { await Promise.all(sessions.map(s => s.close())); shared.close(); });
  return { open, session, calls, writes, queued, queue, notify, update, client, revoke: () => { authorized = false; } };
}

test('shared phone and observer join the same bounded stream and detach once', async t => {
  const f = fixture(t);
  const [phone, observer] = await Promise.all([f.open(), f.open({ observeOnly: true })]);
  assert.deepEqual(f.calls, [['thread/resume', { threadId, excludeTurns: true,
    initialTurnsPage: { limit: 3, itemsView: 'summary', sortDirection: 'desc' } }]]);
  assert.equal(phone.value.turns[0].items[1].id, 'tool');
  assert.equal(phone.value.turns[0].turnStartedAtMs, 1797401809130);
  assert.equal(desktopView(phone.value).history.complete, false);
  await phone.sendAttachments('sent', [{ kind: 'file', name: 'a', path: '/tmp/a' }], { clientUserMessageId: 'operation' });
  assert.equal(f.queued.length, 1);
  assert.equal(f.queued[0].options.clientUserMessageId, 'operation');
  assert.equal(f.queued[0].options.attachments.length, 1);
  assert.equal(f.queued[0].options.isCancelled(), false);
  await phone.close();
  assert.equal(f.queued[0].options.isCancelled(), true);
  assert.equal(f.calls.length, 1);
  await assert.rejects(observer.sendText('readonly'), { code: 'unavailable' });
  await observer.close(); await tick();
  assert.deepEqual(f.calls.at(-1), ['thread/unsubscribe', { threadId }]);
});

test('notification observation never resumes an unloaded conversation', async t => {
  const f = fixture(t, { initialStatus: 'notLoaded' });
  const s = f.session({ observeOnly: true });
  const change = once(s, 'state');
  s.start();
  assert.equal((await change)[0].status, 'unavailable');
  await s.close(); await tick();
  assert.deepEqual(f.calls, [['thread/read', { threadId, includeTurns: false }]]);
});

test('question replay uses exact RPC id, waits for server confirmation and rejects duplicates', async t => {
  const f = fixture(t, { initialStatus: 'active', replay: question });
  const s = await f.open();
  assert.equal(desktopView(s.value).requests[0].kind, 'userInput');
  const card = s.value.requests[0].id;
  const reply = s.replyUserInput(card, { choose: ' yes ' });
  await assert.rejects(s.replyUserInput(card, { choose: 'again' }), { code: 'unavailable' });
  f.update('serverRequest/resolved', { threadId: 'other', requestId: 0 });
  assert.equal(s.value.requests.length, 1);
  f.update('serverRequest/resolved', { requestId: 0 });
  await reply;
  assert.deepEqual(f.writes, [{ id: 0, result: { answers: { choose: { answers: ['yes'] } } } }]);
  assert.equal(s.value.requests.length, 0);
  await assert.rejects(s.replyUserInput(card, { choose: 'again' }), { code: 'unavailable' });
});

test('desktop resolution, permission guards, approval and stop are scoped to the active turn', async t => {
  const f = fixture(t, { initialStatus: 'active', replay: question });
  const s = await f.open();
  const oldQuestion = s.value.requests[0].id;
  f.update('serverRequest/resolved', { requestId: 0 });
  await assert.rejects(s.replyUserInput(oldQuestion, { choose: 'yes' }), { code: 'unavailable' });
  const approval = { id: 12, method: 'item/commandExecution/requestApproval', params: {
    threadId, turnId, itemId: 'cmd', kind: 'command', command: 'echo test', availableDecisions: ['accept', 'decline'],
  } };
  f.notify(approval);
  const card = s.value.requests[0].id;
  await assert.rejects(s.replyApproval(card, 'file', 'accept'), { code: 'unavailable' });
  await assert.rejects(s.replyApproval(card, 'command', 'cancel'), { code: 'unavailable' });
  const reply = s.replyApproval(card, 'command', 'decline');
  f.update('serverRequest/resolved', { requestId: 12 });
  await reply;
  assert.deepEqual(f.writes, [{ id: 12, result: { decision: 'decline' } }]);
  await assert.rejects(s.stopTurn('stale'), { code: 'unavailable' });
  await s.stopTurn(turnId);
  assert.deepEqual(f.calls.at(-1), ['turn/interrupt', { threadId, turnId }]);
  f.notify({ ...approval, id: 13, params: { ...approval.params, additionalPermissions: {} } });
  await assert.rejects(s.replyApproval(s.value.requests[0].id, 'command', 'accept'), { code: 'unavailable' });
});

test('streamed results preserve user and tool items and never duplicate the completion summary', async t => {
  const f = fixture(t, { initialStatus: 'active' }), s = await f.open();
  const line = { id: 'output', type: 'agentMessage', text: 'reply' };
  const previous = s.value;
  f.update('item/started', { turnId, item: { ...line, text: '' } });
  const next = once(s, 'state');
  f.update('item/agentMessage/delta', { turnId, itemId: 'output', delta: 'rep' });
  await next;
  assert.equal(s.value.turns[0].items.at(-1).text, 'rep');
  f.update('item/completed', { turnId, item: line });
  f.update('thread/status/changed', { status: { type: 'idle' } });
  f.update('turn/completed', { turn: { id: turnId, status: 'completed', items: [line], itemsView: 'summary' } });
  const view = desktopView(s.value);
  assert.equal(view.runtimeStatus, 'idle');
  assert.equal(view.turns[0].status, 'completed');
  assert.deepEqual(view.turns[0].items.map(i => i.id), ['prompt', 'tool', 'output']);
  assert.equal(view.turns[0].items[2].text, 'reply');
  assert.equal(previous.turns[0].items.length, 2);
});

test('model service receives a matching settings update from a second observer', async t => {
  const f = fixture(t), s = await f.open();
  const service = createModelService({
    request: async () => ({ data: [{ model: 'two', displayName: 'Two', supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high', hidden: false }], nextCursor: null }),
    sessionFor: () => s, createObserver: () => f.session(),
  });
  assert.equal((await service.change({ deviceId: 'phone', threadId, model: 'two', effort: 'high' })).status, 'accepted');
  assert.equal(service.status(threadId), null);
  assert.equal(desktopView(s.value).model, 'two');
  assert.equal((await s.setCollaborationMode('plan')).applied, true);
  assert.equal(desktopView(s.value).collaborationMode, 'plan');
  assert.equal(f.calls.filter(([method]) => method === 'thread/resume').length, 1);
  assert.equal(f.calls.at(-1)[1].collaborationMode.settings.developer_instructions, null);
});

test('account change revokes live updates and prevents replies before dispatch', async t => {
  const f = fixture(t, { initialStatus: 'active', replay: question }), s = await f.open();
  f.revoke();
  await assert.rejects(s.replyUserInput(s.value.requests[0].id, { choose: 'yes' }), { code: 'unavailable' });
  assert.equal(f.writes.length, 0);
  f.update('serverRequest/resolved', { requestId: 0 });
  assert.equal(s.status, 'unavailable');
  assert.equal(s.value, null);
});

test('an unconfirmed answer remains uncertain on disconnection', async t => {
  const f = fixture(t, { initialStatus: 'active', replay: question }), s = await f.open();
  const reply = s.replyUserInput(s.value.requests[0].id, { choose: 'yes' });
  f.client.emit('unavailable');
  await assert.rejects(reply, { code: 'outcome-unknown' });
  assert.equal(s.status, 'unavailable');
  assert.equal(f.client.listenerCount('outbound'), 0);
});

test('stale commands with a recycled request number cannot approve a new target', async t => {
  const f = fixture(t, { initialStatus: 'active' }), s = await f.open();
  const request = { id: 2, method: 'item/commandExecution/requestApproval',
    params: { threadId, turnId, itemId: 'first', command: 'echo test' } };
  f.notify(request);
  const previous = s.value.requests[0].id;
  f.update('serverRequest/resolved', { requestId: 2 });
  f.notify({ ...request, params: { ...request.params, itemId: 'second' } });
  assert.notEqual(previous, s.value.requests[0].id);
  await assert.rejects(s.replyApproval(previous, 'command', 'accept'), { code: 'unavailable' });
  assert.equal(f.writes.length, 0);
});

test('a rapid return waits for the previous unsubscribe and discards its late events', async t => {
  const detach = Promise.withResolvers();
  const f = fixture(t, { control: method => method === 'thread/unsubscribe' && detach.promise });
  const s = await f.open();
  await s.close();
  const returning = f.open();
  await tick();
  f.update('thread/closed');
  f.notify(question);
  assert.equal(f.calls.filter(([method]) => method === 'thread/resume').length, 1);
  detach.resolve({});
  const next = await returning;
  assert.equal(next.value.requests.length, 0);
  assert.equal(f.calls.filter(([method]) => method === 'thread/resume').length, 2);
});

test('coalesced WebSocket frames immediately after resume preserve the first activity', async t => {
  const f = fixture(t, { control(method) {
    if (method !== 'thread/resume') return;
    const result = { thread: { id: threadId, status: { type: 'idle' } },
      initialTurnsPage: { data: [], nextCursor: null }, collaborationMode: mode };
    f.notify({ id: 21, result });
    f.update('thread/status/changed', { status: { type: 'active', activeFlags: [] } });
    f.update('turn/started', { turn: { id: turnId, status: 'inProgress', items: [] } });
    f.update('item/agentMessage/delta', { turnId, itemId: 'output', delta: 'first' });
    return result;
  } });
  const s = await f.open();
  assert.equal(s.value.turns[0].items[0].text, 'first');
  assert.equal(s.value.threadRuntimeStatus.type, 'active');
});

test('an interrupted turn only resumes the exact new head and never jumps another submission', async t => {
  const item = { id: 'queued', clientUserMessageId: 'phone' };
  for (const scenario of ['ours', 'earlier', 'changed', 'consumed', 'active', 'revoked', 'closed', 'lost-ack']) {
    const f = fixture(t, { lastStatus: 'interrupted', control(method) {
      if (method === 'thread/queue/list') {
        if (scenario === 'earlier') return { data: [{ ...item, id: 'other' }] };
        if (scenario === 'changed') return { data: [{ ...item, clientUserMessageId: 'different' }] };
        if (scenario === 'consumed') return { data: [] };
        if (scenario === 'active') f.update('thread/status/changed', { status: { type: 'active' } });
        if (scenario === 'revoked') f.revoke();
        if (scenario === 'closed') f.client.emit('unavailable');
        return { data: [item] };
      }
      if (method === 'thread/queue/start' && scenario === 'lost-ack') throw new Error('timeout');
    } });
    const phone = await f.open();
    let count = 0;
    f.queue.enqueue = async () => { count++; return { queuedSubmission: item }; };
    const write = phone.sendText('after stop', { clientUserMessageId: 'phone' });
    if (['lost-ack', 'revoked'].includes(scenario)) await assert.rejects(write, { code: 'outcome-unknown' });
    else await write;
    assert.equal(count, 1, scenario);
    assert.deepEqual(f.calls.filter(([name]) => name === 'thread/queue/start'),
      ['ours', 'lost-ack'].includes(scenario) ? [['thread/queue/start', { threadId, queuedSubmissionId: item.id }]] : [], scenario);
  }
});

test('a shared turn keeps subsecond timing only when its UUIDv7 and native timestamp agree', async t => {
  const id = '01a27dda-90e3-7a41-8000-000000000001';
  for (const [turn, expected] of [
    [{ id, startedAt: 1797407805 }, 1797407805667],
    [{ id, startedAt: 1797407804 }, 1797407804000],
    [{ id: id.replace('-7a41-', '-4a41-'), startedAt: 1797407805 }, 1797407805000],
    [{ id, startedAt: null }, null],
  ]) {
    const f = fixture(t, { control(method) {
      if (method === 'thread/resume') return {
        thread: { id: threadId, status: { type: 'idle' } }, collaborationMode: mode,
        initialTurnsPage: { data: [{ ...turn, status: 'completed', items: [] }], nextCursor: null },
      };
    } });
    const phone = await f.open();
    assert.equal(phone.value.turns[0].turnStartedAtMs, expected);
  }
});
