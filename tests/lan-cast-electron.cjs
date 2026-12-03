'use strict';
// 手机访问的整条链路：真实的实例页面 → 不显示的画面转发页面 → 本机入口（HTTP + WebSocket）→ 一个代替手机的窗口。
// 代替手机的窗口只做手机浏览器会做的事：打开地址、点实例、收画面和声音。
const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'facet-lan-cast-'));app.setPath('userData',root);
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs'),{installLanAccess}=require('../src/main/lan-cast.cjs');
const results=[],errors=[],sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,label,n=240)=>{let last;for(let i=0;i<n;i++){try{if(last=await fn())return last;}catch{}await sleep(50);}throw Error('Timeout '+label);};
const pass=name=>{results.push(name);console.log('PASS '+name);};
// 主进程里没人接住的异常算测试失败并照常退出，不弹出需要人点掉的报错框。
process.on('uncaughtException',error=>{errors.push('uncaught: '+(error?.stack||error));console.error(error);});
setTimeout(()=>{console.error('WATCHDOG');app.exit(2);},150000).unref();
// 一个会动、点一下才出声的页面；/next 是同一实例里跳转去的另一页。
const page=title=>`<!doctype html><title>${title}</title><style>html,body{margin:0;height:100%;background:#123}canvas{display:block}</style><canvas id=c width=960 height=600></canvas><script>
let n=0;const g=c.getContext('2d');(function draw(){n++;g.fillStyle='hsl('+(n*3%360)+',70%,45%)';g.fillRect(0,0,960,600);g.fillStyle='#fff';g.font='90px sans-serif';g.fillText(document.title+' '+n,40,330);requestAnimationFrame(draw);})();
window.audioState='idle';addEventListener('click',()=>{const a=new AudioContext(),o=a.createOscillator(),v=a.createGain();o.frequency.value=440;v.gain.value=0.2;o.connect(v).connect(a.destination);o.start();window.audioState=a.state;});</script>`;
let win,c,server,phone,access,cast,closeLan;
app.whenReady().then(async()=>{try{
 server=http.createServer((request,response)=>{response.setHeader('Content-Type','text/html; charset=utf-8');response.end(page(request.url==='/next'?'second page':request.url==='/tab'?'another tab':'first page'));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const source='http://127.0.0.1:'+server.address().port;
 win=new BrowserWindow({width:1200,height:800,show:true,webPreferences:{preload:path.join(__dirname,'../src/main/preload.cjs'),sandbox:true,contextIsolation:true}});
 c=new Controller(win,root,path.join(__dirname,'../resources/mihomo',process.platform==='win32'?'mihomo.exe':'mihomo'));const dispose=installIPC(win,c);win.once('closed',dispose);
 const a=c.store.list()[0]||c.store.create('A');c.store.update(a.id,{url:source+'/'});const idle=c.store.create('没启动的实例');
 await win.loadFile(path.join(__dirname,'../src/renderer/index.html'));const ui=code=>win.webContents.executeJavaScript(code);await wait(()=>ui('typeof current==="function"&&!!current()'),'control window');
 await c.start(a.id);const wc=()=>c.runtimes.get(a.id).view.webContents;
 await ui(`localOpen.add(${JSON.stringify(a.id)});route('browser',${JSON.stringify(a.id)})`);await wait(()=>wc().getTitle()==='first page','instance page');

 // 和正式启动用同一个安装入口；测试只监听本机回环地址，免得系统弹出防火墙询问。
 closeLan=installLanAccess(c,root,{host:'127.0.0.1'});access=c.lanAccess;cast=access.cast;assert.equal(access.listening,false);
 await ui(`route('settings')`);await wait(()=>ui('!!document.querySelector("#lanAccessEnabled")'),'phone access card in the settings');
 assert.deepEqual(await ui('[document.querySelector("#lanAccessEnabled").checked,!!document.querySelector(".lan-access-entry"),state.lan.running]'),[false,false,false]);
 await ui('document.querySelector("#lanAccessEnabled").click()');
 await wait(()=>ui('state.lan?.running===true&&!!document.querySelector(".lan-access-qr svg")&&document.querySelector("#lanAccessEnabled").checked'),'switched on from the settings');
 const {port,key}=access.settings,entry='http://127.0.0.1:'+port,address=await ui('document.querySelector("#lanAccessUrl").textContent');
 assert.match(address,new RegExp('^http://\\d+\\.\\d+\\.\\d+\\.\\d+:'+port+'/\\?k='+key+'$'));assert.equal(access.listening,true);
 // 二维码要按屏幕上真正画出来的样子检查：截下它所在的那一块，逐个模块（连同四周留白）和这个地址应有的图样对比。
 await ui('document.querySelector("#lanAccessCard").scrollIntoView({block:"center"})');await sleep(250);
 const box=await ui('(()=>{const r=document.querySelector(".lan-access-qr svg").getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}})()');
 const shot=await win.webContents.capturePage(box),png=shot.toPNG(),pw=png.readUInt32BE(16),ph=png.readUInt32BE(20),pixels=shot.toBitmap();assert.equal(pixels.length,pw*ph*4);
 const {qrMatrix}=require('../src/renderer/qr.js'),want=qrMatrix(address),cells=want.length+8;let wrong=0,dark=0;
 for(let r=0;r<cells;r++)for(let col=0;col<cells;col++){const o=(Math.floor((r+.5)*ph/cells)*pw+Math.floor((col+.5)*pw/cells))*4,isDark=pixels[o]+pixels[o+1]+pixels[o+2]<384,should=!!want[r-4]?.[col-4];dark+=isDark;if(isDark!==should)wrong++;}
 assert.equal(wrong,0,`QR code as drawn differs from the pattern in ${wrong} of ${cells*cells} modules`);assert(dark>200);
assert.equal(JSON.parse(fs.readFileSync(path.join(root,'lan-access.json'),'utf8')).enabled,true);
 fs.mkdirSync(path.resolve('release/local-lan/source-output'),{recursive:true});fs.writeFileSync(path.resolve('release/local-lan/source-output/settings-card.png'),(await win.webContents.capturePage()).toPNG());
 const refused=await ui(`window.facet.request('lan-copy',{text:'http://evil.example/?k=${key}'})`);assert.equal(refused.ok,false);
 await ui(`route('browser',${JSON.stringify(a.id)})`);await wait(()=>c.runtimes.get(a.id).view.getVisible(),'instance shown again');
 pass(`Phone access is off until switched on in the settings; the card then shows the address with the key, and the QR code drawn on screen matches that address in all ${cells*cells} modules; only such an address can be copied`);

 phone=new BrowserWindow({width:420,height:780,show:true,title:'phone stand-in',webPreferences:{sandbox:true,contextIsolation:true,partition:'lan-test-phone'}});
 // 手机浏览器用的是普通的 WebRTC 设置；应用给自己每个页面加的防旁路策略不适用于手机。
 phone.webContents.setWebRTCIPHandlingPolicy('default');const tap=code=>phone.webContents.executeJavaScript(code,true),look=code=>phone.webContents.executeJavaScript(code);
 await phone.loadURL(entry+'/').catch(()=>{});assert.match(await look('document.body.innerText'),/无法打开：地址里没有访问密钥/);
 // 真手机是从扫码工具或聊天里点开地址的，对浏览器来说这是「别的站点带过来的访问」，刚存下的 Cookie 在这种访问里可能不被带上。
 // 所以这里不直接打开地址，而是从另一个来源的页面点链接过去；并且先试浏览器完全不留 Cookie 的情况。
 const viaLink=async()=>{await phone.loadURL('data:text/html,'+encodeURIComponent(`<title>elsewhere</title><a id="go" href="${entry}/?k=${key}">open</a>`));await tap('document.getElementById("go").click()');await wait(()=>look('typeof facetLan==="object"&&facetLan.state().connected&&document.querySelectorAll("#instances button").length===1'),'viewer page opened through a link from another site');};
 const listed=()=>look('typeof facetLan==="object"&&facetLan.state().connected&&document.querySelectorAll("#instances button").length===1');
 phone.webContents.session.webRequest.onHeadersReceived((details,callback)=>{const headers={...details.responseHeaders};for(const name of Object.keys(headers))if(name.toLowerCase()==='set-cookie')delete headers[name];callback({responseHeaders:headers});});
 await viaLink();await sleep(400);assert.equal(phone.webContents.getURL(),entry+'/?k='+key,'without a cookie the key stays in the address, so a reload still works');
 assert.deepEqual(await phone.webContents.session.cookies.get({}),[]);phone.webContents.reload();await sleep(300);await wait(listed,'reload without cookies');
 phone.webContents.session.webRequest.onHeadersReceived(null);
 await viaLink();await wait(()=>phone.webContents.getURL()===entry+'/','with the cookie kept the key leaves the address bar');
 const kept=await phone.webContents.session.cookies.get({});assert.deepEqual(kept.map(x=>[x.name,x.httpOnly,x.sameSite]),[['facet_lan',true,'lax']]);
 phone.webContents.reload();await sleep(300);await wait(listed,'reload with the cookie');
 await wait(()=>look('facetLan.state().connected&&document.querySelectorAll("#instances button").length===1'),'instance list on the phone');
 assert.deepEqual(await look('[...document.querySelectorAll("#instances button")].map(b=>[b.querySelector("b").textContent,b.querySelector("small").textContent])'),[[a.name,'first page · 本机 IP 直连']]);
 assert.equal(access.uiSnapshot().viewers,1);
 pass('Without the key the phone is told why it cannot enter. Opened through a link from another site the page works, with cookies and without; with the cookie kept the key leaves the address bar. The list shows the running instance with its page title, not the stopped one');

 const stats=()=>look('facetLan.stats()'),state=()=>look('facetLan.state()');
 const flowing=async(label,ms=2000)=>{const before=await stats();await sleep(ms);const after=await stats();const frames=after.frames-before.frames;if(frames<ms/1000*10)assert.fail(label+': only '+frames+' frames in '+ms+' ms; phone='+JSON.stringify(await state())+' caster='+JSON.stringify(await cast.window?.webContents.executeJavaScript('[...casts.values()].map(x=>[x.connection.connectionState,x.connection.iceConnectionState,...x.stream.getTracks().map(t=>t.kind+":"+t.readyState+(t.muted?":muted":""))])').catch(e=>e.message))+' view='+JSON.stringify({visible:c.runtimes.get(a.id).view.getVisible(),bounds:c.runtimes.get(a.id).view.getBounds(),title:wc().getTitle()}));return {frames,audio:after.audioPackets-before.audioPackets};};
 // 这个测试看的是画面：打开方式选「电脑画面」（默认是手机原生）。
 await tap('document.querySelector(\'#opens button[data-open="cast"]\').click()');assert.equal((await state()).opening,'cast');
 await tap('document.querySelector("#instances button").click()');
 await wait(async()=>{const s=await state();return s.peer==='connected'&&s.width>0&&s.playing;},'picture on the phone');
 const first=await flowing('visible instance');const shown=await state();
 assert.equal(await look('document.getElementById("stage").hidden'),false);assert.equal(await look('document.getElementById("name").textContent'),a.name);assert.equal(await look('document.getElementById("notice").hidden'),true);
 assert.equal(cast.window.isVisible(),false);assert.equal(cast.window.webContents.getWebRTCIPHandlingPolicy(),'default');assert.equal(wc().getWebRTCIPHandlingPolicy(),'disable_non_proxied_udp');
 pass(`Tapping the instance shows its live picture on the phone (${shown.width}x${shown.height}, ${first.frames} frames in 2 s) from a hidden casting page; the instance page keeps its strict WebRTC policy`);

 wc().sendInputEvent({type:'mouseDown',x:200,y:200,button:'left',clickCount:1});wc().sendInputEvent({type:'mouseUp',x:200,y:200,button:'left',clickCount:1});
 await wait(()=>wc().executeJavaScript('window.audioState==="running"'),'tone in the instance page');
 const sound=await flowing('with sound');assert(sound.audio>=50,'audio packets: '+sound.audio);assert.equal((await state()).muted,false);
 pass(`Sound of the instance page reaches the phone (${sound.audio} audio packets in 2 s) and plays unmuted`);

 await ui(`route('overview')`);await wait(()=>!c.runtimes.get(a.id).view.getVisible(),'instance hidden on the computer');
 const hidden=await flowing('instance hidden on the computer');
 await wc().loadURL(source+'/next');await wait(()=>wc().getTitle()==='second page','navigation inside the instance');
 const moved=await flowing('after navigating inside the instance');assert.equal((await state()).peer,'connected');
 // Another site: the page moves to a different renderer process and gets a new main frame.
 const pid=wc().mainFrame.processId;await wc().loadURL(source.replace('127.0.0.1','localhost')+'/next');await wait(()=>wc().getURL().startsWith('http://localhost:')&&wc().getTitle()==='second page','navigation to another site');
 const crossed=await flowing('after navigating to another site');
 pass(`The picture keeps coming while the instance is not shown on the computer (${hidden.frames} frames in 2 s), across a navigation inside the site (${moved.frames}) and to another site (${crossed.frames}; renderer process ${pid===wc().mainFrame.processId?'kept':'changed'})`);

 // The instance is still not shown on the computer: the new tab has never been on screen.
 const old=wc(),made=(await state()).connections;await c.newTab(a.id,{url:source+'/tab'});await wait(()=>wc()!==old&&wc().getTitle()==='another tab','new tab in the instance');
 await wait(async()=>{const s=await state();return s.connections>made&&s.peer==='connected'&&cast.casts.values().next().value?.contents===wc()&&(await stats()).frames>5;},'cast follows the new tab');assert.equal(c.runtimes.get(a.id).view.getVisible(),false);
 const tab=await flowing('new tab');
 pass(`Switching the instance to another tab moves the picture to that tab without the phone doing anything (${tab.frames} frames in 2 s)`);

 await tap('document.getElementById("back").click()');await wait(()=>look('!document.getElementById("shell").hidden&&document.getElementById("stage").hidden'),'back to the list');
 await wait(()=>cast.casts.size===0&&cast.window===null,'cast ends when the phone leaves');
 await wait(()=>look('document.querySelector("#instances small").textContent==="another tab · 本机 IP 直连"'),'list shows the current page title');
 await tap('document.querySelector("#instances button").click()');await wait(async()=>(await state()).peer==='connected','picture again');await flowing('second visit');
 await c.stop(a.id);await wait(()=>look('!document.getElementById("shell").hidden&&document.getElementById("stage").hidden'),'phone returns to the list when the instance stops');
 assert.equal(await look('document.getElementById("status").textContent'),'这个实例已经停止');
 await wait(()=>look('document.querySelectorAll("#instances button").length===0&&!document.getElementById("empty").hidden'),'empty list');assert.equal(cast.casts.size,0);
 pass('Leaving ends the cast; coming back works; stopping the instance on the computer returns the phone to the list with the reason');

 await ui(`route('settings')`);await wait(()=>ui('document.querySelector("#lanAccessStatus")?.textContent==="已开启 · 1 部手机在线"'),'the card counts the connected phone');
 // 设置页开着的时候又来一部手机、再离开：卡片上的数字跟着变，不用重新进这一页。
 const second=new (require('ws'))(`ws://127.0.0.1:${port}/ws`,{headers:{cookie:require('../src/main/lan-access.cjs').COOKIE+'='+key},origin:entry});second.on('error',()=>{});
 await wait(()=>ui('document.querySelector("#lanAccessStatus")?.textContent==="已开启 · 2 部手机在线"'),'a second phone is counted while the settings stay open');
 second.close();await wait(()=>ui('document.querySelector("#lanAccessStatus")?.textContent==="已开启 · 1 部手机在线"'),'and no longer counted after it left');
 await ui('document.querySelector("#lanAccessEnabled").click()');
 await wait(()=>ui('state.lan?.running===false&&!document.querySelector(".lan-access-entry")'),'switched off from the settings');await wait(()=>look('document.getElementById("status").textContent==="电脑上已关闭手机访问"'),'phone told that access was switched off');
 assert.equal(access.listening,false);assert.equal(access.uiSnapshot().viewers,0);assert.equal(cast.window,null);
 await phone.loadURL(entry+'/?k='+key).then(()=>assert.fail('the entry must be closed'),()=>{});
 pass('The card counts connected phones as they come and go; switching phone access off on the computer tells the phone, closes the entry and the casting page');
}catch(e){errors.push(e.stack);console.error(e);}finally{
 try{await closeLan?.();await c?.closeAll();}catch(e){errors.push(e.stack);}
 for(const w of [phone,win])try{w?.destroy();}catch{}
 server?.closeAllConnections();server?.close();
 fs.mkdirSync(path.resolve('release/local-lan/source-output'),{recursive:true});fs.writeFileSync(path.resolve('release/local-lan/source-output/result.json'),JSON.stringify({results,errors},null,2));
 app.exit(errors.length?1:0);}});
