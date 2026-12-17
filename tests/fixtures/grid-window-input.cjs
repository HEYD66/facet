'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');

// Exercise only the isolated stress-test window. The standard Windows suite
// sends messages to its HWND without moving the desktop pointer.
module.exports=async function checkGridInput({win,c,ui,ids,measurements,wait,sleep,ok}){
 const systemMouse=process.env.FACET_GRID_MOUSE==='1',messageOnly=process.env.FACET_GRID_MOUSE==='message';
 await ui("gridPrefs.filter='running';render(true)");
 if(systemMouse){win.setAlwaysOnTop(true);win.show();win.focus();win.moveTop();}
 await sleep(700);
 let driver,replies;
 if(systemMouse||messageOnly){
  driver=require('node:child_process').spawn('pwsh.exe',['-NoProfile','-File',path.join(__dirname,'grid-window-input.ps1'),String(win.getNativeWindowHandle().readUInt32LE()),String(process.pid),...(messageOnly?['-MessageOnly']:[])],{windowsHide:true,stdio:['pipe','pipe','inherit']});
  replies=require('node:readline').createInterface({input:driver.stdout})[Symbol.asyncIterator]();
  win.once('closed',()=>driver.stdin.end());
 }
 async function mouse(selector,wheel=0,forceNative=false){
  const point=await ui(`(()=>{
   const area=document.querySelector('#content').getBoundingClientRect();
   const r=Array.from(document.querySelectorAll(${JSON.stringify(selector)}),e=>e.getBoundingClientRect()).find(b=>
    !${selector.startsWith('.grid-')||selector.startsWith('[data-grid-')}||(b.y+b.height/2>area.top&&b.y+b.height/2<area.bottom));
   if(!r)throw Error('No visible target for '+${JSON.stringify(selector)});
   const x=${selector==='.grid-tile'} ? r.right+5 : r.x+r.width/2;
   return {x:Math.round(x),y:Math.round(r.y+r.height/2),scale:devicePixelRatio};
  })()`);
  const {scale,...pos}=point;
  if(!systemMouse&&(!messageOnly||!forceNative&&['#workspaceHead','#sidebar','.app > .footer','.titlebar .brand','#tabs'].includes(selector))){
   win.webContents.sendInputEvent({...pos,type:'mouseMove'});
   if(wheel)win.webContents.sendInputEvent({...pos,type:'mouseWheel',deltaY:wheel,deltaX:0,canScroll:true});
   else for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({...pos,type,button:'left',clickCount:1});
   await sleep(600);return;
  }
  const x=Math.round(pos.x*scale),y=Math.round(pos.y*scale);
  if(systemMouse&&!win.isFocused())await wait(()=>win.isFocused(),'unobstructed test window',120);
  const action=typeof wheel==='string'?wheel:wheel<0?'down':wheel>0?'up':'click';
  driver.stdin.write(JSON.stringify({x,y,action})+'\n');
  const reply=await replies.next();
  if(reply.value!=='ok')throw Error(selector+': '+(reply.value||'input helper exited'));
  await sleep(350);
  if(wheel)console.log('WHEEL_TRACE',selector,await top());
 }
 const results={};
 const top=()=>ui('Math.round(document.querySelector("#content").scrollTop)');
 const atTop=async()=>{
  await ui('document.querySelector("#content").scrollTop=0');
  await wait(()=>c.grid.scrollTop===0&&c.gridCanvas.getBounds().y===0,'grid top');
 };
 async function pacedScroll(mode){
  await atTop();
  await wait(()=>c.grid.mode===mode,'mode '+mode);
  const max=await ui('document.getElementById("content").scrollHeight-document.getElementById("content").clientHeight');
  const revision=c.grid.revision;
  const focus=mode==='saver'?c.runtimes.get(c.grid.saverFocus):null;
  if(mode==='saver')assert(focus?.view.getVisible(),'focused tile starts visible');
  await mouse('.grid-tile','paced');
  const distance=await top();
  await wait(()=>c.grid.scrollTop===distance&&-c.gridCanvas.getBounds().y===distance,'paced scroll synced');
  if(focus){
   assert.equal(focus.view.getVisible(),false,'clipped focus shows a preview');
   assert.equal(focus.view.webContents.getBackgroundThrottling(),false);
  }
  await mouse('.grid-tile','pacedUp');
  const remaining=await top();
  console.log('PACED',JSON.stringify({mode,distance,remaining,max,layouts:c.grid.revision-revision}));
  results[mode+'Paced']=Math.abs(distance-Math.min(max,300))<=1&&remaining===0;
  assert.equal(c.grid.revision,revision,'scroll alone should not rebuild the grid');
  if(focus)await wait(()=>focus.view.getVisible()&&focus.gridApplied.visible,'focus restored');
  await atTop();
 }
 assert(await ui('gridPrefs.filter==="running"&&gridPrefs.mode==="live"'));
 await mouse('[data-grid-filter=all]');results.all=await ui('gridPrefs.filter==="all"');
 await mouse('[data-grid-filter=running]');results.running=await ui('gridPrefs.filter==="running"');
 await mouse('[data-grid-mode=saver]');results.saver=await ui('gridPrefs.mode==="saver"');
 await wait(()=>c.grid.mode==='saver','thumbnail grid');
 const beforePreview=await top();
 await mouse('.grid-tile:not(.focused) .grid-body',-120);
 const previewDelta=await top()-beforePreview;
 results.previewScroll=messageOnly?Math.abs(previewDelta-100)<=1:previewDelta>0;
 await wait(async()=>c.grid.scrollTop===await top()&&-c.gridCanvas.getBounds().y===await top(),'preview scroll synced');
 await atTop();
 if(messageOnly){
  await pacedScroll('saver');
  const focus=c.runtimes.get(c.grid.saverFocus);
  const visibility=[];
  const show=focus.view.setVisible.bind(focus.view);
  focus.view.setVisible=visible=>{
   if(visible)visibility.push([c.gridCanvas.getBounds().y,c.grid.scrollTop]);
   return show(visible);
  };
  await ui(`(async()=>{
   while(gridInFlight)await new Promise(requestAnimationFrame);
   gridInFlight=true;
   try{
    gridSendLayout(true);
    await new Promise(requestAnimationFrame);
    const e=document.getElementById('content');
    e.scrollTop=260;
    gridOnScroll(e);
    if(gridPending?.action!=='grid-layout'||gridPending.payload.grid.scrollTop!==260)throw Error('pending position missing');
   }finally{gridInFlight=false;gridFlush();}
  })()`);
  await wait(()=>c.grid.scrollTop===260,'queued thumbnail layout');
  results.queuedFocusHidden=!focus.view.getVisible()&&!focus.gridApplied.visible;
  await atTop();
  await wait(()=>focus.view.getVisible()&&focus.gridApplied.visible,'queued focus restored');
  focus.view.setVisible=show;
  assert(visibility.length&&visibility.every(([y,offset])=>y===-offset),'focus must reappear at current canvas offset');
 }
 await ui(`(()=>{
  window.fixtureModeInput=[];
  for(const type of ['pointerdown','pointerup','click'])document.addEventListener(type,e=>{
   const button=e.target.closest('[data-grid-mode]');
   fixtureModeInput.push([type,button?.dataset.gridMode||e.target.tagName,e.clientX,e.clientY,document.getElementById('content').scrollTop]);
  },{capture:true,once:true});
 })()`);
 const modeState={focused:win.isFocused(),visible:win.isVisible(),canvasY:c.gridCanvas.getBounds().y,viewport:c.grid.viewport.y};
 await mouse('[data-grid-mode=live]');
 try{
  await wait(()=>c.grid.mode==='live','live grid');
  results.live=await ui('gridPrefs.mode==="live"');
 }finally{
  console.log('MODE_INPUT',JSON.stringify({modeState,main:c.grid?.mode,renderer:await ui('({mode:gridPrefs.mode,pending:gridPending?.action,inFlight:gridInFlight,events:fixtureModeInput})')}));
 }
 const edgeCases=await ui(`(()=>{
  const head=document.getElementById('workspaceHead'),sidebar=document.getElementById('sidebar'),content=document.getElementById('content');
  const send=(el,init={})=>el.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:12,...init}));
  content.scrollTop=0;
  const untouched=[{ctrlKey:true},{shiftKey:true},{metaKey:true},{altKey:true},{deltaX:30}].every(init=>send(head,init))&&content.scrollTop===0;
  const field=document.createElement('input');head.append(field);
  const form=send(field)&&content.scrollTop===0;field.remove();
  const dialog=document.createElement('dialog');document.body.append(dialog);dialog.show();
  const overlay=send(head)&&content.scrollTop===0;dialog.close();dialog.remove();
  const spacer=document.createElement('div');spacer.style.flex='0 0 200vh';sidebar.append(spacer);
  sidebar.scrollTop=0;
  const local=send(sidebar)&&content.scrollTop===0;
  spacer.remove();
  for(let i=0;i<6;i++)send(head,{cancelable:i===0});
  const burst=Math.abs(content.scrollTop-72)<2;
  content.scrollTop=0;
  return {untouched,form,overlay,local,burst};
 })()`);
 Object.assign(results,edgeCases);
 console.log('BUTTONS',JSON.stringify(results));
 await mouse('#workspaceHead',-120);results.heading=await top()>0;
 await mouse('#workspaceHead',120);results.reverse=await top()===0;
 await mouse('.titlebar .brand',-120);results.titlebar=await top()>0;
 await atTop();
 const overflow=await ui(`(()=>{
  const tabs=document.getElementById('tabs');
  tabs.scrollLeft=0;
  return tabs.scrollWidth>tabs.clientWidth;
 })()`);
 await mouse('#tabs',-120);
 results.tabStrip=overflow?await top()===0&&await ui('document.getElementById("tabs").scrollLeft>0'):await top()>0;
 await atTop();
 await ui('const testSide=document.querySelector("#sidebar");testSide.scrollTop=testSide.scrollHeight');
 await mouse('#sidebar',-120);results.sidebar=await top()>0;
 if(messageOnly){
  const nativeOuter={};
  for(const [name,selector] of [['heading','#workspaceHead'],['sidebar','#sidebar'],['footer','.app > .footer'],['brand','.titlebar .brand'],['windowBar','#windowBar']]){
   await atTop();
   await mouse(selector,-120,true);
   const down=await top();
   await mouse(selector,120,true);
   nativeOuter[name]=[down,await top()];
  }
  console.log('WHEEL_TRACE outside',JSON.stringify(nativeOuter));
  results.nativeOuter=Object.values(nativeOuter).every(([down,up])=>Math.abs(down-100)<=1&&up===0);
  await atTop();
  await ui(`(()=>{
   const sidebar=document.getElementById('sidebar');
   const spacer=document.createElement('div');
   spacer.id='long-side-test';
   spacer.style.cssText='min-height:200vh;flex-shrink:0';
   sidebar.append(spacer);
   sidebar.scrollTop=0;
   if(sidebar.scrollHeight<=sidebar.clientHeight)throw Error('No sidebar scroll range');
  })()`);
  await mouse('#sidebar',-120,true);
  const sideDown=await ui('Math.round(document.getElementById("sidebar").scrollTop)');
  results.localNativeSide=Math.abs(sideDown-100)<=1&&await top()===0;
  await mouse('#sidebar','burst',true);
  const pushed=await ui('Math.round(testSide.scrollTop)');
  await mouse('#sidebar','reverseBurst',true);
  const returned=await ui('Math.round(testSide.scrollTop)');
  results.nativeSideBurst=Math.abs(pushed-400)<=1&&Math.abs(returned-100)<=1&&await top()===0;
  await ui('testSide.scrollTop=testSide.scrollHeight');
  await mouse('#sidebar',-120,true);
  results.nativeSideEdge=Math.abs(await top()-100)<=1;
  await ui('document.getElementById("long-side-test").remove();testSide.scrollTop=0');
  await atTop();
  if(overflow){
   await ui('document.getElementById("tabs").scrollLeft=0');
   await mouse('#tabs',-120,true);
   const sideways=await ui('Math.round(document.getElementById("tabs").scrollLeft)');
   await mouse('#tabs',120,true);
   results.nativeStrip=await top()===0&&sideways>0&&await ui('document.getElementById("tabs").scrollLeft===0');
  }
  console.log('WHEEL_TRACE local',JSON.stringify({sideDown,pushed,returned,edge:results.nativeSideEdge,tabs:results.nativeStrip}));
 }
 for(const [key,selector] of [['footer','.app > .footer'],['toolbar','[data-grid-filter=all]'],['tileHead','.grid-tile-head'],['gap','.grid-tile']]){
  await atTop();await sleep(300);
  await mouse(selector,-120);const distance=await top();results[key]=distance>0&&distance<=125;
  await wait(()=>c.grid.scrollTop===distance&&-c.gridCanvas.getBounds().y===distance,'wheel reached '+key);
  if((messageOnly||systemMouse)&&key!=='footer'){
   // The toolbar is already above the viewport after a full notch.
   await mouse(key==='toolbar'?'.grid-tile':selector,120);results[key+'Reverse']=await top()===0;
  }
 }
 await wait(async()=>c.grid.scrollTop===await top()&&-c.gridCanvas.getBounds().y===await top(),'native canvas follows wheel');
 if(messageOnly){
  await pacedScroll('live');
  const send=win.webContents.send;
  const forwarded=[];
  win.webContents.send=function(channel,...args){
   if(channel==='core:grid-wheel')forwarded.push(args[0].deltaY);
   return send.call(this,channel,...args);
  };
  const end=await ui('Math.min(300,document.querySelector("#content").scrollHeight-document.querySelector("#content").clientHeight)');
  await mouse('.grid-tile','burst');
  await wait(async()=>Math.abs(await top()-end)<=1&&c.grid.scrollTop===await top()&&-c.gridCanvas.getBounds().y===await top(),'native high-resolution wheel burst');
  const down=forwarded.splice(0);
  const selected=await ui(`(()=>{
   const area=document.getElementById('content').getBoundingClientRect();
   const bodies=[...document.querySelectorAll('.grid-body')];
   const pick=bodies.findIndex((body,index)=>{
    const rect=body.getBoundingClientRect();
    return index>=3&&rect.top>area.top&&rect.bottom<area.bottom;
   });
   if(pick<0)throw Error('Missing fully visible lower tile');
   return {index:pick,id:bodies[pick].closest('.grid-tile').dataset.gridId};
  })()`);
  const target=c.runtimes.get(selected.id).view.webContents;
  await Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript(`(()=>{
   window.translatedClicks=0;
   window.addEventListener('click',()=>window.translatedClicks++,{once:true});
  })()`)));
  await target.executeJavaScript(`(()=>{
   const field=document.createElement('input');
   field.id='translated';field.style.cssText='position:fixed;left:20%;top:30%;width:60%;height:40%';
   document.body.append(field);
  })()`);
  const selector='.grid-tile:nth-child('+(selected.index+1)+') .grid-body';
  await mouse(selector);
  await mouse(selector,'type');
  const hits=await Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript('window.translatedClicks')));
  results.translatedInput=hits.every((n,i)=>n===(ids[i]===selected.id?1:0))&&
   await target.executeJavaScript('document.querySelector("#translated").value.toLowerCase()==="a"');
  assert.equal(await top(),end);
  await mouse('.grid-tile','reverseBurst');
  await wait(async()=>await top()===0&&c.grid.scrollTop===0&&c.gridCanvas.getBounds().y===0,'native reverse burst');
  win.webContents.send=send;
  measurements.burst={messages:[down.length,forwarded.length],distance:[down,forwarded].map(deltas=>deltas.reduce((a,b)=>a+b,0))};
  console.log('WHEEL_BURST',JSON.stringify(measurements.burst));
  assert.deepEqual(measurements.burst.distance,[300,-300]);
  results.nativeBurst=true;
  await mouse(selector,'type');
  const afterScroll=await target.executeJavaScript(`({
   field:document.activeElement?.id==='translated',
   focus:document.hasFocus(),
   length:document.querySelector('#translated').value.length
  })`);
  console.log('WHEEL_TRACE focus',JSON.stringify({...afterScroll,webContents:target.isFocused()}));
  results.focusAfterScroll=afterScroll.field&&afterScroll.length===2;
  await target.executeJavaScript('document.querySelector("#translated").remove()');
  // Change rows, then click the center of the newly exposed page immediately,
  // without waiting for a native settle timer or moving the desktop pointer.
  await Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript(`(()=>{
   window.quickHits=0;
   window.addEventListener('click',()=>window.quickHits++);
  })()`)));
  const clicks=[];
  for(let i=0;i<12;i++){
   const next=i%2===0?end:0;
   const point=await ui(`(()=>{
    const e=document.getElementById('content'),area=e.getBoundingClientRect();
    e.scrollTop=${next};
    gridOnScroll(e);
    if(${i>=6})bridge.scrollGrid({revision:gridRevision,scrollTop:Math.round(e.scrollTop),settled:true});
    for(const body of document.querySelectorAll('.grid-body')){
     const rect=body.getBoundingClientRect();
     if(rect.top<area.top||rect.bottom>area.bottom)continue;
     return {id:body.closest('.grid-tile').dataset.gridId,x:Math.round((rect.x+rect.width/2)*devicePixelRatio),y:Math.round((rect.y+rect.height/2)*devicePixelRatio)};
    }
   })()`);
   const before=-c.gridCanvas.getBounds().y;
   driver.stdin.write(JSON.stringify({x:point.x,y:point.y,action:'click'})+'\n');
   assert.equal((await replies.next()).value,'ok');
   await sleep(280);
   const hits=await Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript('(()=>{const n=quickHits;quickHits=0;return n;})()')));
   clicks.push({next,before,settled:i>=6,want:ids.indexOf(point.id),received:hits.findIndex(Boolean),count:hits.reduce((sum,n)=>sum+n,0)});
   await wait(()=>c.grid.scrollTop===next&&c.gridCanvas.getBounds().y===-next,'settle after quick click');
  }
  console.log('WHEEL_TRACE quick',JSON.stringify(clicks));
  results.quickInput=clicks.every(x=>x.want===x.received&&x.count===1);
  // Put a burst over the outer chrome, then click the first fully exposed
  // tile before the idle timer. Only the fixture HWND receives these inputs.
  const outerHits=[];
  for(let i=0;i<6;i++){
   const destination=i%2===0?end:0;
   const source=await ui(`(()=>{
    const b=document.querySelector('#workspaceHead').getBoundingClientRect();
    return {x:Math.round((b.x+b.width*.5)*devicePixelRatio),y:Math.round((b.y+b.height*.5)*devicePixelRatio)};
   })()`);
   driver.stdin.write(JSON.stringify({...source,action:destination?'burst':'reverseBurst'})+'\n');
   assert.equal((await replies.next()).value,'ok');
   const p=await ui(`(async()=>{
    const el=document.getElementById('content');
    for(let i=0;i<80&&Math.abs(el.scrollTop-${destination})>1;i++)await new Promise(requestAnimationFrame);
    if(Math.abs(el.scrollTop-${destination})>1)throw Error('outer burst missed final position');
    const clip=el.getBoundingClientRect();
    for(const node of document.querySelectorAll('.grid-body')){
     const b=node.getBoundingClientRect();
     if(b.top<clip.top||b.bottom>clip.bottom)continue;
     return {id:node.closest('.grid-tile').dataset.gridId,x:Math.round((b.x+25)*devicePixelRatio),y:Math.round((b.y+18)*devicePixelRatio)};
    }
   })()`);
   assert(p);
   const actual=-c.gridCanvas.getBounds().y;
   driver.stdin.write(JSON.stringify({x:p.x,y:p.y,action:'click'})+'\n');
   assert.equal((await replies.next()).value,'ok');
   await sleep(260);
   const hits=await Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript('(()=>{const n=quickHits;quickHits=0;return n;})()')));
   outerHits.push({destination,actual,want:ids.indexOf(p.id),got:hits.findIndex(Boolean),count:hits.reduce((sum,n)=>sum+n,0)});
   await wait(()=>c.grid.scrollTop===destination&&c.gridCanvas.getBounds().y===-destination,'outer burst ended');
  }
  console.log('WHEEL_TRACE outsideClicks',JSON.stringify(outerHits));
  results.outerClicks=outerHits.every(({want,got,count})=>want===got&&count===1);
  // A vertical move can expose a tile header at the previous page's location,
  // or a live page at the previous header's location. Deliver a wheel before
  // the next compositor tick, using the same client point for both directions.
  const boundary=[];
  for(let i=0;i<6;i++){
   await atTop();
   const start=i%2?100:0,end=i%2?0:100;
   if(start){
    await ui('document.getElementById("content").scrollTop=100');
    await wait(()=>c.grid.scrollTop===100&&c.gridCanvas.getBounds().y===-100&&!c.gridSettleTimer,'header baseline');
   }
   const point=await ui(`(()=>{
    const content=document.getElementById('content');
    const header=document.querySelectorAll('.grid-tile-head')[3].getBoundingClientRect();
    const x=header.x+36,y=header.y+header.height/2+content.scrollTop-100;
    const region=()=>document.elementFromPoint(x,y)?.closest('.grid-tile-head')?'header':document.elementFromPoint(x,y)?.closest('.grid-body')?'body':'other';
    const from=region();
    content.scrollTop=${end};
    gridOnScroll(content);
    return {x:Math.round(x*devicePixelRatio),y:Math.round(y*devicePixelRatio),from,to:region()};
   })()`);
   assert.equal(point.from,start?'header':'body');
   assert.equal(point.to,end?'header':'body');
   const native=-c.gridCanvas.getBounds().y;
   driver.stdin.write(JSON.stringify({x:point.x,y:point.y,action:'down'})+'\n');
   assert.equal((await replies.next()).value,'ok');
   await sleep(400);
   boundary.push({from:point.from,to:point.to,native,want:end?200:0,actual:await top()});
  }
  console.log('WHEEL_TRACE boundary',JSON.stringify(boundary));
  results.quickWheel=boundary.every(sample=>sample.want===sample.actual);
  await atTop();
  const headerClicks=[];
  await ui(`(()=>{
   window.headerTrace=[];
   for(const type of ['pointerdown','mousedown','pointerup','mouseup','click','dblclick'])document.addEventListener(type,e=>{
    const b=e.target.closest('[data-grid-act]');
    headerTrace.push({type,x:e.clientX,y:e.clientY,action:b?.dataset.gridAct||e.target.tagName,scroll:document.querySelector('#content').scrollTop});
   },true);
  })()`);
  for(const requested of [100,0,100,0,100,0]){
   const point=await ui(`(()=>{
    const content=document.getElementById('content');
    content.scrollTop=${requested};
    gridOnScroll(content);
    const target=document.querySelectorAll('.grid-tile')[3];
    const button=target.querySelector('[data-grid-act="zoom"]'),rect=button.getBoundingClientRect();
    return {id:target.dataset.gridId,x:Math.round((rect.left+rect.width/2)*devicePixelRatio),y:Math.round((rect.top+rect.height/2)*devicePixelRatio)};
   })()`);
   const before=-c.gridCanvas.getBounds().y;
   driver.stdin.write(JSON.stringify({x:point.x,y:point.y,action:'click'})+'\n');
   assert.equal((await replies.next()).value,'ok');
   try{await wait(()=>ui('!!gridZoom'),'translated header click opens zoom',65);}
   catch(error){
    const hits=await Promise.all(ids.map(id=>c.runtimes.get(id).view.webContents.executeJavaScript('quickHits')));
    console.log('WHEEL_TRACE headerFailure',JSON.stringify({index:headerClicks.length,requested,before,x:point.x,y:point.y,events:await ui('headerTrace'),hits,applied:c.grid.scrollTop,native:-c.gridCanvas.getBounds().y}));
    throw error;
   }
   const hit=await ui('gridZoom');
   assert.equal(hit,point.id,'zoom button must belong to the requested instance');
   headerClicks.push({requested,before,matched:hit===point.id});
   await ui('gridSetZoom(null)');
   await wait(async()=>!c.grid.zoomOverlay&&await ui('!gridInFlight&&!gridFrame&&!gridPending'),'back from translated header');
   await wait(()=>c.grid.scrollTop===requested&&-c.gridCanvas.getBounds().y===requested,'header click retained the scroll');
  }
  console.log('WHEEL_TRACE headers',JSON.stringify(headerClicks));
  results.quickHeaders=headerClicks.every(sample=>sample.matched);
 }
 if(systemMouse||messageOnly){
  await atTop();
  const tileIds=await ui('[...document.querySelectorAll(".grid-tile")].slice(0,2).map(t=>t.dataset.gridId)');
  const [first,second]=tileIds.map(id=>c.runtimes.get(id).view.webContents);
  await second.executeJavaScript('document.body.style.height="400vh"');
  await first.executeJavaScript('document.body.style.height="400vh"');
  if(messageOnly){
   await first.executeJavaScript(`(()=>{
    window.fixtureClicks=0;
    document.addEventListener("click",()=>window.fixtureClicks++);
    const field=document.createElement('input');
    field.style.cssText='position:fixed;top:35%;left:25%;width:50%;height:30%';
    document.body.append(field);
   })()`);
   await mouse('.grid-body');
   results.pageClick=await first.executeJavaScript('window.fixtureClicks===1&&document.activeElement.tagName==="INPUT"');
   await mouse('.grid-body','type');
   results.pageKey=await first.executeJavaScript('document.querySelector("input").value.toLowerCase()==="a"');
  }
  await mouse('.grid-body',-120);
  results.noPageLeak=await top()===0;
  if(messageOnly){
   await first.executeJavaScript('document.querySelector("input").remove();window.scrollTo(0,0)');
   // A top-level WM_MOUSEWHEEL checks exclusion only. Exercise Chromium's
   // own scroll path separately without moving the user's pointer.
   const {width,height}=c.runtimes.get(tileIds[0]).view.getBounds();
   const point={x:Math.floor(width/2),y:Math.floor(height/2)};
   first.sendInputEvent({type:'mouseMove',...point});
   first.sendInputEvent({type:'mouseWheel',...point,deltaX:0,deltaY:-120,canScroll:true});
   await wait(()=>first.executeJavaScript('scrollY>0'),'isolated fixture scroll');
  }
  results.innerPage=await first.executeJavaScript('scrollY>0')&&await top()===0;
  results.neighborUnchanged=await second.executeJavaScript('scrollY===0');
 }
 console.log('WINDOW_INPUT',JSON.stringify(results));assert(Object.values(results).every(Boolean));
 ok('Grid toolbar, wheel routing and page input');
};
