'use strict';
// The isolated test host owns all tiles. No Electron API is exposed to the pages.
const {ipcRenderer,sharedTexture}=require('electron');
const send=(index,event)=>ipcRenderer.send('projection:input',index,event);
const slots=[];
sharedTexture.setSharedTextureReceiver(async ({importedSharedTexture:texture},index)=>{
 let frame;
 try{
  const slot=slots[index];
  if(!slot)return;
  frame=texture.getVideoFrame();
  const {canvas,w,h,ctx}=slot;
  if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
  ctx.drawImage(frame,0,0,w,h);
  canvas.dataset.frames=String(++slot.frames);
 }finally{
  frame?.close();
  texture.release();
 }
});
addEventListener('DOMContentLoaded',()=>{
 const observer=new ResizeObserver(entries=>{
  for(const {target,contentRect} of entries){
   const slot=slots[Number(target.dataset.index)];
   slot.w=Math.max(1,Math.round(contentRect.width*devicePixelRatio));
   slot.h=Math.max(1,Math.round(contentRect.height*devicePixelRatio));
  }
 });
 for(const [index,canvas] of document.querySelectorAll('canvas').entries()){
  canvas.dataset.index=String(index);
  slots[index]={canvas,ctx:canvas.getContext('2d',{alpha:false}),w:canvas.width,h:canvas.height,frames:0};
  observer.observe(canvas);
  const prioritize=()=>ipcRenderer.send('projection:priority',index);
  canvas.addEventListener('pointerenter',prioritize);
  canvas.addEventListener('pointerleave',()=>ipcRenderer.send('projection:priority',-1));
  const editor=document.createElement('textarea');
  editor.style.cssText='position:fixed;opacity:0;pointer-events:none;width:1px;height:1px;padding:0;border:0';
  editor.tabIndex=-1;
  document.body.append(editor);
  const commit=()=>{
   const text=editor.value;
   editor.value='';
   if(text)send(index,{type:'commit',text});
  };
  editor.addEventListener('input',e=>{if(!e.isComposing)commit();});
  editor.addEventListener('compositionend',()=>queueMicrotask(commit));
  const map=e=>{
   const rect=canvas.getBoundingClientRect();
   const w=Number(canvas.dataset.width),h=Number(canvas.dataset.height);
   return {
    x:Math.max(0,Math.min(w-1,Math.floor((e.clientX-rect.left)*w/rect.width))),
    y:Math.max(0,Math.min(h-1,Math.floor((e.clientY-rect.top)*h/rect.height)))
   };
  };
  const pointer=e=>{
   if(e.type==='pointerdown'){
    e.preventDefault();
    editor.style.left=e.clientX+'px';editor.style.top=e.clientY+'px';
    editor.focus({preventScroll:true});
    canvas.setPointerCapture(e.pointerId);
   }
   const type=({pointerdown:'mouseDown',pointerup:'mouseUp',pointermove:'mouseMove',pointercancel:'mouseUp'})[e.type];
   send(index,{type,...map(e),button:'left',clickCount:1,modifiers:e.buttons&1?['leftButtonDown']:[]});
  };
  for(const type of ['pointerdown','pointermove','pointerup','pointercancel'])canvas.addEventListener(type,pointer);
  canvas.addEventListener('wheel',e=>{
   if(document.activeElement!==editor)return;
   e.preventDefault();
   send(index,{type:'mouseWheel',...map(e),deltaX:-e.deltaX,deltaY:-e.deltaY,canScroll:true});
  },{passive:false});
  for(const type of ['keydown','keyup'])editor.addEventListener(type,e=>{
   if(e.isComposing||e.keyCode===229||!/^[a-z0-9]$/i.test(e.key))return;
   e.preventDefault();
   send(index,{type:type==='keydown'?'keyDown':'keyUp',keyCode:e.key});
   if(type==='keydown')send(index,{type:'char',keyCode:e.key});
  });
 }
 document.body.dataset.ready='yes';
});
