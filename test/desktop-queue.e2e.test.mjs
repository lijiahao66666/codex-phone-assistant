import test from 'node:test';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { connectSharedDesktop } from '../src/desktop/shared-link.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID, createECDH, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as reserveServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerClient } from '../src/desktop/app-server-client.mjs';
import { createOwnerRuntime } from '../src/desktop/owner-runtime.mjs';
import { listDesktopThreads } from '../src/desktop/thread-list.mjs';
import { readRolloutHistory } from '../src/desktop/rollout-history.mjs';
import { createPairedDesktopConnector } from '../src/pairing/paired-connector.mjs';
import { generateVapidKeys } from '../src/notifications/push-service.mjs';
import { TaskNotificationMonitor } from '../src/notifications/task-monitor.mjs';
import { createPairRelay } from '../src/relay/server.mjs';

const binary = process.env.CODEX_PHONE_TEST_BIN || '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

async function until(check, description) {
  const end = Date.now() + 18000;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(40);
  }
  assert.fail('Timed out waiting for ' + description);
}

function desktopSettings(dir) {
  const db = new DatabaseSync(join(dir, '.codex-global-state.sqlite'));
  try {
    db.exec('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))');
    const put = db.prepare('INSERT INTO settings VALUES(?,?,?)');
    put.run('global', 'local-projects', JSON.stringify({ project: { id: 'project', name: 'Isolated', rootPaths: [dir] } }));
    const identity = { userId: 'test-user', accountId: 'test-account' };
    const hash = createHash('sha256').update(JSON.stringify([identity.userId, identity.accountId])).digest('hex');
    put.run('electron-owner-atoms:' + hash, 'local-document-identity', JSON.stringify(identity));
  } finally { db.close(); }
}

async function readStates(reader, received) {
  const decoder = new TextDecoder();
  let pending = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const frames = pending.split('\n\n');
    pending = frames.pop();
    for (const frame of frames) {
      if (frame.startsWith('event: state\n')) received(JSON.parse(frame.slice(frame.indexOf('data: ') + 6)).conversation);
    }
  }
}

async function createWithUpload({ post, base, headers, text, model, effort }) {
  const requestId = randomUUID(), title = text;
  const data = Buffer.from('isolated attachment'), file = { name: 'note.txt', kind: 'file', size: data.length };
  const sha256 = value => createHash('sha256').update(value).digest('hex');
  const files = [{ ...file, sha256: sha256(data) }];
  const digest = sha256(JSON.stringify({ text, model, effort, files }));
  const prepared = await post('/api/chats/prepare', { requestId, projectId: 'project', digest, title, model, effort });
  assert.equal(prepared.status, 202, await prepared.clone().text());
  const { threadId } = await prepared.json();
  const path = '/api/threads/' + threadId + '/uploads';
  const creation = { 'x-creation-id': requestId };
  const start = await post(path, file, creation);
  assert.equal(start.status, 200, await start.clone().text());
  const { uploadId } = await start.json();
  const chunk = await fetch(base + path + '/' + uploadId + '/chunks/0', {
    method: 'PUT', headers: { ...headers, ...creation, 'content-type': 'application/octet-stream' }, body: data,
  });
  assert.ok(chunk.ok, await chunk.text());
  const finish = await post(path + '/' + uploadId + '/finish', undefined, creation);
  assert.equal(finish.status, 200, await finish.clone().text());
  const { attachmentId } = await finish.json();
  const created = await post('/api/chats/submit', { requestId, text, attachmentIds: [attachmentId], title, model, effort });
  assert.equal(created.status, 202, await created.clone().text());
  assert.equal((await created.json()).threadId, threadId);
  return threadId;
}

// Two independent stdio processes share only an isolated Codex home. Only the
// Desktop process may resume the released thread or start a turn directly.
for (const [upload, shared] of [[false, false], [true, false], [false, true]]) test(`${shared ? 'Shared' : 'Queue'} paired phone queues ${upload ? 'a prepared file' : 'text'} to Desktop and follows both clients without duplicate messages`, {
  timeout: 75000, skip: !existsSync(binary) && 'Set CODEX_PHONE_TEST_BIN to a queue-capable CLI',
}, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'phone-queue-')));
  let desktop, runtime, connector, relay, reader, reading, server, sharedClient;
  let completeQueueTurn;
  const requests = [], deliveries = [];
  const mock = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    const n = requests.push(JSON.parse(body));
    if (!shared && n === 3) {
      await new Promise(resolve => {
        completeQueueTurn = resolve;
        res.once('close', resolve);
      });
      if (res.destroyed) return;
    }
    if (shared && n === 7) {
      await new Promise(resolve => res.once('close', resolve));
      return;
    }
    const item = shared && (n === 4 || n === 6) ? {
      id: 'fc_' + n, call_id: 'call_' + n, type: 'function_call', status: 'completed',
      ...(n === 4 ? { namespace: 'message_user', name: 'request_user_input', arguments: JSON.stringify({
        questions: [{ id: 'pick', header: 'Local', question: 'Choose', options: [
          { label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }],
      }) } : { name: 'exec_command', arguments: JSON.stringify({
        cmd: 'pwd', sandbox_permissions: 'require_escalated', justification: 'Isolated cancellation test',
      }) }),
    } : { type: 'message', role: 'assistant', id: 'msg_' + n, phase: 'final_answer', status: 'completed',
      content: [{ type: 'output_text', text: 'reply ' + n }] };
    const response = { id: 'resp_' + n, status: 'completed', output: [item], usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const payload of [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ]) res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
    res.end();
  });
  try {
    await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
    desktopSettings(dir);
    const reserve = reserveServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
    const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
    const base = 'http://127.0.0.1:' + port, origin = 'https://127.0.0.1:' + port;
    const notifications = shared ? {
      database: ':memory:', vapidDetails: { subject: 'mailto:push@example.test', ...await generateVapidKeys() },
      sendNotification: async (_subscription, payload) => { deliveries.push(JSON.parse(payload)); return { statusCode: 201 }; },
    } : null;
    relay = createPairRelay({ origin, notifications, imageUpload: upload, database: join(dir, 'relay.sqlite'), requestTimeoutMs: 15000 });
    await relay.listen(port);
    const headers = { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
    const post = (path, value, extra) => fetch(base + path, {
      method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(value),
    });
    const host = await (await post('/api/enroll', { name: 'Isolated desktop' })).json();
    const code = await (await post('/api/host/pair-code', {}, { authorization: 'Bearer ' + host.secret })).json();
    const pairing = await post('/api/pair', { qrToken: code.qrToken });
    assert.equal(pairing.status, 200);
    headers.cookie = pairing.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const credentialPath = join(dir, 'host.json');
    await writeFile(credentialPath, JSON.stringify({ hostId: host.hostId, secret: host.secret, origin: base }), { mode: 0o600 });

    const args = ['approval_policy="on-request"', 'sandbox_mode="read-only"', 'model_provider="loopback"', 'model="gpt-5"', 'model_providers.loopback.name="loopback"',
      `model_providers.loopback.base_url="http://127.0.0.1:${mock.address().port}/v1"`, 'model_providers.loopback.wire_api="responses"',
      'model_providers.loopback.request_max_retries=0', 'model_providers.loopback.stream_max_retries=0',
      'cli_auth_credentials_store="file"', 'check_for_update_on_startup=false', 'analytics.enabled=false'].flatMap(setting => ['-c', setting]);
    args.push('app-server', '--stdio');
    const env = { HOME: dir, CODEX_HOME: dir, TMPDIR: dir, PATH: process.env.PATH, HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
    const ownerOptions = { binary, cwd: dir, args, env };
    if (shared) {
      const socket = join(dir, 'app.sock');
      server = spawn(binary, [...args.slice(0, -1), '--listen', 'unix://' + socket], { env, cwd: dir, stdio: 'ignore' });
      await writeFile(join(dir, 'app.pid'), String(server.pid), { mode: 0o600 });
      await until(() => existsSync(socket), 'shared server');
      desktop = await connectSharedDesktop(dir);
      sharedClient = await connectSharedDesktop(dir);
    } else {
      desktop = new AppServerClient(ownerOptions);
      await desktop.initialize();
    }
    runtime = await createOwnerRuntime({ hostId: host.hostId, codexHome: dir, dataDir: join(dir, 'assistant'), ownerOptions,
      wakeQueuedThread: async threadId => { await desktop.request('thread/resume', { threadId }); } });
    const assistantMethods = [], desktopStarts = [];
    if (shared) {
      const request = sharedClient.request.bind(sharedClient);
      sharedClient.request = (method, params, options) => {
        if (method === 'thread/queue/start') desktopStarts.push(params);
        return request(method, params, options);
      };
    }
    // Capture the actual wire, including requests sent with observe:false.
    const client = runtime.owner.client, sendRaw = client.sendRaw.bind(client);
    client.sendRaw = raw => { assistantMethods.push(JSON.parse(raw).method); return sendRaw(raw); };
    connector = await createPairedDesktopConnector({ credentialPath, allowInsecureForTests: true, traceForTests: () => {},
      imageUpload: upload, uploadRoot: join(dir, 'uploads'),
      createNotificationMonitorForTests: options => new TaskNotificationMonitor({ ...options, readState: async () => null, pollMs: 150 }),
      sharedLink: shared ? Object.assign(new EventEmitter(), { current: sharedClient }) : null, ownerRouter: runtime.router, modelJournal: runtime.modelJournal, modelRequest: (method, params) => runtime.owner.request(method, params),
      listThreads: options => listDesktopThreads({ ...options, codexHome: dir }),
      readHistory: (id, options) => readRolloutHistory(id, { ...options, codexHome: dir }) });
    connector.start();
    await until(async () => (await (await fetch(base + '/api/host-status', { headers })).json()).online, 'connector online');

    const prompts = ['first phone message', 'second phone message', 'desktop continuation'];
    let threadId, selection;
    if (upload) {
      const { models } = await (await fetch(base + '/api/models', { headers })).json();
      const initial = models.find(entry => entry.supportedReasoningEfforts.length > 1);
      assert.ok(initial);
      selection = { model: initial.model, effort: initial.supportedReasoningEfforts.find(e => e !== initial.defaultReasoningEffort) };
      threadId = await createWithUpload({ post, base, headers, text: prompts[0], ...selection });
    } else {
      const created = await post('/api/chats', { projectId: 'project', text: prompts[0], requestId: randomUUID() });
      assert.equal(created.status, 202, await created.clone().text());
      threadId = (await created.json()).threadId;
    }
    const path = '/api/threads/' + threadId;
    const stream = await fetch(base + path + '/events', { headers, signal: AbortSignal.timeout(55000) });
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get('x-codex-stop-supported'), shared ? null : '0');
    let latest, readError;
    reader = stream.body.getReader();
    reading = readStates(reader, value => { latest = value; }).catch(error => { readError = error; });
    const expectTurns = async n => {
      await until(() => {
        if (readError) throw readError;
        return latest?.runtimeStatus === 'idle' && latest.turns.some(turn => turn.items.some(item => item.text === 'reply ' + n));
      }, 'phone stream reply ' + n);
      assert.equal(latest.id, threadId);
      const messages = latest.turns.flatMap(turn => turn.items.filter(item => item.type === 'userMessage').map(item => item.text));
      assert.deepEqual(messages.map(text => text.split('\n')[0]), prompts.slice(0, n));
      if (upload) assert.match(messages[0], /note\.txt/);
      assert.deepEqual(latest.turns.flatMap(turn => turn.items.filter(item => item.type === 'agentMessage').map(item => item.text)),
        prompts.slice(0, n).map((_, index) => 'reply ' + (index + 1)));
    };
    await expectTurns(1);
    const change = await post('/api/threads/' + threadId + '/mode', { mode: 'plan' });
    assert.equal(change.status, shared ? 202 : 409, await change.clone().text());
    if (shared) {
      await until(() => latest.collaborationMode === 'plan', 'plan mode');
      const { models } = await (await fetch(base + '/api/models', { headers })).json();
      const selected = models.find(entry => entry.model !== 'gpt-5' && entry.supportedReasoningEfforts.length > 1);
      const effort = selected.supportedReasoningEfforts.find(option => option !== selected.defaultReasoningEffort);
      const update = await post(path + '/model', { model: selected.model, effort });
      assert.equal(update.status, 202, await update.clone().text());
      await until(async () => (await (await fetch(base + path + '/model-status', { headers })).json()).locked === false, 'settings unlocked');
      selection = { model: selected.model, effort };
    }
    const sent = await post('/api/threads/' + threadId + '/messages', { text: prompts[1] });
    assert.equal(sent.status, 202, await sent.clone().text());
    await expectTurns(2);
    const continuation = await desktop.request('turn/start', { threadId, input: [{ type: 'text', text: prompts[2], text_elements: [] }] });
    if (!shared) {
      await until(() => completeQueueTurn, 'active desktop turn');
      const stop = await post(path + '/stop', { turnId: continuation.turn.id });
      assert.equal(stop.status, 409, await stop.clone().text());
      assert.equal((await stop.json()).error, 'stop-unavailable-in-queue');
      const running = (await desktop.request('thread/read', { threadId, includeTurns: true })).thread;
      assert.equal(running.turns.at(-1).status, 'inProgress');
      completeQueueTurn();
    }
    await expectTurns(3);

    const { thread } = await desktop.request('thread/read', { threadId, includeTurns: true });
    assert.deepEqual(thread.turns.map(turn => turn.status), ['completed', 'completed', 'completed']);
    assert.deepEqual(thread.turns.flatMap(turn => turn.items.filter(item => item.type === 'userMessage').map(item => item.content[0].text.split('\n')[0])), prompts);
    assert.equal(requests.length, 3);
    if (selection) for (const request of requests.slice(shared ? 1 : 0)) {
      assert.equal(request.model, selection.model);
      assert.equal(request.reasoning?.effort, selection.effort);
    }
    if (shared) {
      const keys = createECDH('prime256v1'); keys.generateKeys();
      const subscription = { endpoint: 'https://web.push.apple.com/' + randomUUID(),
        keys: { p256dh: keys.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
      assert.equal((await post('/api/notifications', { subscription })).status, 200);
      await until(async () => (await (await fetch(base + '/api/notifications', { headers })).json()).monitorStatus === 'healthy', 'notification baseline');
      assert.equal(deliveries.length, 0);
      const trigger = () => desktop.request('turn/start', { threadId, input: [{ type: 'text', text: 'test', text_elements: [] }] });
      const question = await trigger();
      await until(() => latest.requests.some(r => r.kind === 'userInput'), 'question');
      await until(() => deliveries.some(event => event.kind === 'question'), 'question notification');
      const reply = await post(path + '/user-input', { requestId: latest.requests[0].id, answers: { pick: 'Yes' } });
      assert.equal(reply.status, 202, await reply.clone().text());
      await until(() => !latest.requests.length && latest.runtimeStatus === 'idle' && latest.turns.at(-1).id === question.turn.id, 'question resolved');
      await trigger();
      await until(() => latest.requests.some(r => r.kind === 'command'), 'approval');
      await until(() => deliveries.some(event => event.kind === 'approval'), 'approval notification');
      const cancel = await post(path + '/approvals', { requestId: latest.requests[0].id, kind: 'command', decision: 'cancel' });
      assert.equal(cancel.status, 202, await cancel.clone().text());
      await until(() => !latest.requests.length && latest.runtimeStatus === 'idle', 'approval resolved');
      const running = await trigger();
      await until(() => requests.length === 7 && latest.runtimeStatus === 'active', 'running');
      const stop = await post(path + '/stop', { turnId: running.turn.id });
      assert.equal(stop.status, 202, await stop.clone().text());
      await until(() => latest.runtimeStatus === 'idle' && latest.turns.at(-1).status === 'interrupted', 'stop');
      // Waking the window after an interruption can leave a phone message
      // queued indefinitely. Desktop must consume the existing entry once.
      assert.equal(desktopStarts.length, 0);
      const afterStop = await post(path + '/messages', { text: 'after stop' });
      assert.equal(afterStop.status, 202, await afterStop.clone().text());
      await until(() => latest.runtimeStatus === 'idle' && latest.turns.at(-1).items.some(i => i.text === 'reply 8'), 'reply after stop');
      assert.equal((await desktop.request('thread/queue/list', { threadId })).data.length, 0);
      assert.equal(requests.length, 8);
      const history = (await desktop.request('thread/read', { threadId, includeTurns: true })).thread.turns;
      assert.equal(history.flatMap(t => t.items).filter(i => i.type === 'userMessage' && i.content[0]?.text === 'after stop').length, 1);
      assert.equal(desktopStarts.length, 1);
      assert.equal(desktopStarts[0].threadId, threadId);
      assert.ok(desktopStarts[0].queuedSubmissionId);
      await until(() => deliveries.some(event => event.kind === 'completed'), 'completion after stop');

      // No phone SSE viewer remains; only the desktop notification observer is active.
      await reader.cancel(); await reading;
      await delay(550);
      await trigger();
      await until(() => deliveries.filter(event => event.kind === 'completed').length === 2, 'background completion');
      assert.deepEqual(deliveries.map(event => event.kind), ['question', 'approval', 'completed', 'completed']);
    }
    assert.equal(assistantMethods.filter(method => method === 'thread/queue/add').length, shared ? 3 : 2);
    assert.ok(!assistantMethods.some(method => ['thread/resume', 'turn/start', 'turn/steer', 'thread/queue/start'].includes(method)));
    assert.deepEqual((await runtime.owner.client.request('thread/loaded/list', {})).data, []);
  } finally {
    completeQueueTurn?.();
    await reader?.cancel().catch(() => {}); await reading;
    await connector?.close(); await runtime?.close({ force: true }); await desktop?.close();
    await sharedClient?.close();
    if (server && server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit');
      server.kill('SIGTERM');
      await exit;
    }
    await relay?.close(); mock.closeAllConnections(); await new Promise(resolve => mock.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
