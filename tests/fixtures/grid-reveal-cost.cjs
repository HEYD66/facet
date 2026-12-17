'use strict';
const assert=require('node:assert/strict');
const delayProbe=require('./grid-loop-delay.cjs');

// Observe the actual window, not just WebContentsView.getVisible(). Pages
// are solid red, and the starting overview contains no such large surfaces.
module.exports=async function checkGridReveal({win,c,ui,ids,measurements,wait,sleep,ok,fixtureSource}){
 const rows=measurements.reveal=[];
 const pages=ids.map(id=>c.runtimes.get(id).view.webContents);
 const states=()=>Promise.all(pages.map(wc=>wc.executeJavaScript('({origin:performance.timeOrigin,frames:ticks,w:innerWidth,h:innerHeight})')));
 const first=await states();
 const source=await fixtureSource(win,{width:0,height:0});
 const session=win.webContents.session;
 session.setDisplayMediaRequestHandler((_request,callback)=>callback({video:source}));
 const content=win.getContentBounds();
 let stats=null;
 const cleanup=[];
 const time=(obj,key,label)=>{
  const original=obj[key];
  const own=Object.hasOwn(obj,key);
  obj[key]=function(...args){
   if(!stats)return original.apply(this,args);
   const before=performance.now();
   try{return original.apply(this,args);}finally{
    const elapsed=performance.now()-before;
    const data=stats[label]??=[0,0,0];
    data[0]++;data[1]+=elapsed;data[2]=Math.max(data[2],elapsed);
   }
  };
  cleanup.push(()=>{if(own)obj[key]=original;else delete obj[key];});
 };
 try{
  for(const key of ['setGrid','applyGrid','gridNodeKey','fitViewport','scheduleGridReveal','syncGridCanvas'])time(c,key,key);
  for(const key of ['addChildView','removeChildView','setBounds','setVisible'])time(require('electron').View.prototype,key,key);
  await ui(`(async()=>{
   const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
   const video=document.createElement('video');
   video.srcObject=stream;await video.play();
   const canvas=document.createElement('canvas');
   canvas.width=1;canvas.height=${ids.length};
   const ctx=canvas.getContext('2d',{willReadFrequently:true});
   const scale=video.videoWidth/${content.width},offset=video.videoHeight-${content.height}*scale;
   window.stopProbe=()=>stream.getTracks().forEach(t=>t.stop());
   window.revealLiveGrid=async()=>{
    const start=performance.now();
    await route('grid');
    const surface=document.getElementById('content');
    const clip=surface.getBoundingClientRect();
    const points=Array.from(surface.querySelectorAll('.grid-body'),e=>e.getBoundingClientRect())
     .filter(b=>b.bottom>clip.top+8&&b.top<clip.bottom-8)
     .map(b=>[(b.x+b.width/2)*scale,(Math.max(clip.top,b.top)+Math.min(clip.bottom,b.bottom))/2*scale+offset]);
    if(!points.length)throw Error('No visible cells');
    let first=null,painted=0,frames=0;
    return new Promise((resolve,reject)=>{
     let done=false;
     const timeout=setTimeout(()=>{done=true;reject(Error('Missing live cells: '+painted+'/'+points.length));},10000);
     const sample=()=>{
      if(done)return;
      points.forEach(([x,y],i)=>ctx.drawImage(video,x,y,2,2,0,i,1,1));
      const raw=ctx.getImageData(0,0,1,points.length).data;
      painted=points.filter((_,i)=>raw[i*4]>165&&raw[i*4+1]<105&&raw[i*4+2]<140).length;
      const elapsed=Math.round(performance.now()-start);
      frames++;
      if(painted&&first===null)first=elapsed;
      if(painted===points.length){
       clearTimeout(timeout);
       resolve({visible:points.length,first,paintedMs:elapsed,frames});
      }else video.requestVideoFrameCallback(sample);
     };
     video.requestVideoFrameCallback(sample);
    });
   };
  })()`);
  for(let i=0;i<3;i++){
   await ui('route("overview")');
   await wait(()=>!c.grid&&pages.every(wc=>!wc.isDestroyed()),'overview');
   assert(ids.every(id=>win.contentView.children.includes(c.runtimes.get(id).view)));
   await sleep(450);
   stats={};
   const start=performance.now(),finish=delayProbe();
   const painted=await ui('revealLiveGrid()');
   await wait(()=>c.grid?.mode==='live'&&ids.every(id=>c.runtimes.get(id).view.getVisible()),'all native pages shown');
   assert(ids.every(id=>!win.contentView.children.includes(c.runtimes.get(id).view)));
   assert.equal(c.gridCanvas.children.length,ids.length);
   assert.equal(stats.removeChildView?.[0]||0,0,'entering the grid must never detach native views first');
   const row={...painted,total:ids.length,readyMs:Math.round(performance.now()-start),loop:finish(),stats};
   for(const v of Object.values(stats)){v[1]=Math.round(v[1]);v[2]=Math.round(v[2]);}
   stats=null;
   rows.push(row);console.log('REVEAL',JSON.stringify(row));
   await Promise.all(ids.map(id=>c.runtimes.get(id).viewportWork));
   const after=await states();
   assert(after.every((v,i)=>v.origin===first[i].origin&&v.frames>first[i].frames&&v.w===first[i].w&&v.h===first[i].h));
   assert(pages.every(wc=>!wc.getBackgroundThrottling()));
  }
  ok('First visible grid cells and all native pages appear without reload or viewport change');
  // Exercise the real reveal scheduler with one synthetic node key. The
  // pages still use only the fixture's loopback HTTP server.
  await ui('route("overview")');
  await wait(()=>!c.grid,'leave before grouped reveal');
  const shown=[],key=c.gridNodeKey;
  c.gridNodeKey=()=> 'fixture-node';
  const pageSet=new Set(ids.map(id=>c.runtimes.get(id).view));
  const proto=require('electron').View.prototype,show=proto.setVisible;
  proto.setVisible=function(value){
   if(value&&pageSet.has(this))shown.push(performance.now());
   return show.call(this,value);
  };
  try{
   await ui('route("grid")');
   await wait(()=>shown.length>=Math.min(5,ids.length),'staggered joining of shared group');
   const gaps=shown.slice(1).map((v,i)=>Math.round(v-shown[i]));
   console.log('REVEAL grouped',JSON.stringify({gaps}));
   assert(gaps.every(ms=>ms>=Math.min(80,Math.floor(2400/ids.length))+150),'even the first remeasurement must respect same-node spacing');
   await ui('route("overview")');
   await wait(()=>!c.grid,'leave during grouped reveal');
   const count=shown.length;
   await sleep(300);
   assert.equal(shown.length,count);
   assert(!c.gridRevealTimer);
   assert(ids.every(id=>!c.runtimes.get(id).view.getVisible()));
   ok('Shared node groups keep their spacing and no delayed reveal survives leaving the grid');
  }finally{c.gridNodeKey=key;proto.setVisible=show;}
  await ui('window.stopProbe()');
  await ui('route("grid")');
  await wait(()=>!!c.gridRevealTimer,'reveal after interrupting previous visit');
  const earlier=c.grid.revision;
  win.setSize(1200,800);
  await wait(()=>c.grid.revision!==earlier&&c.grid.viewport.width<1000,'resize during reveal');
  await ui('gridSendLayout(true)');
  await wait(()=>!c.gridRevealTimer&&ids.every(id=>c.runtimes.get(id).view.getVisible()),'resized grid finished');
  await Promise.all(ids.map(id=>c.runtimes.get(id).viewportWork));
  const vp=require('../../src/main/viewport.cjs');
  for(const id of ids){
   const r=c.runtimes.get(id),tile=c.grid.tiles.get(id);
   assert(!r.gridApplied.viewportPending);
   assert.equal(r.gridParent,c.gridCanvas);
   assert.equal(r.viewportKey,'tile:'+JSON.stringify(vp.tileMetrics(r.environment,tile,c.gridBase(),c.screenSize())));
  }
  ok('Every queued page uses the latest dimensions after a resize during reveal');
  const selected=ids[0],runtime=c.runtimes.get(selected),originalId=runtime.activeTabId,original=runtime.view;
  const extra=await c.newTab(selected,{url:pages.at(-1).getURL(),active:false});
  const another=runtime.tabs.get(extra.tabId).view;
  await wait(()=>!another.webContents.isLoading()&&another.webContents.getURL()===pages.at(-1).getURL(),'extra page ready');
  for(const id of [extra.tabId,originalId,extra.tabId,originalId]){
   await c.activateTab(selected,id);
   await wait(()=>runtime.view.getVisible(),'selected native tab shown');
   const current=id===originalId?original:another,previous=id===originalId?another:original;
   assert.equal(runtime.view,current);
   assert(!previous.getVisible());
   assert(!previous.webContents.getBackgroundThrottling());
   assert(!current.webContents.getBackgroundThrottling());
   assert(c.gridCanvas.children.includes(current)&&!c.gridCanvas.children.includes(previous));
   assert(win.contentView.children.includes(previous)&&!win.contentView.children.includes(current));
   assert.equal(c.gridCanvas.children.length,ids.length);
  }
  assert.equal(await original.webContents.executeJavaScript('performance.timeOrigin'),first[0].origin);
  await c.closeTab(selected,extra.tabId);
  assert(!runtime.tabs.has(extra.tabId));
  assert.equal(runtime.view,original);
  ok('Repeated tab changes preserve one visible instance view and keep the other document running');
 }finally{
  for(const restore of cleanup)restore();
  await ui('window.stopProbe?.()').catch(()=>{});
  session.setDisplayMediaRequestHandler(null);
 }
};
