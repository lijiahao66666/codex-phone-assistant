const status = document.querySelector('#status');
const button = document.querySelector('#pair');
const result = document.querySelector('#pair-result');
const code = document.querySelector('#code');
const qr = document.querySelector('#qr');
const expiry = document.querySelector('#expiry');
const requests = document.querySelector('#requests');
const phoneConnection = document.querySelector('#phone-connection');
// Only the local Mac window has this bridge. The web panel has no restart API.
const desktop = window.webkit?.messageHandlers?.desktopAction;
if (desktop) {
  const note = document.querySelector('#startup-note');
  const title = document.querySelector('#startup-title');
  const description = document.querySelector('#startup-description');
  const action = document.querySelector('#desktop-action');
  const messages = {
    unavailable: ['共享模式暂不可用', '请重新打开手机助手。'],
    missing: ['未找到支持共享模式的 ChatGPT', '请将最新版 ChatGPT 安装到“应用程序”文件夹。'],
    multiple: ['请检查已打开的 ChatGPT', '请退出其他副本，只保留“应用程序”里的 ChatGPT。'],
    starting: ['正在打开 ChatGPT…'],
    checking: ['正在连接 ChatGPT…'],
    connected: ['已连接 ChatGPT · 共享模式', '手机操作不会重启 ChatGPT。'],
    queue: ['重启 ChatGPT 可启用共享模式', '手机操作不会重启 ChatGPT。你仍可收发消息，建议等任务完成后再重启。', 'restart'],
    sharingFailed: ['未能连接共享模式', '仍可用手机收发消息。请等任务完成后，再从这里重启 ChatGPT。', 'restart'],
    stopping: ['正在等待 ChatGPT 退出…', '如有提示，请在 ChatGPT 中确认退出。'],
    stopped: ['ChatGPT 已退出', '请从这里打开 ChatGPT，启用共享模式。', 'open'],
    startFailed: ['未能打开 ChatGPT', '请确认 ChatGPT 可以正常打开，再试一次。', 'open'],
    stopFailed: ['ChatGPT 尚未退出', '请先在 ChatGPT 中检查正在运行的任务和退出提示。', 'restart'],
  };
  let command;
  window.showDesktopStatus = state => {
    const [heading, detail, next] = messages[state] || messages.unavailable;
    title.textContent = heading;
    description.textContent = detail || '';
    description.hidden = !detail;
    command = next;
    action.hidden = !next;
    action.textContent = next === 'restart' ? '重新启动 ChatGPT' : '打开 ChatGPT';
    note.hidden = false;
  };
  action.addEventListener('click', event => {
    if (event.isTrusted && command) desktop.postMessage(command);
  });
}
// Only the installed Windows shell exposes this per-window source.
if (!desktop && window.chrome?.webview?.addEventListener) {
  const host = window.chrome.webview;
  const action = document.querySelector('#desktop-action');
  host.addEventListener('message', event => {
    if (!['shared-ready', 'shared-off'].includes(event.data)) return;
    const ready = event.data === 'shared-ready';
    document.querySelector('#startup-note').hidden = false;
    document.querySelector('#startup-title').textContent = ready ? '已连接桌面端 · 共享模式' : '尚未连接共享模式';
    document.querySelector('#startup-description').textContent = ready
      ? '手机操作不会重启桌面端。'
      : '若桌面端已打开，请等任务完成后完全退出，再从这里打开。';
    action.hidden = ready;
    action.textContent = '打开桌面端';
  });
  action.addEventListener('click', event => {
    if (event.isTrusted && !action.hidden) host.postMessage('open-shared');
  });
}
let devicesTimer, devicesGeneration = 0;
let expiryTimer, pollTimer, pollGeneration = 0, pollSequence = 0;
const deciding = new Set();
const decided = new Set();
const announced = new Set();

async function refreshDevices(generation) {
  try {
    const response = await fetch('/api/devices', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (!Array.isArray(data.devices)) throw new Error();
    if (generation !== devicesGeneration) return;
    const known = data.devices.every(device => typeof device.phoneConnected === 'boolean');
    phoneConnection.textContent = !known ? '手机连接状态不可用' : data.devices.some(device => device.phoneConnected) ? '手机已连接' : '暂无手机连接';
  } catch {
    if (generation === devicesGeneration) phoneConnection.textContent = '手机连接状态不可用';
  }
  if (generation === devicesGeneration) devicesTimer = setTimeout(() => refreshDevices(generation), 5000);
}
void refreshDevices(++devicesGeneration);

async function pollRequests(generation) {
  const sequence = ++pollSequence;
  try {
    const response = await fetch('/api/pair-requests');
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (generation !== pollGeneration || sequence !== pollSequence) return;
    if (!Array.isArray(data.requests)) throw new Error();
    const fragment = document.createDocumentFragment();
    const pending = data.requests.filter(request => typeof request.requestId === 'string' && !decided.has(request.requestId));
    if (pending[0] && !announced.has(pending[0].requestId)) {
      announced.add(pending[0].requestId);
      window.webkit?.messageHandlers?.pairRequest?.postMessage('pending');
    }
    for (const request of pending.slice(0, 1)) {
      if (typeof request.requestId !== 'string') continue;
      const row = document.createElement('div');
      row.className = 'pair-request';
      row.setAttribute('role', 'dialog'); row.setAttribute('aria-modal', 'true'); row.setAttribute('aria-labelledby', 'pair-request-title');
      const label = document.createElement('h2'); label.id = 'pair-request-title';
      label.textContent = '手机配对请求';
      const description = document.createElement('p'); description.textContent = '有手机通过配对码请求连接这台电脑，是否允许？';
      const actions = document.createElement('div'); actions.className = 'pair-request-actions';
      row.append(label, description, actions);
      for (const [text, approve] of [['允许', true], ['拒绝', false]]) {
        const action = document.createElement('button');
        action.type = 'button'; action.textContent = text;
        action.disabled = deciding.has(request.requestId);
        action.addEventListener('click', async () => {
          if (deciding.has(request.requestId)) return;
          deciding.add(request.requestId);
          row.querySelectorAll('button').forEach(button => { button.disabled = true; });
          try {
            const result = await fetch('/api/pair-decision', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: request.requestId, approve }) });
            if (!result.ok) throw new Error();
            if (generation !== pollGeneration) return;
            decided.add(request.requestId);
            status.textContent = approve ? '已允许手机配对。' : '已拒绝配对请求。';
          } catch { if (generation === pollGeneration) status.textContent = '处理失败或请求已过期，请重新配对。'; }
          finally { deciding.delete(request.requestId); if (generation === pollGeneration) { clearTimeout(pollTimer); void pollRequests(generation); } }
        });
        actions.append(action);
      }
      fragment.append(row);
    }
    requests.replaceChildren(fragment);
    requests.hidden = pending.length === 0;
  } catch { if (generation === pollGeneration && sequence === pollSequence) status.textContent = '无法获取配对请求，请检查连接。'; }
  if (generation === pollGeneration && sequence === pollSequence) pollTimer = setTimeout(() => pollRequests(generation), 2000);
}

function clearPairing() {
  clearTimeout(expiryTimer);
  clearTimeout(pollTimer);
  ++pollGeneration;
  decided.clear();
  announced.clear();
  requests.replaceChildren();
  requests.hidden = true;
  result.hidden = true;
  code.textContent = '';
  qr.removeAttribute('src');
  expiry.textContent = '';
}

button.addEventListener('click', async () => {
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = '正在生成...';
  status.textContent = '';
  clearPairing();
  try {
    const response = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (!response.ok) throw new Error('无法生成配对码，请检查网络后重试。');
    const pair = await response.json();
    if (typeof pair.code !== 'string' || typeof pair.qr !== 'string' || !Number.isFinite(pair.expiresAt) || pair.expiresAt <= Date.now()) throw new Error('配对码已失效，请重新生成。');
    code.textContent = pair.code;
    qr.src = pair.qr;
    expiry.textContent = `有效期至 ${new Date(pair.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    result.hidden = false;
    void pollRequests(++pollGeneration);
    button.textContent = '重新生成';
    expiryTimer = setTimeout(() => { clearPairing(); status.textContent = '配对码已过期，请重新生成。'; button.textContent = '重新生成'; }, Math.max(0, pair.expiresAt - Date.now()));
  } catch (error) {
    status.textContent = error.message || '无法生成配对码，请稍后重试。';
    button.textContent = '重试';
  } finally { button.disabled = false; }
});

window.addEventListener('pagehide', () => { clearPairing(); ++devicesGeneration; clearTimeout(devicesTimer); });
window.addEventListener('pageshow', event => { if (event.persisted) void refreshDevices(++devicesGeneration); });
