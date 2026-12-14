'use strict';
// Local fixture only. Measure actual IPC payloads without logging any state.
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'facet-perf-'));
app.setPath('userData', root);
const {Controller} = require('../src/main/controller.cjs');
const {installIPC} = require('../src/main/ipc.cjs');
const {DiagnosticHistory} = require('../src/main/diagnostic-history.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const median = a => a.sort((a,b) => a-b)[Math.floor(a.length/2)];
const out = {};
let c, win, server, dispose;
setTimeout(() => app.exit(2), 90000).unref();
app.whenReady().then(async () => {
  let failed = false;
  try {
    server = http.createServer((req,res) => {
      res.setHeader('Content-Type','text/html');
      res.end('<title>Fixture</title><script>let f=0,t=0;setInterval(()=>t++,20);function frame(){f++;requestAnimationFrame(frame)}requestAnimationFrame(frame)</script>');
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    win = new BrowserWindow({width:1200,height:800,webPreferences:{preload:path.resolve('src/main/preload.cjs'),sandbox:true,contextIsolation:true,backgroundThrottling:false}});
    c = new Controller(win,path.join(root,'data'),path.join(root,'no-core'));
    dispose = installIPC(win,c);
    await win.loadFile(path.resolve('src/renderer/index.html'));
    const ui = js => win.webContents.executeJavaScript(js);
    const ids = [c.store.list()[0].id,c.store.create('B').id,c.store.create('C').id];
    for (const id of ids) { c.store.update(id,{url}); await c.start(id); }
    const pages = ids.map(id => c.runtimes.get(id).view.webContents);
    const browser = () => ui('route("browser",'+JSON.stringify(ids[0])+')');
    const read = () => Promise.all(pages.map(p=>p.executeJavaScript('({f,t,at:performance.now(),origin:performance.timeOrigin})')));
    async function measure(key) {
      await sleep(550);
      const a = await read(); await sleep(1600); const b = await read();
      out[key] = b.map((v,i) => {
        assert.equal(v.origin,a[i].origin);
        const rate = n => Math.round(1000*(v[n]-a[i][n])/(v.at-a[i].at));
        return [rate('f'),rate('t'),pages[i].getBackgroundThrottling()];
      });
    }
    await browser(); await measure('browser');
    await ui('gridPrefs.mode="saver";route("grid")'); await measure('saver');
    assert.equal(c.grid?.mode,'saver');
    win.minimize(); await measure('minimized'); assert(win.isMinimized());
    win.restore(); await browser(); await sleep(500);
    let writes = 0;
    const commit = c.store.commit.bind(c.store);
    c.store.commit = data => { writes++; return commit(data); };
    await pages[0].executeJavaScript('for(let i=0;i<40;i++)history.pushState(null,"","/n"+i);true');
    await sleep(600);
    assert(c.store.get(ids[0]).url.endsWith('/n39'));
    out.writes = writes;
    c.library.data = {sources:[{id:'fixture',name:'Sample',nodes:Array.from({length:3000},(_,i)=>({name:'US-'+i,type:'http',server:'example.org',port:1000+i}))}]};
    c.emit(); await sleep(500);
    const send = win.webContents.send.bind(win.webContents);
    const payloads = [], times = [];
    win.webContents.send = (channel,data,...args) => {
      if (channel.startsWith('core:state')) payloads.push(data);
      return send(channel,data,...args);
    };
    await ui('window.renderCount=0;const originalRender=render;render=(...args)=>{renderCount++;return originalRender(...args)};true');
    for (let i=0;i<20;i++) {
      c.runtimes.get(ids[1]).title = 'change-'+i;
      const start = performance.now(); c.emit(); times.push(performance.now()-start);
      if (i%5===4) await sleep(50);
    }
    await sleep(500);
    out.emitMedianMs = +median(times).toFixed(2);
    out.stateKiB = +(payloads.reduce((n,p)=>n+Buffer.byteLength(JSON.stringify(p)),0)/1024).toFixed(1);
    out.renders = await ui('renderCount');
    assert.equal(await ui('state.library[0].nodes.length'),3000);
    assert.equal(await ui('state.instances[1].title'),'change-19');
    const samples = [];
    for (let j=0;j<5;j++) {
      const h = new DiagnosticHistory();
      h.data.nodes = Object.fromEntries(Array.from({length:20000},(_,i)=>[h.key('old',i),{sourceId:'old',name:String(i),at:new Date(1500000000000+i).toISOString()}]));
      const rows = Array.from({length:90},(_,i)=>({sourceId:'new',name:String(Math.floor(i/3)),kind:['latency','ip','purity'][i%3],ok:true,at:new Date().toISOString()}));
      const start = performance.now();
      if (h.recordMany) h.recordMany(rows); else for (const row of rows) h.record(row);
      samples.push(performance.now()-start);
      assert.equal(h.list().length,20000);
    }
    out.historyMs = +median(samples).toFixed(2);
    console.log('BENCH',JSON.stringify(out));
    if (!process.env.FACET_MEASURE_BASELINE) {
      for (const key of ['browser','saver','minimized']) for (const [fps,ticks,throttle] of out[key]) {
        assert(!throttle && ticks>25 && fps>10,key);
      }
      assert(out.writes < 5 && out.stateKiB < 2000 && out.renders < 20);
    }
  } catch (e) { failed=true; console.error(e.stack); }
  finally {
    await c?.closeAll(); dispose?.(); win?.destroy(); server?.close();
    try { fs.rmSync(root,{recursive:true,force:true}); } catch {}
    app.exit(failed?1:0);
  }
});
