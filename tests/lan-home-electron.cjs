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
setTimeout(()=>{console.error('WATCHDOG');app.exit(2);},120000).unref();
const PAGES={'/':['page one','#1e5fd0',0],'/two':['page two','#1fa043',300],'/slow':['slow page','#c62828',4000]};
const html=(title,color)=>`<!doctype html><title>${title}</title><body style="margin:0;height:100vh;background:${color}"><h1 style="margin:0;padding:30px;color:#fff;font:700 28px sans-serif">${title}</h1>`;
const output=path.resolve('release/local-lan/source-output');
let win,c,server,six,phone,access,cast,closeLan;
app.whenReady().then(async()=>{try{
 server=http.createServer((request,response)=>{const row=PAGES[request.url.split('?')[0]]||PAGES['/'];setTimeout(()=>{response.setHeader('Content-Type','text/html; charset=utf-8');response.setHeader('Cache-Control','no-store');response.end(html(row[0],row[1]));},row[2]);});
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
 closeLan=installLanAccess(c,root,{host:'127.0.0.1'});access=c.lanAccess;cast=access.cast;await access.save({enabled:true});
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
