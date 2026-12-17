'use strict';
const {app,BrowserWindow,desktopCapturer,View}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arena-grid-live-stress-'));
if(process.argv.includes('--test-grid-wheel')){
 process.env.FACET_GRID_MOUSE=process.platform==='win32'?'message':'host';
 process.env.FACET_GRID_COUNT='12';
}
const actionTest=process.argv.includes('--test-instance-actions');
const titleTest=process.argv.includes('--test-grid-titles');
const allTabsTest=actionTest||titleTest||process.argv.includes('--test-grid-tabs');
const showInactive=process.env.FACET_GRID_INACTIVE==='1';
const desktopSettings=process.platform==='win32'&&process.env.FACET_GRID_DESKTOP==='1';
const tabCounts=allTabsTest?(process.env.FACET_GRID_TAB_COUNTS?.split(',').map(Number)??Array(9).fill(2)):null;
if(allTabsTest)assert(tabCounts.every(n=>Number.isInteger(n)&&n>=1&&n<=20)&&tabCounts.some(n=>n>1),'tab counts must include an instance with multiple tabs');
const count=tabCounts?.length??Number(process.env.FACET_GRID_COUNT||15);
assert(Number.isInteger(count)&&count>=9&&count<=50,'test count: 9..50');
const expectedScale=Number(process.env.FACET_GRID_SCALE||0);
if(expectedScale){
 assert([1,1.25,1.5,2].includes(expectedScale),'test scale');
 app.commandLine.appendSwitch('force-device-scale-factor',String(expectedScale));
}
app.setPath('userData',root);
if(!allTabsTest&&!desktopSettings)app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs'),{Store}=require('../src/main/store.cjs');
let win,c,server;
const cleanup=[],results=[],errors=[],measurements={count};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn,label,n=400){for(let i=0;i<n;i++){if(await fn())return;await sleep(25);}throw Error('Timeout '+label);}
const ok=name=>{results.push(name);console.log('PASS '+name);};
setTimeout(()=>app.exit(2),allTabsTest?420000:180000).unref();
const page=n=>`<!doctype html><title>Live ${n}</title>
 <style>html,body{margin:0;height:100%;background:rgb(220,40,80)}#ticker{position:fixed;right:16px;bottom:16px;background:#fff;color:#111;padding:8px;font:14px system-ui}</style>
 <div id="ticker">0</div><script>
 window.firstViewport=[innerWidth,innerHeight];window.ticks=0;window.resizes=0;window.visibilityChanges=0;
 addEventListener("visibilitychange",()=>window.visibilityChanges++);
 addEventListener("resize",()=>window.resizes++);
 function frame(){
  window.ticks++;
  if(!window.countOnly)document.querySelector("#ticker").textContent="${n}: "+window.ticks;
  requestAnimationFrame(frame);
 }
 frame();
 </script>`;
async function fixtureSource(win,thumbnailSize){
 // Desktop capture can enumerate a newly restored test window one tick late.
 // Never fall back to a different window or to the desktop.
 for(let i=0;i<5;i++){
  const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize});
  const source=sources.find(s=>s.id===win.getMediaSourceId());
  if(source&&(!thumbnailSize.width||!source.thumbnail.isEmpty()))return source;
  await sleep(180);
 }
 throw Error('Test window unavailable for capture (visible='+win.isVisible()+', minimized='+win.isMinimized()+')');
}
async function checkScrollbar(win,c,ui,max,reverse=false){
 const bar=await ui('(()=>{const e=document.querySelector("#content"),r=e.getBoundingClientRect();return {x:Math.floor(r.right-4),y:Math.round(r.top+32),distance:Math.round(e.clientHeight*(1-e.clientHeight/e.scrollHeight)*.8)}})()');
 const mouse=(type,y)=>win.webContents.sendInputEvent({type,x:bar.x,y,button:'left',clickCount:1,modifiers:type==='mouseMove'?['leftButtonDown']:[]});
 if(!showInactive)win.focus();
 await sleep(100);
 const ipcMain=require('electron').ipcMain;
 const received=[];
 const positions=[],send=win.webContents.send;
 win.webContents.send=function(channel,...payload){
  if(channel==='core:grid-position')positions.push(payload[0]);
  return send.call(this,channel,...payload);
 };
 const receive=(event,message)=>{if(event.sender===win.webContents)received.push(message);};
 ipcMain.prependListener('core:grid-scroll',receive);
 let target;
 try{
  mouse('mouseDown',bar.y);
  for(let i=1;i<=36;i++){mouse('mouseMove',bar.y+Math.round(bar.distance*i/36));await sleep(12);}
  if(reverse){
   await wait(()=>c.grid.scrollTop>max*.5,'drag passed midpoint');
   if(process.platform==='win32'){
    await wait(()=>ui(`!!gridScrollbar&&!gridPositionEnd&&!document.querySelector(".grid-board").style.transform`),'title follows a paused drag before release');
    await wait(()=>!c.gridMotion?.active&&-c.gridCanvas.getBounds().y===c.grid.scrollTop,'native canvas caught up during pause');
   }
   for(let i=35;i>=8;i--){mouse('mouseMove',bar.y+Math.round(bar.distance*i/36));await sleep(8);}
   mouse('mouseUp',bar.y+Math.round(bar.distance*8/36));
   await wait(()=>c.grid.scrollTop<max*.4&&c.grid.scrollTop>0,'reverse drag');
  }else{
   mouse('mouseUp',bar.y+bar.distance);
   await wait(()=>c.grid.scrollTop>max*.5,'drag scrollbar');
  }
  await sleep(150);
  target=await ui('Math.round(document.querySelector("#content").scrollTop)');
 }finally{ipcMain.removeListener('core:grid-scroll',receive);win.webContents.send=send;}
 const moves=received.filter(m=>m.drag);
 measurements.drag={reverse,target,received:received.at(-1)?.scrollTop,settled:received.at(-1)?.settled===true,applied:c.grid.scrollTop,actual:-c.gridCanvas.getBounds().y,moves:moves.length,positions:positions.length};
 console.log('DRAG',JSON.stringify(measurements.drag));
 assert.equal(c.grid.scrollTop,target);
 assert.equal(c.gridCanvas.getBounds().y,-target);
 assert(!c.gridMotion?.active,'the input layer must detach after releasing the scrollbar');
 if(process.platform==='win32'){
  assert(moves.length&&positions.length,'drag must receive native position updates');
  assert(positions.every(p=>p.drag===moves[0].drag&&p.revision===moves[0].revision),'no stale drag positions');
  const state=await ui(`(()=>{
   const e=document.getElementById('content');
   return {dragging:!!gridScrollbar,offset:e.querySelector('.grid-board').style.transform,max:e.scrollHeight-e.clientHeight};
  })()`);
  assert.deepEqual(state,{dragging:false,offset:'',max});
 }
 ok('Mouse drag aligned the native canvas at '+target+' of '+max);
}
async function checkMotion(win,c,ui,drag=false){
 try{
  const viewport=c.grid.viewport;
  const gap=await ui(`(()=>{
   const rows=[...document.querySelectorAll('.grid-body')].map(x=>x.getBoundingClientRect());
   // Mark the lower edge of each title in the left gutter. The gutter stays
   // outside the native pages, so even an overlapping page cannot hide it.
   const board=document.querySelector('.grid-board');
   board.style.position='relative';
   const br=board.getBoundingClientRect();
   for(const row of rows.filter(r=>r.left===rows[0].left)){
    const marker=document.createElement('div');
    marker.style.cssText='pointer-events:none;position:absolute;background:rgb(25,40,225);left:-9px;width:7px;height:9px;top:'+(row.top-br.top-9)+'px';
    marker.className='sample-edge';
    board.append(marker);
   }
   return [rows[0].y,rows[0].height,rows.find(row=>row.y>rows[0].y).y-rows[0].y,br.x-6];
  })()`);
  const source=await fixtureSource(win,{width:0,height:0});
  win.webContents.session.setDisplayMediaRequestHandler((request,callback)=>callback({video:source}));
  const content=win.getContentBounds();
  const data=await ui(`(async()=>{
   const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
   const video=document.createElement('video');video.srcObject=stream;await video.play();
   const canvas=document.createElement('canvas');canvas.width=2;canvas.height=${viewport.height};const ctx=canvas.getContext('2d',{willReadFrequently:true});
   const gap=${JSON.stringify(gap)},scale=video.videoWidth/${content.width},top=video.videoHeight-${content.height}*scale;
   const framesSeen=[];
   const e=document.querySelector('#content');
   let done=false;function measure(){if(done)return;
    ctx.drawImage(video,${viewport.x+75}*scale,top+${viewport.y}*scale,2,canvas.height*scale,0,0,1,canvas.height);
    ctx.drawImage(video,gap[3]*scale,top+${viewport.y}*scale,2,canvas.height*scale,1,0,1,canvas.height);
    const bitmap=ctx.getImageData(0,0,2,canvas.height).data;
    const red=y=>bitmap[y*8]>170&&bitmap[y*8+1]<100&&bitmap[y*8+2]<130;
    const blue=y=>bitmap[y*8+4]<95&&bitmap[y*8+5]<110&&bitmap[y*8+6]>155;
    const headers=[];
    for(let y=4;y<canvas.height-1;y++)if(!blue(y)&&blue(y-1)&&blue(y-4))headers.push(y);
    for(let y=3;y<canvas.height-5;y++)if(red(y)&&!red(y-1)&&red(y+4)){
     const raw=gap[0]-y-${viewport.y},actual=raw+Math.round((e.scrollTop-raw)/gap[2])*gap[2];
     if(y<gap[2]*.5&&y+gap[2]+4<canvas.height)continue;
     const sameFrame=headers.length?Math.min(...headers.map(p=>Math.abs(p-y))):null;
     framesSeen.push([Math.round(e.scrollTop),Math.round(actual),sameFrame]);break;
    }
    video.requestVideoFrameCallback(measure);
   }
   video.requestVideoFrameCallback(measure);
   const drag=${drag};
   const gesture={button:0,pointerId:12,target:e,clientX:e.getBoundingClientRect().right-3};
   if(drag){
    gridBeginScrollbar(gesture);
    if(!gridScrollbar)throw Error('native scrollbar gesture unavailable');
   }
   try{
    const range=Math.min(e.scrollHeight-e.clientHeight,500);
    for(let i=0;i<=300;i++){
     await new Promise(requestAnimationFrame);
     e.scrollTop=drag?Math.round(range*(1-Math.abs(1-i/150))):i;
    }
    return framesSeen;
   }finally{done=true;stream.getTracks().forEach(t=>t.stop());e.scrollTop=0;
    if(drag)gridEndScrollbar(gesture);
    e.querySelectorAll('.sample-edge').forEach(marker=>marker.remove());
    e.querySelector('.grid-board').style.removeProperty('position');
   }
  })()`);
  const offsets=data.map(([dom,native])=>Math.abs(dom-native)).sort((a,b)=>a-b);
  const positions=new Set(data.map(row=>row[1])).size;
  const alignment=data.map(row=>row[2]).filter(Number.isFinite).sort((a,b)=>a-b);
  measurements.motion={positions,frames:data.length,offsetP90:offsets[Math.floor(offsets.length*.9)],
   matched:alignment.length,edgeP50:alignment[Math.floor(alignment.length*.5)],edgeP90:alignment[Math.floor(alignment.length*.9)],edgeMax:alignment.at(-1)};
  console.log('MOTION',JSON.stringify(measurements.motion));
  assert(positions>10,'native pages must move during continuous input');
  assert(alignment.length>data.length*.8,'the title and the native edge must both be measurable in the same frame');
  assert(measurements.motion.offsetP90<120,'native page edges must track the grid during drag');
  ok('Composited live pages move throughout the drag');
 }finally{win.webContents.session.setDisplayMediaRequestHandler(null);}
}
app.whenReady().then(async()=>{
 try{
  measurements.legacyWindowDisabled=app.commandLine.hasSwitch('disable-legacy-window');
  server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(page(Number(req.url.slice(1))||0));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port+'/';
  const mouseTest=['1','host','message'].includes(process.env.FACET_GRID_MOUSE);
  const customFrame=mouseTest||desktopSettings;
  win=new BrowserWindow({width:desktopSettings?1440:1400,height:desktopSettings?960:900,show:!showInactive,autoHideMenuBar:true,...(customFrame?{titleBarStyle:'hidden',titleBarOverlay:{height:32}}:{}),webPreferences:{preload:path.join(__dirname,'../src/main/preload.cjs'),sandbox:true,contextIsolation:true,backgroundThrottling:false}});
  if(showInactive)win.showInactive();
  else if(mouseTest&&process.env.FACET_GRID_WINDOWED!=='1')win.maximize();
  c=new Controller(win,root,path.join(__dirname,'../resources/mihomo',process.platform==='win32'?'mihomo.exe':'mihomo'));installIPC(win,c);
  const ids=[];
  for(let i=0;i<count;i++){
   // Exercise the production creation path at every count, without seeded fixtures.
   const x=i===0?c.store.list()[0]:c.store.create('Live '+(i+1));
   c.store.update(x.id,{name:'Live '+(i+1),url:base+(i+1)});ids.push(x.id);
   if(allTabsTest){
    const items=Array.from({length:tabCounts[i]},(_,j)=>({id:j?'background'+j:'active',url:base+(j*count+i+1)}));
    c.store.update(x.id,{browserTabs:{activeId:'active',items}});
   }
  }
  assert.equal(new Store(root).list().length,count);
  await win.loadFile(path.join(__dirname,'../src/renderer/index.html'),customFrame?{query:{frame:'custom'}}:undefined);const ui=code=>win.webContents.executeJavaScript(code);
  await wait(()=>ui('typeof current==="function"&&!!current()'),'renderer');
  measurements.scale=await ui('devicePixelRatio');
  console.log('SCALE',measurements.scale);
  if(expectedScale)assert.equal(measurements.scale,expectedScale,'actual test device scale');
  const begin=performance.now();
  await Promise.all(ids.map((id,i)=>c.start(id).then(()=>{
   if(allTabsTest&&(i+1===ids.length||i%5===4))
    console.log('TAB_RATES startup',JSON.stringify({instances:i+1,pages:tabCounts.slice(0,i+1).reduce((a,b)=>a+b),seconds:Math.round((performance.now()-begin)/100)/10}));
  })));
  await wait(()=>ids.every((id,i)=>c.runtimes.get(id)?.view?.webContents.getURL()===base+(i+1)&&!c.runtimes.get(id).view.webContents.isLoading()),'all pages loaded',1600);
  await ui("gridPrefs.mode='live';gridPrefs.cols=" + (count===9?2:3) + ";route('grid')");
  await wait(()=>c.gridCanvas&&ids.every(id=>c.runtimes.get(id)?.gridApplied?.visible),'native live views');
  await sleep(400);
  assert.equal(await ui('document.querySelectorAll(".grid-tile").length'),count);
  assert.equal(await ui('document.querySelectorAll(".grid-thumb").length'),0);assert.equal(await ui('gridTimer'),null);
  assert(ids.every(id=>c.runtimes.get(id).view.webContents.getOSProcessId()>0));
  ok(count+' real pages loaded from HTTP and persisted configurations; no thumbnails or polling');
  if(process.argv.includes('--test-grid-reveal')){
   await require('./fixtures/grid-reveal-cost.cjs')({win,c,ui,ids,measurements,wait,sleep,ok,fixtureSource});
   return;
  }
  if(process.argv.includes('--test-grid-metrics')){
   await require('./fixtures/grid-metrics-cost.cjs')({c,ui,ids,measurements,wait,sleep,ok});
   return;
  }
  if(process.argv.includes('--test-grid-previews')){
   await require('./fixtures/grid-preview-cost.cjs')({c,ui,ids,measurements,wait,sleep,ok});
   return;
  }
  if(process.argv.includes('--test-grid-drag')){
   const max=await ui('document.getElementById("content").scrollHeight-document.getElementById("content").clientHeight');
   measurements.drags=[];
   for(let i=0;i<4;i++){
    await checkScrollbar(win,c,ui,max,i===3);
    measurements.drags.push(measurements.drag);
    await ui('document.getElementById("content").scrollTop=0');
    await wait(()=>c.grid.scrollTop===0&&c.gridCanvas.getBounds().y===0,'scrollbar reset');
   }
   const previous=c.grid.revision;
   await ui('gridSendLayout(true)');
   await wait(()=>c.grid.revision!==previous&&c.grid.scrollTop===0,'replacement layout');
   await ui(`(()=>{
    const content=document.getElementById('content');
    content.scrollTop=75;
    gridOnScroll(content);
    bridge.scrollGrid({revision:${previous},scrollTop:5,settled:true});
   })()`);
   await wait(()=>c.grid.scrollTop===75&&c.gridCanvas.getBounds().y===-75,'old final position cannot replace a pending new one');
   await sleep(150);
   assert.equal(c.gridCanvas.getBounds().y,-75);
   ok('A stale end-of-scroll message cannot replace the latest position of a new layout');
   await ui(`(()=>{
    clearTimeout(gridPositionEnd);
    bridge.scrollGrid({revision:gridRevision,scrollTop:90});
    bridge.scrollGrid({revision:${previous},scrollTop:10});
   })()`);
   await sleep(450);
   assert.equal(c.grid.scrollTop,90,'a stale move cannot displace a valid queued position');
   assert.equal(c.gridCanvas.getBounds().y,-90);
   ok('A delayed move from a previous layout leaves the current queue intact');
   if(process.platform==='win32'){
    const canvas=c.gridCanvas,set=canvas.setBounds.bind(canvas);
    let writes=0;
    canvas.setBounds=(...args)=>{writes++;return set(...args);};
    try{
     await ui(`(async()=>{
      const e=document.getElementById('content');
      e.scrollTop=120;
      gridOnScroll(e);
      bridge.scrollGrid({revision:gridRevision,scrollTop:120,settled:true});
      await bridge.request('snapshot',{});
     })()`);
     assert.equal(c.grid.scrollTop,120);
     assert.equal(canvas.getBounds().y,-120);
     assert.equal(c.gridSettleTimer,null);
     const atPress=writes;
     assert(atPress>0);
     await ui(`(async()=>{
      bridge.scrollGrid({revision:gridRevision,scrollTop:120,settled:true});
      await bridge.request('snapshot',{});
     })()`);
     await sleep(120);
     assert.equal(writes,atPress,'an already committed position must not lay out native children twice');
     ok('A delayed duplicate end marker does not repeat a committed native layout');
    }finally{canvas.setBounds=set;}
    const motion=c.gridMotion;
    assert(motion&&!motion.active);
    const assertSettled=()=>{
     assert(!motion.active,'no temporary layer after a context change');
     assert.equal(motion.layer.children.length,0);
     assert.equal(c.gridClip.children.length,1);
     assert.equal(c.gridClip.children[0],canvas);
     assert.equal(canvas.getBounds().y,-c.grid.scrollTop);
     assert.equal(c.gridSettleTimer,null);
    };
    const beginMove=top=>{
     assert(c.scrollGrid({revision:c.grid.revision,scrollTop:top}));
     assert.equal(c.gridMotion,motion,'reuse just one temporary layer');
     assert(motion.active);
     assert.equal(motion.layer.children.length,1);
     assert.equal(motion.layer.children[0],canvas);
     assert.equal(c.gridClip.children.length,1);
    };
    const pageState=()=>Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript('({origin:performance.timeOrigin,w:innerWidth,h:innerHeight,resizes,visibilityChanges,ticks})')));
    const before=await pageState();
    for(let i=0;i<6;i++){
     beginMove(i%2?120:175);
     c.settleGridScroll();
     assertSettled();
    }
    const after=await pageState();
    assert(after.every((v,i)=>v.origin===before[i].origin&&v.w===before[i].w&&v.h===before[i].h&&v.resizes===before[i].resizes&&v.visibilityChanges===before[i].visibilityChanges));
    ok('Repeating the scroll gesture reuses the same layer without hiding, resizing or reloading pages');
    beginMove(200);
    win.minimize();
    await wait(()=>win.isMinimized()&&!motion.active,'minimize finishes an in-flight move');
    assertSettled();
    win.restore();
    await wait(()=>!win.isMinimized(),'restored grid');
    await ui('document.getElementById("content").scrollTop=120;gridSendLayout(true)');
    await wait(()=>c.grid.scrollTop===120&&!motion.active,'grid replacement after restore');
    assertSettled();
    beginMove(140);
    await ui('document.querySelector("[data-grid-mode=saver]").click()');
    await wait(()=>c.grid?.mode==='saver','switch mode while moving');
    assertSettled();
    await ui('document.querySelector("[data-grid-mode=live]").click()');
    await wait(()=>c.grid?.mode==='live'&&ids.every(id=>c.runtimes.get(id).gridApplied?.visible),'return to live after scroll');
    beginMove(c.grid.scrollTop===100?90:100);
    await ui('route("browser",'+JSON.stringify(ids[0])+')');
    await wait(()=>!c.grid&&c.runtimes.get(ids[0]).view.getVisible(),'leave before native settle');
    await sleep(260);
    assert(!motion.active);
    assert.equal(motion.layer.children.length,0);
    assert.equal(c.gridMotion,null);
    assert.equal(c.gridCanvas,null);
    assert.equal(c.gridSettleTimer,null);
    assert(ids.every(id=>!c.runtimes.get(id).gridParent));
    ok('Minimize, replacing the layout and leaving the grid remove the temporary layer and its timer');
    await ui('route("grid")');
    await wait(()=>c.grid?.mode==='live'&&ids.every(id=>c.runtimes.get(id).gridApplied?.visible),'return for close');
    const contents=ids.map(id=>c.runtimes.get(id).view.webContents);
    assert(c.scrollGrid({revision:c.grid.revision,scrollTop:c.grid.scrollTop===100?90:100}));
    const closing=c.gridMotion;
    assert(closing.active);
    await c.closeAll();
    c=null;
    assert.equal(closing.active,false);
    assert.equal(closing.layer.children.length,0);
    await wait(()=>contents.every(wc=>wc.isDestroyed()),'close all running pages');
    await sleep(200);
    assert.equal(closing.canvas.children.length,0);
    ok('Normal close during a native move removes its animation layer and all page targets');
   }
   return;
  }
  if(mouseTest){
   await require('./fixtures/grid-window-input.cjs')({win,c,ui,ids,measurements,wait,sleep,ok});
   return;
  }
  if(allTabsTest){
   if(titleTest){
    await require('./fixtures/grid-title-cost.cjs')({win,c,ui,ids,measurements,wait,sleep,ok});
    return;
   }
   if(actionTest){
    await require('./fixtures/instance-action-cost.cjs')({win,c,ui,ids,measurements,wait,sleep,ok,fixtureSource});
    return;
   }
   await require('./fixtures/grid-tab-rates.cjs')({win,c,ui,ids,base,tabCounts,measurements,wait,sleep,ok});
   return;
  }
  const probe=()=>Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript('({ticks:window.ticks,resizes:window.resizes,visibilityChanges:window.visibilityChanges,w:innerWidth,h:innerHeight,at:performance.now(),origin:performance.timeOrigin})')));
  if(process.argv.includes('--test-grid-alignment')){
   const full=await probe(),start=performance.now(),stop=require('./fixtures/grid-loop-delay.cjs')();
   await checkMotion(win,c,ui,true);
   await wait(()=>c.grid.scrollTop===0&&!c.gridMotion?.active&&c.gridCanvas.getBounds().y===0,'scroll returned');
   assert(await ui('!gridScrollbar&&!document.querySelector(".grid-board").style.transform'));
   const after=await probe();
   assert(after.every((v,i)=>v.ticks>full[i].ticks&&v.origin===full[i].origin&&v.resizes===full[i].resizes&&v.visibilityChanges===full[i].visibilityChanges));
   measurements.alignment={ms:Math.round(performance.now()-start),delay:stop(),...measurements.motion};
   console.log('ALIGNMENT',JSON.stringify(measurements.alignment));
   return;
  }
  const measureRates=process.env.FACET_GRID_RATES==='1';
  const rates=(a,b)=>b.map((v,i)=>{
   assert.equal(v.origin,a[i].origin,'page must not reload');
   return Math.round(1000*(v.ticks-a[i].ticks)/(v.at-a[i].at));
  });
  if(process.env.FACET_GRID_COMPARE_RATES==='1'){
   const profile=[];
   const median=values=>values.toSorted((a,b)=>a-b)[Math.floor(values.length/2)];
   const start=await probe();
   for(const moving of [false,true,true,false,false,true]){
    const from=await probe(),finish=require('./fixtures/grid-loop-delay.cjs')();
    const frames=await ui(`(async()=>{
     const e=document.getElementById("content"),max=e.scrollHeight-e.clientHeight;
     const start=performance.now();
     let frames=0;
     for(;;){
      await new Promise(requestAnimationFrame);
      const ms=performance.now()-start;
      frames++;
      if(${moving})e.scrollTop=max*(1-Math.abs(1-(ms%1500)/750));
      if(ms>=3000)break;
     }
     e.scrollTop=0;
     return frames;
    })()`);
    const delay=finish(),to=await probe(),pages=rates(from,to);
    const row={moving,frames,pageMedian:median(pages),pageMin:Math.min(...pages),pageMax:Math.max(...pages),delay};
    console.log('PROFILE',JSON.stringify(row));
    profile.push(row);
    assert(to.every((v,i)=>v.w===start[i].w&&v.h===start[i].h&&v.resizes===start[i].resizes&&pages[i]>0));
    await wait(()=>c.grid.scrollTop===0&&c.gridCanvas.getBounds().y===0,'end of scroll sample');
    await sleep(400);
   }
   measurements.profile=profile;
   ok('matched idle and moving intervals keep the same live documents and viewport sizes');
   return;
  }
  const idle=measureRates?await probe():null;
  if(measureRates)await sleep(1500);
  const before=await probe();let viewMoves=0,metricsWrites=0,canvasMoves=0,fullLayouts=0,scrollMessages=0,maxScrollBytes=0,runtimeIterations=0;
  const applied=[],received=[];
  const ipcMain=require('electron').ipcMain;
  const receive=(event,message)=>{
   if(event.sender!==win.webContents)return;
   maxScrollBytes=Math.max(maxScrollBytes,Buffer.byteLength(JSON.stringify(message)));
   received.push({top:message.scrollTop,time:Date.now(),settled:message.settled===true});
  };
  ipcMain.prependListener('core:grid-scroll',receive);
  cleanup.push(()=>ipcMain.removeListener('core:grid-scroll',receive));
  const setGrid=c.setGrid.bind(c),scrollGrid=c.scrollGrid.bind(c),iterate=c.runtimes[Symbol.iterator].bind(c.runtimes);
  c.setGrid=g=>{fullLayouts++;return setGrid(g);};
  c.scrollGrid=(message,immediate)=>{
   const changed=c.grid.scrollTop!==message.scrollTop;
   const result=scrollGrid(message,immediate);
   if(result&&changed){
    scrollMessages++;
    applied.push({top:message.scrollTop,time:Date.now()});
   }
   return result;
  };
  c.runtimes[Symbol.iterator]=function(){runtimeIterations++;return iterate();};
  await ui('(()=>{window.gridTileReads=0;window.gridPositionSends=0;const queue=gridQueue;gridQueue=function(action,payload){if(action==="grid-scroll")window.gridPositionSends++;return queue(action,payload);};const read=Element.prototype.getBoundingClientRect;Element.prototype.getBoundingClientRect=function(){if(this.classList.contains("grid-body"))window.gridTileReads++;return read.call(this);};})()');
  for(const id of ids){const v=c.runtimes.get(id).view,original=v.setBounds.bind(v);v.setBounds=b=>{viewMoves++;return original(b);};const dbg=v.webContents.debugger,send=dbg.sendCommand.bind(dbg);dbg.sendCommand=(method,...args)=>{if(method==='Emulation.setDeviceMetricsOverride')metricsWrites++;return send(method,...args);};}
  const moveTimes=[];
  let boundsEvents=0;
  const observed=new WeakSet();
  const move=View.prototype.setBounds;
  cleanup.push(()=>{View.prototype.setBounds=move;});
  // Measure the native view carrying the scroll, not the position resets
  // when the non-interactive layer is attached or detached.
  View.prototype.setBounds=function(b,options){
   const moving=c.gridMotion?.active?c.gridMotion.layer:c.gridCanvas;
   if(this!==moving)return move.call(this,b,options);
   if(!observed.has(this)){
    this.on('bounds-changed',()=>boundsEvents++);
    observed.add(this);
   }
   const changed=b.y!==this.getBounds().y;
   const start=performance.now();
   move.call(this,b,options);
   if(changed){canvasMoves++;moveTimes.push(performance.now()-start);}
  };
  const tracing=process.env.FACET_GRID_TRACE==='1'?require('electron').contentTracing:null;
  if(tracing)await tracing.startRecording({included_categories:['toplevel','views','ui','browser','ipc','cc','viz','input','electron','aura','latency']});
  const finishDelay=require('./fixtures/grid-loop-delay.cjs')();
  const timing=await ui(`(async()=>{
   const e=document.querySelector("#content"),max=e.scrollHeight-e.clientHeight;
   if(max<=0)throw Error("No scroll range");
   const intervals=[],samples=[];
   let last=performance.now();
   for(let i=0;i<180;i++){
    await new Promise(requestAnimationFrame);
    const now=performance.now();intervals.push(now-last);last=now;
    // Even positions down and odd positions up distinguish the two passes without changing the IPC payload.
    e.scrollTop=i===179?0:2*Math.floor(max*(i<90?i:179-i)/178)+(i>=90?1:0);
    const top=Math.round(e.scrollTop);
    if(top!==gridSentScroll)samples.push({top,time:Date.now()});
    e.dispatchEvent(new Event("scroll"));
   }
   return {max,intervals,samples};
  })()`);
  measurements.mainLoop=finishDelay();
  const moving=measureRates?await probe():null;
  console.log('MAIN_LOOP',JSON.stringify(measurements.mainLoop));
  await wait(()=>applied.at(-1)?.top===0&&c.grid.scrollTop===0&&!c.gridMotion?.active&&c.gridCanvas.getBounds().y===0,'scroll returned');await sleep(300);
  View.prototype.setBounds=move;
  assert.equal(c.gridClip.children.length,1);
  assert.equal(c.gridClip.children[0],c.gridCanvas);
  assert(ids.every(id=>c.runtimes.get(id).gridParent===c.gridCanvas),'every page stays on the original canvas');
  if(tracing){
   const traceFile=await tracing.stopRecording(path.join(root,'scroll-trace.json'));
   const events=JSON.parse(fs.readFileSync(traceFile,'utf8')).traceEvents;
   const tid=events.find(e=>e.pid===process.pid&&e.name==='thread_name'&&e.args.name==='CrBrowserMain')?.tid;
   const groups=new Map();
   for(const e of events){
    if(e.pid!==process.pid||e.tid!==tid||!(e.dur>1000))continue;
    const task=e.args?.src_func||e.args?.src_file||e.args?.task?.posted_from?.function_name||'';
    const key=e.name+' '+task;
    const stats=groups.get(key)||{count:0,total:0,max:0};
    stats.count++;stats.total+=e.dur;stats.max=Math.max(stats.max,e.dur);groups.set(key,stats);
   }
   console.log('TRACE',tid,JSON.stringify([...groups].sort((a,b)=>b[1].total-a[1].total).slice(0,12)));
  }
  const after=await probe();
  if(measureRates){
   await sleep(1500);
   const settled=await probe();
   measurements.rates={idle:rates(idle,before),moving:rates(before,moving),settled:rates(after,settled)};
   console.log('PAGE_RATES',JSON.stringify(measurements.rates));
  }
  const tileReads=await ui('window.gridTileReads');c.runtimes[Symbol.iterator]=iterate;
  const delays=timing.samples.map(({top,time})=>applied.find(p=>p.top===top&&p.time>=time)?.time-time).filter(Number.isFinite).sort((a,b)=>a-b);
  ipcMain.removeListener('core:grid-scroll',receive);
  const transit=timing.samples.map(s=>received.find(p=>p.top===s.top&&p.time>=s.time)?.time-s.time).filter(Number.isFinite).sort((a,b)=>a-b);
  const queue=applied.map(p=>p.time-received.findLast(r=>r.top===p.top&&r.time<=p.time)?.time).filter(Number.isFinite).sort((a,b)=>a-b);
  const durations=moveTimes.toSorted((a,b)=>a-b);
  const intervals=applied.slice(1).map((p,i)=>p.time-applied[i].time).sort((a,b)=>a-b);
  const percentile=(values,fraction)=>values[Math.floor(values.length*fraction)];
  measurements.scroll={
   received:received.length,transitP95:percentile(transit,.95),queueP95:percentile(queue,.95),
   moveP50:percentile(durations,.5),moveP95:percentile(durations,.95),
   gapP50:percentile(intervals,.5),gapP95:percentile(intervals,.95),
   settleMs:applied.at(-1).time-timing.samples.at(-1).time,samples:delays.length,applyP50:delays[Math.floor(delays.length*.50)],applyP95:delays[Math.floor(delays.length*.95)],fullLayouts,positionSends:await ui('window.gridPositionSends'),scrollMessages,maxScrollBytes,runtimeIterations,tileReads,viewMoves,metricsWrites,canvasMoves,max:timing.max,rafP50:timing.intervals.toSorted((a,b)=>a-b)[90],rafP95:timing.intervals.toSorted((a,b)=>a-b)[171],before,after,tickDeltas:after.map((v,i)=>v.ticks-before[i].ticks)};
  console.log('SCROLL',JSON.stringify({...measurements.scroll,before:undefined,after:undefined,tickDeltas:undefined,boundsEvents}));
  assert.equal(fullLayouts,0,'scroll must not resend the instance layout');assert.equal(tileReads,0,'scroll must not read per-tile DOM geometry');assert.equal(runtimeIterations,0,'scroll must not iterate runtime instances');
  assert(maxScrollBytes<100,'constant size position messages');
  assert(scrollMessages>20,'more than twenty distinct position updates during the drag, got '+scrollMessages);
  assert.equal(viewMoves,0,'scroll must not move/resize individual native pages');assert.equal(metricsWrites,0,'scroll must not change webpage viewport');assert(canvasMoves>20,'real native scroll updates');
  assert(after.every((v,i)=>v.w===before[i].w&&v.h===before[i].h&&v.resizes===before[i].resizes),'stable page layout while scrolling');
  assert(after.every((v,i)=>v.visibilityChanges===before[i].visibilityChanges&&v.origin===before[i].origin),'scroll must not hide or reload any page');
  assert(after.every((v,i)=>v.ticks>before[i].ticks),'all pages continue animating');
  ok('Scroll performs no tile DOM reads, full layouts, runtime iteration, page bounds writes or viewport overrides; messages stay under 100 bytes');
  if(process.env.FACET_GRID_DRAG==='1')await checkScrollbar(win,c,ui,timing.max);
  if(process.env.FACET_GRID_MOTION==='1'){
   // Sample the red page edge in the composed test window. A fast enqueue alone
   // cannot prove that successive native positions actually reached the screen.
   await ui('document.querySelector("#content").scrollTop=0');
   await wait(()=>c.gridCanvas.getBounds().y===0,'top before motion probe');
   await checkMotion(win,c,ui);
   await wait(()=>c.gridCanvas.getBounds().y===0,'top after motion probe');
  }
  const stable=c.grid.scrollTop;assert.equal(c.scrollGrid({revision:c.grid.revision-1,scrollTop:10}),false);assert.equal(c.scrollGrid({revision:c.grid.revision,scrollTop:NaN}),false);assert.equal(c.grid.scrollTop,stable);
  await ui('(async()=>{while(gridInFlight)await new Promise(requestAnimationFrame);gridInFlight=true;const e=document.querySelector("#content");for(let i=1;i<=30;i++){e.scrollTop=i;await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);}if(gridPending?.action!=="grid-scroll"||gridPending.payload.scrollTop!==30)throw Error("Latest scroll not retained");gridInFlight=false;gridFlush();})()');
  await wait(()=>c.grid.scrollTop===30,'coalesced latest scroll');
  await ui('(()=>{gridInFlight=true;gridSendLayout(true);})()');await ui('new Promise(requestAnimationFrame)');await ui('new Promise(requestAnimationFrame)');
  await ui('(()=>{gridQueue("grid-scroll",{revision:gridRevision,scrollTop:40});if(gridPending?.action!=="grid-layout"||gridPending.payload.grid.scrollTop!==40)throw Error("Pending full layout lost");gridInFlight=false;gridFlush();})()');await wait(()=>c.grid.scrollTop===40,'scroll merged into pending full layout');
  ok('Stale/invalid scrolls do not move pages; a busy channel keeps one latest position and preserves pending full layouts');
  const revision=c.grid.revision;c.grid.revision--;
  await ui('document.querySelector("#content").scrollTop=45;document.querySelector("#content").dispatchEvent(new Event("scroll"))');
  await wait(()=>c.grid.revision>revision&&c.grid.scrollTop===45,'out-of-sync layout rebuilt through real IPC');
  ok('An out-of-sync layout triggers a full resync through the real IPC channel');
  const partial=Math.min(170,timing.max-1);
  await ui("document.querySelector('#content').scrollTop="+partial);await wait(()=>c.grid.scrollTop===partial,'partial row');await sleep(250);
  const bounds=await ui('(()=>{const e=document.querySelector("#content"),r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:e.clientWidth,height:e.clientHeight}})()');
  assert.deepEqual(c.gridClip.getBounds(),Object.fromEntries(Object.entries(bounds).map(([k,v])=>[k,Math.round(v)])));
  const source=await fixtureSource(win,{width:2800,height:1800});
  const shot=source.thumbnail,shotFile=path.join(root,'partial-scroll.png');fs.writeFileSync(shotFile,shot.toPNG());measurements.screenshot=shotFile;
  // Windows source excludes invisible resize borders and includes the title bar.
  const size=shot.getSize(),content=win.getContentBounds(),outer=win.getBounds(),scale=size.width/content.width,top=size.height-content.height*scale;
  const bitmap=shot.toBitmap();
  const pixel=(x,y)=>{const px=Math.round(x*scale),py=Math.round(top+y*scale),at=(py*size.width+px)*4;return [...bitmap.subarray(at,at+3)];};
  const red=p=>p[2]>170&&p[1]<100&&p[0]<130;
  measurements.clipping={above:pixel(bounds.x+50,bounds.y-5),inside:pixel(bounds.x+50,bounds.y+20),below:pixel(bounds.x+50,bounds.y+bounds.height+5),outer,content,size};
  assert(!red(measurements.clipping.above),'native webpage must not cover the header');assert(red(measurements.clipping.inside),'partially visible native page must render');assert(!red(measurements.clipping.below),'native webpage must not cover footer');
  ok('Composited screenshot confirms partial live pages render and clip at both content boundaries');
  win.setSize(1200,800);await wait(()=>c.grid.viewport.width<bounds.width,'window resized');
  await wait(async()=>{const rects=await ui('[...document.querySelectorAll(".grid-tile")].map(e=>{const b=e.querySelector(".grid-body").getBoundingClientRect();return {id:e.dataset.gridId,x:b.x,y:b.y,width:b.width,height:b.height}})');const clip=c.gridClip.getBounds(),canvas=c.gridCanvas.getBounds();return rects.every(t=>{const b=c.runtimes.get(t.id).view.getBounds();return Math.abs(b.x+clip.x+canvas.x-t.x)<=2&&Math.abs(b.y+clip.y+canvas.y-t.y)<=2&&Math.abs(b.width-t.width)<=2&&Math.abs(b.height-t.height)<=2;});},'resized native grid matches DOM');
  ok('Resizing the window keeps all native pages aligned with their grid bodies');
  await ui("document.querySelector('#content').scrollTop=0");await wait(()=>c.grid.scrollTop===0,'top before saver');
  await ui("document.querySelector('[data-grid-mode=saver]').click()");await wait(()=>ids.filter(id=>c.runtimes.get(id).view.getVisible()).length===1,'saver focus');
  assert(ids.every(id=>!c.runtimes.get(id).view.webContents.getBackgroundThrottling()));assert.equal(await ui('document.querySelectorAll(".grid-thumb").length'),count);
  await ui("document.querySelector('[data-grid-mode=live]').click()");await wait(()=>ids.every(id=>c.runtimes.get(id).view.getVisible()&&!c.runtimes.get(id).view.webContents.getBackgroundThrottling()),'live restored');
  ok('Thumbnail layout keeps pages unthrottled; live restores every native page');
  await ui('(async()=>{while(gridInFlight)await new Promise(requestAnimationFrame);gridInFlight=true;gridSendLayout(true);await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);route("browser",'+JSON.stringify(ids[0])+');if(gridPending!==null)throw Error("Old grid layout retained after leaving");gridInFlight=false;gridFlush();})()');
  await wait(()=>!c.grid&&c.runtimes.get(ids[0]).view.getVisible(),'return to browser');assert.equal(c.gridCanvas,null);assert(!c.runtimes.get(ids[0]).gridParent);
  // 普通浏览页默认关闭后台节流（见 docs/NAVIGATION-BACKGROUND.md）；离开宫格不得保留省资源模式的节流。
  assert(ids.every(id=>!c.runtimes.get(id).view.webContents.getBackgroundThrottling()));
  await ui("route('grid')");await wait(()=>c.gridCanvas&&ids.every(id=>c.runtimes.get(id).gridApplied?.visible),'return to grid');
  ok('Leaving cancels queued old layouts; returning reparents native pages correctly');
 }catch(e){errors.push(e.stack||String(e));console.error(e);}
 finally{
  for(const restore of cleanup.reverse())restore();
  try{await c?.closeAll();}catch(e){errors.push(e.message);}win?.destroy();server?.close();
  const report={platform:process.platform,electron:process.versions.electron,passed:results.length,results,measurements,errors};
  const file=path.join(root,'report.json');fs.writeFileSync(file,JSON.stringify(report,null,2)+'\n');console.log('REPORT '+file);console.log(JSON.stringify(report,null,2));app.exit(errors.length?1:0);
 }
});
