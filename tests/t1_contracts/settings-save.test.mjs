import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../shared/admin/js/pages/settings.js', import.meta.url), 'utf8');
function fixture() {
  const config = { _version: 4, settings: { client_key: 'zz_effective', cooldown_network_error_sec: 15 }, providers: {}, agent_models: {} };
  const fields = { gwClientKey: {}, cfgCooldownNet: {value:'15'}, viewSettings: {} };
  const calls = [], vault = [], messages = [];
  let resolvePost;
  const canonical = {...config, _version: 5, settings: { client_key: 'zz_canonical', cooldown_network_error_sec: 30 }};
  const host = { capabilities: { vaultClient: true }, sessionRevision: 1,
    saveConfig(value) { calls.push(structuredClone(value)); return new Promise(r => { resolvePost = r; }); },
    getConfig: async () => canonical };
  const state = { config, activeTab: 'settings' };
  const ctx = vm.createContext({ state, window: { HOST: host, addEventListener() {} }, $: id => fields[id],
    init() {}, DEFAULT_OCR_INFLIGHT: 4, isMaskedSecretVal: () => false, structuredClone,
    toast(msg) { messages.push(msg); }, scrubUiText: String,
    displayConfig(value, options) { state.config = value; if (options?.saved) {
      fields.cfgCooldownNet.value = String(value.settings.cooldown_network_error_sec);
      vm.runInContext("settingsSecrets.gwClientKey=state.config.settings.client_key;markSettingsBaseline()",ctx);
    } }, loadVaultManifest: async () => vault.push(1) });
  vm.runInContext(source, ctx);
  vm.runInContext("settingsSecrets.gwClientKey='zz_effective'; markSettingsBaseline(); settingsSecrets.gwClientKey='zz_draft'",ctx);
  return { state, calls, vault, messages, host, fields, canonical,
    dirty: () => vm.runInContext('settingsDirtyCount()',ctx),
    save: () => vm.runInContext('saveSettingsFromBar()',ctx), finish: result => resolvePost(result) };
}

test('failed save leaves effective configuration untouched; explicit retry reads authoritative settings', async () => {
  const f = fixture();
  const first = f.save();
  assert.equal(f.calls[0].settings.client_key, 'zz_draft');
  assert.equal(f.state.config.settings.client_key, 'zz_effective');
  await f.save(); assert.equal(f.calls.length, 1);
  f.finish({status:500, data:{error:'synthetic failure'}}); await first;
  assert.equal(f.vault.length, 0); assert.equal(f.dirty(), 1);
  const retry = f.save(); f.finish({status:200, data:{ok:true,_version:5}}); await retry;
  assert.equal(f.state.config.settings.client_key, 'zz_canonical');
  assert.equal(f.dirty(), 0); assert.equal(f.vault.length, 1);
});

test('409 refreshes effective values without posting again or stomping an untouched field on retry', async () => {
  const f = fixture();
  const first = f.save(); f.finish({status:409,data:{error:'config_version_conflict'}}); await first;
  assert.equal(f.calls.length, 1); assert.equal(f.vault.length, 0);
  assert.equal(f.state.config, f.canonical); assert.equal(f.dirty(), 1);
  const retry = f.save();
  assert.equal(f.calls[1]._version, 5);
  assert.equal(f.calls[1].settings.cooldown_network_error_sec, 30);
  assert.equal(f.calls[1].settings.client_key, 'zz_draft');
  f.finish({status:200,data:{ok:true,config:{...f.canonical,_version:6}}}); await retry;
  assert.equal(f.state.config._version, 6); assert.equal(f.vault.length, 1);
});

test('a late response from a previous session never installs config or refreshes Vault', async () => {
  const f = fixture(); const first = f.save();
  f.host.sessionRevision++;
  f.finish({status:200,data:{...f.canonical,ok:true}}); await first;
  assert.equal(f.state.config._version, 4); assert.equal(f.vault.length, 0);
  assert.equal(f.fields.viewSettings.inert, false);
});

test('unverified readback does not install a draft or refresh Vault', async () => {
  const f = fixture(); f.host.getConfig = async () => { throw new Error('offline'); };
  const first = f.save(); f.finish({status:200,data:{ok:true,_version:5}}); await first;
  assert.equal(f.state.config._version, 4); assert.equal(f.dirty(), 1);
  assert.equal(f.vault.length, 0); assert.match(f.messages.at(-1), /服务器已接收/);
});
