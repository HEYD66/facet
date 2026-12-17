'use strict';
const assert=require('node:assert/strict');
module.exports=async function checkPreviewCost({c,ui,ids,measurements,wait,sleep,ok}){
 const originals=new Map(),calls=[];
 const inspect=()=>Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript(
  '({frames:ticks,origin:performance.timeOrigin,w:innerWidth,h:innerHeight})')));
 const visible=()=>new Set([...c.grid.tiles].filter(([,t])=>t.y<c.grid.scrollTop+c.grid.viewport.height&&t.y+t.height>c.grid.scrollTop).map(([id])=>id));
 const rows=measurements.previews=[];
 const capture=async label=>{
  const seen=visible();
  calls.length=0;
  const start=performance.now();
  const result=await c.gridThumbs();
  const elapsed=Math.round(performance.now()-start);
  const metrics={label,tiles:ids.length,visible:seen.size,captured:new Set(calls).size,offscreen:new Set(calls.filter(id=>!seen.has(id))).size,images:Object.keys(result).length,elapsed};
  rows.push(metrics);
  console.log('PREVIEW',JSON.stringify(metrics));
  assert(seen.size>0&&seen.size<ids.length);
  for(const id of seen)if(!c.grid.tiles.get(id).live)assert(result[id]?.startsWith('data:image/jpeg;base64,'),'a visible preview must get a frame');
 };
 for(const id of ids){
  const wc=c.runtimes.get(id).view.webContents;
  originals.set(wc,wc.capturePage);
  wc.capturePage=function(...args){calls.push(id);return originals.get(wc).apply(this,args);};
 }
 try{
  const before=await inspect();
  await ui('document.querySelector("[data-grid-mode=saver]").click()');
  await wait(()=>c.grid?.mode==='saver'&&c.grid.saverFocus,'saver focus');
  await ui('gridStopTimer()');
  await wait(()=>!c.gridThumbWork,'finish initial poll');
  const firstVisible=visible();
  await capture('top');
  await ui('gridPollThumbs()');
  await wait(()=>!c.gridThumbWork,'initial visible images');
  const start=performance.now();
  await ui('document.querySelector("#content").scrollTop=100000');
  await wait(()=>c.grid.scrollTop>=c.grid.scrollHeight-c.grid.viewport.height-1,'reach bottom');
  const newlyVisible=[...visible()].filter(id=>!firstVisible.has(id));
  assert(newlyVisible.length>0);
  await wait(async()=>await ui(`!gridScrollTimer&&!gridThumbBusy&&${JSON.stringify(newlyVisible)}.every(id=>gridThumbCache.has(id))`),'newly exposed images without waiting for the interval',100);
  console.log('PREVIEW refreshed',JSON.stringify({count:newlyVisible.length,elapsed:Math.round(performance.now()-start)}));
  await sleep(180);
  await capture('bottom');
  // Main may still be handling a native layout when the renderer's 180 ms
  // idle timer expires. Reproduce it with the regular interval disabled.
  const bottom=visible();
  const returning=[...firstVisible].filter(id=>!bottom.has(id)&&id!==c.grid.saverFocus);
  assert(returning.length>0);
  const scroll=c.scrollGrid;
  let blocked=0;
  c.scrollGrid=function(message,...args){
   if(!blocked&&message.scrollTop===0){
    const start=performance.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,230);
    blocked=Math.round(performance.now()-start);
   }
   return scroll.call(this,message,...args);
  };
  const delayed=performance.now();
  try{
   await ui(`(()=>{
    gridStopTimer();
    for(const id of ${JSON.stringify(returning)})gridThumbCache.delete(id);
    document.querySelector('#content').scrollTop=0;
   })()`);
   await wait(()=>blocked&&c.grid.scrollTop===0,'delayed position');
   await wait(()=>ui(`!gridScrollTimer&&!gridThumbBusy&&${JSON.stringify(returning)}.every(id=>gridThumbCache.has(id))`),'refresh after a late position without a periodic poll',70);
   console.log('PREVIEW busy',JSON.stringify({blocked,refreshed:returning.length,elapsed:Math.round(performance.now()-delayed)}));
  }finally{c.scrollGrid=scroll;}
  const after=await inspect();
  assert(after.every((v,i)=>v.frames>before[i].frames&&v.origin===before[i].origin&&v.w>0&&v.h>0));
  assert(ids.every(id=>!c.runtimes.get(id).view.webContents.getBackgroundThrottling()));
  assert(rows.every(row=>row.offscreen===0),'offscreen pages must continue running without periodic preview captures');
  ok('Visible previews update on scroll while all offscreen pages animate without extra captures');
 }finally{
  for(const [wc,fn] of originals)if(!wc.isDestroyed())wc.capturePage=fn;
 }
};
