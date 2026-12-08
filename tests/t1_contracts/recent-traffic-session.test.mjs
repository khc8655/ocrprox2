import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = path => readFileSync(new URL('../../shared/admin/js/' + path, import.meta.url), 'utf8');
function fixture() {
  const window = new EventTarget();
  window.__HOST_KIND__ = 'full';
  const button = { disabled: false };
  const list = {
    rows: [], get firstChild() { return this.rows[0]; },
    appendChild(row) { this.rows.push(row); }, replaceChildren(...rows) { this.rows = rows; },
    setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; },
  };
  const pending = [];
  const context = vm.createContext({
    window, Event, document: { getElementById: () => null },
    $: id => ({ btnRefreshRecentTraffic: button, recentTrafficList: list })[id],
    listRow: ({ title }) => title,
    fetch: () => new Promise((resolve, reject) => pending.push({
      reply: (requests, status = 200) => resolve({ status, json: async () => ({ ok: status === 200, requests }) }), reject,
    })),
  });
  vm.runInContext(source('host.js'), context);
  vm.runInContext(source('pages/stats.js'), context);
  // The table renderer is independent of ownership and requires a full DOM.
  context.renderRecentTraffic = rows => list.replaceChildren(...rows);
  return { host: window.HOST, load: context.loadRecentTraffic, list, button, pending };
}

for (const outcome of ['success', 'rejection', '401']) {
  test('late ' + outcome + ' cannot affect a newer pending refresh', async () => {
    const { host, load, list, button, pending } = fixture();
    host.setToken('zz_session');
    const a = load();
    await load();
    assert.equal(pending.length, 1, 'coalesce same-session refreshes');
    host.setToken('');
    assert.deepEqual(list.rows, []);
    assert.equal(button.disabled, false);
    assert.equal(list['aria-busy'], undefined);
    await load();
    assert.equal(pending.length, 1, 'no request after logout');
    host.setToken('zz_session'); // even identical credential text can identify a new session
    const b = load();
    assert.equal(pending.length, 2);
    if (outcome === 'rejection') pending[0].reject(new Error('synthetic'));
    else pending[0].reply(['zz_old'], outcome === '401' ? 401 : 200);
    await a;
    assert.equal(host.getToken(), 'zz_session');
    assert.deepEqual(list.rows, ['正在加载最近请求…']);
    assert.equal(button.disabled, true);
    assert.equal(list['aria-busy'], 'true');
    pending[1].reply(['zz_current']);
    await b;
    assert.deepEqual(list.rows, ['zz_current']);
    assert.equal(button.disabled, false);
    assert.equal(list['aria-busy'], undefined);
  });
}

test('current-session error is retryable; current 401 clears rendered rows', async () => {
  const { host, load, list, button, pending } = fixture();
  host.setToken('zz_session');
  const first = load(); pending[0].reject(new Error('synthetic')); await first;
  assert.deepEqual(list.rows, ['最近请求加载失败，请刷新重试']);
  assert.equal(button.disabled, false);
  const retry = load(); pending[1].reply(['zz_visible']); await retry;
  assert.deepEqual(list.rows, ['zz_visible']);
  const expired = load(); pending[2].reply([], 401); await expired;
  assert.equal(host.getToken(), '');
  assert.deepEqual(list.rows, []);
  assert.equal(button.disabled, false);
  assert.equal(list['aria-busy'], undefined);
});
