import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../../shared/admin/' + file, import.meta.url), 'utf8');
function fixture() {
  const nodes = new Map(), events = {};
  const doc = {
    getElementById: id => nodes.get(id), querySelectorAll: () => [], querySelector: () => nodes.get('nav'),
    addEventListener: (type, fn) => { (events[type] ||= []).push(fn); },
  };
  function node(id, parent, modal = false) {
    const classes = new Set(modal ? ['hidden'] : []);
    const el = {
      id, parent, isConnected: true, hidden: modal, disabled: false, tabIndex: modal ? -1 : 0, children: [],
      classList: { contains: s => classes.has(s), add: s => classes.add(s), remove: s => classes.delete(s), toggle() {} },
      matches() { return this.disabled; },
      closest() { return this.hidden || this.classList.contains('hidden') ? this : this.parent?.closest(); },
      contains(n) { for (; n; n = n.parent) if (n === this) return true; return false; },
      getClientRects() { return [1]; }, querySelectorAll() { return this.children; }, querySelector() { return null; },
      addEventListener() {}, focus() { doc.activeElement = this; events.focusin?.forEach(fn => fn({ target: this })); },
    };
    nodes.set(id, el); parent?.children.push(el); return el;
  }
  const nav = node('nav'), trigger = node('trigger'), dialog = node('providerDialog', null, true);
  const first = node('first', dialog), last = node('last', dialog);
  const confirm = node('confirmDialog', null, true), cancel = node('btnConfirmDialogCancel', confirm), ok = node('btnConfirmDialogOk', confirm);
  const login = node('loginScreen', null, true), pwd = node('loginPassword', login);
  const ctx = vm.createContext({ document: doc, window: {}, getComputedStyle: () => ({ visibility: 'visible' }) });
  vm.runInContext(read('js/core.js'), ctx);
  vm.runInContext(read('js/pages/overview.js'), ctx);
  ctx.setupKeyboardShortcuts();
  ctx.setupDialogs();
  trigger.focus();
  function tab(reverse = false) {
    let prevented = false;
    events.keydown.forEach(fn => fn({ key: 'Tab', shiftKey: reverse, preventDefault() { prevented = true; } }));
    return prevented;
  }
  return { nav, trigger, dialog, first, last, confirm, ok, cancel, login, pwd, ctx, node, doc, tab, key: key => events.keydown.forEach(fn => fn({ key, target: doc.activeElement })) };
}

for (const result of [false, true]) {
  test('nested confirmation returns focus to its parent, then page: ' + result, async () => {
    const { ctx, doc, trigger, dialog, first, last, cancel, ok, tab } = fixture();
    ctx.openDialog(dialog, { focus: 'last' });
    assert.equal(doc.activeElement, last);
    assert.equal(tab(), true); assert.equal(doc.activeElement, first);
    assert.equal(tab(), false); // interior traversal is native
    assert.equal(tab(true), true); assert.equal(doc.activeElement, last);
    const answer = ctx.confirmDialog();
    assert.equal(doc.activeElement, cancel);
    tab(true); assert.equal(doc.activeElement, ok);
    trigger.focus(); assert.equal(doc.activeElement, cancel); // scripted/background focus cannot escape
    ctx.settleConfirmDialog(result);
    assert.equal(await answer, result); assert.equal(doc.activeElement, last);
    ctx.closeDialog(dialog); assert.equal(doc.activeElement, trigger);
    assert.equal(tab(), false);
  });
}

test('ignores hidden/disabled controls and disconnected opener; empty dialog is focusable', () => {
  const { ctx, doc, dialog, first, last, nav, trigger, tab } = fixture();
  first.hidden = true; last.disabled = true;
  ctx.openDialog(dialog, { focus: 'first' });
  assert.equal(doc.activeElement, dialog);
  assert.equal(tab(), true); assert.equal(doc.activeElement, dialog);
  trigger.isConnected = false; ctx.closeDialog(dialog);
  assert.equal(doc.activeElement, nav);
});

test('login layer takes precedence over an already open editor', () => {
  const { ctx, doc, dialog, login, pwd, tab, first } = fixture();
  ctx.openDialog(dialog);
  login.hidden = false; login.classList.remove('hidden');
  first.focus(); assert.equal(doc.activeElement, pwd);
  assert.equal(tab(true), true); assert.equal(doc.activeElement, pwd);
  ctx.closeDialog(dialog); assert.equal(doc.activeElement, pwd);
});

test('Escape cancels only the top confirmation, not the editor; login blocks background shortcuts', async () => {
  const { ctx, doc, key, dialog, first, login, pwd } = fixture();
  ctx.openDialog(dialog);
  const answer = ctx.confirmDialog();
  key('Escape');
  assert.equal(await answer, false);
  assert.equal(dialog.hidden, false); assert.equal(doc.activeElement, first);
  login.hidden = false; login.classList.remove('hidden');
  pwd.focus();
  key('Escape'); key('/');
  assert.equal(dialog.hidden, false); assert.equal(doc.activeElement, pwd);
});

test('every modal has dialog semantics, an accessible name and fallback focus', () => {
  const html = read('admin.html');
  const tags = [...html.matchAll(/<div class="(?:dialog|login-overlay) hidden"[^>]*>/g)].map(x => x[0]);
  assert.ok(tags.length >= 9);
  for (const tag of tags) {
    assert.match(tag, /role="dialog"/); assert.match(tag, /aria-modal="true"/); assert.match(tag, /tabindex="-1"/);
    const label = tag.match(/aria-labelledby="([^"]+)"/)?.[1];
    if (label) assert.ok(html.includes('id="' + label + '"')); else assert.match(tag, /aria-label="[^"]+"/);
  }
});
