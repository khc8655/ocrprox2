import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const js = file => readFileSync(new URL('../../shared/admin/js/pages/' + file, import.meta.url), 'utf8');
const loaded = { _version: 1, providers: {}, agent_models: {} };
const list = (...nodes) => ({ ok: true, nodes });
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const window = new EventTarget(), nodes = [], configs = [], elements = new Map();
  const pending = queue => new Promise((resolve, reject) => queue.push({resolve, reject}));
  const host = window.HOST = { sessionRevision: 1, getToken: () => true, capabilities: {},
    getConfig: () => pending(configs), getNodes: () => pending(nodes) };
  const $ = id => {
    if (id === 'recentTrafficList' || id === 'btnRefreshRecentTraffic') return null;
    if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', hidden: false, setAttribute(k, v) { this[k] = v; } });
    return elements.get(id);
  };
  const state = { activeTab: 'activity', config: null, nodes: [] };
  let painted = 0;
  const ctx = vm.createContext({ state, window, $, isHubMode: () => true, nodeDialogState: {open:false},
    renderNodesList: () => { ++painted; }, eh: String, lineText: String, fmtTime: String, toast: () => {} });
  vm.runInContext(js('providers.js') + '\n' + js('stats.js'), ctx);
  return { ctx, state, $, nodes, configs, painted: () => painted,
    relogin() { ++host.sessionRevision; window.dispatchEvent(new Event('llmproxy:session-change')); } };
}

test('Hub overview: initial loading is not zero, JSON error is retryable, a loaded empty snapshot is real', async () => {
  const { ctx, $, configs, nodes } = fixture();
  const first = ctx.loadData();
  assert.equal($('hubOverviewBox').hidden, true);
  assert.match($('statsUpdatedAt').textContent, /加载/);
  assert.equal($('statsUpdatedAt').role, 'status');
  nodes[0].resolve(list()); configs[0].resolve({ok:false, error:'test', _version:8});
  await first;
  assert.equal($('hubOverviewBox').hidden, true);
  assert.match($('statsUpdatedAt').textContent, /配置加载失败/);
  const retry = ctx.refreshHubOverview(), duplicate = ctx.refreshHubOverview();
  assert.deepEqual([configs.length, nodes.length], [2,2]);
  configs[1].resolve(loaded); nodes[1].resolve(list()); await Promise.all([retry, duplicate]);
  assert.equal($('hubOverviewBox').hidden, false);
  assert.match($('statsNodeDistBody').innerHTML, /暂无启用的节点/);
  assert.equal($('statsUpdatedAt').textContent, '暂无日报');
});

test('Hub overview: a failed report refresh keeps the last valid rows; bare polls cannot clear report failure', async () => {
  const { ctx, $, nodes, configs, state } = fixture();
  const row = { id:'zz_node', name:'zz_report', usage:{date:'2026-01-02', requests:7} };
  const first = ctx.loadData(loaded); nodes[0].resolve(list(row)); await first;
  const refresh = ctx.refreshHubOverview();
  configs[0].resolve(loaded); nodes[1].resolve({ok:false, nodes:[]}); await refresh;
  assert.equal(state.nodes[0].id, row.id);
  assert.match($('statsNodeDistBody').innerHTML, /zz_report/);
  assert.match($('statsUpdatedAt').textContent, /节点日报刷新失败，显示上次数据/);
  const poll = ctx.loadNodesData({usage:false});
  nodes[2].resolve(list({id:row.id, name:row.name})); await poll;
  assert.equal(state.nodes[0].usage.requests, 7);
  assert.match($('statsUpdatedAt').textContent, /节点日报刷新失败/);
  const recover = ctx.refreshHubOverview();
  nodes[3].resolve(list()); configs[1].resolve(loaded); await recover;
  assert.equal(state.nodes.length, 0);
  assert.equal($('btnStatsRefresh').textContent, '刷新');
});

test('Hub node list: a bare poll keeps the reported usage and failing Keys', async () => {
  const { ctx, nodes, state } = fixture();
  const report = { id:'zz_node', usage:{date:'2026-01-02', requests:7}, key_failures:{p:{k:{reason:'auth_invalid'}}} };
  const first = ctx.loadData(loaded); nodes[0].resolve(list(report)); await first;
  const poll = ctx.loadNodesData({usage:false, force:true});
  nodes[1].resolve(list({id:'zz_node'})); await poll;
  assert.deepEqual(state.nodes[0].key_failures, report.key_failures);
});

test('Hub node list: non-OK and malformed data are errors; keep stale snapshots; skip painting over dialog', async () => {
  const {ctx, nodes, state, painted} = fixture();
  state.activeTab = 'nodes';
  const load = () => ctx.loadNodesData({force:true});
  const phase = () => [state.hubNodesLoad.status, state.hubNodesLoad.hasData];
  let req = load(); assert.deepEqual(phase(), ['loading', false]);
  nodes[0].resolve({ok:true}); await req; assert.deepEqual(phase(), ['error',false]);
  req = load(); nodes[1].resolve(list({id:'zz_stale'})); await req; assert.deepEqual(phase(), ['ready', true]);
  ctx.nodeDialogState.open = true;
  const before = painted();
  req = load(); nodes[2].reject(new Error('network')); await req;
  assert.deepEqual(phase(), ['error',true]); assert.equal(state.nodes[0].id,'zz_stale');
  assert.equal(painted(), before);
  ctx.nodeDialogState.open = false;
  req = load(); nodes[3].resolve(list()); await req;
  assert.equal(state.nodes.length, 0); assert.deepEqual(phase(), ['ready',true]);
});

test('Hub overview: an old session cannot repaint or reset a new pending load', async () => {
  const {ctx, $, nodes, configs, relogin, state} = fixture();
  const old = ctx.loadData();
  relogin();
  const current = ctx.loadData();
  nodes[0].resolve(list({id:'zz_old'})); configs[0].reject(new Error('old')); await old;
  assert.equal(state.hubNodesLoad.status,'loading');
  assert.equal(state.hubConfigLoad.status,'loading');
  assert.equal($('hubOverviewBox').hidden,true);
  configs[1].resolve(loaded); await tick();
  nodes[1].resolve(list({id:'zz_new'})); await current;
  assert.match($('statsNodeDistBody').innerHTML,/zz_new/);
  assert.doesNotMatch($('statsNodeDistBody').innerHTML,/zz_old/);
});

test('Hub list: post-mutation request supersedes a pre-mutation refresh', async () => {
  const {ctx, nodes, state} = fixture();
  state.activeTab = 'nodes';
  const old = ctx.loadNodesData({force:true});
  const fresh = ctx.loadNodesData({force:true, afterMutation:true});
  nodes[1].resolve(list({id:'zz_after'})); await fresh;
  nodes[0].resolve(list({id:'zz_before'})); await old;
  assert.equal(state.nodes[0].id,'zz_after');
});
