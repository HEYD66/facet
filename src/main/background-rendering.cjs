'use strict';
// Electron 44 on Windows may pause compositor frames after native minimization
// or a new RenderWidget, even though getBackgroundThrottling() remains false.
// Reapply that same native policy; never replace the page's animation functions.
function resume(contents) {
 if (!contents || contents.isDestroyed()) return;
 contents.setBackgroundThrottling(false);
}
function setPageVisible(view,visible){
 if(!view||view.webContents.isDestroyed())return;
 view.setVisible(visible);
 resume(view.webContents);
}
// Viz can throttle undrawn surfaces independently of backgroundThrottling.
// Keep a minimal compositor consumer on the tab's existing debugger session.
// Skip frames in Chromium before encoding, never subscribe to native bitmaps.
// A debugger session is scoped to one WebContents and ends on its destruction.
async function startDrawing(session){
 const guard=(_event,method,_params,sessionId)=>{
  if(sessionId||method!=='Page.screencastFrame')return;
  session.removeListener('message',guard);
  session.sendCommand('Page.stopScreencast').catch(()=>{});
 };
 session.on('message',guard);
 try{
  await session.sendCommand('Page.startScreencast',{maxWidth:2,maxHeight:2,everyNthFrame:2147483647});
 }catch(error){
  session.removeListener('message',guard);
  throw error;
 }
}
// Run only on the local seed document, after applying layout metrics and
// before navigating. With a 0x0 surface Chromium starts a 500x500 consumer
// despite the 2x2 limit. The skipped frames never trigger its size correction.
// Supply a tiny surface for setup only; leave the page's CSS metrics alone.
async function prepareDrawing(contents,emptySurface,bounds){
 if(process.platform!=='win32'||contents.isDestroyed())return;
 const session=contents.debugger;
 if(!session.isAttached())return;
 let temporary=false;
 if(emptySurface){
  try{
   await session.sendCommand('Emulation.setVisibleSize',{width:2,height:2});
   temporary=true;
  }catch{} // Chromium versions without this command still need continuous drawing.
 }
 try{
  await startDrawing(session);
  return true;
 }catch{
  return false;
 }finally{
  if(temporary&&!contents.isDestroyed()){
   try{
    await session.sendCommand('Emulation.setVisibleSize',{width:0,height:0});
   }catch{
    // Never navigate with a temporary surface if Chromium rejected the reset.
    await session.sendCommand('Emulation.setVisibleSize',{width:bounds.width,height:bounds.height});
   }
  }
 }
}
function restoreViewport(window,runtime,tab){
 const view=tab?.view,contents=view?.webContents;
 // A hidden RenderWidget may still report 0x0 after restore even with nonzero
 // View bounds. Retain its temporary metrics until that tab is actually shown.
 if(!tab?.backgroundViewport||!contents||contents.isDestroyed()||runtime.view!==view||!view.getVisible()||runtime.viewportTiled||window.isDestroyed()||window.isMinimized()||!window.isVisible()||tab.backgroundViewportClearing)return;
 if(runtime.viewportWork){
  scheduleViewportRestore(window,runtime,tab);
  return;
 }
 const bounds=view.getBounds();if(bounds.width<1||bounds.height<1)return;
 tab.backgroundViewportClearing=true;
 contents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').then(()=>{delete tab.backgroundViewport;}).catch(()=>{}).finally(()=>{delete tab.backgroundViewportClearing;});
}
function scheduleViewportRestore(window,runtime,tab){
 if(!tab?.backgroundViewport||tab.backgroundViewportTimer)return;
 tab.backgroundViewportTimer=setTimeout(()=>{delete tab.backgroundViewportTimer;restoreViewport(window,runtime,tab);},100);tab.backgroundViewportTimer.unref?.();
}
function install(window, runtimes) {
 let pending;
 const refresh = () => {
  if (window.isDestroyed()) return;
  resume(window.webContents);
  for (const runtime of runtimes.values()) {
   for (const popup of runtime.popups || []) if (!popup.isDestroyed()) resume(popup.webContents);
   for (const tab of runtime.tabs?.values() || []) {
    const contents=tab.view?.webContents;
    resume(contents);
    restoreViewport(window,runtime,tab);
   }
  }
 };
 const changed = () => {clearTimeout(pending);pending=setTimeout(refresh,100);};
 const events=['minimize','hide','restore','show'];
 for(const event of events)window.on(event,changed);
 const dispose=() => {clearTimeout(pending);for(const event of events)window.removeListener(event,changed);window.removeListener('closed',dispose);};
 window.once('closed',dispose);return dispose;
}
module.exports={resume,install,scheduleViewportRestore,setPageVisible,prepareDrawing};
