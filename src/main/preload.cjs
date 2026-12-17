'use strict';
const {contextBridge,ipcRenderer}=require('electron');
// Apply ordered IPC deltas once, before crossing the isolated-world bridge.
// Legacy subscribers still receive a full snapshot. Small widgets subscribe
// only to their own fields to avoid copying the entire library per event.
let latest;
const subscribers = new Set();
function publish(changes,titles) {
 for (const {callback,fields} of subscribers) {
  try {
   if (fields === 'patches') callback(titles?{tabTitles:titles}:changes);
   else if (fields === 'delta') callback(changes);
   else if (Array.isArray(fields)) {
    if (!fields.some(key => Object.hasOwn(changes,key))) continue;
    callback(Object.fromEntries(fields.map(key => [key,latest[key]])));
   } else callback(latest);
  } catch (error) { console.error('Control state subscriber failed',error.name); }
 }
}
ipcRenderer.on('core:state',(_event,state)=>{latest=state;publish(state);});
ipcRenderer.on('core:state-delta',(_event,{changes,updates,titles})=>{
 if (!latest) return;
 if (titles) {
  changes.instances=latest.instances.slice();
  for (const {index,id,title,changes:parts} of titles) {
   const old=changes.instances[index];
   if(old?.id!==id)continue;
   const values=new Map(parts);
   const tabs=old.tabs.map(tab=>values.has(tab.id)?{...tab,title:values.get(tab.id)}:tab);
   changes.instances[index]={...old,title,tabs};
  }
 }
 if (updates) {
  changes.instances = latest.instances.slice();
  for (const [i,row] of updates) changes.instances[i]=row;
 }
 latest={...latest,...changes};
 publish(changes,titles);
});
function onState(callback,fields) {
 const entry={callback,fields};
 subscribers.add(entry);
 return ()=>subscribers.delete(entry);
}
const request=(action,payload={})=>ipcRenderer.invoke('core:request',{action,...payload});
function onGridWheel(callback){
 const listener=(_event,wheel)=>callback(wheel);
 ipcRenderer.on('core:grid-wheel',listener);
 return ()=>ipcRenderer.removeListener('core:grid-wheel',listener);
}
function onGridPosition(callback){
 const listener=(_event,position)=>callback(position);
 ipcRenderer.on('core:grid-position',listener);
 return ()=>ipcRenderer.removeListener('core:grid-position',listener);
}
contextBridge.exposeInMainWorld('facet',Object.freeze({request,onGridWheel,onGridPosition,onWindowVisibility(callback){const listener=(_event,visible)=>callback(visible===true);ipcRenderer.on('core:window-visibility',listener);return ()=>ipcRenderer.removeListener('core:window-visibility',listener);},onUpdate(callback){const listener=(_event,value)=>callback(value);ipcRenderer.on('core:update',listener);return ()=>ipcRenderer.removeListener('core:update',listener);},scrollGrid(payload){ipcRenderer.send('core:grid-scroll',payload);},onGridResync(callback){const listener=(_event,revision)=>callback(revision);ipcRenderer.on('core:grid-resync',listener);return ()=>ipcRenderer.removeListener('core:grid-resync',listener);},onState,onNewInstance(callback){const listener=()=>callback();ipcRenderer.on('core:new-instance',listener);return ()=>ipcRenderer.removeListener('core:new-instance',listener);},onFocusAddress(callback){const listener=(_event,value)=>callback(value);ipcRenderer.on('core:focus-address',listener);return ()=>ipcRenderer.removeListener('core:focus-address',listener);},onExternalFocus(callback){const listener=(_event,value)=>callback(value);ipcRenderer.on('core:external-focus',listener);return ()=>ipcRenderer.removeListener('core:external-focus',listener);},onOverlay(callback){const listener=(_event,message)=>callback(message);ipcRenderer.on('core:overlay',listener);return ()=>ipcRenderer.removeListener('core:overlay',listener);},onGridZoomOverlay(callback){const listener=(_event,message)=>callback(message);ipcRenderer.on('core:grid-zoom-overlay',listener);return ()=>ipcRenderer.removeListener('core:grid-zoom-overlay',listener);},updateGridZoomMetrics(payload){ipcRenderer.send('core:grid-zoom-metrics',payload);},onPageFind(callback){const result=(_event,value)=>callback({type:'result',...value}),open=(_event,value)=>callback({type:'open',...value});ipcRenderer.on('core:page-find',result);ipcRenderer.on('core:page-find-open',open);return ()=>{ipcRenderer.removeListener('core:page-find',result);ipcRenderer.removeListener('core:page-find-open',open);};}}));
