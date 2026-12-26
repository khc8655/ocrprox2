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

test('ordinary model binds keys to one upstream; differing providers or targets remain route sources', () => {
  const config = {providers:{p:{api_keys:[
    {label:'primary'},{label:'backup-a'},{label:'backup-b'},{label:'expired',enabled:false},
  ]}}};
  const ctx = vm.createContext({window:{addEventListener(){}},state:{config}});
  vm.runInContext(src,ctx);
  const result = JSON.parse(vm.runInContext(`JSON.stringify((() => {
    const primary = {provider:'p', target_model:'', key_label:'primary', max_concurrency:7};
    edDlg = { orig:'models/demo', singleSource:primary, draft:{candidates:[primary]} };
    const source = edOrdinarySource();
    const fresh = newEdKeyCandidates(source, new Set(['primary','backup-a','backup-b','expired']));
    edDlg.draft.candidates.push(...fresh);
    const duplicate = newEdKeyCandidates(source, new Set(['backup-a','backup-b']));
    const count = modelSourceGroups(edDlg.draft.candidates, edDlg.orig).length;
    const unchangedPrimary = primary.max_concurrency === 7;
    const differentTarget = [...edDlg.draft.candidates, {provider:'p', target_model:'models/other', key_label:'backup-a'}];
    const sameProviderRoute = modelSourceSummary(differentTarget, edDlg.orig);
    edDlg.draft.candidates = differentTarget;
    const routeSource = edOrdinarySource();
    edDlg.draft.candidates = [primary, {provider:'q', key_label:'backup-a'}];
    const multiProviderRoute = modelSourceSummary(edDlg.draft.candidates, edDlg.orig);
    edDlg.draft.candidates = [];
    const canReplaceLastKey = edOrdinarySource() === primary;
    edDlg.creating = true;
    const createRoute = edOrdinarySource();
    return { fresh, duplicate, count, unchangedPrimary, sameProviderRoute, routeSource, multiProviderRoute, canReplaceLastKey, createRoute };
  })())`,ctx));
  assert.deepEqual(result.fresh.map(source => [source.provider,source.target_model,source.key_label]),
    [['p','models/demo','backup-a'],['p','models/demo','backup-b']]);
  assert.deepEqual(result.duplicate,[]);
  assert.equal(result.count,1);
  assert.equal(result.unchangedPrimary,true);
  assert.equal(result.sameProviderRoute,'2 个上游模型');
  assert.equal(result.routeSource,null);
  assert.equal(result.multiProviderRoute,'2 家供应商');
  assert.equal(result.canReplaceLastKey,true);
  assert.equal(result.createRoute,null);
});

test('model or route is decided by the entry that created it, not by its sources', () => {
  const ctx = vm.createContext({window:{addEventListener(){}}});
  vm.runInContext(src,ctx);
  const same = [{provider:'p',target_model:'m',key_label:'a'},{provider:'p',target_model:'m',key_label:'b'}];
  const diff = [{provider:'p',target_model:'m',key_label:'a'},{provider:'q',target_model:'m',key_label:'a'}];
  const result = JSON.parse(vm.runInContext(`JSON.stringify([
    isRouteModel({kind:'route', candidates:${JSON.stringify(same)}}, 'x'),
    isRouteModel({candidates:${JSON.stringify(same)}}, 'x'),
    isRouteModel({kind:'route', candidates:[]}, 'x'),
    isRouteModel({candidates:${JSON.stringify(diff)}}, 'x'),
  ])`,ctx));
  assert.deepEqual(result,[true,false,true,true]);
});

test('ordinary Key status uses local Key/target scopes and does not imply live health on Hub', () => {
  const state = {config:{providers:{p:{api_keys:[{label:'one'},{label:'two',enabled:false}]}}},cooldownsAll:[]};
  const ctx = vm.createContext({window:{addEventListener(){}},state,eh:String,formatCooldown:sec=>sec+'s',keyHealthFlag:()=>undefined});
  vm.runInContext(src,ctx);
  vm.runInContext("edDlg={orig:'up'}",ctx);
  const c = {provider:'p',key_label:'one'}, status = (live) => ctx.ordinaryKeyStatus(c,live);
  state.cooldownsAll = [{target:'p:p:k:one:m:other',remaining_sec:150}];
  assert.match(status(true),/未测试/);
  state.cooldownsAll.push({target:'p:p:k:one:m:up',remaining_sec:13});
  assert.match(status(true),/冷却 13s/);
  assert.match(status(false),/已绑定/);
  state.cooldownsAll.push({target:'p:p:k:one',remaining_sec:-1,permanent:true});
  assert.match(status(true),/已封禁/);
  assert.match(ctx.ordinaryKeyStatus({provider:'p',key_label:'two'},false),/停用/);
  assert.match(ctx.ordinaryKeyStatus({provider:'p',key_label:'missing'},true),/Key 不存在/);
});

test('route sources always show a read-only limit column from provider and Key RPM', () => {
  const ctx = vm.createContext({window:{addEventListener(){}}});
  vm.runInContext(src,ctx);
  const result = JSON.parse(vm.runInContext(`JSON.stringify([
    sourceTableColumns('sticky_failover', [{}, {}], false),
    sourceTableColumns('fast', [{}, {}], false),
    sourceTableColumns('batch', [{}, {}], false),
    sourceTableColumns('ordered', [{max_concurrency:4}, {}], false),
    sourceTableColumns('ordered', [{max_concurrency:4}, {}], true),
  ])`,ctx));
  assert.deepEqual(result,[
    {showOrder:true,showConcurrency:true},
    {showOrder:false,showConcurrency:true},
    {showOrder:true,showConcurrency:true},
    {showOrder:true,showConcurrency:true},
    {showOrder:false,showConcurrency:false},
  ]);
  const limits = vm.runInContext(`state = {config:{providers:{p:{rpm_per_key:2, api_keys:[{label:'k', max_rpm:5}]}, q:{}}}};
    JSON.stringify([sourceLimitText({provider:'p', key_label:'k'}), sourceLimitText({provider:'q'}), sourceLimitText({provider:'q', max_concurrency:4}), sourceLimitText({provider:'p', key_label:'k'}, 10)])`, ctx);
  assert.deepEqual(JSON.parse(limits), ['2 次/分 · Key 5 次/分', '不限', '并发 4', '2 次/分 · Key 5 次/分 · 并发 10']);
});

test('model concurrency changes are applied per provider and upstream model', () => {
  const ctx = vm.createContext({window:{addEventListener(){}}});
  vm.runInContext(src,ctx);
  const result = JSON.parse(vm.runInContext(`JSON.stringify((() => {
    const config = {providers:{p:{model_concurrency:{keep:3, gone:2}}, q:{model_concurrency:{only:1}}}};
    const next = applyModelLimits(config, {'["p","m"]':10, '["p","gone"]':0, '["q","only"]':0, '["missing","m"]':4});
    return {next: next.providers, before: config.providers.p.model_concurrency};
  })())`, ctx));
  assert.deepEqual(result, {next:{p:{model_concurrency:{keep:3, m:10}}, q:{}}, before:{keep:3, gone:2}});
});

test('route reorder moves the exact source without losing Key bindings', () => {
  const ctx = vm.createContext({window:{addEventListener(){}}});
  vm.runInContext(src,ctx);
  const sources = [{provider:'a', key_label:'one'}, {provider:'b', key_label:'two'}, {provider:'c', key_label:'three'}];
  const before = sources.slice();
  assert.equal(ctx.moveRouteSource(sources,0,2),true);
  for (const wrong of [-1,3,1.5,NaN]) assert.equal(ctx.moveRouteSource(sources,1,wrong),false);
  assert.deepEqual(sources,[before[1],before[2],before[0]]);
  assert.equal(ctx.moveRouteSource(sources,2,0),true);
  assert.deepEqual(sources,before);
});

test('route Key multiselect labels existing associations and adds only missing pairs', () => {
  const state = {config:{providers:{p:{api_keys:[
    {label:'main'},{label:'backup'},{label:'fresh'},{label:'off',enabled:false},
  ]}, q:{api_keys:[{label:'backup'}]}}}};
  const ctx = vm.createContext({window:{addEventListener(){}},state});
  vm.runInContext(src,ctx);
  const result = JSON.parse(vm.runInContext([
    'JSON.stringify((() => {',
    'const candidates = [',
    " {provider:'p',key_label:'main',target_model:''},",
    " {provider:'p',key_label:'main',target_model:'other',enabled:false},",
    " {provider:'p',key_label:'backup',target_model:'route'},",
    " {provider:'q',key_label:'fresh',target_model:'other'},",
    "]; const keys = new Set(['main','backup','fresh','off','unknown']);",
    "const single = routeKeyPlan('p',['route'],keys,candidates,'route');",
    "const multi = routeKeyPlan('p',['route','other',' other '],keys,candidates,'route');",
    "const after = routeKeyPlan('p',['route','other'],keys,candidates.concat(multi.fresh),'route');",
    "edDlg = {orig:'route',draft:{candidates}};",
    "const replacement = replacementRouteKeyOptions(candidates[0]);",
    'return {single,multi,after,replacement}; })())',
  ].join('\n'),ctx));
  assert.deepEqual(result.single.options.map(({value,disabled,meta}) => [value,disabled,meta]),
    [['main',true,'已添加'],['backup',true,'已添加'],['fresh',false,'']]);
  assert.deepEqual(result.multi.options.map(({value,disabled,meta}) => [value,disabled,meta]),
    [['main',true,'已添加'],['backup',false,'1 个模型已添加'],['fresh',false,'']]);
  assert.deepEqual(result.multi.fresh.map(({provider,target_model,key_label}) => [provider,target_model,key_label]),
    [['p','other','backup'],['p','route','fresh'],['p','other','fresh']]);
  assert.deepEqual(result.after.fresh,[]);
  assert.deepEqual(result.replacement.map(({value,disabled,meta}) => [value,disabled,meta]),
    [['main',true,'当前 Key'],['backup',true,'已添加'],['fresh',false,'']]);
});

test('route source identity does not collide when IDs contain the old delimiter', () => {
  const ctx = vm.createContext({window:{addEventListener(){}}});
  vm.runInContext(src,ctx);
  assert.notEqual(ctx.candKeyOf({provider:'p‡x',target_model:'m',key_label:'k'},'route'),
    ctx.candKeyOf({provider:'p',target_model:'x‡m',key_label:'k'},'route'));
});
