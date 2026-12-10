import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../../shared/admin/js/pages/models.js', import.meta.url), 'utf8');
function fixture(hub = false) {
  const state = {config:{providers:{demo:{}}},probedModelsByProvider:{},modelProbeTimes:{}};
  const replies = [];
  const ctx = vm.createContext({state,window:{addEventListener(){},HOST:{probeModels:async () => {
    assert.ok(replies.length); return replies.shift();
  }}},isHubMode:() => hub, normalizeApiType: String, scrubUiText: String});
  vm.runInContext(source,ctx);
  const st = {provId:'demo',pickedModels:new Set(['manual','gone'])};
  const pull = async (result) => {replies.push(result); await ctx.probePicker(st,() => {});};
  return {ctx,st,state,replies,pull};
}

test('Full refresh reports same-provider changes without replacing manual or configured picks',async () => {
  const f=fixture();
  await f.pull({ok:true,models:['gone','keep','keep']});
  assert.equal(f.st.probeChange,''); // no baseline, not "+2"
  assert.equal(f.state.probedModelsByProvider.demo.length,3); // display comparison does not rewrite existing provider data
  await f.pull({ok:true,models:['new','keep','keep']});
  assert.equal(f.st.probeChange,'新增 1、减少 1');
  await f.pull({ok:true,models:['keep','new']});
  assert.equal(f.st.probeChange,'与上次相同');
  for (const reply of [{ok:false,error:'unavailable'},{ok:true,models:[]}]) {
    await f.pull(reply); assert.ok(f.st.probeError);
    assert.deepEqual([...f.state.probedModelsByProvider.demo],['keep','new']);
  }
  await f.pull({ok:true,models:['keep']});
  assert.equal(f.st.probeChange,'减少 1');
  f.st.provId='other';
  await f.pull({ok:true,models:['brand-new']});
  assert.equal(f.st.probeChange,'');
  assert.deepEqual([...f.st.pickedModels],['manual','gone']);
});

test('comparison ignores ordering and duplicates for existing model lists from either console',() => {
  const {ctx}=fixture();
  assert.equal(ctx.modelListChange(undefined,['A','B']), '');
  assert.equal(ctx.modelListChange(['A','B','A'],['B','A']), '与上次相同');
  assert.equal(ctx.modelListChange(['A'],['B','B']), '新增 1、减少 1');
});
