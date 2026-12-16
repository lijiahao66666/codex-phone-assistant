import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { isolatedCliEnv, isolatedSocketPath } from '../../test-support/isolated-cli.mjs';
import { PairingConnector } from '../../src/pairing/connector.mjs';
import { createPairingPanel } from '../../src/pairing/panel.mjs';
import { createPairRelay } from '../../src/relay/server.mjs';
import { createOwnerRuntime } from '../../src/desktop/owner-runtime.mjs';
import { createPairedDesktopConnector } from '../../src/pairing/paired-connector.mjs';
import { DesktopSession } from '../../src/desktop/session.mjs';
import { DesktopIpc } from '../../src/desktop/ipc.mjs';
import { listDesktopThreads } from '../../src/desktop/thread-list.mjs';
import { readRolloutHistory } from '../../src/desktop/rollout-history.mjs';

const cli = process.env.CODEX_PHONE_TEST_BIN;
const command = process.platform === 'win32' ? 'Get-Location' : 'pwd';
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(resolve));
// Terminate TLS on loopback like the deployed reverse proxy. Preserve
// browser cookies and fetch metadata, and only map our own origin.
async function secureFront(dir, base, origin) {
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const server = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.headers.host !== new URL(url).host) return res.writeHead(403).end();
    const headers = { ...req.headers, host: new URL(base).host };
    if (headers.origin === url) headers.origin = origin;
    const upstream = request(base, { path: req.url, method: req.method, headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  const url = 'https://127.0.0.1:' + await listen(server);
  return { server, url };
}

function modelItem(n) {
  if (n === 2) return { id: 'fc_question', type: 'function_call', name: 'request_user_input',
    call_id: 'call_question', status: 'completed', arguments: JSON.stringify({ questions: [{
      id: 'colour', header: 'Colour', question: 'Choose a colour',
      options: [{ label: 'Blue', description: 'First option' }, { label: 'Green', description: 'Second option' }],
    }] }) };
  if (n === 4) return { id: 'fc_approval', type: 'function_call', name: 'exec_command',
    call_id: 'call_approval', status: 'completed', arguments: JSON.stringify({ cmd: command,
      sandbox_permissions: 'require_escalated', justification: 'Check isolated folder' }) };
  return { id: 'msg_' + n, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'Browser reply ' + n, annotations: [] }] };
}

function localModel(calls) {
  return createServer((req, res) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      if (req.url !== '/v1/responses' || req.method !== 'POST') return res.writeHead(404).end();
      calls.push(JSON.parse(data));
      const n = calls.length, item = modelItem(n);
      const response = { id: 'resp_' + n, object: 'response', status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [type, payload] of [
        ['response.created', { response: { ...response, status: 'in_progress', output: [] } }],
        ['response.output_item.added', { output_index: 0, item }],
        ['response.output_item.done', { output_index: 0, item }],
        ['response.completed', { response }],
      ]) res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
      res.end();
    });
  });
}

test('mobile H5 pairs, creates a chat, answers a question and approves a read-only command', { timeout: 125000 }, async t => {
  assert.ok(cli, 'CODEX_PHONE_TEST_BIN required');
  const dir = await mkdtemp(join(tmpdir(), 'cpa-ui-'));
  const calls = [], errors = [];
  const model = localModel(calls);
  let browser, front, relay, runtime, connector, panel;
  try {
    const modelPort = await listen(model);
    const reserve = createServer();
    const port = await listen(reserve);
    await close(reserve);
    const base = 'http://127.0.0.1:' + port;
    const origin = 'https://127.0.0.1:' + port;
    relay = createPairRelay({ origin, database: join(dir, 'relay.sqlite'), requestTimeoutMs: 20000 });
    await relay.listen(port);
    front = await secureFront(dir, base, origin);
    const configPath = join(dir, 'panel.json');
    const manager = new PairingConnector({ origin: front.url, configPath,
      fetchImpl: (url, init) => {
        assert.equal(url.origin, front.url);
        return fetch(base + url.pathname, init);
      },
    });
    const host = await manager.enroll({ name: 'CI desktop' });
    panel = createPairingPanel({ manager });
    const panelUrl = await panel.listen();
    // The connector uses the relay's private loopback WS listener.
    const credentialPath = join(dir, 'host.json');
    const credentials = JSON.parse(readFileSync(configPath, 'utf8'));
    await writeFile(credentialPath, JSON.stringify({ ...credentials, origin: base }), { mode: 0o600 });
    await writeFile(join(dir, '.codex-global-state.json'), JSON.stringify({
      'local-projects': { project: { id: 'project', name: 'CI workspace', rootPaths: [dir] } },
    }));
    const socketPath = isolatedSocketPath(dir);
    const config = ['model_provider="mock"', 'model="mock-model"', 'approval_policy="on-request"',
      'sandbox_mode="workspace-write"', 'features.default_mode_request_user_input=true',
      'model_providers.mock.name="mock"', 'model_providers.mock.base_url="http://127.0.0.1:' + modelPort + '/v1"',
      'model_providers.mock.wire_api="responses"', 'model_providers.mock.env_key="PHONE_TEST_KEY"',
      'model_providers.mock.request_max_retries=0', 'model_providers.mock.stream_max_retries=0'].flatMap(value => ['-c', value]);
    runtime = await createOwnerRuntime({ hostId: host.hostId, codexHome: dir, dataDir: join(dir, 'assistant'),
      ownerOptions: { binary: cli, cwd: dir, socketPath, startRouterWhenMissing: true,
        args: [...config, 'app-server'], env: isolatedCliEnv(dir) } });
    connector = await createPairedDesktopConnector({ credentialPath, allowInsecureForTests: true, retryMs: 25,
      ownerRouter: runtime.router, modelJournal: runtime.modelJournal,
      modelRequest: (method, params) => runtime.owner.request(method, params),
      listThreads: options => listDesktopThreads({ ...options, codexHome: dir }),
      readHistory: (id, options) => readRolloutHistory(id, { ...options, codexHome: dir }),
      createSession: ({ conversationId }) => new DesktopSession({ conversationId, retryBaseMs: 50,
        createClient: () => new DesktopIpc({ socketPath, timeout: 1500 }) }),
    });
    connector.start();
    browser = await chromium.launch({ channel: 'chrome' });
    const desktop = await browser.newPage();
    desktop.on('pageerror', err => errors.push(err.name));
    await desktop.goto(panelUrl);
    await desktop.click('#pair');
    const code = await desktop.locator('#code:visible').innerText();
    assert.match(code, /^\d{6}$/);
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
    phone.setDefaultTimeout(18000);
    phone.on('pageerror', err => errors.push(err.name));
    await phone.route('**/*', route => new URL(route.request().url()).origin === front.url ? route.continue() : route.abort());
    const responseTo = path => phone.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST');
    await phone.goto(front.url + '/#new');
    await phone.locator('#code').fill(code);
    const [waiting] = await Promise.all([responseTo('/api/pair'), phone.click('#submit')]);
    assert.equal(waiting.status(), 202);
    assert.equal((await manager.listPairRequests()).length, 1);
    assert.equal((await manager.listDevices()).length, 0);
    await Promise.all([
      phone.waitForResponse(r => new URL(r.url()).pathname === '/api/pair/claim' && r.status() === 200),
      desktop.getByRole('button', { name: '允许', exact: true }).click(),
    ]);
    await phone.waitForURL('**/h5/v1.0.2-open2/desktop.html');
    const devices = await phone.evaluate(() => fetch('/api/devices').then(r => r.json()));
    assert.equal(devices.devices.length, 1);
    assert.equal(devices.devices[0].hostId, host.hostId);
    assert.equal(devices.devices[0].deviceId, devices.currentDeviceId);
    assert.equal((await manager.listDevices())[0].deviceId, devices.currentDeviceId);
    t.diagnostic('Pairing confirmed by the host and the versioned H5 loaded');
    const send = async text => {
      await phone.fill('#message', text);
      await phone.click('#send-message');
    };
    const reply = n => phone.locator('#turns').getByText('Browser reply ' + n, { exact: true }).waitFor();
    await phone.click('#open-sidebar');
    await phone.click('.project-new-chat');
    const [creation] = await Promise.all([
      phone.waitForResponse(r => r.request().method() === 'POST' && /^\/api\/chats(\/submit)?$/.test(new URL(r.url()).pathname)),
      send('Browser first request'),
    ]);
    assert.equal(creation.status(), 202);
    const { threadId } = await creation.json();
    assert.ok(threadId);
    await reply(1);
    const api = '/api/threads/' + threadId;
    const followUp = async text => {
      const [sent] = await Promise.all([responseTo(api + '/messages'), send(text)]);
      assert.equal(sent.status(), 202);
    };
    t.diagnostic('New chat created from H5 with a real CLI and a simulated model');
    await followUp('Ask me a question');
    await phone.getByText('Choose a colour', { exact: true }).waitFor();
    await phone.locator('.user-input-option').filter({ hasText: 'Green' }).click();
    const [answer] = await Promise.all([
      responseTo(api + '/user-input'), phone.getByRole('button', { name: '提交', exact: true }).click(),
    ]);
    assert.equal(answer.status(), 202);
    await reply(3);
    const answerOutput = calls[2].input.filter(v => v.type === 'function_call_output' && v.call_id === 'call_question');
    assert.equal(answerOutput.length, 1);
    assert.deepEqual(JSON.parse(answerOutput[0].output).answers.colour.answers, ['Green']);
    await phone.locator('.user-input-question').waitFor({ state: 'hidden' });
    t.diagnostic('Chosen answer reached the CLI and the pending question cleared');
    await followUp('Request approval');
    const [approve] = await Promise.all([
      responseTo(api + '/approvals'), phone.locator('.approval-actions .approval-accept').click(),
    ]);
    assert.equal(approve.status(), 202);
    await reply(5);
    await phone.locator('.approval-actions').waitFor({ state: 'hidden' });
    const executed = calls[4].input.filter(v => v.type === 'function_call_output' && v.call_id === 'call_approval');
    assert.equal(executed.length, 1);
    assert.match(executed[0].output, /Process exited with code 0/);
    assert.equal(calls.length, 5);
    for (const text of ['Browser first request', 'Ask me a question', 'Request approval']) {
      assert.equal(await phone.locator('#turns').getByText(text, { exact: true }).count(), 1);
    }
    assert.deepEqual(errors, []);
    t.diagnostic('Approval completed and generated one final response');
  } finally {
    await browser?.close();
    await panel?.close();
    if (front) { front.server.closeAllConnections(); await close(front.server); }
    await connector?.close();
    await runtime?.close({ force: true });
    await relay?.close();
    await close(model);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
