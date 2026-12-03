'use strict';
// 手机访问的「千面手机版」页面：首页（搜索或输入网址、正在浏览、常用站点、最近打开）、标签页、我的。
// 在代替手机的窗口里像用户那样点，检查电脑上的实例真的照做了，画面也跟到了对的页面上。
// 每个页面一种底色，用手机收到的画面中心的颜色判断画面里是哪个页面。
const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'facet-lan-home-'));app.setPath('userData',root);
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs'),{installLanAccess}=require('../src/main/lan-cast.cjs'),{loadSettings}=require('../src/main/lan-access.cjs');
const results=[],errors=[],sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,label,n=200)=>{let last;for(let i=0;i<n;i++){try{if(last=await fn())return last;}catch{}await sleep(50);}throw Error('Timeout '+label);};
const pass=name=>{results.push(name);console.log('PASS '+name);};
process.on('uncaughtException',error=>{errors.push('uncaught: '+(error?.stack||error));console.error(error);});
setTimeout(()=>{console.error('WATCHDOG');app.exit(2);},180000).unref();
const PAGES={'/':['page one','#1e5fd0',0],'/two':['page two','#1fa043',300],'/slow':['slow page','#c62828',4000]};
const html=(title,color)=>`<!doctype html><title>${title}</title><body style="margin:0;height:100vh;background:${color}"><h1 style="margin:0;padding:30px;color:#fff;font:700 28px sans-serif">${title}</h1>`;
const output=path.resolve('release/local-lan/source-output');
let win,c,server,six,phone,access,cast,closeLan;
app.whenReady().then(async()=>{try{
 server=http.createServer((request,response)=>{
  // /echo answers with the body it got: the phone's native page checks that a POST body arrives at the site.
  if(request.method==='POST'&&request.url.split('?')[0]==='/echo'){const chunks=[];request.on('data',c=>chunks.push(c));request.on('end',()=>{response.setHeader('Content-Type','text/plain; charset=utf-8');response.end(Buffer.concat(chunks));});return;}
  const row=PAGES[request.url.split('?')[0]]||PAGES['/'];setTimeout(()=>{response.setHeader('Content-Type','text/html; charset=utf-8');response.setHeader('Cache-Control','no-store');response.end(html(row[0],row[1]));},row[2]);});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const port0=server.address().port,source='http://127.0.0.1:'+port0,other='http://localhost:'+port0;
 // "localhost" is another site than 127.0.0.1 for the browser, so going from one to the other replaces the page's frame.
 six=http.createServer((request,response)=>server.emit('request',request,response));await new Promise(r=>{six.once('error',r);six.listen(port0,'::1',r);});
 win=new BrowserWindow({width:1200,height:800,show:true,webPreferences:{preload:path.join(__dirname,'../src/main/preload.cjs'),sandbox:true,contextIsolation:true}});
 c=new Controller(win,root,path.join(__dirname,'../resources/mihomo',process.platform==='win32'?'mihomo.exe':'mihomo'));const dispose=installIPC(win,c);win.once('closed',dispose);
 const a=c.store.list()[0]||c.store.create('A');c.store.update(a.id,{url:source+'/'});const b=c.store.create('B');
 await win.loadFile(path.join(__dirname,'../src/renderer/index.html'));const ui=code=>win.webContents.executeJavaScript(code);await wait(()=>ui('typeof current==="function"&&!!current()'),'control window');
 await c.start(a.id);const r=()=>c.runtimes.get(a.id),wc=()=>r().view.webContents;
 await ui(`localOpen.add(${JSON.stringify(a.id)});route('browser',${JSON.stringify(a.id)})`);await wait(()=>wc().getTitle()==='page one','instance page');
 // 实例不显示在电脑上：用户在手机上用的时候，电脑上多半开着别的东西。
 await ui(`route('settings')`);await wait(()=>!r().view.getVisible(),'instance not shown on the computer');
 closeLan=installLanAccess(c,root,{host:'127.0.0.1',allowLoopback:true});access=c.lanAccess;cast=access.cast;await access.save({enabled:true});
 const {port,key}=access.settings,entry='http://127.0.0.1:'+port,file=path.join(root,'lan-access.json');

 phone=new BrowserWindow({width:420,height:860,show:true,title:'phone stand-in',webPreferences:{sandbox:true,contextIsolation:true,partition:'lan-test-phone-home'}});
 phone.webContents.setWebRTCIPHandlingPolicy('default');const tap=code=>phone.webContents.executeJavaScript(code,true),look=code=>phone.webContents.executeJavaScript(code);
 const state=()=>look('facetLan.state()'),text=id=>look(`document.getElementById(${JSON.stringify(id)}).textContent`),hidden=id=>look(`document.getElementById(${JSON.stringify(id)}).hidden`);
 const shot=async name=>{fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(output,name),(await phone.webContents.capturePage()).toPNG());};
 // The colour in the middle of the picture the phone is showing, as [r,g,b]; null while there is no picture.
 const colour=()=>look('(()=>{const v=document.getElementById("video");if(!v.videoWidth||v.paused)return null;const k=document.createElement("canvas");k.width=k.height=8;const x=k.getContext("2d");x.drawImage(v,v.videoWidth/2-4,v.videoHeight/2-4,8,8,0,0,8,8);return [...x.getImageData(4,4,1,1).data].slice(0,3);})()');
 const near=(now,hex)=>!!now&&[1,3,5].every((at,i)=>Math.abs(now[i]-parseInt(hex.slice(at,at+2),16))<=40);
 const shows=(pathname,label)=>wait(async()=>{const s=await state();return s.watching===a.id&&s.peer==='connected'&&s.playing&&near(await colour(),PAGES[pathname][1]);},label,240);
 const onStage=async()=>!(await hidden('stage'))&&await hidden('shell'),onShell=async()=>await hidden('stage')&&!(await hidden('shell'));
 const home=async()=>{await tap('document.getElementById("back").click()');await wait(onShell,'back on the home page');await wait(()=>cast.casts.size===0,'the picture ended');};
 const view=name=>tap(`document.querySelector('#tabbar button[data-view="${name}"]').click()`);
 const type=async(id,value)=>look(`document.getElementById(${JSON.stringify(id)}).value=${JSON.stringify(value)}`);

 await phone.loadURL(entry+'/?k='+key);
 await wait(async()=>{const s=await state();return s.connected&&s.current===a.id&&s.sites===8&&s.tabs===1;},'home page with the running instance, its tab and the default shortcuts');
 assert.equal(await onShell(),true);assert.equal((await state()).shown,'home');
 assert.equal(await text('current'),a.name+' · 本机 IP 直连');assert.equal(await text('status'),'');
 assert.deepEqual(await look('[...document.querySelectorAll("#sites .label")].map(node=>node.textContent)'),['YouTube','Google 新闻','BBC 中文','Hacker News','Reuters','维基百科','联合早报','GitHub','添加']);
 assert.equal(await hidden('resume'),false);assert.equal(await text('resumeTitle'),'page one');assert.equal(await text('resumeHost'),'127.0.0.1:'+port0);
 assert.deepEqual(await look('[...document.querySelectorAll("#tabbar button")].map(node=>node.textContent.trim())'),['首页','标签页','AI','我的']);
 await shot('phone-home.png');
 pass('The phone opens on its home page: the running instance and its node, the page it is on, the default shortcuts, and the bar 首页 / 标签页 / AI / 我的');
 // 默认是手机原生；下面先看「电脑画面」，最后再看手机原生。
 assert.equal((await state()).opening,'web');
 await view('me');await tap('document.querySelector(\'#opens button[data-open="cast"]\').click()');assert.equal((await state()).opening,'cast');await view('home');

 // 常用站点：在手机上添加和删除，存在电脑上（清掉手机浏览器的数据也还在）。
 await tap('document.getElementById("edit").click()');assert.equal(await look('document.querySelectorAll("#sites .remove").length'),8);
 await tap('document.querySelector("#sites button[data-add]").click()');assert.equal(await hidden('adding'),false);
 await type('siteName','本地二');await type('siteURL',other.replace('http://','')+'/two');
 // An address typed without "http://" gets https, as in a browser; this local one is plain http and must be written out.
 assert.equal(await look(`facetLan.target(${JSON.stringify(other.replace('http://','')+'/two')})`),other+'/two','localhost keeps plain http');
 await tap('document.getElementById("adding").requestSubmit()');
 await wait(async()=>(await state()).sites===9,'the new shortcut is shown');assert.deepEqual(loadSettings(file).sites[8],{name:'本地二',url:other+'/two'});
 await tap('document.querySelector("#sites .remove").click()');await wait(async()=>(await state()).sites===8,'a shortcut was removed');
 assert.equal(loadSettings(file).sites.some(site=>site.name==='YouTube'),false);assert.equal(loadSettings(file).key,key);
 await tap('document.getElementById("edit").click()');assert.equal(await look('document.querySelectorAll("#sites .remove").length'),0);
 pass('Shortcuts are added and removed on the phone and kept on the computer');

 // 点常用站点：实例去那个地址，手机进到画面。这个地址 0.3 秒后才应答，而且换了站点（页面的框架被换掉）。
 const started=Date.now();await tap(`document.querySelector('#sites button[data-url="${other}/two"]').click()`);
 await wait(onStage,'the phone goes to the picture');await shows('/two','the picture shows the page the shortcut leads to');const took=Date.now()-started;
 assert.equal(wc().getURL(),other+'/two');await wait(async()=>(await state()).page?.url===other+'/two','the phone knows where the page is');
 pass(`Tapping a shortcut opens it in the instance and shows its picture (${took} ms until the picture showed the new page)`);

 await home();
 await wait(async()=>await text('resumeTitle')==='page two','the home page shows the page the instance is on now');
 assert.deepEqual(await look('[...document.querySelectorAll("#recent b")].map(node=>node.textContent)'),['page two','page one']);assert.equal(await hidden('norecent'),true);
 // 很长的标题用「…」截断，不把页面撑得比屏幕还宽（2026-12-04 真机上「最近打开」里的长标题让首页变宽、整页被缩小）。
 assert.equal(await look(`(()=>{const row=document.querySelector('#recent li').cloneNode(true);row.querySelector('b').textContent='Arena | Benchmark & Compare the Best AI Models '.repeat(4);document.getElementById('recent').append(row);const wide=document.documentElement.scrollWidth-document.documentElement.clientWidth;row.remove();return wide;})()`),0,'a long title does not make the home page wider than the screen');
 // 「继续」回到画面，不换页面。
 await tap('document.getElementById("resume").click()');await wait(onStage,'resume goes to the picture');await shows('/two','the picture of the page that was open');assert.equal(wc().getURL(),other+'/two');
 await home();
 pass('Back on the home page, the pages opened lately are listed, and the page in use can be gone back to');

 // 新标签页：在标签页里点「新标签页」，下一个地址开在新标签页里。
 await view('tabs');assert.equal((await state()).shown,'tabs');assert.equal(await look('document.querySelectorAll("#tablist li").length'),1);
 await tap('document.getElementById("newtab").click()');assert.equal((await state()).fresh,true);assert.equal((await state()).shown,'home');assert.equal(await hidden('fresh'),false);
 await type('query',source+'/');await tap('document.getElementById("find").requestSubmit()');
 await wait(onStage,'to the picture of the new tab');await wait(()=>r().tabs.size===2,'the instance has a second tab');await shows('/','the picture shows the new tab');
 assert.equal(wc().getTitle(),'page one');assert.equal((await state()).fresh,false);
 await home();await view('tabs');
 await wait(async()=>(await state()).tabs===2,'two tabs listed');
 assert.deepEqual(await look('[...document.querySelectorAll("#tablist li")].map(row=>[row.querySelector("b").textContent,row.querySelector("small").textContent,!!row.querySelector(".mark")])'),[['page two','localhost:'+port0,false],['page one','127.0.0.1:'+port0,true]]);
 await shot('phone-tabs.png');
 // 点另一个标签页：实例切过去，画面也是它。
 await tap('document.querySelector("#tablist li button[data-tab]").click()');await wait(onStage,'to the picture of the chosen tab');await shows('/two','the picture shows the chosen tab');assert.equal(wc().getTitle(),'page two');
 await home();await view('tabs');
 // 关掉不在用的那个。
 await wait(async()=>await look('document.querySelectorAll("#tablist li").length')===2&&await look('!!document.querySelector("#tablist li:first-child .mark")'),'the chosen tab is marked');
 await tap('document.querySelector("#tablist li:last-child button[data-close]").click()');await wait(()=>r().tabs.size===1,'the tab was closed in the instance');await wait(async()=>(await state()).tabs===1,'one tab listed');
 assert.equal(wc().getTitle(),'page two');
 pass('Tabs: a new tab is opened with its address, tabs are listed, switched to and closed from the phone, and the picture is the tab in use');

 // 慢网站：应答要 2.5 秒。画面先从还在的页面开始，页面到了以后画面跟过去（中间页面的框架被换掉）。
 await view('home');await type('query',source+'/slow');const slowStart=Date.now();await tap('document.getElementById("find").requestSubmit()');
 await wait(onStage,'to the picture');await shows('/two','the picture starts on the page that is still there');const first=Date.now()-slowStart;
 assert(first<3800,'the picture did not wait for the slow answer: '+first+' ms');assert.equal(wc().getURL(),other+'/two');
 await shows('/slow','the picture follows to the page that arrived');assert.equal(wc().getTitle(),'slow page');
 await wait(async()=>(await state()).page?.url===source+'/slow','the phone knows the new address');
 pass(`A slow site: the picture starts on the page that is still shown (${first} ms) and follows it to the new one when that arrives`);
 await shot('phone-stage-home.png');
 await home();

 // 不是网页的地址：留在首页，告诉原因，实例不动。搜索词变成搜索地址。
 await type('query','file:///C:/Windows/win.ini');await tap('document.getElementById("find").requestSubmit()');
 await wait(async()=>!(await hidden('toast'))&&/http/.test(await text('toast')),'the reason is shown');assert.equal(await onShell(),true);assert.equal(wc().getURL(),source+'/slow');assert.equal(cast.casts.size,0);
 assert.deepEqual(await look('["hello world","天气 东京","github.com/HEYD66/facet","example.com","1688.com","192.168.1.5:8080/a","what is 2+2","a.b","node.js 教程"].map(facetLan.target)'),['https://www.bing.com/search?q=hello%20world','https://www.bing.com/search?q='+encodeURIComponent('天气 东京'),'https://github.com/HEYD66/facet','https://example.com','https://1688.com','http://192.168.1.5:8080/a','https://www.bing.com/search?q=what%20is%202%2B2','https://www.bing.com/search?q=a.b','https://www.bing.com/search?q='+encodeURIComponent('node.js 教程')]);
 pass('Text that is not an address is turned into a search; an address that is not a web page is refused on the home page');

 // 我的：所有实例；没有运行的只列出来，手机不能启动。排版在这里也能选。
 await view('me');assert.equal((await state()).shown,'me');
 assert.deepEqual(await look('[...document.querySelectorAll("#instances li")].map(row=>[row.querySelector("b").textContent,row.firstElementChild.tagName,!!row.querySelector(".mark")])'),[[a.name,'BUTTON',true],[b.name,'DIV',false]]);
 assert.match(await look('document.querySelector("#instances li:last-child small").textContent'),/^没有运行 · 本机 IP 直连$/);
 await tap('document.querySelector(\'#layouts button[data-layout="1"]\').click()');assert.equal((await state()).layout,2);assert.equal(await look('document.querySelector(\'#layouts button[data-layout="1"]\').getAttribute("aria-pressed")'),'true');
 await tap('document.querySelector(\'#layouts button[data-layout="0"]\').click()');assert.equal((await state()).layout,1.5);
 await shot('phone-me.png');
 assert.equal(c.runtimes.get(b.id)?.status==='running',false,'nothing the phone did started the other instance');
 // 点正在运行的实例：进它的画面。
 await tap('document.querySelector("#instances button[data-id]").click()');await wait(onStage,'to the picture of the instance');await shows('/slow','the picture of the chosen instance');
 await home();
 pass('我的 lists every instance; a running one is opened with a tap, one that is not running is only listed; the layout can be chosen there');

 // 手机原生：选了以后，点实例只是选中它；打开的网址在手机自己的浏览器里打开，地址是电脑上给这个实例和这个网站的端口，
 // 页面注入了改地址的脚本。电脑上的实例不跟着去，也没有画面。
 await view('me');await tap('document.querySelector(\'#opens button[data-open="web"]\').click()');assert.equal((await state()).opening,'web');
 await tap('document.querySelector("#instances button[data-id]").click()');await wait(async()=>(await state()).shown==='home','choosing an instance goes back to the home page');assert.equal(await onShell(),true);assert.equal(cast.casts.size,0);
 const instanceAt=wc().getURL();
 await type('query',source+'/two');await tap('document.getElementById("find").requestSubmit()');
 const phoneAt=()=>{try{return new URL(phone.webContents.getURL());}catch{return null;}};
 await wait(()=>{const u=phoneAt();return u&&u.hostname==='127.0.0.1'&&u.pathname==='/two'&&![port,port0].includes(Number(u.port));},'the phone itself goes to the page on its own port');
 await wait(()=>phone.webContents.getTitle()==='page two','the page is shown in the phone browser');
 assert.equal(await look('window.__facetShim===true'),true,'the page carries the injected script');
 const webPort=Number(phoneAt().port);
 // 网页用 Request 对象发 POST（YouTube 的视频请求就是这样，发往别的来源，经网关）：换成手机地址以后，请求体还在。
 // 发往 localhost 这个来源：手机地址也是 127.0.0.1，同一个主机的地址会被当成已经是手机地址。
 const echoed=await look(`fetch(new Request(${JSON.stringify(other+'/echo')},{method:'POST',body:new TextEncoder().encode('hello 你好')})).then(r=>r.text())`);
 assert.equal(echoed,'hello 你好','the body of a POST made with a Request object reaches the site');
 assert.equal(await look(`fetch(${JSON.stringify(other+'/echo')},{method:'POST',body:'plain'}).then(r=>r.text())`),'plain','and with an address and options');
 assert.equal(await look(`fetch(new Request('/echo',{method:'POST',body:'same origin'})).then(r=>r.text())`),'same origin','and to the page’s own origin');
 // WebRTC 锁住：手机直接问 STUN、直接连 UDP 不经过电脑，会暴露手机的公网 IP。网页拿到的连接对象只允许中继、没有中继服务器，
 // 收集不到任何候选地址；从同来源的空白 iframe 里拿的也一样。
 const rtc=JSON.parse(await look(`(async()=>{const probe=async C=>{const pc=new C({iceServers:[{urls:'stun:127.0.0.1:3478'}]});const cfg=pc.getConfiguration();pc.createDataChannel('x');const found=[];pc.onicecandidate=e=>{if(e.candidate&&e.candidate.candidate)found.push(e.candidate.candidate);};await pc.setLocalDescription(await pc.createOffer());await new Promise(r=>setTimeout(r,1500));pc.close();return {policy:cfg.iceTransportPolicy,servers:cfg.iceServers.length,candidates:found.length,instance:pc instanceof C};};
  const frame=document.createElement('iframe');document.body.appendChild(frame);const inner=await probe(frame.contentWindow.RTCPeerConnection);frame.remove();
  let plain='';try{RTCPeerConnection();}catch(e){plain=e.constructor.name;}
  return JSON.stringify({top:await probe(RTCPeerConnection),inner,plain});})()`));
 assert.deepEqual(rtc.top,{policy:'relay',servers:0,candidates:0,instance:true},'WebRTC on a native page gathers nothing');
 assert.deepEqual(rtc.inner,{policy:'relay',servers:0,candidates:0,instance:true},'also from a blank iframe');
 assert.equal(rtc.plain,'TypeError','calling it without new still throws, as the real one does');
 // 实例搜索栏：网页顶部一条，写着实例名和网页的真实地址；网站自己固定在顶部的标题栏往下挪一条栏的高度，收起后复原。
 await wait(async()=>(await look('window.__facetBar.info().shown')),'the instance search bar is on the page');
 const barInfo=await look('JSON.stringify(window.__facetBar.info())');assert.equal(JSON.parse(barInfo).instance,a.name);assert.equal(JSON.parse(barInfo).value,'127.0.0.1:'+port0+'/two');
 assert.equal(await look(`(()=>{const h=document.createElement('div');h.id='siteHeader';h.style.cssText='position:fixed;top:0;left:0;right:0;height:40px;background:#000';document.body.appendChild(h);window.__facetBar.adjust();return [Math.round(h.getBoundingClientRect().top),getComputedStyle(document.documentElement).marginTop].join(' ');})()`),'44 44px','a fixed site header and the page move down by the height of the bar');
 assert.equal(await look(`(window.__facetBar.fold(true),[Math.round(document.getElementById('siteHeader').getBoundingClientRect().top),document.documentElement.style.marginTop||'none'].join(' '))`),'0 none','folding the bar puts them back');
 await look('window.__facetBar.fold(false)');
 assert.equal(await look('window.__facetBar.target("hello world")'),'https://www.bing.com/search?q=hello%20world','words are searched for');assert.equal(await look('window.__facetBar.target("example.com/a")'),'https://example.com/a');
 // 在栏里打开另一个网站：经网关跳到这个网站在这个实例下自己的端口。
 await look(`window.__facetBar.go(${JSON.stringify(other+'/two')})`);
 await wait(()=>{const u=phoneAt();return u&&u.hostname==='127.0.0.1'&&u.pathname==='/two'&&![port,port0,webPort].includes(Number(u.port));},'the bar opens another site on its own port of this instance');
 await wait(()=>phone.webContents.getTitle()==='page two','that site is shown');
 assert.equal(await look('window.__facetBar.info().value'),'localhost:'+port0+'/two');
 assert.equal(wc().getURL(),instanceAt,'the instance on the computer stays where it was');assert.equal(cast.casts.size,0);
 // 同一个实例再开同一个网站，还是这个端口。
 await phone.loadURL(entry+'/');await wait(async()=>{const s=await state();return s.connected&&s.current===a.id&&s.opening==='web';},'back on the home page, still opening in this browser');
 await type('query',source+'/');await tap('document.getElementById("find").requestSubmit()');
 await wait(()=>{const u=phoneAt();return u&&Number(u.port)===webPort&&u.pathname==='/';},'the same site keeps its port');await wait(()=>phone.webContents.getTitle()==='page one','page one in the phone browser');
 await phone.loadURL(entry+'/');await wait(async()=>(await state()).connected,'back on the home page');
 pass('手机原生: choosing an instance only selects it; an address opens in the phone browser on the port of this instance and site, with the injected script, and the instance on the computer does not move');

 // 没有 WebRTC 的手机浏览器（小米浏览器就是这样）：画面永远接不通，所以「电脑画面」不能选并写明原因，点实例也不会去要画面。
 const bare=new BrowserWindow({width:420,height:860,show:true,title:'phone without WebRTC',webPreferences:{sandbox:false,contextIsolation:false,preload:path.join(__dirname,'lan-no-webrtc-preload.cjs'),partition:'lan-test-phone-bare'}});
 try{
  const lookBare=code=>bare.webContents.executeJavaScript(code,true);
  await bare.loadURL(entry+'/?k='+key);
  await wait(async()=>{const s=await lookBare('typeof facetLan==="object"&&facetLan.state()');return s&&s.connected&&s.current===a.id;},'home page in a browser without WebRTC');
  const s=await lookBare('facetLan.state()');assert.equal(s.rtc,false);assert.equal(s.opening,'web');
  assert.equal(await lookBare('document.querySelector(\'#opens button[data-open="cast"]\').disabled'),true,'电脑画面 cannot be chosen');
  assert.equal(await lookBare('document.getElementById("nortc").hidden'),false,'the reason is shown');
  await lookBare('localStorage.setItem("facet-open","cast");document.querySelector(\'#opens button[data-open="cast"]\').click()');assert.equal((await lookBare('facetLan.state()')).opening,'web');
  // 「继续」在这里是在手机自己的浏览器里打开那个网页，不去要画面。
  const casts=cast.casts.size;await lookBare('document.getElementById("resume").click()');
  await wait(()=>{try{const u=new URL(bare.webContents.getURL());return u.port&&![port,port0].includes(Number(u.port));}catch{return false;}},'继续 opens the page in this browser');
  assert.equal(cast.casts.size,casts,'the computer is not asked for a picture');
 }finally{bare.destroy();}
 pass('A phone browser without WebRTC is told the live picture cannot work there; only 手机原生 is offered and no picture is asked for');

 // 实例停了：首页说明没有正在运行的实例，点站点不会做什么。
 await c.stop(a.id);await wait(async()=>(await state()).current==='','no instance in use');
 assert.equal(await text('current'),'没有正在运行的实例');assert.equal(await hidden('empty'),false);assert.equal(await hidden('resume'),true);
 await tap('document.querySelector("#sites button[data-url]").click()');await wait(async()=>!(await hidden('toast'))&&/没有正在运行的实例/.test(await text('toast')),'told that nothing is running');assert.equal(await onShell(),true);
 pass('With no instance running, the home page says so and opens nothing');
}catch(e){errors.push(e.stack);console.error(e);}finally{
 try{await closeLan?.();await c?.closeAll();}catch(e){errors.push(e.stack);}
 for(const w of [phone,win])try{w?.destroy();}catch{}
 for(const s of [server,six])try{s?.closeAllConnections();s?.close();}catch{}
 fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(output,'home-result.json'),JSON.stringify({results,errors},null,2));
 app.exit(errors.length?1:0);}});
