'use strict';
// Standalone feasibility test. Never open the actual Facet profiles or connect to sites.
const {app,BrowserWindow,ipcMain,sharedTexture}=require('electron');
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(),'facet-projection-')));
app.commandLine.appendSwitch('site-per-process');
const fixture=require('node:http').createServer((req,res)=>{
 res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});
 res.end(`<!doctype html><style>body{height:1600px;background:#185;margin:0}input{width:210px;height:70px}</style>
 <input><script>window.clicks=0;addEventListener('click',()=>clicks++)</script>`);
});
const count=Number(process.env.FACET_PROJECTION_COUNT||9);
assert(Number.isInteger(count)&&count>=2&&count<=12);
const buffers=Number(process.env.FACET_PROJECTION_BUFFERS||2);
assert([2,3,4].includes(buffers));
const bonusSlots=4-buffers;
const capacity=count*buffers+bonusSlots;
const compare=process.env.FACET_PROJECTION_COMPARE==='1';
const soak=Number(process.env.FACET_PROJECTION_SECONDS||0);
assert(Number.isInteger(soak)&&soak>=0&&soak<=600);
const width=960,height=600,windows=[],pending=new Set();
const transfer=[],lifetime=[];
let busyDrops=0,bufferDrops=0;
function quantiles(values){
 const sorted=values.toSorted((a,b)=>a-b);
 return [.5,.95].map(p=>Number(sorted[Math.floor(p*sorted.length)]?.toFixed(2)));
}
let host,ending=false,error,inUse=0,peak=0,dropped=0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const url=html=>'data:text/html;charset=utf-8,'+encodeURIComponent('<!doctype html><meta charset="utf-8">'+html);
const read=(win,code)=>win.webContents.executeJavaScript(code);
const ui=code=>read(host,code);
async function wait(fn,name){
 for(let i=0;i<140;i++){if(error)throw error;if(await fn())return;await sleep(50);}
 throw Error('Timeout '+name);
}
let priority=-1,boost=true,extra=0,peakWaiting=0;
const waiting=new Map();
function prioritize(event,index){
 if(ending||event.sender!==host.webContents||event.senderFrame!==host.webContents.mainFrame)return;
 if(Number.isInteger(index)&&index>=-1&&index<count)priority=index;
}
function attach(wc,index){
 let busy=false,held=0;
 // Up to two extra slots for the entire grid. Never take away another tile's
 // normal slots, even when the pointer crosses tiles faster than GPU release.
 const available=()=>held<buffers||(boost&&index===priority&&extra<bonusSlots);
 // Keep only the newest paint until its transfer can start. A static page
 // may never emit another paint, even when explicitly invalidated.
 wc.on('paint',event=>{
  const original=event.texture;
  if(!original)return;
  if(ending||original.textureInfo.widgetType!=='frame'){original.release();return;}
  const previous=waiting.get(index);
  if(previous){
   previous.release();
   dropped++;
   if(busy)busyDrops++;else bufferDrops++;
  }
  waiting.set(index,original);
  drain();
  peakWaiting=Math.max(peakWaiting,waiting.size);
 });
 function drain(){
  if(ending||busy||!available())return;
  const original=waiting.get(index);
  if(!original)return;
  waiting.delete(index);
  const started=performance.now();
  busy=true;
  held++;
  if(held>buffers)extra++;
  peak=Math.max(peak,++inUse);
  const release=()=>{
   if(lifetime.length<50000)lifetime.push(performance.now()-started);
   if(held>buffers)extra--;
   held--;
   inUse--;original.release();queueMicrotask(drain);
  };
  let imported;
  try{
   imported=sharedTexture.importSharedTexture({textureInfo:original.textureInfo,allReferencesReleased:release});
  }catch(e){release();busy=false;error=e;return;}
  const job=sharedTexture.sendSharedTexture({frame:host.webContents.mainFrame,importedSharedTexture:imported},index)
   .catch(e=>{if(!ending)error=e;})
   .finally(()=>{
    if(transfer.length<50000)transfer.push(performance.now()-started);
    imported.release();busy=false;pending.delete(job);queueMicrotask(drain);
   });
  pending.add(job);
 }
}
const routes=new WeakMap();
async function prepareInput(wc){
 const state={frames:new Map(),pending:Promise.resolve()};
 routes.set(wc,state);
 wc.debugger.attach('1.3');
 wc.debugger.on('message',(_event,method,data)=>{
  if(method==='Target.attachedToTarget'&&data.targetInfo.type==='iframe')
   state.frames.set(data.sessionId,data.targetInfo.targetId);
  if(method==='Target.detachedFromTarget'){
   state.frames.delete(data.sessionId);
   if(state.focus===data.sessionId)state.focus=null;
   if(state.capture?.sid===data.sessionId)state.capture=null;
  }
 });
 await wc.debugger.sendCommand('Target.setAutoAttach',{autoAttach:true,flatten:true,waitForDebuggerOnStart:false});
}
async function hitFrame(wc,state,point){
 if(!state.frames.size)return null;
 const cmd=(method,args)=>wc.debugger.sendCommand(method,args);
 const hit=await cmd('DOM.getNodeForLocation',{x:point.x,y:point.y});
 for(const [sid,frameId] of state.frames){
  const {backendNodeId}=await cmd('DOM.getFrameOwner',{frameId});
  if(hit.backendNodeId!==backendNodeId&&hit.frameId!==frameId)continue;
  const {model}=await cmd('DOM.getBoxModel',{backendNodeId});
  const b=model.border;
  return {sid,x:model.content[0],y:model.content[1],sx:(b[2]-b[0])/model.width,sy:(b[5]-b[1])/model.height};
 }
 return null;
}
function input(event,index,message){
 if(ending||event.sender!==host.webContents||event.senderFrame!==host.webContents.mainFrame)return;
 if(!Number.isInteger(index)||!windows[index])return;
 if(!['mouseDown','mouseMove','mouseUp','mouseWheel','keyDown','keyUp','char','commit'].includes(message?.type))return;
 const wc=windows[index].webContents,state=routes.get(wc);
 state.pending=state.pending.then(()=>dispatch(wc,state,message)).catch(e=>{error=e;});
}
async function dispatch(wc,state,message){
 if(message.type==='commit')return wc.debugger.sendCommand('Input.insertText',{text:message.text},state.focus||undefined);
 if(message.type.startsWith('mouse')){
  const target=state.capture||await hitFrame(wc,state,message);
  if(message.type==='mouseDown'){
   state.focus=target?.sid;
   state.capture=target||{};
  }
  if(message.type==='mouseUp')state.capture=null;
  if(!target?.sid)return wc.sendInputEvent(message);
  const type=({mouseDown:'mousePressed',mouseMove:'mouseMoved',mouseUp:'mouseReleased',mouseWheel:'mouseWheel'})[message.type];
  const pressed=message.type==='mouseDown'||message.modifiers?.includes('leftButtonDown');
  const params={type,x:message.x,y:message.y,buttons:pressed?1:0};
  params.x=(params.x-target.x)/target.sx;
  params.y=(params.y-target.y)/target.sy;
  if(type==='mouseWheel')Object.assign(params,{deltaX:-message.deltaX,deltaY:-message.deltaY});
  else Object.assign(params,{button:type==='mouseMoved'&&!pressed?'none':'left',clickCount:1});
  await wc.debugger.sendCommand('Input.dispatchMouseEvent',params,target.sid);
 }else if(state.focus){
  const key=message.keyCode;
  await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:message.type,key,text:message.type==='char'?key:''},state.focus);
 }else wc.sendInputEvent(message);
}
const page=i=>url(`<style>body{margin:0;background:rgb(${40+12*i},70,105);height:2400px;color:white}
input{position:absolute;left:120px;top:120px;width:400px;height:90px;font:40px sans-serif}</style>
<input><output></output><script>
 window.ticks=0;window.down=null;window.up=null;window.resizes=0;
 addEventListener('resize',()=>resizes++);
 addEventListener('mousedown',e=>{down=[e.clientX,e.clientY];window.arrived=Date.now()});
 addEventListener('mouseup',e=>up=[e.clientX,e.clientY]);
 function frame(){document.querySelector('output').textContent='${i} / '+ ++ticks;window.nextTick=requestAnimationFrame(frame)}frame();
 </script>`);
const stats=()=>Promise.all(windows.map(w=>read(w,'[innerWidth,innerHeight,resizes,ticks,performance.timeOrigin]')));
const counts=()=>ui('Array.from(document.querySelectorAll("canvas"),c=>Number(c.dataset.frames||0))');
async function compareFocus(){
 const results=[];
 for(const enabled of [false,true,true,false]){
  boost=enabled;
  const index=results.length<2?0:count-1;
  const pos=await ui(`(()=>{const c=document.getElementById('view-${index}');c.scrollIntoView({block:'nearest'});const r=c.getBoundingClientRect();return {x:Math.round(r.left+60),y:Math.round(r.top+50)}})()`);
  host.webContents.sendInputEvent({type:'mouseMove',...pos});
  await wait(()=>priority===index,'pointer priority');
  await sleep(750);
  const a=await stats(),first=await counts(),start=performance.now();
  await sleep(5000);
  const b=await stats(),last=await counts(),elapsed=(performance.now()-start)/1000;
  const rates=last.map((v,i)=>(v-first[i])/elapsed);
  const other=rates.filter((_,i)=>i!==index);
  const source=b.map((v,i)=>(v[3]-a[i][3])/elapsed);
  const average=values=>Math.round(values.reduce((sum,v)=>sum+v,0)/values.length);
  const row={enabled,index,selected:Math.round(rates[index]),others:average(other),source:average(source)};
  console.log('COMPARE',JSON.stringify(row));
  results.push(row);
  assert(Math.min(...source,...rates)>5,'all source and projected pages advance');
 }
 boost=true;
}
async function test(){
 await new Promise((resolve,reject)=>fixture.once('error',reject).listen(0,'127.0.0.1',resolve));
 host=new BrowserWindow({width:1100,height:730,useContentSize:true,autoHideMenuBar:true,
  webPreferences:{preload:path.join(__dirname,'fixtures/live-projection-preload.cjs'),contextIsolation:true,sandbox:true,backgroundThrottling:false}});
 host.webContents.on('preload-error',(_e,_path,e)=>{error=e;});
 ipcMain.on('projection:input',input);
 ipcMain.on('projection:priority',prioritize);
 await host.loadURL(url(`<style>body{display:grid;grid-template-columns:repeat(2,1fr);gap:16px;background:#18191d}canvas{width:100%;display:block;touch-action:none}canvas:focus{outline:3px solid orange}</style>`+
  Array.from({length:count},(_,i)=>`<canvas id="view-${i}" width="${width}" height="${height}" tabindex="0"></canvas>`).join('')));
 await wait(()=>ui('!!document.body.dataset.ready'),'preload');
 assert.equal(await ui('document.body.dataset.ready'),'yes');
 for(let i=0;i<count;i++){
  const win=new BrowserWindow({show:false,x:0,y:0,width,height,useContentSize:true,frame:false,
   webPreferences:{partition:'projection-test-'+i,offscreen:{useSharedTexture:true},backgroundThrottling:false,contextIsolation:true,sandbox:true}});
  windows.push(win);
  await prepareInput(win.webContents);

  win.webContents.setFrameRate(Math.round(require('electron').screen.getPrimaryDisplay().displayFrequency||60));
  attach(win.webContents,i);
  await win.loadURL(page(i));
  const [w,h]=await read(win,'[innerWidth,innerHeight]');
  await ui(`(()=>{const c=document.querySelector('#view-${i}');c.dataset.width=${w};c.dataset.height=${h};c.style.aspectRatio='${w}/${h}';})()`);
 }
 await wait(async()=>(await counts()).every(n=>n>=4),'projected frames');
 const gpuMB=()=>Math.round(app.getAppMetrics().filter(p=>p.type==='GPU').reduce((n,p)=>n+p.memory.workingSetSize,0)/1024);
 const gpuBefore=gpuMB(),before=await stats(),start=await counts(),t=performance.now();
 transfer.length=lifetime.length=0;
 dropped=busyDrops=bufferDrops=0;
 const finishDelay=require('./fixtures/grid-loop-delay.cjs')();
 const moving=await ui(`(async()=>{
  const e=document.scrollingElement,dt=[];let last=performance.now();
  for(let i=0;i<180;i++){
   await new Promise(requestAnimationFrame);
   const now=performance.now();dt.push(now-last);last=now;
   e.scrollTop=(e.scrollHeight-e.clientHeight)*Math.min(i,179-i)/89;
  }
  return dt.sort((a,b)=>a-b)[171];
 })()`);
 console.log('MAIN_LOOP',JSON.stringify(finishDelay()));
 await ui('document.body.style.gridTemplateColumns="repeat(3,1fr)"');
 await sleep(500);
 host.webContents.sendInputEvent({type:'mouseMove',x:120,y:100});
 let previous=await counts();
 for(let elapsed=0;elapsed<soak;elapsed+=10){
  const seconds=Math.min(10,soak-elapsed);
  await sleep(seconds*1000);
  if(error)throw error;
  const current=await counts();
  const slowest=Math.min(...current.map((n,i)=>(n-previous[i])/seconds));
  console.log('PROGRESS',elapsed+seconds,'seconds, minimum projected fps',slowest,'held',inUse,'main RSS MiB',Math.round(process.memoryUsage().rss/1048576));
  assert(slowest>5,'every projected page must keep updating');
  previous=current;
 }
 const after=await stats(),end=await counts(),secs=(performance.now()-t)/1000;
 const fps=after.map((v,i)=>Math.round((v[3]-before[i][3])/secs));
 const projected=end.map((v,i)=>Math.round((v-start[i])/secs));
 console.log('TIMING',JSON.stringify({transfer:quantiles(transfer),lifetime:quantiles(lifetime),busyDrops,bufferDrops}));
 console.log('METRICS',JSON.stringify({count,priority,size:before[0].slice(0,2),fps,projected,scrollP95:moving,peak,dropped,inUse,gpuProcessMB:[gpuBefore,gpuMB()]}));
 assert(peak<=capacity);
 const mapped=await ui('Array.from(document.querySelectorAll("canvas"),c=>[Number(c.dataset.width),Number(c.dataset.height)])');
 for(const [i,v] of after.entries()){
  assert.deepEqual(v.slice(0,3),before[i].slice(0,3));
  assert.deepEqual(mapped[i],v.slice(0,2),'projection matches actual source viewport');
  assert.equal(v[4],before[i][4]);assert(fps[i]>5&&projected[i]>5);
 }
 const colors=await ui(`Array.from(document.querySelectorAll("canvas"),c=>{
  return c.getContext('2d').getImageData(c.width*.75,c.height*.6,1,1).data[0];
 })`);
 assert(colors.every((v,i)=>Math.abs(v-40-12*i)<4),'each tile must show its own page');
 console.log('PASS continuous GPU projection, isolated colors, stable viewport and document during scroll and resize');
 host.focus();
 if(compare)await compareFocus();
 const index=count-1,source=windows[index];
 const rect=await ui(`(()=>{const e=document.querySelector('#view-${index}');e.scrollIntoView({block:'end'});return e.getBoundingClientRect().toJSON()})()`);
 await sleep(150);
 const [sourceWidth,sourceHeight]=before[index];
 const mouse=(type,x,y,props={})=>host.webContents.sendInputEvent({type,button:'left',clickCount:1,
  x:Math.round(rect.left+x*rect.width/sourceWidth),y:Math.round(rect.top+y*rect.height/sourceHeight),...props});
 const started=Date.now();
 mouse('mouseDown',200,160);mouse('mouseUp',200,160);
 await wait(()=>read(source,'document.activeElement.tagName==="INPUT"'),'focus');
 console.log('PASS click dispatch to source in',await read(source,'arrived')-started,'ms');
 host.webContents.sendInputEvent({type:'keyDown',keyCode:'a'});host.webContents.sendInputEvent({type:'keyUp',keyCode:'a'});
 await wait(()=>read(source,'document.querySelector("input").value==="a"'),'key');
 const compose=async()=>{
  const debug=host.webContents.debugger;
  debug.attach('1.3');
  try{
   await debug.sendCommand('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
   await debug.sendCommand('Input.insertText',{text:'中文'});
  }finally{debug.detach();}
 };
 await compose();
 await wait(()=>read(source,'document.querySelector("input").value==="a中文"'),'composition commit');
 console.log('PASS simulated IME composition commits Chinese text once');
 mouse('mouseDown',180,300);mouse('mouseMove',600,450,{modifiers:['leftButtonDown']});mouse('mouseUp',600,450);
 await wait(()=>read(source,'up&&up[0]>550'),'drag');
 const points=await read(source,'[...down,...up]');
 assert(points.every((v,i)=>Math.abs(v-[180,300,600,450][i])<=4),'scaled mouse positions');
 mouse('mouseWheel',600,450,{deltaX:0,deltaY:-120,canScroll:true});
 await wait(()=>read(source,'scrollY>0'),'wheel');
 for(const w of windows.slice(0,-1))assert(await read(w,'!down&&!scrollY&&!document.querySelector("input").value'));
 console.log('PASS click, keyboard, drag, wheel and input isolation on scaled tile');
 const delays=[];
 for(let i=0;i<count;i++){
  const tile=await ui(`(()=>{const c=document.getElementById('view-${i}');c.scrollIntoView({block:'nearest'});return c.getBoundingClientRect().toJSON()})()`);
  await sleep(100);
  const x=Math.round(tile.left+tile.width*.68),y=Math.round(tile.top+tile.height*.60);
  const previous=await read(windows[i],'window.arrived||0');
  const at=Date.now();
  for(const type of ['mouseDown','mouseUp'])host.webContents.sendInputEvent({type,x,y,button:'left',clickCount:1});
  await wait(()=>read(windows[i],`window.arrived>${previous}`),'tile '+i);
  delays.push(Math.max(0,await read(windows[i],'arrived')-at));
  if(i!==index){
   const [dx,dy]=await read(windows[i],'down');
   assert(Math.abs(dx-before[i][0]*.68)<4&&Math.abs(dy-before[i][1]*.60)<4,'coordinate mapping');
  }
 }
 assert(await read(source,'document.querySelector("input").value==="a中文"'));
 console.log('PASS all tiles routed, dispatch ms',JSON.stringify(delays));
 // Embed the local fixture after the other checks to avoid overlapping their targets.
 await read(source,`(async()=>{
  scrollTo(0,0);
  const child=document.createElement('iframe');
  child.style.cssText='position:fixed;left:200px;top:160px;width:350px;height:280px;border:none';
  child.src='http://127.0.0.1:${fixture.address().port}/';
  const ready=new Promise(resolve=>child.onload=()=>resolve(true));
  document.body.append(child);
  return ready;
 })()`);
 const parent=source.webContents.mainFrame,child=parent.frames[0];
 assert(child&&child.processId!==parent.processId,'expected a separate renderer for the embedded page');
 const inside=code=>child.executeJavaScript(code);
 await wait(()=>inside('!!document.querySelector("input")'),'cross-origin fixture');
 await sleep(300);
 mouse('mouseDown',290,190);mouse('mouseUp',290,190);
 await wait(()=>inside('clicks===1&&document.activeElement.tagName==="INPUT"'),'frame click');
 host.webContents.sendInputEvent({type:'keyDown',keyCode:'b'});host.webContents.sendInputEvent({type:'keyUp',keyCode:'b'});
 await wait(()=>inside('document.querySelector("input").value==="b"'),'frame keyboard');
 await compose();
 await wait(()=>inside('document.querySelector("input").value==="b中文"'),'frame composition');
 mouse('mouseWheel',360,340,{deltaX:0,deltaY:-120,canScroll:true});
 await wait(()=>inside('scrollY>0'),'frame wheel');
 assert(await read(source,'scrollY===0&&document.querySelector("input").value==="a中文"'));
 console.log('PASS out-of-process iframe click, keyboard, Chinese composition, wheel and parent isolation');
 await read(source,`document.querySelector('iframe').remove();true`);
 mouse('mouseDown',290,190);mouse('mouseUp',290,190);
 await wait(()=>read(source,'document.activeElement.tagName==="INPUT"'),'return to parent');
 host.webContents.sendInputEvent({type:'keyDown',keyCode:'z'});host.webContents.sendInputEvent({type:'keyUp',keyCode:'z'});
 await wait(()=>read(source,'document.querySelector("input").value.includes("z")'),'parent keyboard after frame removal');
 console.log('PASS input returns to the original page after frame removal');
 // A final paint can arrive while all buffers are busy. Verify that a
 // static document still reaches the canvas after input and layout changes.
 await Promise.all(windows.map(w=>read(w,`(()=>{
  cancelAnimationFrame(nextTick);
  document.body.style.background='rgb(220,30,60)';
 })()`)));
 await wait(()=>ui(`Array.from(document.querySelectorAll("canvas")).every(c=>{
  const p=c.getContext('2d').getImageData(c.width*.75,c.height*.6,1,1).data;
  return p[0]>210&&p[1]<40&&p[2]<70;
 })`),'final static paint');
 console.log('PASS final static frame on every tile');
}
setTimeout(()=>app.exit(2),75000+1000*soak+(compare?30000:0)).unref();
app.whenReady().then(async()=>{
 try{await test();}catch(e){error=e;console.error(e.stack);}
 finally{
  ending=true;fixture.close();ipcMain.removeListener('projection:input',input);
  ipcMain.removeListener('projection:priority',prioritize);
  for(const frame of waiting.values())frame.release();
  waiting.clear();
  await Promise.allSettled([...pending]);
  if(host&&!host.isDestroyed())await ui('document.querySelectorAll("canvas").forEach(c=>c.width=1)').catch(()=>{});
  for(let i=0;i<40&&inUse;i++)await sleep(50);
  console.log('REMAINING',inUse,'extra',extra,'peak',peak,'peakWaiting',peakWaiting);
  host?.destroy();
  for(const w of windows)w.destroy();
  app.exit(error||inUse||extra||peak>capacity?1:0);
 }
});
