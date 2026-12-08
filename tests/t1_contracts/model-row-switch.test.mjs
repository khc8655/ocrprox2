import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../../shared/admin/js/pages/models.js', import.meta.url), 'utf8');

function fixture({hub = false} = {}) {
  const cfg = {_version:4, providers:{demo:{name:'示例'}}, settings:{unrelated:'保留'},
    agent_models:{chat:{enabled:true,candidates:[{provider:'demo'}],_keySel:{draft:true}},
      other:{enabled:true,candidates:[]}}, kb_models:{chat:[{enabled:true,provider:'demo'}]}};
  const writes = [], notes = [];
  let finish;
  const button = {dataset:{modelToggle:'chat'}, disabled:false, setAttribute(k, v) {this[k]=v;}};
  const state = {config:cfg, activeTab:'models'};
  const host = {sessionRevision:1, saveConfig(value) { writes.push(value); return new Promise(resolve => {finish=resolve;}); }};
  const context = vm.createContext({window:{HOST:host,addEventListener(){}}, document:{}, state, structuredClone,
    isHubMode:() => hub, $:() => ({querySelectorAll:() => [button]}), eh:String, scrubUiText:String,
    toast(msg){notes.push(msg);}, displayConfig(next){state.config=next;}, isSaveConflict(res){return res?.status===409;}});
  vm.runInContext(source, context);
  return {button, state, host, cfg, writes, notes, run:(enabled = false) => context.setModelRowEnabled('chat',enabled,button),
    finish:res => finish(res)};
}

test('model row saves only the intended switch and does not change effective state before success', async () => {
  const f = fixture();
  const save = f.run();
  assert.equal(f.state.config.agent_models.chat.enabled,true);
  assert.equal(f.button['aria-checked'],'true');
  assert.equal(f.button.disabled,true);
  assert.equal(f.writes[0].agent_models.chat.enabled,false);
  assert.deepEqual(f.writes[0].kb_models,f.cfg.kb_models);
  assert.deepEqual(f.writes[0].settings,f.cfg.settings);
  assert.equal(f.writes[0].agent_models.chat._keySel,undefined);
  await f.run();
  assert.equal(f.writes.length,1);
  f.finish({status:200,data:{...f.writes[0],_version:5,ok:true}});
  await save;
  assert.equal(f.state.config.agent_models.chat.enabled,false);
  assert.match(f.notes.at(-1),/旧通道不受影响/);
  assert.equal(f.button.disabled,false);
});

test('failed switch retains the stored value; conflicts read back the newest config without reposting', async () => {
  const f = fixture({hub:true});
  let save = f.run();
  f.finish({status:500,data:{error:'synthetic failure'}});
  await save;
  assert.equal(f.state.config,f.cfg);
  assert.equal(f.button['aria-checked'],'true');
  const fresh = {...f.cfg,_version:6,settings:{unrelated:'changed elsewhere'}};
  f.host.getConfig = async () => fresh;
  save = f.run();
  f.finish({status:409,data:{error:'config_version_conflict'}});
  await save;
  assert.equal(f.writes.length,2);
  assert.equal(f.state.config,fresh);
  save = f.run();
  f.finish({status:200,data:{ok:true,_version:7,config:{...f.writes[2],_version:7}}});
  await save;
  assert.equal(f.state.config.agent_models.chat.enabled,false);
  assert.equal(f.notes.at(-1),'已停用');
});

test('a switch response from the previous login cannot replace effective configuration', async () => {
  const f = fixture();
  const save = f.run();
  f.host.sessionRevision++;
  f.finish({status:200,data:{...f.writes[0],_version:5,ok:true}});
  await save;
  assert.equal(f.state.config,f.cfg);
  assert.equal(f.notes.length,0);
  assert.equal(f.button.disabled,false);
});
