'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {capture,primeAllowed,cancelCapture,onScroll}=require('../src/main/grid-thumbnails.cjs');
function slowBatch(){
 const counters={calls:0,encoded:0};
 let release;
 const gate=new Promise(resolve=>{release=resolve;});
 const image={isEmpty:()=>false,getSize:()=>({width:100,height:100}),crop(){return this;},resize(){return this;},toJPEG(){counters.encoded++;return Buffer.from('jpeg');}};
 const grid={mode:'saver',tiles:new Map()};
 const controller={grid,runtimes:new Map(),screenSize:()=>({}),gridBase:()=>({})};
 for(let id=0;id<6;id++){
  grid.tiles.set(id,{width:100,height:100});
  const webContents={isDestroyed:()=>false,capturePage:async()=>{counters.calls++;await gate;return image;}};
  controller.runtimes.set(id,{status:'running',gridCapture:true,environment:{},view:{webContents}});
 }
 return {controller,grid,counters,release};
}
test('a capture started before a scroll must not restart its queue after the quiet period',async()=>{
 const {controller,grid,counters,release}=slowBatch();
 const pending=capture(controller,grid);
 assert.equal(counters.calls,2);
 onScroll(grid);
 grid.captureAfter=0;
 release();
 assert.deepEqual(await pending,{});
 assert.deepEqual(counters,{calls:2,encoded:0});
 assert.equal(Object.keys(await capture(controller,grid)).length,6);
});
test('a minimized window does not start a new capture batch',async()=>{
 const {controller,grid,counters,release}=slowBatch();
 controller.window={isDestroyed:()=>false,isMinimized:()=>true,isVisible:()=>true};
 release();
 assert.deepEqual(await capture(controller,grid),{});
 assert.deepEqual(counters,{calls:0,encoded:0});
});
test('only intersecting tiles are captured, including both partial rows and excluding touching edges',async()=>{
 const {controller,grid,counters,release}=slowBatch();
 Object.assign(grid,{coordinates:'content',scrollTop:100,viewport:{width:200,height:200}});
 const positions=[[0,0],[0,1],[0,299],[0,300],[-100,120],[200,120]];
 for(const [id,tile]of grid.tiles)[tile.x,tile.y]=positions[id];
 release();
 assert.deepEqual(Object.keys(await capture(controller,grid)),['1','2']);
 assert.deepEqual(counters,{calls:2,encoded:2});
 grid.scrollTop=300;
 assert.deepEqual(Object.keys(await capture(controller,grid)),['2','3']);
 assert.deepEqual(counters,{calls:4,encoded:4});
});
function pendingPrime(){
 const events=[];
 let finish,attempts=0;
 const wc={
  isDestroyed:()=>false,
  setBackgroundThrottling:value=>assert.equal(value,false),
  capturePage:async()=>{
   if(++attempts===1)return {isEmpty:()=>true};
   return new Promise(resolve=>{finish=()=>resolve({isEmpty:()=>false});});
  }
 };
 const t={x:20,y:50,width:240,height:120,live:false};
 const r={status:'running',gridCapture:true,gridApplied:{visible:false},gridBounds:{...t,y:500},
  view:{webContents:wc,setVisible:value=>events.push(value),setBounds:b=>events.push(b.y)}};
 const grid={mode:'saver',coordinates:'content',scrollTop:0,viewport:{width:450,height:300},tiles:new Map([['tile',t]])};
 const controller={grid,runtimes:new Map([['tile',r]]),screenSize:()=>({}),gridBase:()=>({})};
 return {controller,r,grid,t,events,complete:()=>finish(),attempts:()=>attempts};
}
test('scroll interrupts a pending first frame before moving, then permits an immediate retry after settling',async()=>{
 const {controller,r,grid,t,events,complete,attempts}=pendingPrime();
 const pending=capture(controller,grid);
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(events,[50,true],'move the hidden tile to its current position first');
 onScroll(grid);
 assert.deepEqual(events,[50,true,false]);
 assert.equal(primeAllowed(grid,t),false);
 assert.equal(grid.primes.size,0);
 const delayed=capture(controller,grid);
 onScroll(grid);
 assert.deepEqual(await delayed,{});
 assert.equal(attempts(),2);
 grid.captureAfter=0;
 assert.equal(primeAllowed(grid,t),true);
 assert.equal(r.gridPrimeAt,0);
 r.gridApplied.visible=true;
 complete();
 assert.deepEqual(await pending,{});
 assert.equal(r.gridPrimed,undefined);
 assert.deepEqual(events,[50,true,false],'a late capture must not change the new focus');
});
test('an idle poll waits for the last delayed scroll, but is discarded on minimize or layout change',async()=>{
 for(const cancel of ['none','hidden','layout','epoch']){
  const {controller,grid,release,counters}=slowBatch();
  release();
  onScroll(grid);
  grid.captureAfter=performance.now()+25;
  const pending=capture(controller,grid);
  assert.equal(counters.calls,0);
  if(cancel==='hidden')cancelCapture(grid);
  if(cancel==='layout')controller.grid={...grid};
  if(cancel==='epoch')onScroll(grid);
  const images=await pending;
  const expected=cancel==='none'?6:0;
  assert.equal(Object.keys(images).length,expected);
  assert.deepEqual(counters,{calls:expected,encoded:expected});
 }
});
test('a replaced layout takes ownership before a late first frame can cover a dialog or the next grid',async()=>{
 const {controller,grid,events,complete}=pendingPrime();
 const pending=capture(controller,grid);
 await new Promise(resolve=>setImmediate(resolve));
 cancelCapture(grid);
 controller.grid={...grid,overlay:true};
 assert.deepEqual(events,[50,true,false]);
 complete();
 assert.deepEqual(await pending,{});
 assert.deepEqual(events,[50,true,false]);
});
test('captures are limited to two, failures do not block remaining tiles, exit cancels queued tiles',async()=>{
 let active=0,max=0,calls=0,release=[];
 const image={isEmpty:()=>false,getSize:()=>({width:100,height:100}),crop(){return this;},resize(){return this;},toJPEG:()=>Buffer.from('jpeg')};
 const c={screenSize:()=>({width:1000,height:800}),gridBase:()=>({width:1000,height:800}),runtimes:new Map()};
 const tiles=new Map();for(let i=0;i<5;i++){tiles.set(String(i),{width:100,height:100});c.runtimes.set(String(i),{status:'running',gridCapture:true,environment:{},view:{webContents:{isDestroyed:()=>false,capturePage:async()=>{calls++;active++;max=Math.max(max,active);await new Promise(r=>release.push(r));active--;if(i===0)throw Error('capture failed');return image;}}}});}
 c.grid={tiles};const work=capture(c,c.grid);assert.equal(calls,2);release.splice(0).forEach(r=>r());await new Promise(r=>setImmediate(r));assert.equal(calls,4);assert.equal(max,2);release.splice(0).forEach(r=>r());await new Promise(r=>setImmediate(r));assert.equal(calls,5);release.splice(0).forEach(r=>r());const result=await work;assert.equal(Object.keys(result).length,4);
 calls=0;release=[];const canceled=capture(c,c.grid);assert.equal(calls,2);c.grid=null;release.splice(0).forEach(r=>r());assert.deepEqual(await canceled,{});assert.equal(calls,2);
});
test('renderer does not overlap polling or accept results from a previous grid visit',async()=>{
 const fs=require('node:fs'),vm=require('node:vm');let resolve,calls=0;
 const source=fs.readFileSync(require('node:path').join(__dirname,'../src/renderer/grid.js'),'utf8').match(/async function gridPollThumbs\(\)\{[\s\S]*?\n\}/)[0];
 const ctx=vm.createContext({view:'grid',gridWindowVisible:true,gridThumbBusy:false,gridScrollTimer:0,gridThumbDeferred:false,gridPrefs:{mode:'saver'},document:{hidden:false},gridRevision:1,state:{instances:[{id:'a',status:'running'}]},gridThumbCache:new Map(),gridPaintThumbs(){},gridLeave(){},bridge:{request(){calls++;return new Promise(r=>{resolve=r;});}}});
 vm.runInContext(source,ctx);const first=ctx.gridPollThumbs();await ctx.gridPollThumbs();assert.equal(calls,1);ctx.gridRevision=2;resolve({ok:true,value:{a:'data:image/jpeg;base64,old'}});await first;assert.equal(ctx.gridThumbCache.size,0);assert.equal(ctx.gridThumbBusy,false);
 const next=ctx.gridPollThumbs();resolve({ok:true,value:{a:'data:image/jpeg;base64,new'}});await next;assert.equal(ctx.gridThumbCache.get('a'),'data:image/jpeg;base64,new');
 ctx.gridScrollTimer=1;await ctx.gridPollThumbs();assert.equal(calls,2);assert.equal(ctx.gridThumbDeferred,true);
 ctx.gridScrollTimer=0;ctx.gridWindowVisible=false;await ctx.gridPollThumbs();assert.equal(calls,2);
 ctx.gridWindowVisible=true;const active=ctx.gridPollThumbs();ctx.gridWindowVisible=false;
 resolve({ok:true,value:{a:'data:image/jpeg;base64,hidden'}});await active;
 assert.equal(ctx.gridThumbCache.get('a'),'data:image/jpeg;base64,new');
 ctx.gridWindowVisible=true;
 const pending=ctx.gridPollThumbs();
 ctx.gridScrollTimer=1;
 await ctx.gridPollThumbs();
 ctx.gridScrollTimer=0;
 await ctx.gridPollThumbs();
 assert.equal(calls,4,'no overlapping work while a pre-scroll request drains');
 resolve({ok:true,value:{a:'data:image/jpeg;base64,pre-scroll'}});await pending;
 assert.equal(calls,5,'an idle refresh lost to a busy capture is retried once');
 assert.equal(ctx.gridThumbCache.get('a'),'data:image/jpeg;base64,new');
 resolve({ok:true,value:{a:'data:image/jpeg;base64,settled'}});
 await new Promise(r=>setImmediate(r));
 assert.equal(ctx.gridThumbCache.get('a'),'data:image/jpeg;base64,settled');
 assert.equal(ctx.gridThumbBusy,false);
 assert.equal(ctx.gridThumbDeferred,false);
 assert.equal(calls,5);
});
