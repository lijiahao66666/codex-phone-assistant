import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

async function fixture() {
  class Element {
    children = []; listeners = {}; dataset = {}; style = {}; value = '';
    classList = { toggle() {}, contains() { return false; } };
    append(...nodes) {
      this.children.push(...nodes);
      for (const node of nodes) if (node.selected) this.value = node.value;
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    get childNodes() { return this.children; }
    contains(target) { return this.children.includes(target); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    click() { this.listeners.click?.({ target: this, stopPropagation() {} }); }
    setAttribute() {} after() {} before() {}
    querySelectorAll() { return []; }
  }
  const nodes = new Map(), writes = [];
  const document = {
    querySelector(key) { if (!nodes.has(key)) nodes.set(key, new Element()); return nodes.get(key); },
    createElement: () => new Element(), createDocumentFragment: () => new Element(),
  };
  const ctx = vm.createContext({ document, AbortController, TextDecoder, URLSearchParams, setTimeout, clearTimeout,
    sessionStorage: { removeItem() {} }, window: { addEventListener() {} },
    fetch: async (url, options = {}) => {
      if (options.method === 'POST') writes.push({ url, body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ projects: [], recent: [] }) };
    } });
  const run = code => vm.runInContext(code, ctx);
  run(await readFile(new URL('../public/desktop.js', import.meta.url), 'utf8'));
  await new Promise(resolve => setImmediate(resolve));
  run(`
    selectedId='11111111-1111-4111-8111-111111111111'; currentDeviceId='device'; historyScope={hostId:'host',deviceId:'device'};
    connected=true; liveRuntimeStatus='idle'; liveMode='default';
    recoveries.set(recoveryKey(currentDeviceId,selectedId),{status:'clear'});
    recoveryChecks.set(recoveryKey(currentDeviceId,selectedId),{status:'ready'});
    modelCatalog=['gpt-6.3-astra','gpt-6.2-sol'].map(model=>({
      model, displayName:model.toUpperCase(), defaultReasoningEffort:'low',
      supportedReasoningEfforts:['low','medium','high','xhigh','max','ultra']
    }));
    liveModel={model:modelCatalog[0].model,effort:'low'}; updateComposer();
  `);
  const { panel, trigger } = run('modelPicker');
  trigger.click();
  return { run, panel, writes, input: nodes.get('#message') };
}

test('live model and effort buttons survive composer blur and stream refresh between press and click', async () => {
  const { run, panel, writes, input } = await fixture();
  const model = panel.children.find(node => node.textContent === 'GPT-6.2-SOL');
  input.listeners.blur();
  assert.ok(panel.contains(model), 'blurring the textarea detached the pressed model');
  model.click();
  assert.equal(panel.hidden, false);
  assert.equal(panel.children[1].textContent, '思考等级');
  assert.equal(writes.length, 0);
  const effort = panel.children.find(node => node.textContent === 'high');
  run('updateComposer()');
  assert.ok(panel.contains(effort), 'live status detached the pressed effort');
  effort.click();
  assert.equal(panel.hidden, true);
  assert.deepEqual(writes, [{ url: '/api/threads/11111111-1111-4111-8111-111111111111/model', body: { model: 'gpt-6.2-sol', effort: 'high' } }]);
});

test('a stationary touch opens the effort list once, while scroll and cancelled touches never apply a choice', async () => {
  const { run, panel, writes } = await fixture();
  const tap = (target, interruptedBy) => {
    let prevented = false;
    panel.listeners.touchstart({ touches: [{}], target: { closest: () => target } });
    if (interruptedBy) panel.listeners[interruptedBy]();
    run('updateComposer()');
    panel.listeners.touchend({ cancelable: true, touches: [], preventDefault() { prevented = true; } });
    return prevented;
  };
  const model = panel.children[2];
  panel.scrollTop = 124;
  assert.equal(tap(model, 'touchmove'), false);
  assert.equal(panel.scrollTop, 124);
  assert.equal(tap(model, 'touchcancel'), false);
  assert.equal(tap(model), true);
  assert.equal(panel.scrollTop, 0);
  assert.equal(panel.children[1].textContent, '思考等级');
  assert.equal(writes.length, 0);
  assert.equal(tap(panel.children[3]), true);
  assert.equal(panel.hidden, true);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, { model: 'gpt-6.2-sol', effort: 'medium' });
});

test('draft and existing chat share controls without leaking the previous effort list', async () => {
  const { run, panel, writes } = await fixture();
  panel.children[2].click();
  run(`
    newDraft={projectId:'p',attachments:[],model:null,effort:null,pending:false,uncertain:false};
    newModels=[{model:'draft-only',displayName:'Draft only',supportedReasoningEfforts:['medium'],defaultReasoningEffort:'medium'}];
    updateComposer();
  `);
  assert.equal(panel.children[1].textContent, 'Draft only');
  run('newDraft=null; updateComposer()');
  assert.equal(panel.children[2].textContent, 'GPT-6.2-SOL');
  panel.children[2].click();
  assert.equal(panel.children[1].textContent, '思考等级');
  run('connected=false; updateComposer()');
  assert.equal(panel.hidden, true);
  assert.equal(writes.length, 0);
});
