'use strict';

// Emulation is scoped to one WebContents. A tab can leave the grid with a
// metrics command still pending, then be reselected after another tab resized.
// Keep its queue and the last applied presentation with the native view.
const states=new WeakMap();
function select(runtime,view){
 const state=states.get(view);
 runtime.viewportKey=state?.key??null;
 runtime.viewportTiled=state?.tiled??false;
 runtime.viewportWork=state?.work??null;
}
function apply(runtime,{metrics,tile,send,temporary=false},changed){
 const view=runtime.view,wc=view.webContents;
 const tab=runtime.tabs?.get(runtime.activeTabId);
 let state=states.get(view);
 if(!state){
  state={key:null,tiled:false,work:null,pending:null};
  states.set(view,state);
 }
 const key=(tile?'tile:':temporary?'temporary:':'')+JSON.stringify(metrics);
 if(!state.work&&key===runtime.viewportKey)return;
 // Even a return to the last applied key matters if a different command is
 // currently in flight. Keep only the newest request for this particular tab.
 state.pending={key,metrics,tile,send,temporary};
 if(state.work)return;
 const current=()=>runtime.view===view&&!wc.isDestroyed();
 state.work=Promise.resolve().then(async()=>{
  try{
   while(state.pending&&!wc.isDestroyed()){
    const next=state.pending;
    state.pending=null;
    if(state.key===next.key&&(!current()||runtime.viewportKey===next.key))continue;
    try{
     if(next.send||next.temporary){
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride',next.metrics);
      // This tab now owns explicit grid/environment metrics. Its old
      // temporary startup override must never clear them on window restore.
      if(tab?.view===view){
       if(next.temporary)tab.backgroundViewport=true;
       else delete tab.backgroundViewport;
      }
     }else if(state.tiled)await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
     state.tiled=next.tile;
     state.key=next.key;
    }catch{
     state.key=null;
    }
    if(current()){
     runtime.viewportTiled=state.tiled;
     runtime.viewportKey=state.key;
     changed(runtime,wc);
    }
   }
  }finally{
   // Release the queue in the same turn as its last check for pending work.
   state.work=null;
   if(runtime.view===view)runtime.viewportWork=null;
  }
 });
 runtime.viewportWork=state.work;
}
module.exports={select,apply};
