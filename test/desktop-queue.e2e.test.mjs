import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
for (const upload of [false, true]) test(`paired phone queues ${upload ? 'a prepared file' : 'text'} to Desktop and follows both clients without duplicate messages`, {
  timeout: 75000, skip: !existsSync(binary) && 'Set CODEX_PHONE_TEST_BIN to a queue-capable CLI',
}, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'phone-queue-')));
  let desktop, runtime, connector, relay, reader, reading;
  const requests = [];
  const mock = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    const n = requests.push(JSON.parse(body));
    const item = { type: 'message', role: 'assistant', id: 'msg_' + n, phase: 'final_answer', status: 'completed',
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
    relay = createPairRelay({ origin, imageUpload: upload, database: join(dir, 'relay.sqlite'), requestTimeoutMs: 15000 });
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

    const args = ['model_provider="loopback"', 'model="gpt-5"', 'model_providers.loopback.name="loopback"',
      `model_providers.loopback.base_url="http://127.0.0.1:${mock.address().port}/v1"`, 'model_providers.loopback.wire_api="responses"',
      'model_providers.loopback.request_max_retries=0', 'model_providers.loopback.stream_max_retries=0',
      'cli_auth_credentials_store="file"', 'check_for_update_on_startup=false', 'analytics.enabled=false'].flatMap(setting => ['-c', setting]);
    args.push('app-server', '--stdio');
    const env = { HOME: dir, CODEX_HOME: dir, TMPDIR: dir, PATH: process.env.PATH, HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
    const ownerOptions = { binary, cwd: dir, args, env };
    desktop = new AppServerClient(ownerOptions);
    await desktop.initialize();
    runtime = await createOwnerRuntime({ hostId: host.hostId, codexHome: dir, dataDir: join(dir, 'assistant'), ownerOptions,
      wakeQueuedThread: async threadId => { await desktop.request('thread/resume', { threadId }); } });
    const assistantMethods = [];
    // Capture the actual wire, including requests sent with observe:false.
    const client = runtime.owner.client, sendRaw = client.sendRaw.bind(client);
    client.sendRaw = raw => { assistantMethods.push(JSON.parse(raw).method); return sendRaw(raw); };
    connector = await createPairedDesktopConnector({ credentialPath, allowInsecureForTests: true, traceForTests: () => {},
      imageUpload: upload, uploadRoot: join(dir, 'uploads'),
      ownerRouter: runtime.router, modelJournal: runtime.modelJournal, modelRequest: (method, params) => runtime.owner.request(method, params),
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
    const path = base + '/api/threads/' + threadId;
    const stream = await fetch(path + '/events', { headers, signal: AbortSignal.timeout(55000) });
    assert.equal(stream.status, 200);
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
    const sent = await post('/api/threads/' + threadId + '/messages', { text: prompts[1] });
    assert.equal(sent.status, 202, await sent.clone().text());
    await expectTurns(2);
    await desktop.request('turn/start', { threadId, input: [{ type: 'text', text: prompts[2], text_elements: [] }] });
    await expectTurns(3);

    const { thread } = await desktop.request('thread/read', { threadId, includeTurns: true });
    assert.deepEqual(thread.turns.map(turn => turn.status), ['completed', 'completed', 'completed']);
    assert.deepEqual(thread.turns.flatMap(turn => turn.items.filter(item => item.type === 'userMessage').map(item => item.content[0].text.split('\n')[0])), prompts);
    assert.equal(requests.length, 3);
    if (selection) for (const request of requests) {
      assert.equal(request.model, selection.model);
      assert.equal(request.reasoning?.effort, selection.effort);
    }
    assert.equal(assistantMethods.filter(method => method === 'thread/queue/add').length, 2);
    assert.ok(!assistantMethods.some(method => ['thread/resume', 'turn/start', 'turn/steer'].includes(method)));
    assert.deepEqual((await runtime.owner.client.request('thread/loaded/list', {})).data, []);
  } finally {
    await reader?.cancel().catch(() => {}); await reading;
    await connector?.close(); await runtime?.close({ force: true }); await desktop?.close();
    await relay?.close(); mock.closeAllConnections(); await new Promise(resolve => mock.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
