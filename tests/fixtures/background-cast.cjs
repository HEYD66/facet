'use strict';
const assert=require('node:assert/strict');
const {LanCast}=require('../../src/main/lan-cast.cjs');

// Exercise the real capture source on loopback documents without opening a
// LAN endpoint or collecting any session keys, media or signaling data.
module.exports=async function checkCast({c,win,ui,id,base,read,until,sleep,report}){
 const r=c.runtimes.get(id),active=r.activeTabId,first=r.view.webContents;
 const sample=async(wc)=>({...await read(wc),dpr:await wc.executeJavaScript('devicePixelRatio')});
 const checkFrames=async(label,pages)=>{
  const from=await Promise.all(pages.map(sample));
  const start=performance.now();await sleep(1200);
  const end=await Promise.all(pages.map(sample));
  const ms=performance.now()-start;
  const rates=end.map((v,i)=>Math.round((v.frames-from[i].frames)*1000/ms));
  assert(end.every((v,i)=>v.timeOrigin===from[i].timeOrigin&&!v.throttle&&v.width>0&&v.height>0));
  console.log('CAST_RATES',JSON.stringify({label,rates,attached:pages.map(wc=>wc.debugger.isAttached())}));
  assert(rates.every(fps=>fps>10),'inactive animation stalled during '+label);
  report.cases.push({name:label,rates});
 };
 const toggled=await c.toggleDevTools(id);
 assert(toggled.open);
 await until(()=>r.devtoolsOpen&&r.devtoolsView?.webContents.getURL().startsWith('devtools://'),'docked devtools');
 await c.toggleDevTools(id);
 await until(()=>!r.devtoolsOpen,'devtools closed');
 await ui('route("overview")');
 await until(()=>c.activeId===null&&!c.grid&&!r.view.getVisible(),'browser not on screen');
 const other=(await c.newTab(id,{url:base+'/cast',active:true})).tabId;
 const view=r.view,source=view.webContents;
 await until(()=>source.getTitle()==='Review /cast'&&!source.isLoading(),'new offscreen document');
 await source.executeJavaScript(`(()=>{
  const dot=document.createElement('div');
  dot.style.cssText='position:fixed;top:20px;right:20px;width:24px;height:24px';
  document.body.append(dot);
  function animate(){dot.style.background=framesRun%2?'#1155bb':'#44ff44';requestAnimationFrame(animate);}
  animate();
 })()`);
 const before=await sample(source),originalFirst=await sample(first);
 await checkFrames('hidden-after-devtools',[first,source]);
 const player=new LanCast(c);
 const viewer={id:'loopback-viewer',watching:id,view:null,send(){},push(){}};
 async function tapCorner(wc,width,height,label){
  const clicked=await wc.executeJavaScript('clicked');
  const round=player.casts.get(viewer.id).n;
  assert(!player.input(viewer.id,{kind:'tap',n:round-1,x:.5,y:.5}));
  assert(player.input(viewer.id,{kind:'tap',n:round,x:(width-25)/width,y:(height-18)/height}));
  await player.inputs.chains.get(wc).tail;
  assert.equal(await wc.executeJavaScript('clicked'),clicked+1,label+' first tap reaches the lower right button');
 }
 async function picture(){
  return player.run(`(async()=>{
   const s=casts.get('loopback-viewer').stream;
   const v=document.createElement('video');v.muted=true;v.srcObject=s;
   try{
    await v.play();
    const count=()=>v.getVideoPlaybackQuality().totalVideoFrames;
    const n=count();
    await new Promise(resolve=>setTimeout(resolve,550));
    const width=v.videoWidth,height=v.videoHeight;
    const ctx=new OffscreenCanvas(width,height).getContext('2d');
    ctx.drawImage(v,0,0);
    const [red,green,blue]=ctx.getImageData(width-8,height-8,1,1).data;
    return {width,height,frames:count()-n,corner:red>155&&green<95&&blue<140};
   }finally{v.pause();v.srcObject=null;}
  })()`);
 }
 async function swipe(label,page){
  await source.executeJavaScript(`(()=>{
   const style=document.createElement('style');
   style.id='cast-scroll';style.textContent='body{min-height:400vh}::-webkit-scrollbar{display:none}';
   document.head.append(style);window.delta=null;
   addEventListener('wheel',e=>window.delta=e.deltaY,{once:true,passive:true});
  })()`);
  try{
   const n=player.casts.get(viewer.id).n;
   assert(player.input(viewer.id,{kind:'scroll',n,x:.5,y:.5,dx:0,dy:.25}));
   await player.inputs.chains.get(source).tail;
   await until(()=>source.executeJavaScript('scrollY>0'),'cast swipe '+label);
   await sleep(300);
   const measured=await source.executeJavaScript('({delta,top:scrollY})');
   console.log('CAST_RATES swipe',JSON.stringify({label,expected:page.height/4,...measured}));
   assert(Math.abs(measured.top-page.height/4)<3,label+' swipe travels a quarter screen');
  }finally{
   await source.executeJavaScript('scrollTo(0,0);document.getElementById("cast-scroll").remove()');
  }
 }
 const display=async(label,width,height)=>{
  if(player.casts.has(viewer.id))await player.inputs.viewport(source);
  viewer.view={width,height};
  await player.start(viewer,id);
  await r.viewportWork;
  await tapCorner(source,width,height,label);
  await sleep(260);
  const page=await sample(source),bounds=view.getBounds();
  const video=await picture();
  const result={label,w:page.width,h:page.height,view:[bounds.width,bounds.height],temporary:!!r.tabs.get(other).backgroundViewport,video};
  console.log('CAST_RATES',JSON.stringify(result));
  report.cases.push({name:label,...result});
  assert.equal(page.timeOrigin,before.timeOrigin);
  assert.equal(page.dpr,before.dpr);
  assert.deepEqual([page.width,page.height],[bounds.width,bounds.height],label+' page matches the cast resolution');
  assert.equal(view.getVisible(),false);
  assert(video.frames>0&&Math.abs(video.width/video.height-width/height)<.04,'live video with the correct aspect ratio');
  assert(video.corner,label+' captured the lower right button');
  await swipe(label,page);
  await checkFrames(label+'-running',[first,source]);
 };
 try{
  await display('portrait',380,500);
  await display('landscape',780,360);
  const extra=(await c.newTab(id,{url:base+'/independent',active:false})).tabId;
  const inactive=r.tabs.get(extra).view.webContents;
  await until(()=>inactive.getTitle()==='Review /independent'&&!inactive.isLoading(),'independent page during cast');
  const independent=await sample(inactive);
  assert.deepEqual([independent.width,independent.height],[before.width,before.height],'an unrelated tab starts at desktop size');
  await c.closeTab(id,extra);
  const switchTo=async(tabId,wc)=>{
   const old=r.view.webContents;
   await c.activateTab(id,tabId);
   assert.equal(player.input(viewer.id,{kind:'tap',x:.5,y:.5}),false,'ignore input belonging to the old picture while switching');
   player.refresh();
   await player.queue;
   await until(()=>player.casts.get(viewer.id)?.contents===wc,'cast follows current tab');
   const expected=viewer.view;
   const page=await sample(wc);
   assert.deepEqual([page.width,page.height],[expected.width,expected.height]);
   await tapCorner(wc,page.width,page.height,'after switching');
   assert.notEqual(old,wc);
  };
  await switchTo(active,first);
  await switchTo(other,source);
  console.log('CAST_RATES corner and ownership passed');
  const initialRound=player.casts.get(viewer.id).n,start=performance.now();
  for(const [width,height] of [[380,500],[720,355],[430,520],[780,360]]){
   viewer.view={width,height};
   player.viewport(viewer.id);
   assert.equal(player.input(viewer.id,{kind:'tap',n:initialRound,x:.9,y:.9}),false);
  }
  await player.queue;
  const completed=player.casts.get(viewer.id);
  const burst={offers:completed.n-initialRound,elapsed:Math.round(performance.now()-start)};
  console.log('CAST_RATES burst',JSON.stringify(burst));
  assert.equal(burst.offers,1,'only create the last picture when multiple rotations are already queued');
  assert.equal(completed.contents,source);
  await tapCorner(source,780,360,'after rapid rotations');
  const second=c.store.create('Separate cast');
  c.store.update(second.id,{url:base+'/second'});
  await c.start(second.id);
  const secondRuntime=c.runtimes.get(second.id),secondPage=secondRuntime.view.webContents;
  await until(()=>secondPage.getTitle()==='Review /second'&&!secondPage.isLoading(),'second cast page');
  const viewer2={id:'other-viewer',watching:second.id,view:{width:340,height:440},send(){},push(){}};
  await player.start(viewer2,second.id);
  const another=player.casts.get(viewer2.id);
  assert.equal(another.contents,secondPage);
  assert.notEqual(another.n,completed.n);
  const rotate=async()=>{
   for(const [width,height] of [[400,480],[760,350],[440,510],[780,360]]){
    viewer.view={width,height};
    player.viewport(viewer.id);
   }
   assert(!player.input(viewer2.id,{kind:'tap',n:completed.n,x:.9,y:.9}));
   const n=await secondPage.executeJavaScript('clicked');
   assert(player.input(viewer2.id,{kind:'tap',n:another.n,x:315/340,y:422/440}));
   await player.inputs.chains.get(secondPage).tail;
   assert.equal(await secondPage.executeJavaScript('clicked'),n+1);
   await player.queue;
   assert.equal(player.casts.get(viewer2.id),another);
   assert.equal(player.casts.size,2);
  };
  await rotate();
  player.stop(viewer2.id);
  await player.queue;
  assert.equal(player.casts.size,1);
  assert.equal(secondRuntime.remoteViewport,null);
  assert(!secondRuntime.view.getVisible());
  await tapCorner(source,780,360,'after other viewer left');
  assert.equal(player.queuedStarts.size,0);
  assert.equal(player.starting.size,0);
  console.log('CAST_RATES separate viewers passed');
  // Another viewer keeps the capture window alive while the first cancels
  // a request whose getDisplayMedia has started but not yet returned.
  const owner=player.casts.get(viewer.id);
  await player.run(`(()=>{
   const media=navigator.mediaDevices,original=media.getDisplayMedia.bind(media);
   media.getDisplayMedia=async options=>{
    media.getDisplayMedia=original;
    const stream=await original(options);
    window.heldTracks=stream.getTracks();
    return new Promise(resolve=>{window.releaseCapture=()=>resolve(stream);});
   };
  })()`);
  const opening=player.start(viewer2,second.id);
  await until(()=>player.run('!!window.releaseCapture'),'hold a second capture');
  player.stop(viewer2.id);
  await player.run('window.releaseCapture()');
  assert.equal(await opening,false);
  await player.queue;
  assert(await player.run('casts.size===1&&window.heldTracks.every(t=>t.readyState==="ended")'));
  assert.equal(secondRuntime.remoteViewport,null);
  assert.equal(player.casts.get(viewer.id),owner);
  await tapCorner(source,780,360,'after cancelling a pending second capture');
  const originalPrepare=player.prepare;
  try{
   await player.start(viewer2,second.id);
   player.prepare=async()=>{throw Error('cancelled test page');};
   await assert.rejects(player.start(viewer2,second.id),/cancelled test page/);
   await player.queue;
   assert(!player.casts.has(viewer2.id));
   assert.equal(secondRuntime.remoteViewport,null);
   assert.equal(player.casts.get(viewer.id),owner);
  }finally{player.prepare=originalPrepare;}
  console.log('CAST_RATES cancellation and failed replacement passed');
  viewer2.watching=id;
  await player.start(viewer2,id);
  for(let i=0;i<3;i++){player.refresh();await player.queue;}
  const sharedRounds=player.serial;
  for(let i=0;i<3;i++){player.refresh();await player.queue;}
  const together=await sample(source);
  console.log('CAST_RATES same page',JSON.stringify({w:together.width,h:together.height,extraOffers:player.serial-sharedRounds}));
  assert.equal(player.serial,sharedRounds,'idle viewers must agree on a stable page size');
  assert.deepEqual([together.width,together.height],[780,360],'the first viewer keeps its layout');
  for(const cast of player.casts.values())assert.deepEqual(cast.pixels,player.pixels(id));
  player.stop(viewer.id);
  await player.queue;
  await until(()=>source.executeJavaScript('innerWidth===340&&innerHeight===440'),'next viewer takes over');
  player.stop(viewer2.id);
  await player.queue;
  await player.start(viewer,id);
  await until(()=>source.executeJavaScript('innerWidth===780&&innerHeight===360'),'single viewer recovers size');
  await tapCorner(source,780,360,'after sharing the same page');
  const access=c.lanAccess;
  c.lanAccess={cast:player,changed:()=>player.refresh(),uiSnapshot:()=>null};
  try{
   for(let i=0;i<5;i++)c.store.create('Empty cell '+i);
   c.emit();
   await ui('gridPrefs.mode="live";gridPrefs.cols=2;gridPrefs.filter="all";route("grid")');
   await until(()=>c.grid?.mode==='live'&&r.gridApplied?.visible&&r.viewportTiled,'live grid while casting');
   await r.viewportWork;
   await player.queue;await sleep(400);
   const gridState=await sample(source),gridSize=player.pixels(id),castSize=player.casts.get(viewer.id)?.pixels;
   const video=await picture();
   console.log('CAST_RATES grid',JSON.stringify({w:gridState.width,h:gridState.height,gridSize,castSize,video}));
   assert.deepEqual(castSize,gridSize,'the capture follows a move to the live grid');
   assert(video.corner&&video.frames>0,'lower right button is visible in the scaled live picture');
   assert.equal(gridState.dpr,before.dpr);
   await tapCorner(source,gridState.width,gridState.height,'cast in live grid');
   await swipe('grid',gridState);
   const connection=player.casts.get(viewer.id);
   for(const value of [100,0]){
    await ui('document.getElementById("content").scrollTop='+value);
    await until(()=>Math.abs(c.grid.scrollTop-value)<2,'grid scroll '+value);
    await sleep(160);
    assert.equal(player.casts.get(viewer.id),connection,'moving the grid must not restart the cast');
   }
   for(const zoom of [true,false]){
    const previousRound=player.casts.get(viewer.id).n;
    await ui('gridSetZoom('+JSON.stringify(zoom?id:null)+')');
    await until(()=>r.gridApplied?.zoom===zoom&&r.viewportTiled!==zoom,'grid zoom '+zoom);
    await until(()=>{const cast=player.casts.get(viewer.id);return cast?.ready&&cast.n!==previousRound;},'cast zoom '+zoom);
    const page=await sample(source),video=await picture();
    console.log('CAST_RATES zoom',JSON.stringify({zoom,w:page.width,h:page.height,video}));
    assert.equal(page.timeOrigin,before.timeOrigin);
    assert.equal(page.dpr,before.dpr);
    assert(video.corner&&video.frames>0,'zoom picture reaches lower right');
    await tapCorner(source,page.width,page.height,'zoom '+zoom);
    await swipe('zoom '+zoom,page);
   }
   await ui('route("overview")');
   await until(()=>!c.grid,'leave grid while casting');
   await player.queue;await sleep(1200);
   const state=await sample(source),native=view.getBounds();
   console.log('CAST_RATES left-grid',JSON.stringify({w:state.width,h:state.height,view:[native.width,native.height],tiled:r.viewportTiled}));
   assert.deepEqual([state.width,state.height],[780,360]);
   await tapCorner(source,780,360,'cast after leaving grid');
  }finally{c.lanAccess=access;}
  const clicksBefore=await source.executeJavaScript('clicked');
  assert(player.input(viewer.id,{kind:'tap',x:755/780,y:342/360}));
  player.stop(viewer.id);
  await player.inputs.chains.get(source).tail;
  assert.equal(await source.executeJavaScript('clicked'),clicksBefore,'no queued tap after disconnect');
  await player.queue;
  await r.viewportWork;await sleep(300);
  const restored=await sample(source),bounds=view.getBounds();
  const previous=await sample(first);
  console.log('CAST_RATES restored',JSON.stringify({previous:[previous.width,previous.height],expected:[originalFirst.width,originalFirst.height],current:[restored.width,restored.height],view:[bounds.width,bounds.height]}));
  assert.deepEqual([previous.width,previous.height],[originalFirst.width,originalFirst.height],'the earlier cast tab must not keep a phone size after disconnect');
  assert.deepEqual([restored.width,restored.height],[bounds.width,bounds.height]);
  assert.equal(restored.timeOrigin,before.timeOrigin);
  assert.equal(r.remoteViewport,null);
  await checkFrames('disconnected',[first,source]);
  await source.loadURL(base.replace('127.0.0.1','localhost')+'/after-cast');
  await until(()=>source.getTitle()==='Review /after-cast'&&!source.isLoading(),'cross-site navigation');
  win.minimize();await until(()=>win.isMinimized(),'minimize after cast');
  await checkFrames('cross-site-minimized',[first,source]);
  win.restore();await until(()=>!win.isMinimized(),'restore after cast');
  await c.activateTab(id,active);
  await c.closeTab(id,other);
  await ui('route("browser",'+JSON.stringify(id)+')');
  await until(()=>r.view.getVisible(),'original page visible after cast');
 }finally{player.dispose();}
};
