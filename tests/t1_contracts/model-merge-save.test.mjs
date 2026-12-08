import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const src = readFileSync(new URL('../../shared/admin/js/pages/models.js', import.meta.url), 'utf8');
const cand = (provider, target_model) => ({provider, key_label:'demo', target_model});
function fixture() {
  const base = {_version:4,providers:{p:{},q:{}},settings:{untouched:true},agent_models:{
    a:{enabled:true,candidates:[cand('p',''),cand('q','shared')]},
    b:{enabled:false,candidates:[cand('q','shared')],routing_options:{policy:'stable'},_keySel:{ephemeral:true}}},
    kb_models:{a:[{legacy:'source'}],b:[{legacy:'destination'}],c:[{legacy:'other'}]}};
  const state={config:base}, writes=[], notes=[], closed=[], flashed=[];
  const nodes={ed_m_name:{value:'b'}, modelEditDialog:{inert:false},btnSaveEditModel:{}};
  let release;
  const host={sessionRevision:1,saveConfig(payload){writes.push(payload);return new Promise(r=>{release=r});}};
  const ctx=vm.createContext({window:{HOST:host,addEventListener(){}},structuredClone,state,
    $:id=>nodes[id],toast:msg=>notes.push(msg),displayConfig:cfg=>{state.config=cfg},scrubUiText:String,
    isSaveConflict:r=>r?.status===409,closeDialog:id=>closed.push(id)});
  vm.runInContext(src,ctx);
  ctx.flashModelRow=n=>flashed.push(n);
  vm.runInContext("edDlg={orig:'a',draft:structuredClone(state.config.agent_models.a),mergeSourceStamp:mergeSourceStamp(state.config.agent_models.a)}",ctx);
  return {state,base,nodes,host,writes,notes,closed,flashed,run:()=>ctx.saveEditModel(),release:res=>release(res)};
}

for (const mode of ['full','hub']) test(mode+': failure leaves both models and legacy routes unchanged; retry installs only acknowledged merge',async()=>{
  const f=fixture(), original=structuredClone(f.base);
  let run=f.run();
  await f.run();
  assert.equal(f.writes.length,1);
  assert.equal(f.nodes.modelEditDialog.inert,true);
  assert.deepEqual(f.state.config,original);
  const submitted=f.writes[0];
  assert.equal(submitted.agent_models.a,undefined);
  assert.equal(submitted.agent_models.b.enabled,false);
  assert.deepEqual(submitted.agent_models.b.routing_options,original.agent_models.b.routing_options);
  assert.equal(submitted.agent_models.b.candidates.length,2);
  assert.equal(submitted.agent_models.b.candidates[1].target_model,'a');
  assert.equal(submitted.agent_models.b._keySel,undefined);
  assert.deepEqual(submitted.kb_models,{b:original.kb_models.b,c:original.kb_models.c});
  f.release({status:500,data:{ok:false,error:'simulated failure'}});
  await run;
  assert.deepEqual(f.state.config,original);
  assert.equal(f.closed.length,0);
  assert.equal(f.nodes.modelEditDialog.inert,false);
  assert.equal(f.nodes.btnSaveEditModel.disabled,false);
  run=f.run();
  assert.equal(f.writes.length,2);
  const saved={...f.writes[1],_version:5,settings:{confirmedByServer:true}};
  f.release({status:200,data:mode==='hub'?{ok:true,_version:5,config:saved}:saved});
  await run;
  assert.equal(f.state.config,saved);
  assert.deepEqual(f.flashed,['b']);
  assert.equal(f.closed.length,1);
});

test('conflict never reposts; deliberate retry appends to the updated destination, preserving new sources and settings',async()=>{
  const f=fixture(), fresh=structuredClone(f.base);
  fresh._version++;
  fresh.agent_models.b.candidates.push(cand('q','external'));
  fresh.agent_models.b.enabled=true;
  fresh.settings={external:true};
  f.host.getConfig=async()=>fresh;
  const first=f.run(); f.release({status:409,data:{error:'config_version_conflict'}});await first;
  assert.equal(f.writes.length,1);
  assert.equal(f.state.config,fresh);
  assert.equal(f.closed.length,0);
  const again=f.run();
  assert.equal(f.writes[1]._version,5);
  assert.deepEqual(f.writes[1].agent_models.b.candidates.map(c=>c.target_model),['shared','external','a']);
  assert.deepEqual(f.writes[1].settings,{external:true});
  assert.equal(f.writes[1].agent_models.b.enabled,true);
  f.release({status:200,data:{...f.writes[1],_version:6}});
  await again;
  assert.equal(f.closed.length,1);
});

for(const change of ['changed source','removed destination']) test(change+' during conflict cannot trigger stale deletion or a plain rename',async()=>{
  const f=fixture(),fresh=structuredClone(f.base);
  fresh._version++;
  if(change==='changed source')fresh.agent_models.a.candidates.push(cand('p','remote'));
  else delete fresh.agent_models.b;
  f.host.getConfig=async()=>fresh;
  const first=f.run();f.release({status:409,data:{}});await first;
  await f.run();
  assert.equal(f.writes.length,1);
  assert.equal(f.state.config,fresh);
  assert.equal(f.closed.length,0);
  assert.match(f.notes.at(-1),/重新打开/);
});

test('old login response is ignored without applying state, closing dialog or emitting a toast',async()=>{
  const f=fixture(),run=f.run();
  f.host.sessionRevision++;
  f.release({status:200,data:{...f.writes[0],_version:5}});
  await run;
  assert.equal(f.state.config,f.base);
  assert.equal(f.notes.length,0);
  assert.equal(f.closed.length,0);
});

test('bare acknowledgement needs a versioned readback; stale readback is not presented as success',async()=>{
  const f=fixture();
  f.host.getConfig=async()=>f.base;
  const run=f.run();f.release({status:200,data:{ok:true,_version:5}});await run;
  assert.equal(f.state.config,f.base);
  assert.equal(f.closed.length,0);
  assert.match(f.notes.at(-1),/未确认/);
});
