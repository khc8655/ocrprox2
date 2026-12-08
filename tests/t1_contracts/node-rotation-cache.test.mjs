import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../shared/admin/js/pages/nodes.js', import.meta.url), 'utf8');
const id = 'zz_fixture';
const before = 'zz_before', after = 'zz_after';
const details = () => ({ node_token: before, client_key: 'zz_client', admin_password: 'zz_admin', notes: {} });
const nextMaterial = { ok: true, node_token: after };

function rows() {
  const elements = new Map();
  for (const kind of ['secret', 'eye', 'copy']) {
    for (const key of ['node_token', 'client_key', 'admin_password']) {
      const attrs = new Map([['data-detail-' + kind, key]]);
      elements.set(`[data-detail-${kind}="${key}"]`, {
        hidden: true, isConnected: true,
        getAttribute: k => attrs.get(k), setAttribute: (k, v) => attrs.set(k, v),
      });
    }
  }
  const all = s => [...elements].filter(([k]) => k.startsWith(s.slice(0, -1) + '=')).map(([, v]) => v);
  return { querySelector: s => elements.get(s) || all(s)[0], querySelectorAll: all, replaceChildren: () => elements.clear() };
}

function fixture({ cached = true, result = nextMaterial, read, confirm = true } = {}) {
  const body = rows(), overlays = [], copies = [], requests = [], listeners = new Map();
  const state = { nodeSecrets: cached ? { [id]: details() } : {} };
  const respond = async kind => { requests.push(kind); return await result; };
  const ctx = vm.createContext({
    window: { addEventListener: (event, fn) => listeners.set(event, fn), HOST: { sessionRevision: 1,
      rotateNode: () => respond('rotate'), getNodeInstallCommand: () => respond('reissue'),
      request: read || (() => { throw new Error('unexpected details request'); }),
    } },
    body, state, id, overlays, node: { id }, loadNodesData: async () => {},
    $: key => key === 'nodeEditBody' ? body : null, clk: (el, fn) => { el.click = fn; },
    toast() {}, closeDialog() {}, confirmDialog: async () => confirm, copyToClipboard: v => copies.push(v),
    maskKeyForDisplay: v => 'masked:' + v,
  });
  const run = expr => vm.runInContext(expr, ctx);
  run(source);
  run("openNodeInstallOverlay = (id, material, options) => overlays.push({material, options}); Object.assign(nodeDialogState, {open:true, nodeId:id}); wireNodeDialogSecrets(node);");
  const row = (kind, key = 'node_token') => body.querySelector(`[data-detail-${kind}="${key}"]`);
  const changeSession = () => { ctx.window.HOST.sessionRevision++; listeners.get('llmproxy:session-change')(); };
  return { run, state, overlays, copies, requests, row, changeSession };
}

for (const [handler, method] of [['rotateNodeFromDialog', 'rotate'], ['reinstallNodeFromDialog', 'reissue']]) {
  test(method + ': detail display and copy agree with install, including after reopen', async () => {
    const f = fixture();
    f.row('eye').click();
    assert.equal(f.row('secret').textContent, before);
    await f.run(handler + '(node)');
    assert.deepEqual(f.requests, [method]);
    assert.equal(f.overlays[0].material.node_token, after);
    assert.equal(f.row('secret').textContent, 'masked:' + after);
    assert.equal(f.row('eye').getAttribute('aria-pressed'), 'false');
    f.row('copy').click();
    f.run('wireNodeDialogSecrets(node)');
    f.row('eye').click();
    assert.equal(f.row('secret').textContent, after);
    for (const key of ['client_key', 'admin_password']) f.row('copy', key).click();
    assert.deepEqual(f.copies, [after, 'zz_client', 'zz_admin']);
    await f.run('reinstallNodeFromDialog(node)');
    assert.deepEqual(f.requests, [method]);
    assert.equal(f.overlays[1].material.node_token, after);
  });
}

test('detail read started before rotation cannot replace the new Token; unrelated fields load normally', async () => {
  let finish;
  const read = () => new Promise(resolve => { finish = resolve; });
  const f = fixture({ cached: false, read });
  await f.run('rotateNodeFromDialog(node)');
  assert.equal(f.row('copy').hidden, false);
  f.row('copy').click();
  finish({ ok: true, json: async () => ({ ok: true, role: 'full', ...details() }) });
  await new Promise(resolve => setImmediate(resolve));
  f.row('copy').click();
  f.row('copy', 'client_key').click();
  assert.deepEqual(f.copies, [after, after, 'zz_client']);
  assert.equal(f.state.nodeSecrets[id].admin_password, 'zz_admin');
});

test('failed, malformed or cancelled rotations do not replace previously valid data', async () => {
  for (const options of [{result: {ok:false, node_token:after}}, {result: {ok:true, node_token:' '}}, {confirm:false}]) {
    const f = fixture(options);
    f.run("nodeTokenMem.set(id, {node_token:'zz_before'})");
    await f.run('rotateNodeFromDialog(node)');
    assert.equal(f.overlays.length, 0);
    assert.equal(f.run('nodeTokenMem.get(id).node_token'), before);
    f.row('copy').click();
    assert.deepEqual(f.copies, [before]);
  }
});

test('simultaneous actions issue one rotation per node', async () => {
  let finish;
  const f = fixture({ result: new Promise(resolve => { finish = resolve; }) });
  const first = f.run('reinstallNodeFromDialog(node)');
  await f.run('rotateNodeFromDialog(node)');
  assert.deepEqual(f.requests, ['reissue']);
  finish(nextMaterial);
  await first;
  assert.equal(f.overlays.length, 1);
  assert.equal(f.state.nodeSecrets[id].node_token, after);
});

test('a change of session cancels pending confirmation and ignores old detail/rotation completions', async () => {
  let reply, read, confirm;
  const waiting = fixture({confirm: new Promise(resolve => { confirm = resolve; })});
  const confirming = waiting.run('rotateNodeFromDialog(node)');
  waiting.changeSession();
  confirm(true);
  await confirming;
  assert.deepEqual(waiting.requests, []);

  const f = fixture({cached: false, result: new Promise(resolve => { reply = resolve; }),
    read: () => new Promise(resolve => { read = resolve; })});
  f.run("nodeTokenMem.set(id, {node_token:'zz_before'}); nodeAdminPassMem.set(id, 'zz_admin')");
  const rotating = f.run('rotateNodeFromDialog(node)');
  await new Promise(resolve => setImmediate(resolve)); // request is in flight before logout
  assert.deepEqual(f.requests, ['rotate']);
  f.changeSession();
  reply(nextMaterial);
  read({ok: true, json: async () => ({ok: true, role: 'full', ...details()})});
  await rotating;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.overlays.length, 0);
  assert.deepEqual(Object.keys(f.state.nodeSecrets), []);
  assert.equal(f.run('nodeTokenMem.size + nodeAdminPassMem.size + nodeRotationPending.size'), 0);
});
