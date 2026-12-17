import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../public/pairing-panel.js', import.meta.url), 'utf8').split('let devicesTimer')[0];
function panel(platform) {
  const messages = [], nodes = new Map();
  const host = {
    postMessage: data => messages.push(data),
    addEventListener(name, receive) { this[name] = receive; },
  };
  const window = platform === 'windows' ? { chrome: { webview: host } }
    : platform === 'mac' ? { webkit: { messageHandlers: { desktopAction: host } } } : {};
  function select(id) {
    if (!nodes.has(id)) nodes.set(id, { addEventListener: host.addEventListener });
    return nodes.get(id);
  }
  runInNewContext(code, { window, document: { querySelector: select } });
  return { window, messages, status: state => host.message({ data: 'desktop:' + state }),
    action: select('#desktop-action'), title: select('#startup-title') };
}

test('Windows panel distinguishes connection stages and only sends actions on trusted clicks', () => {
  const p = panel('windows');
  p.status('sharingFailed');
  assert.equal(p.action.textContent, '重新启动 ChatGPT');
  p.action.click({ isTrusted: false });
  assert.deepEqual(p.messages, []);
  p.action.click({ isTrusted: true });
  for (const state of ['stopping', 'account', 'pair', 'owner', 'pending', 'capability', 'connected']) {
    p.status(state);
    assert.equal(p.action.hidden, true);
    p.action.click({ isTrusted: true });
  }
  assert.equal(p.title.textContent, '已连接 ChatGPT · 共享模式');
  p.status('stopped');
  p.action.click({ isTrusted: true });
  assert.deepEqual(p.messages, ['desktop-restart', 'desktop-open']);
});

test('Mac keeps its existing native action and a browser has no desktop controls', () => {
  const mac = panel('mac');
  mac.window.showDesktopStatus('sharingFailed');
  mac.action.click({ isTrusted: true });
  assert.deepEqual(mac.messages, ['restart']);
  const web = panel('web');
  assert.equal(web.window.showDesktopStatus, undefined);
  assert.equal(web.action.click, undefined);
});
