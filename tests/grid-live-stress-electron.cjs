'use strict';
const {app,BrowserWindow,desktopCapturer}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arena-grid-live-stress-'));
const count=Number(process.env.FACET_GRID_COUNT||15);
assert(Number.isInteger(count)&&count>=9&&count<=50,'test count: 9..50');
app.setPath('userData',root);app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs'),{Store}=require('../src/main/store.cjs');
let win,c,server;const results=[],errors=[],measurements={count};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn,label,n=400){for(let i=0;i<n;i++){if(await fn())return;await sleep(25);}throw Error('Timeout '+label);}
const ok=name=>{results.push(name);console.log('PASS '+name);};
setTimeout(()=>app.exit(2),180000).unref();
const page=n=>'<!doctype html><title>Live '+n+'</title><style>html,body{margin:0;height:100%;background:rgb(220,40,80)}#ticker{position:fixed;right:16px;bottom:16px;background:#fff;color:#111;padding:8px;font:14px system-ui}</style><div id="ticker">0</div><script>window.ticks=0;window.resizes=0;addEventListener("resize",()=>window.resizes++);function frame(){window.ticks++;document.querySelector("#ticker").textContent="'+n+': "+window.ticks;requestAnimationFrame(frame)}frame();</script>';
async function checkMotion(win,c,ui){
 try{
  const viewport=c.grid.viewport;
  const gap=await ui('(()=>{const rows=[...document.querySelectorAll(".grid-body")].map(x=>x.getBoundingClientRect());return [rows[0].y,rows[0].height,rows.find(row=>row.y>rows[0].y).y-rows[0].y]})()');
  const source=(await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:0,height:0}})).find(s=>s.id===win.getMediaSourceId());assert(source);
  win.webContents.session.setDisplayMediaRequestHandler((request,callback)=>callback({video:source}));
  const content=win.getContentBounds();
  const data=await ui(`(async()=>{
   const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
   const video=document.createElement('video');video.srcObject=stream;await video.play();
   const canvas=document.createElement('canvas');canvas.width=1;canvas.height=${viewport.height};const ctx=canvas.getContext('2d',{willReadFrequently:true});
   const gap=${JSON.stringify(gap)},scale=video.videoWidth/${content.width},top=video.videoHeight-${content.height}*scale;
   const framesSeen=[];
   const e=document.querySelector('#content');
   let done=false;function measure(){if(done)return;
    ctx.drawImage(video,${viewport.x+75}*scale,top+${viewport.y}*scale,2,canvas.height*scale,0,0,1,canvas.height);
    const bitmap=ctx.getImageData(0,0,1,canvas.height).data;
    const red=y=>bitmap[y*4]>170&&bitmap[y*4+1]<100&&bitmap[y*4+2]<130;
    for(let y=3;y<canvas.height-5;y++)if(red(y)&&!red(y-1)&&red(y+4)){
     const raw=gap[0]-y-${viewport.y},actual=raw+Math.round((e.scrollTop-raw)/gap[2])*gap[2];
     framesSeen.push([Math.round(e.scrollTop),Math.round(actual)]);break;
    }
    video.requestVideoFrameCallback(measure);
   }
   video.requestVideoFrameCallback(measure);
   try{
    for(let i=0;i<=300;i++){await new Promise(requestAnimationFrame);e.scrollTop=i;}
    return framesSeen;
   }finally{done=true;stream.getTracks().forEach(t=>t.stop());e.scrollTop=0;}
  })()`);
  const offsets=data.map(([dom,native])=>Math.abs(dom-native)).sort((a,b)=>a-b);
  const positions=new Set(data.map(row=>row[1])).size;
  measurements.motion={positions,frames:data.length,offsetP90:offsets[Math.floor(offsets.length*.9)]};
  assert(positions>10,'native pages must move during continuous input');
  assert(measurements.motion.offsetP90<120,'native page edges must track the grid during drag');
  ok('Composited live pages move throughout the drag');
 }finally{win.webContents.session.setDisplayMediaRequestHandler(null);}
}
app.whenReady().then(async()=>{
 try{
  server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(page(Number(req.url.slice(1))||0));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port+'/';
  win=new BrowserWindow({width:1400,height:900,show:true,autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'../src/main/preload.cjs'),sandbox:true,contextIsolation:true}});
  c=new Controller(win,root,path.join(__dirname,'../resources/mihomo',process.platform==='win32'?'mihomo.exe':'mihomo'));installIPC(win,c);
  const ids=[];
  for(let i=0;i<count;i++){
   // Exercise the production creation path at every count, without seeded fixtures.
   const x=i===0?c.store.list()[0]:c.store.create('Live '+(i+1));
   c.store.update(x.id,{name:'Live '+(i+1),url:base+(i+1)});ids.push(x.id);
  }
  assert.equal(new Store(root).list().length,count);
  await win.loadFile(path.join(__dirname,'../src/renderer/index.html'));const ui=code=>win.webContents.executeJavaScript(code);
  await wait(()=>ui('typeof current==="function"&&!!current()'),'renderer');
  await Promise.all(ids.map(id=>c.start(id)));
  await wait(()=>ids.every((id,i)=>c.runtimes.get(id)?.view?.webContents.getURL()===base+(i+1)&&!c.runtimes.get(id).view.webContents.isLoading()),'all pages loaded',1600);
  await ui("gridPrefs.mode='live';gridPrefs.cols=" + (count===9?2:3) + ";route('grid')");
  await wait(()=>c.gridCanvas&&ids.every(id=>c.runtimes.get(id)?.gridApplied?.visible),'native live views');
  await sleep(400);
  assert.equal(await ui('document.querySelectorAll(".grid-tile").length'),count);
  assert.equal(await ui('document.querySelectorAll(".grid-thumb").length'),0);assert.equal(await ui('gridTimer'),null);
  assert(ids.every(id=>c.runtimes.get(id).view.webContents.getOSProcessId()>0));
  ok(count+' real pages loaded from HTTP and persisted configurations; no thumbnails or polling');
  const probe=()=>Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript('({ticks:window.ticks,resizes:window.resizes,w:innerWidth,h:innerHeight})')));
  const before=await probe();let viewMoves=0,metricsWrites=0,canvasMoves=0,fullLayouts=0,scrollMessages=0,maxScrollBytes=0,runtimeIterations=0;
  const applied=[];
  const setGrid=c.setGrid.bind(c),scrollGrid=c.scrollGrid.bind(c),iterate=c.runtimes[Symbol.iterator].bind(c.runtimes);
  c.setGrid=g=>{fullLayouts++;return setGrid(g);};c.scrollGrid=message=>{scrollMessages++;maxScrollBytes=Math.max(maxScrollBytes,Buffer.byteLength(JSON.stringify(message)));const result=scrollGrid(message);applied.push({top:message.scrollTop,time:Date.now()});return result;};
  c.runtimes[Symbol.iterator]=function(){runtimeIterations++;return iterate();};
  await ui('(()=>{window.gridTileReads=0;window.gridPositionSends=0;const queue=gridQueue;gridQueue=function(action,payload){if(action==="grid-scroll")window.gridPositionSends++;return queue(action,payload);};const read=Element.prototype.getBoundingClientRect;Element.prototype.getBoundingClientRect=function(){if(this.classList.contains("grid-body"))window.gridTileReads++;return read.call(this);};})()');
  for(const id of ids){const v=c.runtimes.get(id).view,original=v.setBounds.bind(v);v.setBounds=b=>{viewMoves++;return original(b);};const dbg=v.webContents.debugger,send=dbg.sendCommand.bind(dbg);dbg.sendCommand=(method,...args)=>{if(method==='Emulation.setDeviceMetricsOverride')metricsWrites++;return send(method,...args);};}
  const moveTimes=[];
  const move=c.gridCanvas.setBounds.bind(c.gridCanvas);
  c.gridCanvas.setBounds=(b,options)=>{
   canvasMoves++;
   const start=performance.now();
   move(b,options);
   moveTimes.push(performance.now()-start);
  };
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
  await wait(()=>applied.at(-1)?.top===0&&c.grid.scrollTop===0&&c.gridCanvas.getBounds().y===0,'scroll returned');await sleep(300);
  const after=await probe();
  const tileReads=await ui('window.gridTileReads');c.runtimes[Symbol.iterator]=iterate;
  const delays=timing.samples.map(({top,time})=>applied.find(p=>p.top===top&&p.time>=time)?.time-time).filter(Number.isFinite).sort((a,b)=>a-b);
  const durations=moveTimes.toSorted((a,b)=>a-b);
  const intervals=applied.slice(1).map((p,i)=>p.time-applied[i].time).sort((a,b)=>a-b);
  const percentile=(values,fraction)=>values[Math.floor(values.length*fraction)];
  measurements.scroll={
   moveP50:percentile(durations,.5),moveP95:percentile(durations,.95),
   gapP50:percentile(intervals,.5),gapP95:percentile(intervals,.95),
   settleMs:applied.at(-1).time-timing.samples.at(-1).time,samples:delays.length,applyP50:delays[Math.floor(delays.length*.50)],applyP95:delays[Math.floor(delays.length*.95)],fullLayouts,positionSends:await ui('window.gridPositionSends'),scrollMessages,maxScrollBytes,runtimeIterations,tileReads,viewMoves,metricsWrites,canvasMoves,max:timing.max,rafP50:timing.intervals.toSorted((a,b)=>a-b)[90],rafP95:timing.intervals.toSorted((a,b)=>a-b)[171],before,after,tickDeltas:after.map((v,i)=>v.ticks-before[i].ticks)};
  assert.equal(fullLayouts,0,'scroll must not resend the instance layout');assert.equal(tileReads,0,'scroll must not read per-tile DOM geometry');assert.equal(runtimeIterations,0,'scroll must not iterate runtime instances');assert(scrollMessages>20&&maxScrollBytes<100,'constant size position messages');
  assert.equal(viewMoves,0,'scroll must not move/resize individual native pages');assert.equal(metricsWrites,0,'scroll must not change webpage viewport');assert(canvasMoves>20,'real native scroll updates');
  assert(after.every((v,i)=>v.w===before[i].w&&v.h===before[i].h&&v.resizes===before[i].resizes),'stable page layout while scrolling');
  assert(after.every((v,i)=>v.ticks>before[i].ticks),'all pages continue animating');
  ok('Scroll performs no tile DOM reads, full layouts, runtime iteration, page bounds writes or viewport overrides; messages stay under 100 bytes');
  if(process.env.FACET_GRID_DRAG==='1'){
   const bar=await ui('(()=>{const e=document.querySelector("#content"),r=e.getBoundingClientRect();return {x:Math.floor(r.right-4),y:Math.round(r.top+32),distance:Math.round(e.clientHeight*(1-e.clientHeight/e.scrollHeight)*.8)}})()');
   const mouse=(type,y)=>win.webContents.sendInputEvent({type,x:bar.x,y,button:'left',clickCount:1,modifiers:type==='mouseMove'?['leftButtonDown']:[]});
   win.focus();await sleep(100);
   mouse('mouseDown',bar.y);
   for(let i=1;i<=36;i++){mouse('mouseMove',bar.y+Math.round(bar.distance*i/36));await sleep(12);}
   mouse('mouseUp',bar.y+bar.distance);
   await wait(()=>c.grid.scrollTop>timing.max*.5,'drag scrollbar');
   await sleep(150);
   const target=await ui('Math.round(document.querySelector("#content").scrollTop)');
   assert.equal(c.gridCanvas.getBounds().y,-target);
   ok('Mouse drag aligned the native canvas at '+target+' of '+timing.max);
  }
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
  const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:2800,height:1800}}),source=sources.find(s=>s.id===win.getMediaSourceId());assert(source&&!source.thumbnail.isEmpty(),'composited native window screenshot');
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
  try{await c?.closeAll();}catch(e){errors.push(e.message);}win?.destroy();server?.close();
  const report={platform:process.platform,electron:process.versions.electron,passed:results.length,results,measurements,errors};
  const file=path.join(root,'report.json');fs.writeFileSync(file,JSON.stringify(report,null,2)+'\n');console.log('REPORT '+file);console.log(JSON.stringify(report,null,2));app.exit(errors.length?1:0);
 }
});
