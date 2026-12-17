'use strict';
const {setPageVisible}=require('./background-rendering.cjs');
// Bound full-resolution captures as well as JPEG encoding; discard results after
// leaving/replacing the grid or stopping/replacing the instance's WebContents.
// A page that has never been shown has no compositor surface: capturePage then
// resolves empty at once, with or without stayHidden or background throttling.
// Such a saver tile is shown in place (its own tile, inside the native grid clip)
// until the first frame exists, then follows the layout's visibility again.
// Never while a dialog, menu, zoom or scroll could be covered by the native view.
const PRIME_WAIT=1500,PRIME_RETRY=10000;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// A scroll or minimize can end before an outstanding capturePage resolves.
// Invalidate its entire batch, including the tiles still waiting for a worker.
function cancelCapture(grid){
 if(grid?.mode!=='saver')return;
 grid.captureEpoch=(grid.captureEpoch||0)+1;
 if(grid.primes)for(const cancel of grid.primes)cancel();
}
function onScroll(grid){
 grid.captureAfter=performance.now()+120;
 cancelCapture(grid);
}
function inViewport(grid,t){
 const v=grid.viewport;
 // Legacy window-relative layouts have no reliable clipping information.
 if(!v||grid.coordinates!=='content')return true;
 const top=t.y-grid.scrollTop;return t.x<v.width&&t.x+t.width>0&&top<v.height&&top+t.height>0;
}
function primeAllowed(grid,t){
 return grid.mode==='saver'&&!grid.overlay&&!(grid.captureAfter>performance.now())&&!!grid.viewport&&
  grid.coordinates==='content'&&!!t&&!t.live&&inViewport(grid,t);
}
async function prime(controller,grid,id,r,wc,valid){
 if(r.gridPrimed===wc||r.gridPrimeAt&&Date.now()-r.gridPrimeAt<PRIME_RETRY||!primeAllowed(grid,grid.tiles.get(id)))return null;
 const view=r.view;r.gridPrimeAt=Date.now();let image=null,canceled=false;
 const restore=()=>{
  if(!wc.isDestroyed()&&controller.runtimes.get(id)===r&&r.view===view)setPageVisible(view,r.gridApplied?.visible===true);
 };
 const cancel=()=>{
  grid.primes.delete(cancel);
  canceled=true;
  r.gridPrimeAt=0;
  restore();
 };
 (grid.primes??=new Set()).add(cancel);
 try{
  // Hidden tiles can have an old position after a filter or reorder.
  const {x,y,width,height}=grid.tiles.get(id);
  if(r.gridBounds&&(r.gridBounds.x!==x||r.gridBounds.y!==y)){
   view.setBounds({x,y,width,height});
   r.gridBounds={x,y,width,height};
  }
  setPageVisible(view,true);
  for(const end=Date.now()+PRIME_WAIT;!canceled&&valid()&&Date.now()<end;){
   const shot=await wc.capturePage(undefined,{stayHidden:true});
   if(canceled||!valid())break;
   if(!shot.isEmpty()){image=shot;break;}
   await sleep(30);
  }
 }finally{
  grid.primes.delete(cancel);
  if(!canceled&&controller.grid===grid)restore();
 }
 if(image)r.gridPrimed=wc;return image;
}
async function capture(controller,grid){
 const win=controller.window;
 const epoch=grid.captureEpoch;
 const current=()=>controller.grid===grid&&grid.captureEpoch===epoch&&!controller.disposing;
 const visible=()=>!win||(!win.isDestroyed()&&!win.isMinimized()&&win.isVisible());
 if(!current()||!visible())return {};
 // The renderer may already be idle when a busy main thread applies the
 // final position. Keep this one request until that position is quiet.
 // A new scroll, minimize or layout change invalidates it, not a retry loop.
 while(grid.captureAfter>performance.now()){
  await sleep(Math.ceil(grid.captureAfter-performance.now()));
  if(!current()||!visible())return {};
 }
 let sf=1;try{sf=require('electron').screen.getDisplayMatching(controller.window.getBounds()).scaleFactor||1;}catch{}
 const out={},vp=require('./viewport.cjs'),screen=controller.screenSize(),base=controller.gridBase();
 // Do not request or encode a bitmap for an offscreen cell. This only
 // filters preview work. Page timers, rendering and visibility are untouched.
 const tiles=[...grid.tiles].filter(([,tile])=>inViewport(grid,tile));
 let next=0;
 async function worker(){while(current()&&next<tiles.length){const [id,t]=tiles[next++],r=controller.runtimes.get(id),wc=r?.view?.webContents;
  const valid=()=>current()&&controller.runtimes.get(id)===r&&r?.status==='running'&&r.view?.webContents===wc&&!wc.isDestroyed()&&grid.tiles.has(id);
  if(!wc||!valid()||(!r.gridCapture&&r.gridThumbAt&&Date.now()-r.gridThumbAt<10000))continue;
  try{let image=await wc.capturePage(undefined,{stayHidden:true});if(!valid())continue;if(image.isEmpty())image=await prime(controller,grid,id,r,wc,valid);if(!image||!valid()||image.isEmpty())continue;
   const {width:W,height:H}=image.getSize(),m=vp.tileMetrics(r.environment,t,base,screen),dpr=r.environment.scale||sf,cw=Math.max(1,Math.min(W,Math.round(m.width*m.scale*dpr))),ch=Math.max(1,Math.min(H,Math.round(m.height*m.scale*dpr)));
   if(cw<W-1||ch<H-1)image=image.crop({x:0,y:0,width:cw,height:ch});const width=Math.min(image.getSize().width,Math.round(t.width*Math.min(2,sf)));
   out[id]='data:image/jpeg;base64,'+image.resize({width,quality:'good'}).toJPEG(72).toString('base64');r.gridThumbAt=Date.now();
  }catch{} // Closing one page must not abort the remaining thumbnails.
 }}
 await Promise.all([worker(),worker()]);return current()?out:{};
}
module.exports={capture,primeAllowed,cancelCapture,onScroll};
