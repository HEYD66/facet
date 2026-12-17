'use strict';
const assert=require('node:assert/strict');
module.exports=async function checkTitleCost({win,c,ui,ids,measurements,wait,sleep,ok}){
 const id=ids[0],r=c.runtimes.get(id);
 const pages=[...r.tabs.values(),...ids.slice(1,4).map(id=>c.runtimes.get(id).tabs.get('active'))];
 const before=await Promise.all(pages.map(t=>t.view.webContents.executeJavaScript('performance.timeOrigin')));
 const send=win.webContents.send,snapshot=c.snapshot;
 const rows=measurements.titles=[];
 let count=null;
 try{
  win.webContents.send=function(name,...args){
   if(count&&name.startsWith('core:state')){
    count.messages++;
    count.bytes+=Buffer.byteLength(JSON.stringify(args));
   }
   return send.call(this,name,...args);
  };
  c.snapshot=function(...args){
   const start=performance.now();
   try{return snapshot.apply(this,args);}finally{
    if(count){count.snapshots++;count.snapshotMs+=performance.now()-start;}
   }
  };
  for(const mode of ['grid','browser']){
   if(mode==='browser'){
    await ui('route("browser",'+JSON.stringify(id)+')');
    await wait(()=>!c.grid&&r.view.getVisible(),'switch to foreground');
   }
   await sleep(600);
   await ui(`(()=>{
    window.titleCounters={paints:0,layouts:0,legacy:0};
    const oldRender=render,oldLayout=gridSendLayout;
    const stop=bridge.onState(next=>{
     titleCounters.legacy++;
     window.legacyTitleState=next.instances[0].tabs.map(t=>t.title);
    });
    window.stopTitleProbe=()=>{stop();render=oldRender;gridSendLayout=oldLayout;};
    window.firstTitleButton=document.querySelector('.browser-tab-select');
    render=function(...args){titleCounters.paints++;return oldRender(...args);};
    gridSendLayout=function(...args){titleCounters.layouts++;return oldLayout(...args);};
   })()`);
   count={mode,messages:0,bytes:0,snapshots:0,snapshotMs:0};
   await Promise.all(pages.map((t,i)=>t.view.webContents.executeJavaScript(`(async()=>{
    for(let j=0;j<20;j++){
     document.title='Title-${mode}-${i}-'+j;
     await new Promise(resolve=>setTimeout(resolve,95));
    }
   })()`)));
   const expected=pages.map((_,i)=>'Title-'+mode+'-'+i+'-19');
   await wait(()=>ui(`(()=>{
    const list=state.instances;
    return JSON.stringify([...list[0].tabs.map(t=>t.title),...list.slice(1,4).map(x=>x.title)])===${JSON.stringify(JSON.stringify(expected))};
   })()`),'title state updated',110);
   await sleep(120);
   const controls=await ui(`(()=>{
    const buttons=[...document.querySelectorAll('.browser-tab-select')];
    const sameButton=buttons[0]===window.firstTitleButton;
    const labels=buttons.map(b=>b.lastElementChild.textContent);
    stopTitleProbe();
    return {sameButton,labels,legacyTitles:window.legacyTitleState,...titleCounters};
   })()`);
   assert.deepEqual(controls.legacyTitles,expected.slice(0,r.tabs.size));
   if(mode==='browser')assert.deepEqual(controls.labels,expected.slice(0,r.tabs.size));
   count.snapshotMs=Math.round(count.snapshotMs*10)/10;
   const row={...count,paints:controls.paints,layouts:controls.layouts,legacy:controls.legacy,sameButton:controls.sameButton};
   count=null;
   rows.push(row);console.log('TITLE_COST',JSON.stringify(row));
   assert.equal(row.snapshots,0,'title updates must not build full snapshots');
   assert.equal(row.paints,0,'title updates must not repaint the shell');
   assert.equal(row.layouts,0,'title updates must not schedule native geometry');
   if(mode==='browser')assert(controls.sameButton,'keep the original tab button');
   const backend=c.snapshot().instances;
   assert.equal(backend[0].title,expected[0]);
   assert.deepEqual(backend[0].tabs.map(t=>t.title),expected.slice(0,r.tabs.size));
   assert.equal(backend[0].activeTabId,'active');
  }
  const after=await Promise.all(pages.map(t=>t.view.webContents.executeJavaScript('performance.timeOrigin')));
  assert.deepEqual(after,before);
  ok('Background and visible title changes reach native state, control UI, and legacy subscribers without reload');
  const front=pages[0].view.webContents,back=pages[1].view.webContents;
  const checkState=async label=>{
   const expected=c.snapshot().instances[0];
   const selected={tab:expected.activeTabId,title:expected.title,rows:expected.tabs.map(t=>[t.id,t.title,t.url])};
   await wait(()=>ui(`(()=>{
    const x=current(),data={tab:x.activeTabId,title:x.title,rows:x.tabs.map(t=>[t.id,t.title,t.url])};
    const buttons=[...document.querySelectorAll('.browser-tab-select')];
    return JSON.stringify(data)===${JSON.stringify(JSON.stringify(selected))}&&
     buttons.length===x.tabs.length&&buttons.every((b,i)=>b.dataset.browserTab===x.tabs[i].id&&
      b.lastElementChild.textContent===(x.tabs[i].title||x.tabs[i].url)&&
      b.nextElementSibling.getAttribute('aria-label')==='关闭 '+(x.tabs[i].title||'网页标签'));
   })()`),label);
  };
  const literal='<em>raw & "quoted"</em>';
  await ui(`(()=>{const e=document.querySelector('#addressField');e.focus();e.value='preserve editing';e.setSelectionRange(2,8);})()`);
  await front.executeJavaScript('document.title='+JSON.stringify(literal));
  await wait(()=>r.title===literal,'document title event');
  await checkState('untrusted title rendered as text');
  assert(await ui(`(()=>{const e=document.querySelector('#addressField');return e.value==='preserve editing'&&e.selectionStart===2&&e.selectionEnd===8&&!document.querySelector('.browser-tab em');})()`));
  await back.executeJavaScript('document.title="before tab switch"');
  await c.activateTab(id,pages[1].id);
  await checkState('title and tab activation');
  await back.executeJavaScript('document.title="before same document navigation";history.pushState({},"","#fixture");document.title="after navigation"');
  await wait(()=>r.url.endsWith('#fixture')&&r.title==='after navigation','navigation received');
  await checkState('same-document navigation alongside title change');
  await back.executeJavaScript('document.title="just before close"');
  await c.closeTab(id,pages[1].id);
  await checkState('closed tab cannot reappear on a delayed title update');
  assert.equal(await front.executeJavaScript('performance.timeOrigin'),before[0]);
  ok('Address edits, literal title text and tab ownership survive navigation, activation and closure');
 }finally{
  c.snapshot=snapshot;
  win.webContents.send=send;
  await ui('window.stopTitleProbe?.()').catch(()=>{});
 }
};
