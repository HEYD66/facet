'use strict';

// On Windows the gaps in the native grid receive WM_MOUSEWHEEL on the
// top-level HWND. The control renderer underneath never sees that event.
const WM_MOUSEWHEEL=0x020a;
const PRESS_MESSAGES=[0x0201,0x0204,0x0207]; // left, right and middle button down
const MK_SHIFT=4, MK_CONTROL=8;
// Full layouts replace the tile map. Position-only updates can change the
// saver focus tile's live flag, so keep references rather than copying it.
const wheelLayouts=new WeakMap();
function wheelLayout(tiles){
 let layout=wheelLayouts.get(tiles);
 if(layout)return layout;
 const columns=new Map();
 layout={columns,zoom:false};
 for(const tile of tiles.values()){
  if(tile.zoom){layout.zoom=true;break;}
  let column=columns.get(tile.x);
  if(!column)columns.set(tile.x,column={x:tile.x,right:tile.x,tiles:[]});
  column.right=Math.max(column.right,tile.x+tile.width);
  column.tiles.push(tile);
 }
 wheelLayouts.set(tiles,layout);
 return layout;
}
function gridWheelAt(grid,point,canvasY,delta,keys,contentBounds,beforeHit){
 const v=grid?.viewport;
 if(!v||grid.coordinates!=='content'||grid.overlay||grid.zoomOverlay||!delta||
    (keys&(MK_CONTROL|MK_SHIFT)))return null;
 const x=point.x-v.x,y=point.y-v.y;
 const inViewport=x>=0&&y>=0&&x<v.width&&y<v.height;
 if(inViewport&&grid.scrollHeight<=v.height)return null;
 // A focused native child can also swallow wheel messages over the chrome.
 // The renderer can identify which outer regions own their own scrollbars.
 if(!inViewport&&(!contentBounds||point.x<0||point.y<0||
    point.x>=contentBounds.width||point.y>=contentBounds.height))return null;
 const layout=wheelLayout(grid.tiles);
 if(layout.zoom)return null;
 if(inViewport){
  for(const column of layout.columns.values()){
   if(x<column.x||x>=column.right)continue;
   // The DOM can already show a header where a native page was (or vice
   // versa). Synchronize only over page columns, never over outer UI or gaps.
   if(beforeHit){canvasY=beforeHit();beforeHit=null;}
   const pageY=y-canvasY;
   for(const tile of column.tiles){
    if(tile.live&&x<tile.x+tile.width&&pageY>=tile.y&&pageY<tile.y+tile.height)return null;
   }
  }
 }
 return {revision:grid.revision,x:point.x,y:point.y,deltaY:-delta*100/120};
}
// Deliver the first notch immediately. Merge only consecutive deltas for
// the same hit point in one event loop turn. Reversals must keep their order
// because the scroll position is clamped at both ends.
function wheelBatch(send){
 let task=null,previous=null,pending=null;
 function flush(){
  const next=pending;
  pending=null;
  if(next)send(next);
 }
 function push(wheel){
  if(!wheel){flush();previous=null;return;}
  if(previous&&previous.revision===wheel.revision&&previous.x===wheel.x&&previous.y===wheel.y&&
     Math.sign(previous.deltaY)===Math.sign(wheel.deltaY)){
   if(pending)pending.deltaY+=wheel.deltaY;
   else pending={...wheel};
  }else{
   flush();
   send(wheel);
  }
  previous=wheel;
  if(!task)task=setImmediate(()=>{task=null;previous=null;flush();});
 }
 function cancel(){
  if(task)clearImmediate(task);
  task=previous=pending=null;
 }
 return {push,cancel};
}
function installGridWheel(win,controller,beforeInput){
 if(process.platform!=='win32'||!win.hookWindowMessage)return ()=>{};
 const {screen}=require('electron');
 const batch=wheelBatch(wheel=>{
  if(controller.grid?.revision!==wheel.revision||controller.disposing||win.isDestroyed()||win.webContents.isDestroyed())return;
  win.webContents.send('core:grid-wheel',wheel);
 });
 const syncCanvasY=()=>{
  beforeInput();
  return controller.gridCanvas.getBounds().y;
 };
 win.hookWindowMessage(WM_MOUSEWHEEL,(w,l)=>{
  const {grid,gridCanvas}=controller;
  if(!grid?.viewport||!gridCanvas||controller.disposing||win.isDestroyed()||win.webContents.isDestroyed())return;
  const cursor=screen.screenToDipPoint({x:l.readInt16LE(0),y:l.readInt16LE(2)});
  const origin=win.getContentBounds();
  const point={x:cursor.x-origin.x,y:cursor.y-origin.y};
  const wheel=gridWheelAt(grid,point,0,w.readInt16LE(2),w.readUInt16LE(0),origin,syncCanvasY);
  batch.push(wheel);
 });
 // Native input is routed before the next setImmediate or animation tick.
 // Commit any queued offset first so a press cannot hit the previous row.
 const press=()=>{
  if(controller.grid?.viewport&&!controller.disposing&&!win.isDestroyed())beforeInput();
 };
 for(const msg of PRESS_MESSAGES)win.hookWindowMessage(msg,press);
 return ()=>{
  batch.cancel();
  if(!win.isDestroyed())for(const msg of [WM_MOUSEWHEEL,...PRESS_MESSAGES])win.unhookWindowMessage(msg);
 };
}
module.exports={installGridWheel,gridWheelAt,wheelBatch};
