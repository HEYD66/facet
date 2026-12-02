'use strict';
// 手机访问的操作：在代替手机的窗口里点画面、滑动、打字、后退和输地址，检查电脑上的实例页面真的照做了。
// 实例页面自己记下收到的点击和输入；代替手机的窗口收到的是真实的鼠标事件（和手指一样走指针事件）。
const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'facet-lan-input-'));app.setPath('userData',root);
const {Controller}=require('../src/main/controller.cjs'),{installIPC}=require('../src/main/ipc.cjs'),{installLanAccess}=require('../src/main/lan-cast.cjs');
const results=[],errors=[],sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,label,n=200)=>{let last;for(let i=0;i<n;i++){try{if(last=await fn())return last;}catch{}await sleep(50);}throw Error('Timeout '+label);};
const pass=name=>{results.push(name);console.log('PASS '+name);};
process.on('uncaughtException',error=>{errors.push('uncaught: '+(error?.stack||error));console.error(error);});
setTimeout(()=>{console.error('WATCHDOG');app.exit(2);},120000).unref();
const first=`<!doctype html><title>input page</title><style>html,body{margin:0}body{height:3000px;font:16px sans-serif;background:#fff}#b{position:absolute;left:200px;top:120px;width:160px;height:60px}#f{position:absolute;left:200px;top:220px}#t{width:300px;height:30px;font:16px sans-serif}#a{position:absolute;left:200px;top:300px;font-size:24px}</style>
<button id=b>button</button><form id=f><input id=t autocomplete=off></form><a id=a href="/next">next page</a><script>
window.log=[];addEventListener('click',e=>log.push(['click',e.target.id||e.target.tagName,e.clientX,e.clientY,e.isTrusted]),true);
const t=document.getElementById('t');document.getElementById('f').addEventListener('submit',e=>{e.preventDefault();log.push(['submit',t.value]);});
for(const type of ['keydown','beforeinput'])t.addEventListener(type,e=>log.push([type,e.key||e.inputType,e.isTrusted]));</script>`;
const second='<!doctype html><title>next page</title><body style="margin:0;background:#dfe"><h1 style="margin:40px">next page</h1>';
let win,c,server,phone,access,cast,closeLan;
app.whenReady().then(async()=>{try{
 server=http.createServer((request,response)=>{response.setHeader('Content-Type','text/html; charset=utf-8');response.end(request.url==='/next'?second:first);});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const source='http://127.0.0.1:'+server.address().port;
 win=new BrowserWindow({width:1200,height:800,show:true,webPreferences:{preload:path.join(__dirname,'../src/main/preload.cjs'),sandbox:true,contextIsolation:true}});
 c=new Controller(win,root,path.join(__dirname,'../resources/mihomo',process.platform==='win32'?'mihomo.exe':'mihomo'));const dispose=installIPC(win,c);win.once('closed',dispose);
 const a=c.store.list()[0]||c.store.create('A');c.store.update(a.id,{url:source+'/'});
 await win.loadFile(path.join(__dirname,'../src/renderer/index.html'));const ui=code=>win.webContents.executeJavaScript(code);await wait(()=>ui('typeof current==="function"&&!!current()'),'control window');
 await c.start(a.id);const wc=()=>c.runtimes.get(a.id).view.webContents,remote=code=>wc().executeJavaScript(code);
 await ui(`localOpen.add(${JSON.stringify(a.id)});route('browser',${JSON.stringify(a.id)})`);await wait(()=>wc().getTitle()==='input page','instance page');
 closeLan=installLanAccess(c,root,{host:'127.0.0.1'});access=c.lanAccess;cast=access.cast;await access.save({enabled:true});
 const {port,key}=access.settings,entry='http://127.0.0.1:'+port;

 phone=new BrowserWindow({width:420,height:780,show:true,title:'phone stand-in',webPreferences:{sandbox:true,contextIsolation:true,partition:'lan-test-phone-input'}});
 phone.webContents.setWebRTCIPHandlingPolicy('default');const tapUi=code=>phone.webContents.executeJavaScript(code,true),look=code=>phone.webContents.executeJavaScript(code);
 await phone.loadURL(entry+'/?k='+key);await wait(()=>look('typeof facetLan==="object"&&facetLan.state().connected&&document.querySelectorAll("#instances button").length===1'),'instance list on the phone');
 await tapUi('document.querySelector("#instances button").click()');
 await wait(async()=>{const s=await look('facetLan.state()');return s.peer==='connected'&&s.width>0&&s.playing;},'picture on the phone');
 await wait(()=>look('!!facetLan.state().page'),'page state on the phone');
 // 手指（这里是鼠标）在手机画面上的动作。位置用页面里的坐标给出，换算成手机屏幕上的点。
 const size=()=>remote('[innerWidth,innerHeight]');
 const spot=async(x,y)=>{const [w,h]=await size();const p=await look(`facetLan.point(${x/w},${y/h})`);assert(p,'picture is on the phone screen');return {x:Math.round(p.x),y:Math.round(p.y),scale:p.height/h};};
 const press=async(x,y)=>{const p=await spot(x,y);phone.webContents.sendInputEvent({type:'mouseMove',x:p.x,y:p.y});phone.webContents.sendInputEvent({type:'mouseDown',x:p.x,y:p.y,button:'left',clickCount:1});await sleep(40);phone.webContents.sendInputEvent({type:'mouseUp',x:p.x,y:p.y,button:'left',clickCount:1});return p;};
 const logged=()=>remote('log');
 const focusedBefore=BrowserWindow.getFocusedWindow()?.id??null;

 const p1=await press(280,150);const click=await wait(async()=>(await logged()).find(row=>row[0]==='click'),'the tap arrives as a click');
 // 手机画面比页面小得多：手机上的一个像素是页面上的好几个像素，误差按这个比例算。
 const slack=Math.ceil(1/p1.scale)+2;assert.equal(click[1],'b');assert(Math.abs(click[2]-280)<=slack&&Math.abs(click[3]-150)<=slack,'click at '+click[2]+','+click[3]+' (allowed '+slack+')');assert.equal(click[4],true);
 assert.equal(await look('!document.getElementById("ripple").hidden'),true);
 pass(`A tap on the phone picture is a real click at the same spot of the instance page (aimed 280,150; clicked ${click[2]},${click[3]}; one phone pixel is ${(1/p1.scale).toFixed(1)} page pixels)`);

 await press(350,236);await wait(()=>remote('document.activeElement&&document.activeElement.id==="t"'),'the tap put the caret in the field');
 await tapUi('document.getElementById("keyboard").click()');assert.equal(await look('!document.getElementById("typing").hidden&&document.activeElement.id==="keys"'),true);
 phone.webContents.focus();await phone.webContents.insertText('hello 你好');
 await wait(()=>remote('document.getElementById("t").value==="hello 你好"'),'typed text arrives');
 assert.equal(await remote('document.hasFocus()'),true);
 await tapUi('document.getElementById("erase").click()');await wait(()=>remote('document.getElementById("t").value==="hello 你"'),'erase removes one character');
 // 在手机的输入框里把字改掉：页面上先退格删掉不同的部分，再补上新的。
 await look('(()=>{const box=document.getElementById("keys");box.value="help";box.dispatchEvent(new Event("input",{bubbles:true}));})()');
 await wait(()=>remote('document.getElementById("t").value==="help"'),'an edit in the box is mirrored');
 await tapUi('document.getElementById("typing").requestSubmit()');
 const submit=await wait(async()=>(await logged()).find(row=>row[0]==='submit'),'Enter submits the form');assert.equal(submit[1],'help');assert.equal(await look('document.getElementById("keys").value'),'');
 const typed=(await logged()).filter(row=>row[0]==='keydown'||row[0]==='beforeinput');assert(typed.length>=4);assert(typed.every(row=>row[2]===true),'the page sees real input events');
 assert(typed.some(row=>row[0]==='beforeinput'&&row[1]==='insertText')&&typed.some(row=>row[0]==='keydown'&&row[1]==='Backspace')&&typed.some(row=>row[0]==='keydown'&&row[1]==='Enter'));
 pass('Typing in the phone box is mirrored into the field of the page, Chinese included; erasing, editing and Enter work, and the page sees real input events');

 await tapUi('document.getElementById("keyboard").click()');assert.equal(await look('document.getElementById("typing").hidden'),true);
 const start=await spot(600,500),travel=120,clicksBefore=(await logged()).filter(row=>row[0]==='click').length;
 phone.webContents.sendInputEvent({type:'mouseMove',x:start.x,y:start.y});phone.webContents.sendInputEvent({type:'mouseDown',x:start.x,y:start.y,button:'left',clickCount:1});
 for(let i=1;i<=12;i++){phone.webContents.sendInputEvent({type:'mouseMove',x:start.x,y:start.y-i*travel/12,button:'left',modifiers:['leftButtonDown']});await sleep(20);}
 await sleep(200);phone.webContents.sendInputEvent({type:'mouseUp',x:start.x,y:start.y-travel,button:'left',clickCount:1});
 const expected=travel/start.scale;let scrolled=0;await wait(async()=>{const now=await remote('scrollY');const still=now>0&&now===scrolled;scrolled=now;return still;},'the page scrolled and came to rest',60);
 assert(Math.abs(scrolled-expected)<=expected*0.06+8,'scrolled '+scrolled+' for a swipe that should move the page by '+Math.round(expected));
 assert.equal((await logged()).filter(row=>row[0]==='click').length,clicksBefore,'a swipe is not a click');
 pass(`Swiping up by ${travel} phone pixels scrolls the page by ${Math.round(scrolled)} of its own pixels (${Math.round(expected)} would keep the content exactly under the finger)`);

 // 实例不显示在电脑上时照样能操作，电脑上的键盘焦点不被抢走。
 await ui(`route('settings')`);await wait(()=>!c.runtimes.get(a.id).view.getVisible(),'instance not shown on the computer');
 await remote('scrollTo(0,0);log.length=0;document.getElementById("t").value="";document.activeElement.blur()');await sleep(300);
 await press(280,150);const hiddenClick=await wait(async()=>(await logged()).find(row=>row[0]==='click'&&row[1]==='b'),'tap while the instance is not shown');assert(Math.abs(hiddenClick[2]-280)<=slack&&Math.abs(hiddenClick[3]-150)<=slack);
 await press(350,236);await wait(()=>remote('document.activeElement&&document.activeElement.id==="t"'),'caret while not shown');
 await tapUi('document.getElementById("keyboard").click()');phone.webContents.focus();await phone.webContents.insertText('不在屏幕上');
 await wait(()=>remote('document.getElementById("t").value==="不在屏幕上"'),'typing while not shown');
 assert.equal(await remote('document.hasFocus()'),true,'the page behaves as the one in use');assert.equal(c.runtimes.get(a.id).view.getVisible(),false);assert.equal(win.webContents.getURL().includes('index.html'),true);
 await tapUi('document.getElementById("keyboard").click()');
 pass('While the instance is not shown on the computer, taps and typing from the phone still reach its page, and the page keeps behaving as the one in use');

 await press(260,314);await wait(()=>wc().getTitle()==='next page','the tapped link was followed');
 await wait(()=>look(`facetLan.state().page&&facetLan.state().page.url===${JSON.stringify(source+'/next')}`),'the phone learns the new address');
 assert.deepEqual(await look('[document.getElementById("host").textContent,document.getElementById("prev").disabled,document.getElementById("next").disabled]'),['127.0.0.1:'+server.address().port,false,true]);
 await tapUi('document.getElementById("prev").click()');await wait(()=>wc().getTitle()==='input page','back');const atFirst=await wait(async()=>{const now=await look('facetLan.state().page');return now&&now.url===source+'/'&&now.forward&&now;},'the phone learns that the page went back');assert.equal(atFirst.back,wc().navigationHistory.canGoBack());assert.equal(await look('document.getElementById("next").disabled'),false);
 await tapUi('document.getElementById("next").click()');await wait(()=>wc().getTitle()==='next page','forward');await wait(()=>look(`facetLan.state().page.url===${JSON.stringify(source+'/next')}`),'the phone learns that the page went forward');
 await tapUi('document.getElementById("where").click()');assert.equal(await look('document.getElementById("url").value'),source+'/next');
 await look(`document.getElementById("url").value=${JSON.stringify(source+'/')}`);await tapUi('document.getElementById("going").requestSubmit()');await wait(()=>wc().getTitle()==='input page','address typed on the phone');
 // 手机上输的地址只能是网页：电脑上的本地文件打不开，手机留在画面上并看到原因。
 for(const bad of ['file:///C:/Windows/win.ini','javascript:alert(1)','chrome://settings']){
  await tapUi('document.getElementById("where").click()');await look(`document.getElementById("url").value=${JSON.stringify(bad)}`);await tapUi('document.getElementById("going").requestSubmit()');
  await wait(()=>look('!document.getElementById("notice").hidden&&/HTTP\\/HTTPS/.test(document.getElementById("notice").textContent)'),'refusal shown for '+bad);
  assert.equal(wc().getURL(),source+'/');assert.equal(await look('document.getElementById("stage").hidden'),false);await look('document.getElementById("notice").hidden=true');
 }
 await tapUi('document.getElementById("reload").click()');await sleep(300);await wait(()=>wc().getTitle()==='input page'&&!wc().isLoading(),'reload');
 fs.mkdirSync(path.resolve('release/local-lan/source-output'),{recursive:true});fs.writeFileSync(path.resolve('release/local-lan/source-output/phone-stage.png'),(await phone.webContents.capturePage()).toPNG());
 pass('A tapped link is followed and the phone shows where the page is; back, forward, reload and an address typed on the phone work; local files and other non-web addresses are refused with the reason, and the phone stays on the picture');

 assert.equal(BrowserWindow.getFocusedWindow()?.id??null,phone.id,'the test itself focused the phone window for typing');assert.notEqual(focusedBefore,undefined);
 await tapUi('document.getElementById("back").click()');await wait(()=>look('!document.getElementById("home").hidden'),'back to the list');await wait(()=>cast.casts.size===0,'cast ended');
 await wait(async()=>!(await remote('document.hasFocus()')),'after the phone left, the page that is not shown no longer counts as the one in use');
 pass('When the phone leaves, the page goes back to its normal state');
}catch(e){errors.push(e.stack);console.error(e);}finally{
 try{await closeLan?.();await c?.closeAll();}catch(e){errors.push(e.stack);}
 for(const w of [phone,win])try{w?.destroy();}catch{}
 server?.closeAllConnections();server?.close();
 fs.mkdirSync(path.resolve('release/local-lan/source-output'),{recursive:true});fs.writeFileSync(path.resolve('release/local-lan/source-output/input-result.json'),JSON.stringify({results,errors},null,2));
 app.exit(errors.length?1:0);}});
