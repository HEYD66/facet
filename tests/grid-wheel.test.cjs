'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {gridWheelAt,wheelBatch}=require('../src/main/grid-wheel.cjs');
function rendererWheel(){
 const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
 const js=fs.readFileSync(path.join(__dirname,'../src/renderer/grid.js'),'utf8');
 return vm.runInNewContext(js.slice(js.indexOf('const gridWheelReceipts='),js.indexOf('function gridBoardWheel('))+'\ngridWheelDelta');
}
test('single notches take the direct path, bursts, drags and local scrolling retain their own delivery',()=>{
 const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
 const js=fs.readFileSync(path.join(__dirname,'../src/renderer/grid.js'),'utf8');
 const messages=[];
 let clock=0;
 const ctx=vm.createContext({gridRevision:1,gridSentScroll:0,gridGeometryDirty:false,bridge:{},
  document:{addEventListener(){}},window:{addEventListener(){}},
  gridPrefs:{mode:'live'},gridZoom:null,navigator:{platform:'Win32'},devicePixelRatio:1.5,
  performance:{now:()=>clock},clearTimeout(){},setTimeout(){return 1;},
  gridQueue:(action,payload)=>messages.push([action,payload.scrollTop,payload.notch])});
 vm.runInContext(js.slice(js.indexOf('let gridPositionEnd='),js.indexOf('const gridOuterRegions=')),ctx);
 const content={id:'content',scrollTop:0,clientHeight:400,scrollHeight:900,
  scrollTo({top}){this.scrollTop=Math.round(top*1.5)/1.5;}};
 ctx.gridScrollByWheel(content,100);
 ctx.gridSendPosition(Math.round(content.scrollTop));
 assert.deepEqual(messages,[['grid-scroll',100,true]],'the scroll event after a notch is not sent twice');
 clock=10;
 ctx.gridScrollByWheel(content,100);
 ctx.gridSendPosition(Math.round(content.scrollTop));
 assert.deepEqual(messages.at(-1),['grid-scroll',200,undefined]);
 clock=250;
 ctx.gridScrollByWheel(content,-100);
 assert.deepEqual(messages.at(-1),['grid-scroll',100,true]);
 clock=500;
 for(let i=0;i<8;i++)ctx.gridScrollByWheel(content,12.5);
 assert.equal(content.scrollTop,200);
 assert.equal(messages.length,3,'small deltas wait for a coalesced scroll event');
 ctx.gridScrollByWheel({...content,id:'sidebar'},100);
 assert.equal(messages.length,3);
 ctx.gridGeometryDirty=true;clock=700;
 ctx.gridScrollByWheel(content,100);
 assert.equal(messages.length,3,'dirty geometry needs a full layout');
});
test('native and DOM delivery count once, including merged messages in either order',()=>{
 const receipt=rendererWheel();
 assert.equal(receipt('native',1,50.3,120,100,0),100);
 assert.equal(receipt('dom',1,50,120,100,10),0);
 assert.equal(receipt('dom',1,50,120,25,12),25);
 assert.equal(receipt('dom',1,50,120,25,14),25);
 assert.equal(receipt('native',1,50.3,120,75,17),25);
 assert.equal(receipt('dom',1,50,120,25,20),0);
 assert.equal(receipt('native',1,50,120,75,21),75);
 assert.equal(receipt('dom',1,50.3,120,25,22),0);
 assert.equal(receipt('dom',1,50.3,120,50,24),0);
});
test('only the current scrollbar gesture can move titles, and cancel, blur or idle clears the offset',()=>{
 const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
 const js=fs.readFileSync(path.join(__dirname,'../src/renderer/grid.js'),'utf8');
 const events={},messages=[],board={style:{}},toolbar={style:{}};
 const surface={querySelector:s=>s==='.grid-board'?board:toolbar};
 const content={scrollTop:0,clientHeight:400,scrollHeight:900,clientWidth:610,
  getBoundingClientRect:()=>({left:200,right:825}),querySelector:()=>surface};
 let reply,timer;
 const listen=(event,handler)=>{events[event]=handler;};
 const ctx=vm.createContext({
  window:{addEventListener:listen,facet:{onGridPosition:cb=>{reply=cb;}}},
  document:{addEventListener:listen,getElementById:()=>content},
  gridRevision:3,gridSentScroll:0,gridGeometryDirty:false,gridActive:true,view:'grid',modal:null,
  gridZoom:null,gridPrefs:{mode:'live'},navigator:{platform:'Win32'},
  clearTimeout(){timer=null;},setTimeout(fn){timer=fn;return 1;},
  gridQueue:(_,payload)=>messages.push({...payload})
 });
 vm.runInContext(js.slice(js.indexOf('let gridPositionEnd='),js.indexOf('const gridOuterRegions=')),ctx);
 const down={pointerId:1,button:0,clientX:817,target:content};
 const offset=value=>{
  assert.equal(board.style.transform,value);
  assert.equal(toolbar.style.transform,value);
 };
 events.pointerdown({...down,clientX:807});
 ctx.gridSendPosition(15);
 assert.equal(messages.at(-1).drag,undefined,'an ordinary content click cannot start a scrollbar gesture');
 events.pointerdown(down);
 content.scrollTop=140;ctx.gridSendPosition(140);ctx.gridPaintScrollbar();
 const first=messages.at(-1).drag;
 offset('translateY(24px)');
 reply({revision:3,drag:first,top:136});
 offset('translateY(4px)');
 events.pointerup({pointerId:5});
 offset('translateY(4px)');
 events.pointercancel({pointerId:1});
 offset('');
 assert.deepEqual(messages.at(-1),{revision:3,scrollTop:140,settled:true});
 events.pointerdown(down);
 content.scrollTop=50;ctx.gridSendPosition(50);ctx.gridPaintScrollbar();
 const second=messages.at(-1).drag;
 assert.notEqual(first,second);
 offset('translateY(-24px)');
 reply({revision:3,drag:first,top:55});
 reply({revision:2,drag:second,top:55});
 offset('translateY(-24px)');
 timer();
 offset('');
 reply({revision:3,drag:second,top:10});
 offset('');
 content.scrollTop=60;ctx.gridSendPosition(60);ctx.gridPaintScrollbar();
 offset('translateY(10px)');
 events.blur({});
 offset('');
 assert.deepEqual(messages.at(-1),{revision:3,scrollTop:60,settled:true});
});
test('different points, directions, layouts and expired receipts keep their deltas',()=>{
 const receipt=rendererWheel();
 assert.equal(receipt('native',1,50,120,100,0),100);
 assert.equal(receipt('dom',1,60,120,100,4),100);
 assert.equal(receipt('dom',1,50,120,-100,5),-100);
 assert.equal(receipt('dom',2,50,120,100,6),100);
 assert.equal(receipt('native',2,50,120,100,200),100);
 assert.equal(receipt('native',2,50,120,100,202),100);
});

const page={x:10,y:80,width:240,height:160,live:true};
const grid={viewport:{x:200,y:100,width:540,height:400},coordinates:'content',
 revision:7,scrollHeight:900,tiles:new Map([['left',page],['right',{...page,x:270}]])};
const at=(x,y,options={})=>gridWheelAt({...grid,...options},{x,y},0,-120,0);

test('grid chrome forwards a signed wheel notch and keeps fractional input',()=>{
 assert.deepEqual(at(215,120),{revision:7,x:215,y:120,deltaY:100});
 assert.equal(gridWheelAt(grid,{x:460,y:190},0,30,0).deltaY,-25);
 assert.equal(at(450,180).deltaY,100);
 assert.equal(at(469,339).deltaY,100);
});
test('live page edges and an in-flight translated canvas belong to their pages',()=>{
 for(const p of [[210,180],[449,339],[470,180],[709,339]])assert.equal(at(...p),null);
 assert.equal(gridWheelAt({...grid,scrollTop:150},{x:220,y:110},-75,-120,0),null);
 assert.equal(gridWheelAt(grid,{x:220,y:120},-240,-120,0).deltaY,100);
 assert.equal(at(240,190,{tiles:new Map([['preview',{...page,live:false}]])}).deltaY,100);
});
test('outside, hidden, zoomed and non-scrolling grids do not intercept input',()=>{
 for(const p of [[199,100],[200,99],[740,150],[300,500]])assert.equal(at(...p),null);
 for(const config of [{viewport:null},{coordinates:'window'},{overlay:true},{zoomOverlay:{}},
   {tiles:new Map([['zoom',{...page,zoom:true}]])},{scrollHeight:400}])assert.equal(at(260,110,config),null);
 for(const keys of [4,8,12])assert.equal(gridWheelAt(grid,{x:260,y:110},0,-120,keys),null);
 assert.equal(gridWheelAt(grid,{x:260,y:110},0,0,0),null);
});
test('outer chrome can receive native wheel fallback only inside the app client area',()=>{
 const bounds={width:960,height:700};
 const wheel=(x,y,overrides={})=>gridWheelAt({...grid,...overrides},{x,y},0,-120,0,bounds);
 for(const [x,y] of [[0,0],[959,699],[40,220],[480,50],[300,612]]){
  assert.deepEqual(wheel(x,y),{revision:7,x,y,deltaY:100});
 }
 for(const [x,y] of [[-1,0],[0,-1],[960,50],[40,700],[230,220]])assert.equal(wheel(x,y),null);
 assert.equal(wheel(40,220,{overlay:true}),null);
 assert.equal(wheel(480,50,{tiles:new Map([['zoom',{...page,zoom:true}]])}),null);
});
test('wheel hit testing synchronizes a moving page column once and skips the chrome and gaps',()=>{
 let reads=0;
 const hit=(x,y,offset,keys=0)=>gridWheelAt(grid,{x,y},0,-120,keys,{width:1000,height:700},()=>{reads++;return offset;});
 assert.equal(hit(40,120,-100).deltaY,100);
 assert.equal(hit(455,190,-100).deltaY,100);
 assert.equal(hit(230,120,-100,8),null);
 assert.equal(reads,0);
 assert.equal(hit(230,120,-100),null,'moving from a header onto a page');
 assert.equal(reads,1);
 assert.equal(hit(230,190,-200).deltaY,100,'moving off the page');
 assert.equal(reads,2);
});
test('the column index observes focus changes and gets replaced with the layout',()=>{
 const tile={...page,live:false},tiles=new Map([['page',tile]]);
 const hit=()=>at(235,200,{tiles});
 assert.equal(hit().deltaY,100);
 tile.live=true;
 assert.equal(hit(),null);
 assert.equal(at(235,200,{tiles:new Map([['page',{...tile,x:70}]])}).deltaY,100);
});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('first notch is immediate, burst retains its full distance and reversals stay ordered',async()=>{
 const sent=[],batch=wheelBatch(w=>sent.push(w.deltaY));
 const wheel=at(250,120);
 batch.push(wheel);
 assert.deepEqual(sent,[100]);
 for(let i=1;i<12;i++)batch.push(wheel);
 batch.push({...wheel,deltaY:-50});
 batch.push({...wheel,deltaY:-25});
 await tick();
 assert.deepEqual(sent,[100,1100,-50,-25]);
 batch.push(wheel);
 assert.equal(sent.at(-1),100);
 batch.cancel();
});
test('boundaries flush, teardown discards and a fresh layout is never combined with old input',async()=>{
 const sent=[],batch=wheelBatch(w=>sent.push([w.revision,w.x,w.deltaY]));
 const wheel=at(250,120);
 for(let i=0;i<3;i++)batch.push(wheel);
 batch.push({...wheel,x:260});
 batch.push(null);
 batch.push({...wheel,x:260});
 batch.push({...wheel,x:260,revision:8});
 batch.push({...wheel,x:260,revision:8});
 batch.cancel();
 await tick();
 assert.deepEqual(sent,[[7,250,100],[7,250,200],[7,260,100],[7,260,100],[8,260,100]]);
});
