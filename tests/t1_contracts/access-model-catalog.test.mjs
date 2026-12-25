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

function helpEl() {
  const button={setAttribute(k,v){this[k]=v;}}, tail={nodeType:3,textContent:'提供商：示例 · 读取参数…'};
  return {isConnected:true,button,tail,
    querySelector(css){return css==='.qi'?button:css==='.tip'?{lastChild:tail}:null;},
    set innerHTML(_) {assert.fail('replacing the existing focused help button');}};
}
const src = (...models) => models.map(model=>({preset:'demo',model,providerId:model,providerName:'示例 '+model}));

test('hover help names shared catalog limits and updates the existing button in place', async()=>{
  const ctx=fixture(), calls=[];
  ctx.fetchModelInfo=(preset,id)=>{calls.push(id);return Promise.resolve({ok:true,found:true,context_tokens:128000});};
  const help=helpEl();
  assert.equal(await ctx.loadAccessModelHelp(help,'提供商：示例',src('fast')),true);
  assert.deepEqual(calls,['fast']);
  assert.match(help.tail.textContent,/上下文 128K/);
  assert.match(help.button['aria-label'],/^模型基础信息：.*上下文 128K/);
});

test('hover help does not claim one limit for differing or failed sources', async()=>{
  const ctx=fixture();
  ctx.fetchModelInfo=(preset,id)=>id==='fail'?Promise.reject(new Error('simulated')):Promise.resolve({ok:true,found:true,context_tokens:128000});
  const mixed=helpEl();
  await ctx.loadAccessModelHelp(mixed,'提供商：示例',src('fast','fail'));
  assert.match(mixed.tail.textContent,/能力随来源/);
  assert.doesNotMatch(mixed.tail.textContent.split('。')[0],/128K/);
  assert.match(mixed.tail.textContent,/示例 fail · fail：目录查询暂不可用/);
  const failed=helpEl();
  await ctx.loadAccessModelHelp(failed,'提供商：示例',src('fail'));
  assert.match(failed.tail.textContent,/参数暂不可用/);
});

test('a late answer does not repaint help whose row was rebuilt', async()=>{
  const ctx=fixture();
  let resolve;
  ctx.fetchModelInfo=()=>new Promise(r=>{resolve=r;});
  const help=helpEl();
  const run=ctx.loadAccessModelHelp(help,'提供商：示例',src('late'));
  help.isConnected=false;
  resolve({ok:true,found:false});
  assert.equal(await run,false);
  assert.equal(help.tail.textContent,'提供商：示例 · 读取参数…');
});
