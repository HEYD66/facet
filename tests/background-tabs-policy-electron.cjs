'use strict';
const {app,BrowserWindow,contentTracing}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const assert=require('node:assert/strict');
const repo=path.resolve(__dirname,'..');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'facet-v0219-review-'));
app.setPath('userData',root);
const {Controller}=require('../src/main/controller.cjs');
const {installIPC}=require('../src/main/ipc.cjs');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label){for(let i=0;i<120;i++){if(await fn())return;await sleep(50);}throw Error('Timeout '+label);}
const report={source:require('../package.json').version,root,cases:[],scope:'Isolated real Electron Controller, renderer, IPC, sessions and loopback pages; production data untouched'};
let win,c,server,dispose;
const watchdog=setTimeout(()=>{console.error('Timeout waiting for background test completion');app.exit(2);},240000);
watchdog.unref();
app.whenReady().then(async()=>{try{
 server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Review '+req.url+'</title><h1>Local review page</h1><input value="retained"><button style="position:fixed;right:0;bottom:0;background:#d02853;border:none;width:60px;height:40px" onclick="window.clicked++"></button><script>window.clicked=0;window.firstSize=[innerWidth,innerHeight];window.framesRun=0;function tick(){framesRun++;requestAnimationFrame(tick)}requestAnimationFrame(tick)</script>');});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 win=new BrowserWindow({show:false,width:1200,height:800,webPreferences:{preload:path.join(repo,'src/main/preload.cjs'),sandbox:true,contextIsolation:true,backgroundThrottling:false}});
 win.showInactive();
 c=new Controller(win,path.join(root,'data'),path.join(root,'no-core'));dispose=installIPC(win,c);await win.loadFile(path.join(repo,'src/renderer/index.html'));
 if(process.platform==='win32')await contentTracing.startRecording({included_categories:['gpu.capture']});
 const id=c.store.list()[0].id;c.store.update(id,{url:base+'/a'});await c.start(id);const r=c.runtimes.get(id),aId=r.activeTabId,aw=r.view.webContents,ui=s=>win.webContents.executeJavaScript(s);
 await until(()=>aw.getTitle()==='Review /a'&&!aw.isLoading(),'initial');await ui('route("browser",'+JSON.stringify(id)+')');await sleep(300);
 const read=async contents=>({throttle:contents.getBackgroundThrottling(),...await contents.executeJavaScript('({width:innerWidth,height:innerHeight,hidden:document.hidden,frames:framesRun,timeOrigin:performance.timeOrigin})')});
 const normal=await read(aw);
 const checkCorner=async wc=>{
  const [firstWidth,firstHeight]=await wc.executeJavaScript('firstSize');
  assert(firstWidth>=320&&firstHeight>=240,'real navigation must start with a normal viewport');
  const bounds=r.view.getBounds();
  assert.equal(r.view.webContents,wc);
  const image=await wc.capturePage(),{width,height}=image.getSize();
  assert(width>=320&&height>=240,'the real surface must fill the view');
  const pixels=image.toBitmap(),offset=4*((height-8)*width+width-8);
  assert(pixels[offset+2]>155&&pixels[offset+1]<95&&pixels[offset]<140,'lower corner is painted');
  const before=await wc.executeJavaScript('clicked');
  for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,button:'left',x:bounds.width-30,y:bounds.height-20,clickCount:1});
  await until(async()=>await wc.executeJavaScript('clicked')===before+1,'lower corner input');
 };
 if(process.platform==='win32'){
  const file=await contentTracing.stopRecording(path.join(root,'drawing.json'));
  const events=JSON.parse(fs.readFileSync(file,'utf8')).traceEvents;
  const constraints=events.filter(e=>e.cat==='gpu.capture'&&e.name==='SetResolutionConstraints').map(e=>e.args.max_size);
  const sizes=events.filter(e=>e.cat==='gpu.capture'&&e.name==='ContentRectDeterminedForCapture').map(e=>e.args.content_rect.split(' ').at(-1));
  const tiny=s=>/^([12])x([12])$/.test(s);
  assert(constraints.length&&constraints.every(tiny),'native consumer size '+JSON.stringify(constraints));
  assert(sizes.length&&sizes.every(tiny),'unexpected capture sizes '+JSON.stringify([...new Set(sizes)]));
  report.cases.push({name:'native-drawing-constraints',constraints,sizes:[...new Set(sizes)]});
  console.log('METER',JSON.stringify(report.cases.at(-1)));
 }
 await checkCorner(aw);
 // Control pages use backgroundThrottling:false too. document.hidden alone
 // may not reflect native minimization, but the resource meter must pause.
 const metrics=require('../src/main/app-metrics.cjs');
 const getMetrics=metrics.appMetrics;
 let polls=0;
 metrics.appMetrics=async(...args)=>{polls++;return getMetrics(...args);};
 try{
  await ui('gridPrefs.mode="live";route("grid")');
  await until(()=>c.grid?.mode==='live'&&polls>0,'initial metrics');
  win.minimize();await until(()=>win.isMinimized(),'meter minimize');
  await sleep(400);
  const count=polls,from=await read(aw);
  await sleep(2500);
  const to=await read(aw);
  assert.equal(polls,count,'no resource sampling while minimized');
  assert(to.frames>from.frames+5&&to.timeOrigin===from.timeOrigin,'page remains active');
  win.restore();await until(()=>polls>count,'meter resumed');
  report.cases.push({name:'minimized-meter',pollsWhileMinimized:0,frames:to.frames-from.frames});
  console.log('METER',JSON.stringify(report.cases.at(-1)));
  let requests=0,release,held=false,firstBatch;
  const original=c.gridThumbs,capture=aw.capturePage;
  const gate=new Promise(resolve=>{release=resolve;});
  aw.capturePage=async function(...args){
   const image=await capture.apply(this,args);
   if(!held){held=true;await gate;}
   return image;
  };
  c.gridThumbs=function(){requests++;const batch=original.call(this);firstBatch??=batch;return batch;};
  try{
   await ui('document.querySelector("[data-grid-mode=saver]").click()');
   await until(()=>c.grid?.mode==='saver'&&held,'first preview waiting');
   const pending=c.gridThumbWork;
   win.minimize();await until(()=>win.isMinimized(),'minimize previews');
   await until(()=>ui('!gridWindowVisible&&gridTimer===null'),'stop preview timer');
   release();
   assert.deepEqual(await pending,{},'a preview begun before minimize must not be encoded or displayed');
   assert.deepEqual(await firstBatch,{});
   assert.deepEqual(await original.call(c),{},'no capture while minimized');
   assert.equal(r.gridThumbAt||0,0,'discarded preview must not suppress refresh on restore');
   const first=await read(aw),before=requests;
   await sleep(2500);
   const last=await read(aw);
   assert.equal(requests,before,'no preview traffic while minimized');
   assert(last.frames>first.frames+5&&!last.throttle&&last.timeOrigin===first.timeOrigin);
   win.restore();await until(()=>requests>before&&r.gridThumbAt>0,'fresh preview after restore');
   report.cases.push({name:'minimized-previews',requestsWhileMinimized:0,pendingDiscarded:true,refreshed:true,frames:last.frames-first.frames});
   console.log('METER',JSON.stringify(report.cases.at(-1)));
  }finally{release();aw.capturePage=capture;c.gridThumbs=original;}
  await ui('route("browser",'+JSON.stringify(id)+')');
  await until(()=>!c.grid&&r.view.getVisible(),'browser after meter test');
 }finally{metrics.appMetrics=getMetrics;}
 const hiddenId=(await c.newTab(id,{url:base+'/unselected',active:false})).tabId;
 const hiddenTab=r.tabs.get(hiddenId),hiddenContents=hiddenTab.view.webContents;
 await until(()=>hiddenContents.getTitle()==='Review /unselected'&&!hiddenContents.isLoading(),'initially hidden page');
 const hiddenPage=await read(hiddenContents);
 assert(hiddenPage.width>0&&hiddenPage.height>0,'an unselected tab must have a real viewport before activation');
 assert.equal(hiddenPage.throttle,false);
 assert.equal(r.activeTabId,aId);
 await c.activateTab(id,hiddenId);
 await until(()=>!hiddenTab.backgroundViewport&&!hiddenTab.backgroundViewportClearing,'activated hidden tab');
 await checkCorner(hiddenContents);
 await c.activateTab(id,aId);
 await c.closeTab(id,hiddenId);
 report.cases.push({name:'background-tab-first-viewport',hiddenPage});
 await ui('gridPrefs.mode="saver";route("grid")');await until(()=>c.grid?.mode==='saver','saver');await sleep(200);const aInGrid=await read(aw);
 const bId=(await c.newTab(id,{url:base+'/b'})).tabId,bw=r.view.webContents;await until(()=>bw.getTitle()==='Review /b'&&!bw.isLoading(),'tab b');await sleep(200);
 const switched={a:await read(aw),b:await read(bw)};
 assert.equal(switched.a.throttle,false);assert.equal(switched.b.throttle,false);
 await ui('route("browser",'+JSON.stringify(id)+')');await until(()=>!c.grid,'leave grid');await r.viewportWork;await sleep(300);const afterLeave={a:await read(aw),b:await read(bw)};
 await c.activateTab(id,aId);await r.viewportWork;await sleep(300);const restoredA=await read(aw);
 win.setSize(1280,850);
 await until(()=>r.view.getBounds().width>normal.width,'reactivated native view resized');
 await sleep(300);
 const resizedA=await read(aw);
 console.log('RESTORED_TAB',JSON.stringify({normal,restoredA,resizedA,bounds:r.view.getBounds()}));
 assert(resizedA.width>normal.width,'a tab last shown in the grid must follow browser resizes after reactivation');
 assert.equal(resizedA.timeOrigin,normal.timeOrigin);
 win.setSize(1200,800);await sleep(300);
 await ui('route("instances")');await sleep(200);const hiddenStart=await read(aw);await sleep(650);const hiddenEnd=await read(aw);
 assert.equal(afterLeave.a.throttle,false);assert.equal(afterLeave.b.throttle,false);assert.equal(restoredA.throttle,false);assert(hiddenEnd.frames>hiddenStart.frames+5);assert.equal(hiddenEnd.timeOrigin,normal.timeOrigin);
 report.cases.push({name:'saver-tab-switch-exit',normal,aInGrid,switched,afterLeave,restoredA,hiddenStart,hiddenEnd,findings:{inactiveThrottleStuck:afterLeave.a.throttle,reactivatedThrottleStuck:restoredA.throttle,viewportWidthMismatch:restoredA.width!==normal.width,hiddenFrameDelta:hiddenEnd.frames-hiddenStart.frames}});
 await c.closeTab(id,bId);await ui('route("browser",'+JSON.stringify(id)+')');await sleep(200);
 win.minimize();await sleep(600);const bgId=(await c.newTab(id,{url:base+'/background',active:false})).tabId,bg=r.tabs.get(bgId);await until(()=>bg.view.webContents.getTitle()==='Review /background'&&!bg.view.webContents.isLoading(),'minimized background');await sleep(300);
 const minimized=await read(bg.view.webContents),viewBounds=bg.view.getBounds();win.restore();await sleep(500);const afterRestore=await read(bg.view.webContents);
 assert(minimized.width>0&&minimized.height>0);assert(afterRestore.width>0&&afterRestore.height>0);assert.equal(bg.backgroundViewport,true);assert(afterRestore.frames>minimized.frames+5);
 report.cases.push({name:'minimized-inactive-tab-restoration',viewBounds,minimized,afterRestore,backgroundViewport:!!bg.backgroundViewport});
 await ui('route("browser",'+JSON.stringify(id)+')');await c.activateTab(id,bgId);await until(()=>!bg.backgroundViewport&&!bg.backgroundViewportClearing,'clear override after activation');await sleep(150);const activated=await read(bg.view.webContents);assert(activated.width>0&&activated.height>0);assert.equal(activated.timeOrigin,minimized.timeOrigin);assert.equal(await bg.view.webContents.executeJavaScript('document.querySelector("input").value'),'retained');
 win.setSize(1300,850);await sleep(350);const resized=await read(bg.view.webContents);assert(resized.width>activated.width);assert.equal(resized.timeOrigin,activated.timeOrigin);report.cases.push({name:'activated-tab-clears-temporary-metrics-and-resizes',activated,resized});
 await checkCorner(bg.view.webContents);
 report.cases.push({name:'corner-painted-and-clickable-after-hidden-and-minimized-startup'});
 if(process.argv.includes('--test-background-cast'))await require('./fixtures/background-cast.cjs')({c,win,ui,id,base,read,until,sleep,report});
 report.completed=true;
 }catch(e){report.error=e.stack;}finally{
 try{await c?.closeAll();}catch(e){report.cleanupError=e.message;}c?.disposeBackgroundRendering?.();dispose?.();if(win&&!win.isDestroyed())win.destroy();server?.close();
 const out=path.join(repo,'.local-dev/background-tabs-policy-after.json');fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));app.exit(report.error||report.cleanupError?1:0);
 }});
