import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../../shared/admin/js/pages/access.js', import.meta.url), 'utf8');
const format = n => n > 0 ? (n >= 1000 ? Math.round(n / 1000) + 'K' : String(n)) : '';
function fixture(overrides = {}) {
  const ctx = vm.createContext({fmtTokens: format, ...overrides});
  vm.runInContext(source, ctx);
  return ctx;
}

test('Access resolves enabled source preset and target, aliases, and legacy models', () => {
  const ctx = fixture();
  const cfg = {
    providers: {p:{preset_id:'vendor', model_aliases:{public:'aliased'}}, q:{enabled:false}},
    agent_models:{public:{enabled:true,candidates:[
      {provider:'p'}, {provider:'p',target_model:'upstream'}, {provider:'p',target_model:'upstream'},
      {provider:'p',target_model:'off',enabled:false}, {provider:'q',target_model:'off'}
    ]}},
    kb_models:{ocr:[{provider:'p',enabled:true,model:'ocr-engine'}]}
  };
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.accessCatalogSources('public',cfg))),
    [{preset:'vendor',model:'aliased',providerId:'p',providerName:'p'}, {preset:'vendor',model:'upstream',providerId:'p',providerName:'p'}]);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.accessCatalogSources('ocr',cfg))),
    [{preset:'vendor',model:'ocr-engine',providerId:'p',providerName:'p'}]);
});

test('Access exposes catalog limits and reasoning without claiming image support', () => {
  const ctx = fixture();
  const m = [{model:'engine',preset:'vendor',providerId:'p',providerName:'配置的提供商'}];
  const info = {ok:true,found:true,context_tokens:960000,output_tokens:64000,efforts:['high']};
  const view = ctx.accessCatalogPresentation(m,[info]);
  assert.match(view.labels.join(' '),/思考/);
  assert.match(view.labels.join(' '),/上下文 960K/);
  assert.match(view.labels.join(' '),/输出 64K/);
  assert.match(view.detail,/配置的提供商 · engine/);
  assert.match(view.detail,/当前目录未记录/);
  assert.equal(ctx.accessCatalogPresentation(m,[{ok:true,found:false}]).empty,'目录未收录');
  assert.equal(ctx.accessCatalogPresentation(m,[null]).empty,'参数暂不可用');
});

test('Different and unknown sources do not become a single route context limit', () => {
  const ctx = fixture();
  const m = [{model:'first',preset:'vendor',providerId:'a'},{model:'second',preset:'vendor',providerId:'b'}];
  const first = {ok:true,found:true,context_tokens:960000,output_tokens:10000};
  for (const second of [{ok:true,found:true,context_tokens:32000,output_tokens:10000},null]) {
    const view = ctx.accessCatalogPresentation(m,[first, second]);
    assert.ok(view.labels.includes('能力随来源'));
    assert.ok(!view.labels.some(s => s.startsWith('上下文')));
    assert.match(view.detail,/first/);
    assert.match(view.detail,/second/);
  }
});

test('Catalog table limits concurrency, deduplicates pairs and discards old session data', async () => {
  let writes = 0, calls = 0;
  const resolve = [];
  const window = {HOST:{sessionRevision:0}};
  const ctx = fixture({window});
  ctx.fetchModelInfo = () => {
    calls++;
    return new Promise(r => resolve.push(r));
  };
  const slot = {isConnected:true,set textContent(_) {writes++;}};
  const row = model => ({slot,sources:[{preset:'p',model}]});
  const task = ctx.loadAccessCatalogRows([row('a'),row('a'),row('b'),row('c'),row('d'),row('e')],0,0);
  assert.equal(calls,4);
  window.HOST.sessionRevision = 1;
  resolve.forEach(r => r({ok:true,found:true,context_tokens:960000}));
  await task;
  assert.equal(calls,4);
  assert.equal(writes,0);
});

test('Access keeps distinct enabled providers sharing one catalog match and shows each name once', () => {
  const ctx = fixture();
  const providers = {a:{name:'示例 A',preset_id:'same'},b:{name:'示例 B',preset_id:'same'},
    c:{name:'不显示',enabled:false},d:{name:'也不显示'}};
  const candidates = [{provider:'a',target_model:'engine'},{provider:'b',target_model:'engine'},
    {provider:'a',target_model:'alternate'},{provider:'c'},{provider:'d',enabled:false}];
  const cfg = {providers,agent_models:{public:{enabled:true,candidates}}};
  const sources = ctx.accessCatalogSources('public',cfg);
  assert.equal(sources.length,3);
  assert.equal(ctx.accessProviderText(sources),'示例 A、示例 B');
  assert.equal(ctx.accessCatalogPresentation(sources,sources.map(() => ({ok:true,found:false}))).empty,'目录未收录');
  providers.b.name = '示例 A';
  assert.equal(ctx.accessProviderText(ctx.accessCatalogSources('public',cfg)),'示例 A（a）、示例 A（b）');
});

function catalogRow(...models) {
  const button={setAttribute(k,v){this[k]=v;}}, tail={nodeType:3,textContent:'original help'};
  const help={
    querySelector(css){return css==='.qi'?button:css==='.tip'?{lastChild:tail}:null;},
    set innerHTML(_) {assert.fail('replacing the existing focused help button');}
  };
  return {slot:{isConnected:true,textContent:'读取参数…'},help,button,tail,summary:'提供商：示例',
    sources:models.map(model=>({preset:'demo',model,providerId:model,providerName:'示例 '+model}))};
}

test('each ready row paints without waiting for a stalled model, while a multi-source row waits for all its own sources', async()=>{
  const ctx=fixture({window:{HOST:{sessionRevision:1}}}), pending=new Map(),calls=[];
  ctx.fetchModelInfo=(preset,id)=>{
    calls.push(id);
    return new Promise((yes,no)=>pending.set(id,{yes,no}));
  };
  const slow=catalogRow('slow'), fast=catalogRow('fast'), mixed=catalogRow('fast','fail'),
    unknown=catalogRow('none'), failed=catalogRow('fail');
  const run=ctx.loadAccessCatalogRows([slow,fast,mixed,unknown,failed],0,1);
  assert.deepEqual(calls,['slow','fast','fail','none']); // same pairs across rows are queried only once.
  pending.get('fast').yes({ok:true,found:true,context_tokens:128000});
  pending.get('none').yes({ok:true,found:false});
  await new Promise(r=>setImmediate(r));
  assert.match(fast.slot.textContent,/上下文 128K/);
  assert.match(fast.button['aria-label'],/模型基础信息：.*上下文 128K/);
  assert.match(fast.tail.textContent,/示例 fast/);
  assert.match(unknown.slot.textContent,/目录未收录/);
  assert.equal(mixed.slot.textContent,'读取参数…');
  assert.equal(slow.slot.textContent,'读取参数…');
  pending.get('fail').no(new Error('simulated unavailable'));
  await new Promise(r=>setImmediate(r));
  assert.match(failed.slot.textContent,/参数暂不可用/);
  assert.match(mixed.slot.textContent,/能力随来源/);
  assert.doesNotMatch(mixed.slot.textContent,/128K/);
  assert.match(mixed.tail.textContent,/示例 fail · fail：目录查询暂不可用/);
  assert.equal(slow.slot.textContent,'读取参数…');
  pending.get('slow').yes({ok:true,found:true,context_tokens:32000});
  await run;
  assert.match(slow.slot.textContent,/32K/);
});

test('late responses do not repaint a disconnected row or a superseded page generation',async()=>{
  const ctx=fixture({window:{HOST:{sessionRevision:1}}}), pending=new Map();
  ctx.fetchModelInfo=(p,m)=>new Promise(resolve=>pending.set(m,resolve));
  const detached=catalogRow('detached'),old=catalogRow('old');
  const run=ctx.loadAccessCatalogRows([detached,old],0,1);
  detached.slot.isConnected=false;
  pending.get('detached')({ok:true,found:false});
  await new Promise(r=>setImmediate(r));
  vm.runInContext('++accessLoadID',ctx);
  pending.get('old')({ok:true,found:false});
  await run;
  assert.equal(detached.slot.textContent,'读取参数…');
  assert.equal(old.slot.textContent,'读取参数…');
});
