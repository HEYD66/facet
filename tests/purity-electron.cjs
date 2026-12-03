'use strict';
// 纯净度检测的真实链路：界面按钮 → IPC → 内置 Mihomo → 本机 HTTP 代理节点 → 本机假 IPPure 服务。
// 不注入成功结果；三个节点各有自己的回答：纯净、高风险、被限流。
const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),net=require('node:net'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'facet-purity-')),out=path.resolve(process.env.PURITY_OUTPUT||'release/local-purity/source-output');fs.mkdirSync(out,{recursive:true});app.setPath('userData',root);
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs'),{TARGETS}=require('../src/main/diagnostics.cjs'),{DiagnosticHistory}=require('../src/main/diagnostic-history.cjs');
let win,c;const backends=[],proxies=[],sockets=new Set(),hits=[0,0,0],results=[],errors=[],sleep=ms=>new Promise(r=>setTimeout(r,ms)),ui=s=>win.webContents.executeJavaScript(s);
async function wait(fn,label){for(let i=0;i<400;i++){if(await fn())return;await sleep(40);}throw Error('Timeout '+label);}
const pass=n=>{results.push(n);console.log('PASS '+n);};
// 主进程里没人接住的异常算测试失败并照常退出，不弹出需要人点掉的报错框。
process.on('uncaughtException',error=>{errors.push('uncaught: '+(error?.stack||error));console.error(error);});
const shot=async name=>fs.writeFileSync(path.join(out,name),(await win.webContents.capturePage()).toPNG());
// 每个节点背后的假 IPPure：0 纯净住宅原生，1 高风险机房广播（之后改成 30），2 限流。
const answers=[{ip:'203.0.113.10',fraudScore:12,isResidential:true,isBroadcast:false},{ip:'203.0.113.11',fraudScore:63,isResidential:false,isBroadcast:true},null];
const names=['JP 纯净节点','US 高风险节点','DE 限流节点'];
// 节点源里的顺序故意和纯净度高低不一致，排序才看得出效果。
const order=[1,2,0];
const rows=()=>ui(`Array.from(document.querySelectorAll('.compact-node-table tbody tr[data-source]')).map(tr=>{const cell=tr.querySelector('[data-result-kind=purity]'),value=cell.querySelector('.node-result-value');return {name:tr.querySelector('.node-name').textContent,text:value.textContent,title:value.title,clipped:value.scrollWidth>value.clientWidth,cls:cell.className.split(' ').filter(Boolean),color:getComputedStyle(cell).color,opacity:getComputedStyle(cell).opacity};})`);
const row=async name=>(await rows()).find(item=>item.name===name);
const idle=()=>!c.diagnostics.work&&!c.diagnostics.job;
setTimeout(()=>app.exit(2),150000).unref();
app.whenReady().then(async()=>{try{
 for(let i=0;i<3;i++){
  const backend=http.createServer((req,res)=>{hits[i]++;if(req.url!=='/purity'){res.writeHead(404);res.end();return;}if(!answers[i]){res.writeHead(429,{'Retry-After':'60'});res.end('limited');return;}res.setHeader('Content-Type','application/json');res.end(JSON.stringify({...answers[i],asn:64500,asOrganization:'Example Net',userAgent:req.headers['user-agent']}));});
  await new Promise(r=>backend.listen(0,'127.0.0.1',r));backends.push(backend);
  // 节点 i 的流量一律送到它自己的假服务，所以同一个检测地址对三个节点给出三种回答。
  const proxy=http.createServer((req,res)=>{const upstream=http.get({host:'127.0.0.1',port:backend.address().port,path:new URL(req.url).pathname,headers:{'user-agent':req.headers['user-agent']||''}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});upstream.on('error',()=>res.destroy());});
  proxy.on('connect',(_req,socket,head)=>{const remote=net.connect(backend.address().port,'127.0.0.1',()=>{socket.write('HTTP/1.1 200 Connection established\r\n\r\n');if(head.length)remote.write(head);socket.pipe(remote);remote.pipe(socket);});sockets.add(socket);socket.on('error',()=>remote.destroy());remote.on('error',()=>socket.destroy());socket.on('close',()=>{sockets.delete(socket);remote.destroy();});});
  await new Promise(r=>proxy.listen(0,'127.0.0.1',r));proxies.push(proxy);
 }
 TARGETS.purity='http://127.0.0.1:'+backends[0].address().port+'/purity';TARGETS.purityFallback=null;// 这里只验 IPPure 这条链路，不让备用服务去联网。
 win=new BrowserWindow({width:1500,height:900,show:true,autoHideMenuBar:true,titleBarStyle:'hidden',titleBarOverlay:{color:'#e9eaee',symbolColor:'#171a21',height:32},webPreferences:{preload:path.resolve(__dirname,'../src/main/preload.cjs'),sandbox:true,contextIsolation:true}});
 c=new Controller(win,root,path.resolve(__dirname,'../resources/mihomo/mihomo.exe'));const dispose=installIPC(win,c);win.once('closed',dispose);
 const sid=await c.library.save({name:'纯净度验证',text:JSON.stringify({proxies:order.map(i=>({name:names[i],type:'http',server:'127.0.0.1',port:proxies[i].address().port}))})});
 await win.loadFile(path.resolve(__dirname,'../src/renderer/index.html'),{query:{frame:'custom'}});await ui(`route('proxies');libraryOnly='all';libraryPage()`);
 assert.deepEqual(await ui(`Array.from(document.querySelectorAll('.compact-node-table thead th')).map(th=>th.textContent.trim()).filter(Boolean)`),['节点 / 协议','连通性 / 延迟','出口 IP','纯净度','下载速度','操作']);
 assert.deepEqual((await rows()).map(item=>[item.name,item.text,item.cls.includes('untested')]),order.map(i=>[names[i],'—',true]));
 assert.equal(await ui(`document.querySelectorAll('.compact-node-table tbody tr[data-source] td').length`),3*7);
 pass('Node table has a purity column between exit IP and speed; unchecked nodes show a dash');

 await ui(`document.querySelectorAll('[data-library-node]').forEach(box=>box.click());document.querySelector('[data-lib="batch-purity"]').click()`);
 await wait(()=>ui('modal?.type==="library-confirm"'),'confirm dialog');
 const consent=await ui(`document.querySelector('#modal .description').textContent`);assert(consent.includes('通过 3 个节点访问 IPPure 查询出口 IP 的纯净度')&&consent.includes('服务可看到代理出口IP'),consent);
 assert.deepEqual(hits,[0,0,0]);await ui(`document.querySelector('#modal [data-action=confirm]').click()`);
 await wait(()=>c.diagnostics.lastJob?.kind==='purity'&&idle(),'batch purity finished');await wait(async()=>(await row(names[0])).text!=='—'&&!(await row(names[2])).cls.includes('pending'),'purity cells painted');
 let clean=await row(names[0]),risky=await row(names[1]),limited=await row(names[2]);
 assert.equal(clean.text,'12% · 住宅 · 原生');assert(clean.cls.includes('success')&&clean.cls.includes('purity-good')&&!clean.cls.includes('saved'),clean.cls.join(' '));assert(clean.title.includes('IPPure 系数 12%（越低越纯净） / 住宅 IP / 原生 IP / 203.0.113.10')&&clean.title.includes('IPPure'),clean.title);
 assert.equal(risky.text,'63% · 机房 · 广播');assert.equal(clean.clipped||risky.clipped,false,'the purity text fits its column');assert(risky.cls.includes('purity-bad'),risky.cls.join(' '));assert.notEqual(clean.color,risky.color);
 assert.equal(limited.text,'服务限流');assert(limited.cls.includes('failure')&&!limited.cls.some(name=>name.startsWith('purity-')),limited.cls.join(' '));assert(limited.title.includes('IPPure 限流（HTTP 429）'),limited.title);
 assert(hits.every(count=>count===1),JSON.stringify(hits));assert.equal(c.diagnostics.cores.size,0);
 const live=c.diagnostics.results.get(JSON.stringify([sid,names[0],'purity']));assert.deepEqual([live.ok,live.ip,live.score,live.residential,live.broadcast,live.provider],[true,'203.0.113.10',12,true,false,'IPPure']);
 assert.equal(c.diagnostics.history.list().find(item=>item.name===names[1]).purity.lastOk.score,63);assert.deepEqual(c.diagnostics.history.list().find(item=>item.name===names[2]).purity,{ok:0,total:1,last:c.diagnostics.history.list().find(item=>item.name===names[2]).purity.last,recent:c.diagnostics.history.list().find(item=>item.name===names[2]).purity.recent});
 await shot('purity-table.png');
 pass('Batch purity runs through the real core and each node proxy: score, residential and native tags, colour band, a rate-limited answer shown as a failure with its reason, one request per node');

 assert.deepEqual((await rows()).map(item=>item.name),order.map(i=>names[i]));
 await ui(`(()=>{const sort=document.querySelector('#librarySort');sort.value='purity';sort.dispatchEvent(new Event('change',{bubbles:true}));})()`);
 await wait(async()=>JSON.stringify((await rows()).map(item=>item.name))===JSON.stringify(names),'sorted by purity');
 assert.equal(await ui('librarySort'),'purity');
 pass('Sorting by purity lists the lowest coefficient first and nodes without a score last');

 answers[1]={...answers[1],fraudScore:30};
 await ui(`Array.from(document.querySelectorAll('[data-lib="purity"]')).find(button=>button.dataset.node===${JSON.stringify(names[1])}).click()`);
 await wait(()=>ui('modal?.type==="library-confirm"&&!!document.querySelector("#rememberDiagnosticConsent")'),'single confirm dialog');
 await ui(`document.querySelector('#rememberDiagnosticConsent').checked=true;document.querySelector('#modal [data-action=confirm]').click()`);
 await wait(async()=>idle()&&(await row(names[1])).text==='30% · 机房 · 广播','single purity result');
 risky=await row(names[1]);assert(risky.cls.includes('purity-fair'),risky.cls.join(' '));assert.notEqual(risky.color,clean.color);assert.equal(hits[1],2);
 answers[2]={ip:'203.0.113.12',fraudScore:88};
 await ui(`Array.from(document.querySelectorAll('[data-lib="purity"]')).find(button=>button.dataset.node===${JSON.stringify(names[2])}).click()`);
 await wait(async()=>idle()&&(await row(names[2])).text==='88%','remembered consent starts at once');assert.equal(await ui('!!modal'),false);
 limited=await row(names[2]);assert(limited.cls.includes('purity-bad')&&limited.cls.includes('success'),limited.cls.join(' '));assert.notEqual(limited.color,risky.color);
 pass('Row menu queries one node; the middle band has its own colour; remembered consent skips the dialog; a score without tags shows the number alone');

 await ui(`Array.from(document.querySelectorAll('[data-result-kind=purity] .node-result-value')).find(button=>button.dataset.node===${JSON.stringify(names[1])}).click()`);
 await wait(()=>ui('modal?.type==="result-detail"'),'detail dialog');
 assert.equal(await ui(`document.querySelector('#modalTitle').textContent`),names[1]+' · 纯净度');
 assert((await ui(`document.querySelector('#modal .description').textContent`)).includes('IPPure 系数 30%（越低越纯净） / 机房 IP / 广播 IP / 203.0.113.11'));
 assert.deepEqual(await ui(`Array.from(document.querySelectorAll('#modal .trend-list li b')).map(item=>item.textContent)`),['30%','63%']);
 await ui('closeModal(true)');
 pass('Detail dialog names the check, explains the coefficient and lists earlier scores newest first');

 c.diagnostics.history.flush();const restored=new DiagnosticHistory(root).list().find(item=>item.name===names[0]).purity;assert.deepEqual([restored.ok,restored.total,restored.lastOk.score,restored.lastOk.residential,restored.lastOk.broadcast],[1,1,12,true,false]);
 const before=[...hits];c.diagnostics.results.clear();c.diagnostics.history=new DiagnosticHistory(root);c.emit();
 await wait(async()=>(await row(names[0])).cls.includes('saved'),'saved results shown');
 clean=await row(names[0]);assert.equal(clean.text,'12% · 住宅 · 原生');assert(clean.cls.includes('purity-good'),clean.cls.join(' '));assert(Number(clean.opacity)<1);assert(clean.title.includes('上次保存的结果'));assert.deepEqual(hits,before);
 pass('After a restart the saved score is shown from the history, dimmed but still coloured, without asking the service again');

 const invalid=await ui(`window.facet.request('diagnostic-start',{kind:'reputation',concurrency:1,items:[{sourceId:${JSON.stringify(sid)},name:${JSON.stringify(names[0])}}]})`);assert.equal(invalid.ok,false);assert(/检测类型无效/.test(invalid.error),invalid.error);
 pass('Unknown check kinds are still refused');
}catch(e){errors.push(e.stack);console.error(e);}finally{await c?.closeAll();win?.destroy();for(const socket of sockets)socket.destroy();for(const server of [...backends,...proxies]){server.closeAllConnections();server.close();}fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({results,errors,root,requests:hits},null,2));app.exit(errors.length?1:0);}});
