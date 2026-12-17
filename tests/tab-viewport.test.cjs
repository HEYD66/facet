'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {select,apply}=require('../src/main/tab-viewport.cjs');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
 const calls=[],notifications=[],pending=[];
 const runtime={tabs:new Map()};
 for(const id of ['a','b']){
  const contents={id,isDestroyed:()=>false,debugger:{sendCommand(method,metrics){
   calls.push([id,method.split('.')[1],metrics?.width]);
   return new Promise((resolve,reject)=>pending.push({id,resolve,reject}));
  }}};
  runtime.tabs.set(id,{view:{webContents:contents},backgroundViewport:true});
 }
 function activate(id){
  runtime.activeTabId=id;
  runtime.view=runtime.tabs.get(id).view;
  select(runtime,runtime.view);
 }
 function request(width,tile=true,send=tile){
  apply(runtime,{metrics:{width},tile,send},(r,wc)=>notifications.push([wc.id,r.viewportTiled]));
  return runtime.viewportWork;
 }
 function complete(id,failed=false){
  const i=pending.findIndex(item=>item.id===id);
  assert.notEqual(i,-1,'pending command for '+id);
  const [op]=pending.splice(i,1);
  if(failed)op.reject(Error('test rejection'));else op.resolve();
 }
 activate('a');
 return {runtime,calls,notifications,activate,request,complete};
}

test('late grid metrics stay with their tab, then clear when it returns to browser mode',async()=>{
 const {runtime,calls,notifications,activate,request,complete}=fixture();
 const a=request(980);
 await tick();
 activate('b');
 const b=request(720,false,true);
 await tick();
 complete('a');
 await a;
 assert.equal(runtime.viewportWork,b);
 assert.equal(runtime.viewportTiled,false);
 assert.equal(runtime.viewportKey,null);
 assert.deepEqual(notifications,[]);
 assert.equal(runtime.tabs.get('a').backgroundViewport,undefined);
 assert.equal(runtime.tabs.get('b').backgroundViewport,true);
 complete('b');
 await b;
 activate('a');
 assert.equal(runtime.viewportTiled,true);
 const restored=request(1080,false);
 await tick();
 complete('a');
 await restored;
 assert.deepEqual(calls,[['a','setDeviceMetricsOverride',980],['b','setDeviceMetricsOverride',720],['a','clearDeviceMetricsOverride',undefined]]);
 assert.deepEqual(notifications,[['b',false],['a',false]]);
 assert.equal(runtime.viewportTiled,false);
 assert.equal(runtime.viewportWork,null);
});

test('a return to the earlier size while a resize is in flight wins over intermediate requests',async()=>{
 const {runtime,calls,activate,request,complete}=fixture();
 const first=request(980);
 await tick();complete('a');await first;
 const next=request(1050);
 await tick();
 request(1080);
 activate('b');
 activate('a');
 assert.equal(request(980),next);
 complete('a');await tick();
 complete('a');await next;
 assert.deepEqual(calls.map(row=>row[2]),[980,1050,980]);
 assert.equal(runtime.viewportKey,'tile:{"width":980}');
 assert.equal(request(980),null);
});

test('an unsuccessful command is retryable, and closing a page does not publish stale state',async()=>{
 const {runtime,calls,notifications,request,complete}=fixture();
 const work=request(750);await tick();complete('a',true);await work;
 assert.equal(runtime.viewportKey,null);
 const retry=request(750);await tick();
 runtime.view.webContents.isDestroyed=()=>true;
 complete('a');await retry;
 assert.equal(calls.length,2);
 assert.deepEqual(notifications,[['a',false]]);
 assert.equal(runtime.viewportWork,null);
});
