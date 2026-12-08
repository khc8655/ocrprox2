import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../../shared/admin/js/pages/nodes.js',import.meta.url),'utf8');
const payload={role:'full',hubUrl:'https://hub.example.invalid',nodeToken:'zz_node-01',clientKey:'zz_Client+01/AA==',adminPass:'zz_Admin.@01:2'};
function panel(data) {
  const fields=new Map(), copies=[];
  const container={innerHTML:'', querySelector(sel){if(!fields.has(sel))fields.set(sel,{appendChild(){},addEventListener(){}});return fields.get(sel);},querySelectorAll(){return [];}};
  const ctx=vm.createContext({window:{addEventListener(){}},state:{config:{}},eh:String,container,data,
    makePillSelect:()=>({el:{}}),clk:(el,fn)=>el.click=fn,copyToClipboard:value=>copies.push(value)});
  vm.runInContext(src,ctx); vm.runInContext('mountNodeCommandPanel(container,data)',ctx);
  return {container,fields,copies,ctx};
}
test('Full install panel copies the same original values that all three command formats contain',()=>{
  const {container,fields,copies,ctx}=panel(payload);
  fields.get('[data-copy-admin-pass]').click();
  fields.get('[data-copy-client-key]').click();
  assert.deepEqual(copies,[payload.adminPass,payload.clientKey]);
  for(const value of copies)assert.ok(container.innerHTML.includes(value));
  for(const mode of ['install','docker','binary']){
    ctx.mode=mode;
    const text=vm.runInContext('buildNodeShellCommands({...data,mode})',ctx);
    for(const value of [payload.nodeToken,...copies])assert.ok(text.includes('"'+value+'"'));
  }
});
test('unsupported values block the command panel with field-specific, non-secret guidance',()=>{
  for(const [key,label] of [['clientKey','客户端 API Key'],['adminPass','后台登录密码'],['nodeToken','节点 Token']]){
    const original=' zz ordinary value ';
    const data={...payload,[key]:original};
    const {container,ctx,fields,copies}=panel(data);
    assert.ok(container.innerHTML.includes(label)); assert.ok(container.innerHTML.includes('手动'));
    for(const attr of ['data-cmd-copy','data-cmd-output','data-cmd-alt','data-once-copy'])assert.ok(!container.innerHTML.includes(attr));
    for(const secret of [data.nodeToken,data.clientKey,data.adminPass])assert.ok(!container.innerHTML.includes(secret));
    for(const attr of ['data-copy-client-key','data-copy-admin-pass']) {
      assert.ok(container.innerHTML.includes(attr));
      fields.get('['+attr+']').click();
    }
    assert.deepEqual(copies,[data.clientKey,data.adminPass]);
    for(const mode of ['install','docker','binary']){
      ctx.mode=mode;
      assert.throws(()=>vm.runInContext('buildNodeShellCommands({...data,mode})',ctx));
    }
  }
});
test('Lite does not require an admin password and omits an absent optional client key',()=>{
  const {ctx}=panel({...payload,role:'lite',clientKey:'',adminPass:''});
  const text=vm.runInContext("buildNodeShellCommands({...data,mode:'install'})",ctx);
  assert.ok(!text.includes('--admin-password'));assert.ok(!text.includes('--client-key'));
  assert.ok(text.includes(payload.nodeToken));
});

test('blocked Lite panel offers no controls for missing credentials',()=>{
  const {container}=panel({...payload,role:'lite',clientKey:'',nodeToken:'zz ordinary token'});
  for(const attr of ['data-cmd-copy','data-copy-client-key','data-copy-admin-pass','data-once-copy'])
    assert.ok(!container.innerHTML.includes(attr));
});
