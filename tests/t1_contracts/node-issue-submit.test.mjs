import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../../shared/admin/js/' + file, import.meta.url), 'utf8');
const source = read('pages/nodes.js');
const core = read('core.js');
const listRowSource = core.slice(core.indexOf('  function listRow('), core.indexOf('  window.listRow ='));

function fixture() {
  const requests = [], messages = [], materials = [], refreshes = [], opened = [], events = new Map();
  const document = { activeElement: null };
  class Element {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; }
    set innerHTML(value) { this.children = []; this.textContent = value; }
    appendChild(el) { this.children.push(el); return el; }
    replaceChildren() { this.children = []; }
    contains(el) { return this === el || this.children.some(x => x.contains(el)); }
    closest() { return this.tagName === 'BUTTON' ? this : null; }
    focus() { document.activeElement = this; }
    setAttribute() {} removeAttribute() {}
  }
  const fields = Object.fromEntries(['nodeEditName', 'btnNodeEditSave', 'btnCloseNodeEdit', 'btnNodeEditCancel',
    'nodeEditBody', 'nodesList', 'nodesCount'].map(id => [id, new Element('div')]));
  fields.nodeEditName.value = 'zz_fixture';
  const state = { nodes: [], nodeSecrets: {}, creatingNode: false };
  const HOST = { sessionRevision: 1, issueNode: data => new Promise((resolve, reject) => requests.push({ data, resolve, reject })) };
  const ctx = vm.createContext({ window: { HOST, addEventListener: (name, fn) => events.set(name, fn) },
    Element, document, state, $: id => fields[id], ce: tag => new Element(tag), eh: String,
    scrubUiText: String, clk: (el, fn) => { el.click = () => fn({target:el}); },
    toast: msg => messages.push(msg), closeDialog() {}, loadNodesData: async opts => refreshes.push(opts),
    recordMaterial: id => materials.push(id), recordDetail: id => opened.push(id),
  });
  const run = s => vm.runInContext(s, ctx);
  run(listRowSource); run(source);
  run('openNodeInstallOverlay = recordMaterial; openNodeDetail = recordDetail');
  const begin = () => run("Object.assign(nodeDialogState, {open:true, mode:'create', suspended:false}); state.creatingNode=true; syncNodeSubmitControls('create')");
  const send = () => run('saveNodeEditDialog()');
  const changeSession = () => { HOST.sessionRevision++; events.get('llmproxy:session-change')(); };
  return { fields, run, begin, send, changeSession, requests, messages, materials, refreshes, opened, document, state };
}

test('only one issue call is sent until a response; failure keeps the draft and reenables retry', async () => {
  const f = fixture(); f.begin();
  const first = f.send();
  await f.send();
  assert.equal(f.requests.length, 1);
  assert.equal(f.fields.btnNodeEditSave.disabled, true);
  assert.equal(f.fields.btnNodeEditSave.textContent, '添加中…');
  f.requests[0].reject(new Error('zz_offline'));
  await first;
  assert.equal(f.fields.nodeEditName.value, 'zz_fixture');
  assert.equal(f.fields.btnNodeEditSave.disabled, false);
  assert.equal(f.fields.nodeEditBody.inert, false);
  const retry = f.send();
  f.requests[1].resolve({ok:true, node:{id:'zz_node'}, node_token:'zz_value'});
  await retry;
  assert.deepEqual(f.materials, ['zz_node']);
  assert.equal(f.refreshes.length, 1);
  assert.equal(f.refreshes[0].afterMutation, true);
});

test('a previous-session issue response cannot unlock a new pending submission or display old material', async () => {
  const f = fixture(); f.begin();
  const old = f.send();
  f.changeSession(); f.begin();
  const current = f.send();
  f.requests[0].resolve({ok:true, node:{id:'zz_old'}, node_token:'zz_old_value'});
  await old;
  assert.equal(f.fields.btnNodeEditSave.disabled, true);
  assert.deepEqual(f.materials, []);
  await f.send();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({ok:false});
  await current;
  assert.equal(f.fields.btnNodeEditSave.disabled, false);
  assert.equal(f.fields.btnNodeEditCancel.disabled, false);
  assert.equal(f.run('nodeTokenMem.size'), 0);
});

test('node rows are native actionable buttons, keep their two text lines and retain focus on refresh', () => {
  const f = fixture();
  f.state.nodes = [{id:'zz_node', name:'zz_name', role:'lite'}];
  f.state.hubNodesLoad = {revision:1, status:'ready', hasData:true};
  const render = () => { f.run('renderNodesList()'); return f.fields.nodesList.children.at(-1); };
  const row = render();
  assert.equal(row.tagName, 'BUTTON');
  assert.equal(row.type, 'button');
  assert.deepEqual(row.children[0].children.map(x => x.className), ['name','sub']);
  row.click(); assert.deepEqual(f.opened,['zz_node']);
  row.focus();
  assert.equal(render(), f.document.activeElement);
});

test('unknown, failed and stale node data are distinct from a confirmed empty list; retry forces a read', () => {
  const f = fixture(), allText = n => (n.textContent || '') + n.children.map(allText).join(' ');
  const show = () => { f.run('renderNodesList()'); return allText(f.fields.nodesList); };
  f.state.nodes = [{id:'zz_other_session'}];
  f.state.hubNodesLoad = {revision:0, status:'ready', hasData:true};
  assert.match(show(), /正在加载/); assert.doesNotMatch(show(), /还没有|zz_other_session/);
  f.state.hubNodesLoad = {revision:1,status:'error',hasData:false};
  assert.match(show(), /节点加载失败/); assert.doesNotMatch(show(), /还没有|zz_other_session/);
  f.fields.nodesList.children[0].children[1].click();
  assert.equal(f.refreshes[0].force, true);
  f.state.nodes = [{id:'zz_seen',role:'lite'}];
  f.state.hubNodesLoad.hasData = true;
  assert.match(show(), /上次加载的列表/); assert.match(show(), /zz_seen/);
  f.state.nodes = []; f.state.hubNodesLoad.status = 'ready';
  assert.match(show(), /还没有节点/);
});
