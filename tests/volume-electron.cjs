'use strict';
// 实例音量：标签 / 格子 / 放大框左键静音、右键打开音量条，真实媒体音量及持久化回归。
const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arena-volume-'));app.setPath('userData',root);app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');if(process.platform==='linux')app.commandLine.appendSwitch('disable-gpu');
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs');
let win,c,s1,s2;const results=[],errors=[];const sleep=ms=>new Promise(r=>setTimeout(r,ms));const wait=async(fn,label,n=200)=>{let last;for(let i=0;i<n;i++){try{if(last=await fn())return last;}catch{}await sleep(50);}throw Error('Timeout '+label);};const ok=name=>{results.push(name);console.log('PASS '+name);};setTimeout(()=>app.exit(2),150000).unref();
const near=(a,b)=>Math.abs(a-b)<0.01;
app.whenReady().then(async()=>{try{
 s2=http.createServer((q,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>frame</title><video id="v"></video>');});await new Promise(r=>s2.listen(0,'127.0.0.1',r));const frameURL='http://localhost:'+s2.address().port+'/frame';
 s1=http.createServer((q,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(q.url.startsWith('/p')?'<!doctype html><title>popup</title><audio id="v"></audio>':`<!doctype html><title>main</title><video id="v"></video><iframe src="${frameURL}" width="300" height="150"></iframe>`);});await new Promise(r=>s1.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+s1.address().port+'/';
 win=new BrowserWindow({width:1400,height:900,show:true,webPreferences:{preload:path.join(__dirname,'../src/main/preload.cjs'),sandbox:true,contextIsolation:true}});
 c=new Controller(win,root,path.join(__dirname,'../resources/mihomo',process.platform==='win32'?'mihomo.exe':'mihomo'));installIPC(win,c);
 const a=c.store.list()[0]||c.store.create('音量A');c.store.update(a.id,{name:'音量A',url:base});
 await win.loadFile(path.join(__dirname,'../src/renderer/index.html'));const ui=code=>win.webContents.executeJavaScript(code);await wait(()=>ui('typeof current==="function"&&!!current()'),'initialize');
 await c.start(a.id);const A=()=>c.runtimes.get(a.id).view;await ui(`localOpen.add(${JSON.stringify(a.id)});route('browser',${JSON.stringify(a.id)})`);
 const frame=()=>A().webContents.mainFrame.frames.find(f=>f.url.startsWith(frameURL));
 await wait(()=>A().webContents.getURL()===base&&!A().webContents.isLoading()&&frame(),'page + cross-site frame loaded');
 const pageVol=()=>A().webContents.executeJavaScript('document.getElementById("v").volume'),frameVol=()=>frame().executeJavaScript('document.getElementById("v").volume');
 assert.equal(await pageVol(),1);assert.equal(await frameVol(),1);
 // 标签喇叭：左键直接静音/取消静音，右键才打开音量调节面板。
 assert.ok(await ui(`!!document.querySelector('.tab [data-vol="${a.id}"]')`));
 await ui(`(()=>{const b=document.querySelector('.tab [data-vol="${a.id}"]');b.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));return true;})()`);
 await wait(()=>ui(`document.querySelector('#volumePop').open&&view==='browser'`),'popover from right click');await wait(()=>!A().getVisible(),'page hidden under popover');
 await ui(`document.querySelector('#volumePop').close()`);await wait(()=>A().getVisible(),'page back after right-click panel');
 await ui(`document.querySelector('.tab [data-vol="${a.id}"]').click()`);await wait(()=>A().webContents.isAudioMuted()&&c.store.get(a.id).muted===true,'tab left-click mute');
 await ui(`document.querySelector('.tab [data-vol="${a.id}"]').click()`);await wait(()=>!A().webContents.isAudioMuted()&&c.store.get(a.id).muted===undefined,'tab left-click unmute');
 await ui(`document.querySelector('.tab [data-vol="${a.id}"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}))`);await wait(()=>ui(`document.querySelector('#volumePop').open&&view==='browser'`),'popover');await wait(()=>!A().getVisible(),'page hidden under popover');
 const drag=v=>ui(`(()=>{const r=document.querySelector('#volRange');r.value='${v}';r.dispatchEvent(new Event('input',{bubbles:true}));r.dispatchEvent(new Event('change',{bubbles:true}));})()`);
 const input=v=>ui(`(()=>{const r=document.querySelector('#volRange');r.value='${v}';r.dispatchEvent(new Event('input',{bubbles:true}));})()`);
 const commit=c.store.commit;
 let writes=0,writeMs=0;
 c.store.commit=function(...args){
  const start=performance.now();
  try{return commit.apply(this,args);}finally{writes++;writeMs+=performance.now()-start;}
 };
 try{
  for(const v of [75,50,25,0,10,30,50,70]){
   await input(v);
   await wait(async()=>near(await pageVol(),v/100)&&near(await frameVol(),v/100),'slider preview '+v);
   assert.equal(A().webContents.isAudioMuted(),v===0);
  }
  const previewWrites=writes;
  await ui('document.getElementById("volRange").dispatchEvent(new Event("change",{bubbles:true}))');
  await wait(()=>c.store.get(a.id).volume===70,'save on release');
  console.log('VOLUME_DRAG',JSON.stringify({steps:8,previewWrites,writes,writeMs:Math.round(writeMs*10)/10}));
  assert.equal(previewWrites,0,'do not rewrite the instance file while dragging');
  assert.equal(writes,1,'release saves the final value once');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'instances.json'),'utf8')).instances.find(row=>row.id===a.id).volume,70);
  ok('A continuous slider drag previews the actual page and iframe and writes the final setting once');
 }finally{c.store.commit=commit;}
 await drag(40);await wait(async()=>c.store.get(a.id).volume===40&&near(await pageVol(),0.4)&&near(await frameVol(),0.4),'volume 40 applied');assert.equal(await ui(`document.querySelector('#volPct').textContent`),'40%');assert.equal(A().webContents.isAudioMuted(),false);
 ok('Tab speaker left-click toggles mute; right-click opens the volume bar; 40% scales the page video and a cross-site iframe video');
 await A().webContents.executeJavaScript('document.getElementById("v").volume=0.5');await wait(async()=>near(await pageVol(),0.2),'page-set volume rescaled');ok('When the page changes its own volume, the instance volume is applied on top (0.5 × 40%)');
 await drag(0);await wait(async()=>A().webContents.isAudioMuted()&&await ui(`document.querySelector('.tab [data-vol="${a.id}"]').classList.contains('on')&&document.querySelector('#volPct').textContent==='已静音'`),'volume 0 mutes');
 await drag(60);await wait(()=>!A().webContents.isAudioMuted()&&c.store.get(a.id).volume===60,'back to 60');
 await ui(`document.querySelector('#volMute').click()`);await wait(()=>A().webContents.isAudioMuted()&&c.store.get(a.id).muted===true,'mute button');
 await drag(30);await wait(async()=>!A().webContents.isAudioMuted()&&c.store.get(a.id).muted===undefined&&near(await pageVol(),0.15),'drag unmutes');ok('Volume 0 = muted; dragging while muted unmutes; the mute button still toggles');
 await A().webContents.executeJavaScript('{const n=document.createElement("audio");n.id="n";document.body.append(n);}');await drag(50);await wait(async()=>near(await A().webContents.executeJavaScript('document.getElementById("n").volume'),0.5),'new element');ok('Media elements added later follow the volume too');
 await ui(`document.querySelector('#volumePop').close()`);await wait(()=>A().getVisible(),'page back after popover');
 // 弹出窗口：同一实例，同一音量。
 await A().webContents.executeJavaScript(`window.open(${JSON.stringify(base+'p')},'_blank','width=520,height=420');0`,true);const pop=await wait(()=>{const w=[...(c.runtimes.get(a.id).popups||[])][0];return w&&!w.isDestroyed()&&w.webContents.getURL().startsWith(base+'p')&&!w.webContents.isLoading()&&w;},'popup',200);await wait(async()=>near(await pop.webContents.executeJavaScript('document.getElementById("v").volume'),0.5),'popup volume');ok('Popup windows of the instance use the same volume');
 // 记住：重启实例后仍是 50%。
 await c.stop(a.id);await c.start(a.id);await ui(`route('browser',${JSON.stringify(a.id)})`);await wait(()=>A()?.webContents.getURL()===base&&!A().webContents.isLoading()&&frame(),'restarted');await wait(async()=>near(await pageVol(),0.5)&&near(await frameVol(),0.5),'volume after restart');
 const saved=JSON.parse(fs.readFileSync(path.join(root,'instances.json'),'utf8'));assert.equal(saved.instances.find(i=>i.id===a.id).volume,50);ok('Volume is saved per instance and applied again after a restart');
 c.store.saveNodes(a.id,[{name:'Node 1',type:'http',server:'127.0.0.1',port:1}],null,{sourceId:'test-source',name:'Node 1'});c.store.update(a.id,{network:{mode:'mihomo',nodeName:'Node 1'}});const diagnosticKey=require('../src/main/instance-node.cjs').nodeDiagnosticKey(a.id,c.store.nodes(a.id)[0]);c.diagnostics.results.set(JSON.stringify([diagnosticKey,'Node 1','ip']),{sourceId:diagnosticKey,name:'Node 1',kind:'ip',ok:true,ip:'203.0.113.7',at:'2026-10-06T00:00:00.000Z'});c.emit();
 await wait(()=>ui(`document.querySelector('.instance-strip')?.textContent.includes('出口 IP 203.0.113.7')`),'assigned node IP in instance strip');ok('Browser status strip shows the latest IP result for the assigned node');
 c.store.update(a.id,{network:{mode:'direct',nodeName:''}});const b=c.store.create('音量B');c.store.update(b.id,{url:base});await c.start(b.id);const B=()=>c.runtimes.get(b.id).view;await wait(()=>!B().webContents.isLoading(),'independent B loaded');const identity=A().webContents.id;
 const right=selector=>ui(`(()=>{const e=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2});document.querySelector(${JSON.stringify(selector)}).querySelector('svg').dispatchEvent(e);return e.defaultPrevented})()`);
 const click=selector=>ui(`document.querySelector(${JSON.stringify(selector)}).click()`),closeVolume=async()=>{await ui('document.querySelector("#volumePop").close()');await wait(()=>A().getVisible(),'grid page restored after volume panel');};
 const openTab=id=>right('.tab [data-vol="'+id+'"]');
 await openTab(a.id);
 await input(65);
 await wait(async()=>near(await pageVol(),.65),'preview before switching');
 assert.equal(c.store.get(a.id).volume,50);
 await openTab(b.id);
 await wait(()=>c.store.get(a.id).volume===65,'save previous preview before switching');
 await sleep(130);
 assert.equal(await ui('volId'),b.id,'a late close event must not clear the new volume panel');
 assert.equal(c.volumeFor(b.id),100);
 await input(35);
 await wait(()=>c.volumeFor(b.id)===35,'preview on second instance');
 assert.equal(c.store.get(b.id).volume,undefined);
 for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode:'Escape'});
 await wait(()=>c.store.get(b.id).volume===35&&ui('!document.querySelector("#volumePop").open'),'escape commits the last preview');
 const persisted=JSON.parse(fs.readFileSync(path.join(root,'instances.json'),'utf8')).instances;
 assert.equal(persisted.find(row=>row.id===a.id).volume,65);
 assert.equal(persisted.find(row=>row.id===b.id).volume,35);
 ok('Switching the volume panel and pressing Escape saves each instance separately');
 c.setVolume(b.id,100);
 c.setVolume(a.id,50);
 await openTab(a.id);
 await input(22);
 await wait(async()=>near(await pageVol(),.22),'preview before rejected save');
 c.store.commit=()=>{throw Error('simulated write failure');};
 try{
  await ui('document.getElementById("volRange").dispatchEvent(new Event("change",{bubbles:true}))');
  await wait(async()=>near(await pageVol(),.5)&&near(await frameVol(),.5),'audio restored on failed save');
  await wait(()=>ui('document.getElementById("volRange").value==="50"'),'slider restored on failed save');
 }finally{c.store.commit=commit;}
 assert.equal(c.store.get(a.id).volume,50);
 assert.equal(c.runtimes.get(a.id).volumePreview,undefined);
 await closeVolume();
 ok('A rejected save restores the slider and the real page and iframe volume');
 for(const mode of ['live','saver']){
  await ui(`gridPrefs.mode=${JSON.stringify(mode)};route('grid')`);const tile=`.grid-tile[data-grid-id="${a.id}"] [data-vol]`;await wait(()=>ui(`!!document.querySelector(${JSON.stringify(tile)})`),'tile speaker '+mode);
  assert((await ui(`document.querySelector(${JSON.stringify(tile)}).title`)).includes('左键'));
  await click(tile);await wait(()=>A().webContents.isAudioMuted()&&c.store.get(a.id).muted===true,'tile mute '+mode);assert.equal(await ui('!!document.querySelector("#volumePop")?.open'),false);assert.equal(B().webContents.isAudioMuted(),false);await click(tile);await wait(()=>!A().webContents.isAudioMuted(),'tile unmute '+mode);
  assert(await right(tile));await wait(()=>ui(`document.querySelector('#volumePop').open&&volId===${JSON.stringify(a.id)}`),'tile right click '+mode);assert.equal(c.store.get(a.id).muted,undefined);await closeVolume();
  await ui(`document.querySelector('.grid-tile[data-grid-id="${a.id}"] [data-grid-act="zoom"]').click()`);const zoom=`.grid-zoom [data-vol="${a.id}"]`;await wait(()=>ui(`!!document.querySelector(${JSON.stringify(zoom)})`),'zoom speaker '+mode);
  await click(zoom);await wait(()=>A().webContents.isAudioMuted()&&c.store.get(a.id).muted===true,'zoom mute '+mode);assert.equal(await ui('!!document.querySelector("#volumePop")?.open'),false);assert.equal(await ui('gridZoom'),a.id);assert.equal(B().webContents.isAudioMuted(),false);
  await click(zoom);await wait(()=>!A().webContents.isAudioMuted(),'zoom unmute '+mode);assert(await right(zoom));await wait(()=>ui(`document.querySelector('#volumePop').open&&volId===${JSON.stringify(a.id)}`),'zoom right click '+mode);
  const volume=mode==='live'?40:60;await drag(volume);await wait(async()=>c.store.get(a.id).volume===volume&&near(await pageVol(),volume/100)&&near(await frameVol(),volume/100),'zoom real media volume '+mode);assert.equal(c.volumeFor(b.id),100);assert(near(await B().webContents.executeJavaScript('document.querySelector("video").volume'),1));await closeVolume();assert.equal(A().webContents.id,identity);assert.equal(await ui('gridZoom'),a.id);
  await ui(`document.querySelector(${JSON.stringify(zoom)}).dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}))`);await wait(()=>ui('document.querySelector("#volumePop").open'),'keyboard volume '+mode);await closeVolume();
  await right(zoom);await drag(0);await wait(()=>A().webContents.isAudioMuted()&&c.store.get(a.id).volume===0,'zero volume '+mode);await closeVolume();await click(zoom);await wait(()=>!A().webContents.isAudioMuted()&&c.volumeFor(a.id)===50,'left unmute zero '+mode);
  c.setMuted(null,true);await wait(()=>A().webContents.isAudioMuted()&&B().webContents.isAudioMuted(),'global mute '+mode);await click(zoom);await wait(()=>c.store.get(a.id).muted===true,'individual mute under global '+mode);await click(zoom);await wait(()=>c.store.get(a.id).muted===undefined,'individual unmute under global '+mode);assert(A().webContents.isAudioMuted());assert(B().webContents.isAudioMuted());c.setMuted(null,false);await wait(()=>!A().webContents.isAudioMuted()&&!B().webContents.isAudioMuted(),'global unmute '+mode);
  const outcome=JSON.parse(fs.readFileSync(path.join(root,'instances.json'),'utf8'));assert.equal(outcome.instances.find(x=>x.id===a.id).volume,50);assert.equal(outcome.instances.find(x=>x.id===a.id).muted,undefined);await ui('document.querySelector("[data-grid-act=unzoom]").click()');ok(mode+' grid tile and zoom: left mute, right volume, keyboard, real media scaling, zero-volume recovery and independent/global mute');
 }
 await c.stop(a.id);await c.start(a.id);await ui(`route('browser',${JSON.stringify(a.id)})`);await wait(async()=>!A().webContents.isLoading()&&near(await pageVol(),0.5)&&near(await frameVol(),0.5),'grid adjustment after instance restart');assert.equal(B().webContents.isAudioMuted(),false);ok('Grid audio adjustments persist after instance restart without affecting the other instance');
 await openTab(a.id);
 await input(20);
 await wait(async()=>near(await pageVol(),.2),'transient volume before renderer reload');
 const wc=A().webContents;
 await win.loadFile(path.join(__dirname,'../src/renderer/index.html'));
 await wait(async()=>c.runtimes.get(a.id).volumePreview===undefined&&near(await pageVol(),.5),'state restored after control reload');
 assert.equal(A().webContents,wc);
 assert.equal(c.store.get(a.id).volume,50);
 c.previewVolume(a.id,10);
 const stopped=c.runtimes.get(a.id);
 await c.stop(a.id);
 assert.equal(stopped.volumePreview,undefined);
 assert.equal(c.volumeFor(a.id),50);
 ok('A control reload and an instance stop discard transient volume without overwriting saved audio');
}catch(e){errors.push(e.stack||String(e));console.error(e);}finally{try{await c?.closeAll();}catch(e){errors.push(e.message);}win?.destroy();s1?.close();s2?.close();const report={platform:process.platform,electron:process.versions.electron,passed:results.length,results,errors};fs.writeFileSync(path.join(root,`volume-${process.platform}.json`),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));app.exit(errors.length?1:0);}});
