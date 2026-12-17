'use strict';
const assert=require('node:assert/strict');
const {app,webContents}=require('electron');
const os=require('node:os');
const delayProbe=require('./grid-loop-delay.cjs');

function cpu(){
 let idle=0,total=0;
 for(const core of os.cpus()){
  idle+=core.times.idle;
  for(const ms of Object.values(core.times))total+=ms;
 }
 return {idle,total};
}

// Fresh persisted tabs, loaded by the real startup route. No test-only
// throttling switches, focus changes or timer patches in the measured pages.
module.exports=async function checkTabRates({win,c,ui,ids,base,tabCounts,measurements,wait,sleep,ok}){
 const switchId=ids[tabCounts.findIndex(n=>n>1)];
 const pages=ids.flatMap((id,i)=>{
  const r=c.runtimes.get(id);
  assert.equal(r.tabs.size,tabCounts[i]);
  return Array.from({length:tabCounts[i]},(_,j)=>{
   const tab=r.tabs.get(j?'background'+j:'active');
   assert(tab?.view,'startup must load every saved tab');
   return {r,tab,contents:tab.view.webContents,url:base+(j*ids.length+i+1)};
  });
 });
 await wait(()=>pages.every(({contents,url})=>!contents.isLoading()&&contents.getURL()===url),'every saved tab loaded');
 const firstViewports=await Promise.all(pages.map(({contents})=>contents.executeJavaScript('window.firstViewport')));
 assert(firstViewports.every(([w,h])=>w>=320&&h>=240),'the temporary seed surface must never become the real document viewport');
 let delivered=0;
 for(const {contents} of pages)contents.debugger.on('message',(_event,method)=>{
  if(method==='Page.screencastFrame')delivered++;
 });
 const sample=(reset=false)=>Promise.all(pages.map(async({r,tab,contents,url})=>{
  assert.equal(tab.view.webContents,contents);
  assert.equal(contents.getURL(),url);
  assert.equal(contents.getBackgroundThrottling(),false);
  const state=await contents.executeJavaScript((reset?'window.lastFrame=performance.now();window.maxGap=0;':'')+'({at:performance.now(),origin:performance.timeOrigin,frames:window.ticks,timers:window.timerCount,w:innerWidth,h:innerHeight,hidden:document.hidden,resizes:window.resizes,gap:Math.round(Math.max(window.maxGap,performance.now()-window.lastFrame))})');
  return {...state,selected:r.view===tab.view,priority:os.getPriority(contents.getOSProcessId())};
 }));
 await Promise.all(pages.map(({contents})=>contents.executeJavaScript(`(()=>{
  window.timerCount=0;setInterval(()=>window.timerCount++,20);
  window.lastFrame=performance.now();window.maxGap=0;
  function track(){
   const now=performance.now();
   window.maxGap=Math.max(window.maxGap,now-window.lastFrame);window.lastFrame=now;
   requestAnimationFrame(track);
  }
  track();
 })()`)));
 const initial=await sample();
 const empty=initial.flatMap((v,i)=>{
  if(v.w>0&&v.h>0)return [];
  const {tab}=pages[i],b=tab.view.getBounds();
  return [{index:i,selected:v.selected,viewport:[v.w,v.h],view:[b.width,b.height],hidden:v.hidden,frames:v.frames}];
 });
 console.log('TAB_RATES initial',JSON.stringify({count:initial.length,empty,firstViewports:[...new Set(firstViewports.map(v=>v.join('x')))]}));
 assert.equal(empty.length,0,'every restored tab must start with a nonempty viewport');
 const {appMetrics}=require('../../src/main/app-metrics.cjs');
 const contentsList=webContents.getAllWebContents;
 let enumerations=0;
 webContents.getAllWebContents=function(){
  enumerations++;
  return contentsList.call(this);
 };
 // Count only the synchronous snapshot. A regular UI poll can run during
 // the asynchronous Windows sample and must not be counted a second time.
 let readingPromise;
 try{readingPromise=appMetrics(c);}finally{webContents.getAllWebContents=contentsList;}
 const reading=await readingPromise;
 console.log('TAB_RATES resource-scan',JSON.stringify({instances:ids.length,enumerations}));
 assert.equal(enumerations,1,'one WebContents enumeration per resource sample');
 for(const id of ids){
  const own=new Set([...c.runtimes.get(id).tabs.values()].map(t=>t.view.webContents.getOSProcessId()));
  assert(reading.instances[id].processes>=own.size,'includes unselected pages');
 }
 const quantiles=values=>{
  const sorted=values.toSorted((a,b)=>a-b);
  return [sorted[0],sorted[Math.floor(sorted.length/2)],sorted.at(-1)];
 };
 const rows=measurements.allTabRates=[];
 async function measure(phase,moving=false,ms=2500){
  await sleep(500);
  const from=await sample(true),finish=delayProbe(),load=cpu();
  app.getAppMetrics();
  if(moving){
   await ui(`(async()=>{
    const e=document.getElementById('content'),max=e.scrollHeight-e.clientHeight;
    if(max<1)throw Error('grid is not scrollable');
    const start=performance.now();
    while(performance.now()-start<${ms}){
     await new Promise(requestAnimationFrame);
     const t=(performance.now()-start)%1250;
     e.scrollTop=max*(1-Math.abs(t/625-1));
    }
    e.scrollTop=0;
   })()`);
  }else await sleep(ms);
  const delay=finish(),end=cpu(),to=await sample();
  const cpuPct=Math.round(100*(1-(end.idle-load.idle)/(end.total-load.total)));
  const fixtureCpu=Math.round(app.getAppMetrics().reduce((sum,p)=>sum+p.cpu.percentCPUUsage,0));
  const rates=to.map((v,i)=>{
   assert.equal(v.origin,initial[i].origin,'no reload on layout, selection or minimize');
   assert.equal(v.selected,from[i].selected);
   if(moving){
    assert.equal(v.resizes,from[i].resizes,'drag changed a tab viewport');
    assert.equal(v.w,from[i].w);
    assert.equal(v.h,from[i].h);
   }
   const seconds=(v.at-from[i].at)/1000;
   return {selected:v.selected,fps:Math.round((v.frames-from[i].frames)/seconds),hz:Math.round((v.timers-from[i].timers)/seconds),maxGap:v.gap};
  });
  const summary=selected=>{
   const list=rates.filter(p=>p.selected===selected);
   assert.equal(list.length,selected?ids.length:pages.length-ids.length);
   return {fps:quantiles(list.map(p=>p.fps)),timerHz:quantiles(list.map(p=>p.hz)),worstGapMs:Math.max(...list.map(p=>p.maxGap))};
  };
  const priorities=[...new Set(to.map(p=>p.priority))];
  const row={phase,cpuPct,fixtureCpu,priorities,active:summary(true),inactive:summary(false),hidden:to.filter(p=>p.hidden).length,delay};
  console.log('TAB_RATES',JSON.stringify(row));
  rows.push({...row,rates});
  assert(to.every(v=>v.w>0&&v.h>0),phase+' must retain nonempty viewports');
  assert(rates.every(p=>p.fps>5&&p.hz>5),phase+' stopped or throttled a tab');
  if(moving)await wait(()=>c.grid.scrollTop===0&&c.gridCanvas.getBounds().y===0,'end of tab workload');
 }
 await measure('live');
 await measure('scroll',true);
 await measure('live-after-scroll');
 if(process.env.FACET_GRID_COMPARE_PAINT==='1'){
  // The same pages and animation callbacks run throughout. Only the fixture's
  // text painting changes; no throttling or visibility settings are toggled.
  for(const countOnly of [true,false,false,true]){
   await Promise.all(pages.map(({contents})=>contents.executeJavaScript('window.countOnly='+countOnly)));
   const phase=countOnly?'counter':'paint';
   await measure(phase+'-still');
   await measure(phase+'-moving',true);
  }
  await Promise.all(pages.map(({contents})=>contents.executeJavaScript('window.countOnly=false')));
 }
 win.minimize();await wait(()=>win.isMinimized(),'minimized');
 await measure('minimized-grid');
 win.restore();await wait(()=>!win.isMinimized(),'restored');
 await ui('route("browser",'+JSON.stringify(switchId)+')');
 await wait(()=>!c.grid&&c.runtimes.get(switchId).view.getVisible(),'browser');
 await measure('browser');
 await c.activateTab(switchId,'background1');
 await wait(()=>c.runtimes.get(switchId).activeTabId==='background1','tab change');
 await measure('tab-switched');
 win.minimize();await wait(()=>win.isMinimized(),'minimized browser');
 await measure('minimized-browser');
 win.restore();await wait(()=>!win.isMinimized(),'restored browser');
 await ui('gridPrefs.mode="saver";route("grid")');
 await wait(()=>c.grid?.mode==='saver'&&c.gridCanvas,'saver');
 await measure('saver');
 await ui('document.querySelector("[data-grid-mode=live]").click()');
 await wait(()=>c.grid?.mode==='live'&&ids.every(id=>c.runtimes.get(id).gridApplied?.visible),'all live again');
 await measure('live-restored');
 if(process.env.FACET_GRID_TAB_SOAK==='1'){
  await ui('route("browser",'+JSON.stringify(ids[0])+')');
  await wait(()=>!c.grid&&c.runtimes.get(ids[0]).view.getVisible(),'browser soak');
  for(const minimized of [false,true,true,false,true,false]){
   if(minimized!==win.isMinimized()){
    if(minimized)win.minimize();else win.restore();
    await wait(()=>win.isMinimized()===minimized,'window state');
   }
   await measure(minimized?'background-soak':'foreground-soak',false,8000);
   assert.equal(win.isMinimized(),minimized);
  }
 }
 assert.equal(delivered,0,'background drawing must not deliver image frames to the main process');
 ok(pages.length+' restored tabs stay loaded, animate and run timers through grid, scrolling, tab switches and minimization');
};
