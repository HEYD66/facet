'use strict';
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'facet-restored-tabs-'));
app.setPath('userData',root);
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let win,c,server,cover,dispose;
setTimeout(()=>app.exit(2),120000).unref();
app.whenReady().then(async()=>{
 let failure;
 try{
  server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<title>ready</title><body>ready<script>let frames=0;function tick(){frames++;document.body.textContent=frames;document.body.style.background=frames%2?"#272727":"#282828";if(performance.now()<end)requestAnimationFrame(tick)}let end=0;function start(){end=performance.now()+2300;tick()}</script>');});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  win=new BrowserWindow({width:1200,height:800,webPreferences:{preload:path.resolve('src/main/preload.cjs'),sandbox:true,contextIsolation:true,backgroundThrottling:false}});
  c=new Controller(win,path.join(root,'data'),path.join(root,'no-core'));dispose=installIPC(win,c);
  await win.loadFile(path.resolve('src/renderer/index.html'));
  for(let i=0;i<9;i++){
   const {id}=i?c.store.create('Test '+i):c.store.list()[0];
   const items=Array.from({length:i<2?3:2},(_,j)=>({id:'tab'+j,url:base+'/'+i+'/'+j}));
   c.store.update(id,{url:items[0].url,browserTabs:{activeId:items[0].id,items}});
   await c.start(id);
  }
  await win.webContents.executeJavaScript('gridPrefs.mode="live";gridPrefs.cols=2;route("grid");true');
  const pages=[...c.runtimes.values()].flatMap(r=>[...r.tabs.values()].map(t=>t.view.webContents));
  assert.equal(pages.length,20);
  for(let i=0;i<100&&pages.some(w=>w.getTitle()!=='ready');i++)await sleep(100);
  assert(pages.every(w=>w.getTitle()==='ready'&&!w.getBackgroundThrottling()));
  let delivered=0;
  for(const w of pages)w.debugger.on('message',(_,method)=>{if(method==='Page.screencastFrame')delivered++;});
  const read=()=>Promise.all(pages.map(w=>w.executeJavaScript('frames')));
  const sample=async label=>{
   await sleep(1600);
   const cpu=process.cpuUsage(),delays=[];let last=performance.now();
   const heartbeat=setInterval(()=>{const now=performance.now();delays.push(Math.round(now-last));last=now;},20);
   await Promise.all(pages.map(w=>w.executeJavaScript('start()')));const a=await read(),start=performance.now();await sleep(1800);const b=await read(),seconds=(performance.now()-start)/1000;
   clearInterval(heartbeat);
   const usage=process.cpuUsage(cpu);
   console.log('heartbeat',label,'maxMs',Math.max(...delays),'cpuMs',Math.round((usage.user+usage.system)/1000),'rssMB',Math.round(process.memoryUsage().rss/1048576));
   const rates=b.map((n,i)=>Math.round((n-a[i])/seconds));console.log(label,JSON.stringify(rates));return Math.min(...rates);
  };
  const rates=[await sample('grid')];
  await win.webContents.executeJavaScript('document.querySelector("#content").scrollTop=100000;true');
  rates.push(await sample('scrolled'));
  for(const [id,r] of c.runtimes)await c.activateTab(id,'tab1');
  rates.push(await sample('switched'));
  cover=new BrowserWindow({...win.getBounds(),frame:false,alwaysOnTop:true});
  await cover.loadURL('data:text/html,Testing%20covered%20window');
  rates.push(await sample('covered'));
  cover.destroy();win.minimize();
  rates.push(await sample('minimized'));
  win.restore();rates.push(await sample('restored'));
  await win.webContents.executeJavaScript('route("instances");true');
  rates.push(await sample('hidden'));
  assert.equal(delivered,0,'no image frames delivered to the main process');
  assert(rates.every(rate=>rate>5),'restored tabs must continue producing frames');
 }catch(error){failure=error;console.error(error.stack);}
 finally{if(cover&&!cover.isDestroyed())cover.destroy();await c?.closeAll();dispose?.();server?.close();app.exit(failure?1:0);}
});
