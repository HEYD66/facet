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
 // 「电脑上的排版」= 应用给浏览区域的大小（c.bounds）。应用窗口刚开起来时这个大小还会变一次
 // （2026-12-02 两次失败：这里量到 970x583，后来没有手机排版时页面是 970x558），所以下面和当时的 c.bounds 比，不和这里量的比。
 const initial=await remote('[innerWidth,innerHeight]'),area=()=>[c.bounds.width,c.bounds.height];
 const ratio=await remote('devicePixelRatio'),screenBefore=await remote('[screen.width,screen.height]');assert(initial[0]>700,'the page starts at the size of the computer window: '+initial);
 const {port,key}=access.settings,entry='http://127.0.0.1:'+port;

 phone=new BrowserWindow({width:420,height:780,show:true,title:'phone stand-in',webPreferences:{sandbox:true,contextIsolation:true,partition:'lan-test-phone-input'}});
 phone.webContents.setWebRTCIPHandlingPolicy('default');const tapUi=code=>phone.webContents.executeJavaScript(code,true),look=code=>phone.webContents.executeJavaScript(code);
 await phone.loadURL(entry+'/?k='+key).catch(()=>{throw Error('loopback viewer failed to load');});await wait(()=>look('typeof facetLan==="object"&&facetLan.state().connected&&document.querySelectorAll("#instances button").length===1'),'instance list on the phone');
 // 这个测试在画面上操作：打开方式选「电脑画面」（默认是手机原生）。
 await tapUi('document.querySelector(\'#opens button[data-open="cast"]\').click()');
 const connectionState=async()=>{
  const receiver=await look(`(()=>{
   const s=facetLan.state(),v=document.getElementById('video');
   return {connected:s.connected,watching:!!s.watching,peer:s.peer,connections:s.connections,playing:s.playing,width:s.width,height:s.height,ready:v.readyState,paused:v.paused};
  })()`);
  const sender=await cast.window?.webContents.executeJavaScript(`[...casts.values()].map(x=>({peer:x.connection?.connectionState,ice:x.connection?.iceConnectionState,round:x.n,tracks:x.stream?.getTracks().map(t=>[t.kind,t.readyState,t.muted])}))`).catch(()=>[]);
  return {receiver,sender,casts:cast.casts.size,starting:cast.starting.size,queued:cast.queuedStarts.size};
 };
 await wait(async()=>c.bounds&&JSON.stringify(await remote('[innerWidth,innerHeight]'))===JSON.stringify(area()),'settled desktop viewport before casting');
 const desktop=area(),started=performance.now();
 console.log('PHONE_SIZE',JSON.stringify({initial,desktop}));
 const dropTest=process.env.FACET_LAN_DROP_ANSWER;
 if(['1','all','leave'].includes(dropTest)){
  // Discard only the first answer. Do not keep any SDP, candidates or URLs.
  await look(`(()=>{
   const send=WebSocket.prototype.send;
   window.dropped=0;
   WebSocket.prototype.send=function(text){
    const m=JSON.parse(text);
    if(m.type==='signal'&&m.data?.description?.type==='answer'){
     window.dropped++;
     if(${dropTest==='1'})WebSocket.prototype.send=send;
     return;
    }
    return send.call(this,text);
   };
  })()`);
 }
 await tapUi('document.querySelector("#instances button").click()');
 if(dropTest==='all'||dropTest==='leave'){
  await wait(()=>look('window.dropped===1'),'first answer discarded');
  if(dropTest==='leave'){
   await tapUi('document.getElementById("back").click()');
   await sleep(5600);
  }
  await wait(()=>look('!facetLan.state().watching&&document.getElementById("stage").hidden'),'failed cast left the stage',300);
  await wait(()=>!cast.casts.size&&!cast.starting.size&&!cast.window,'closing failed cast');
  await cast.queue;
  const expected=dropTest==='all'?2:1;
  assert.equal(await look('window.dropped'),expected);
  assert.equal(await look('facetLan.state().connections'),expected);
  assert.equal(c.runtimes.get(a.id).remoteViewport,null);
  assert.deepEqual(await remote('[innerWidth,innerHeight]'),desktop);
  pass(dropTest==='leave'?'Leaving cancels an unconnected picture and its retry':'Two lost answers leave the viewer cleanly after one retry');
  return;
 }
 try{
  await wait(async()=>{const s=await look('facetLan.state()');return s.peer==='connected'&&s.width>0&&s.playing;},'picture on the phone');
 }finally{console.log('PHONE_START',JSON.stringify({elapsed:Math.round(performance.now()-started),...await connectionState()}));}
 if(process.env.FACET_LAN_DROP_ANSWER==='1'){
  assert.equal(await look('window.dropped'),1);
  assert.equal((await connectionState()).receiver.connections,2);
  pass('Opening the picture recovers once when the first answer is lost');
 }
 if(process.env.FACET_LAN_CYCLES==='1'){
  let previous=cast.serial;
  for(let i=0;i<6;i++){
   await tapUi('document.getElementById("back").click()');
   await wait(()=>!cast.casts.size&&!cast.starting.size,'stop before reconnecting');
   await cast.queue;
   const start=performance.now();
   await tapUi('document.querySelector("#instances button").click()');
   try{
    await wait(async()=>{
     const s=await look('facetLan.state()');
     return s.peer==='connected'&&s.width>0&&s.playing;
    },'fresh picture');
   }finally{console.log('PHONE_START',JSON.stringify({cycle:i+1,elapsed:Math.round(performance.now()-start),...await connectionState()}));}
   const current=[...cast.casts.values()][0];
   assert(current&&current.n>previous&&current.ready);
   assert(!cast.input(current.viewer.id,{kind:'tap',x:.5,y:.5,n:previous}));
   previous=current.n;
  }
  pass('Six fresh viewer connections play independently and reject earlier picture numbers');
 }
 await wait(()=>look('!!facetLan.state().page'),'page state on the phone');
 const size=()=>remote('[innerWidth,innerHeight]');
 // A previous stream can still be playing when the desktop size changes.
 // Check the first decoded frame of the current offer before interacting.
 const picture=async label=>{
  try{
   await wait(async()=>{
    const s=await look('facetLan.state()'),sender=[...cast.casts.values()][0];
    return sender?.ready&&!sender.replacing&&s.round===sender.n&&s.peer==='connected'&&s.width>0&&s.playing;
   },label,240);
  }catch(error){
   throw Error(error.message+' '+JSON.stringify(await connectionState()));
  }
 };
 // 手机在看的时候，页面按手机屏幕的大小排版：宽和高是手机报来的大小，但不超过电脑上浏览区域能给的大小；1:1，不缩放。
 const fitted=async()=>{const view=(await look('facetLan.state()')).view;assert(view&&view.width>300,'the phone told its size');return [Math.min(view.width,c.bounds.width),Math.min(view.height,c.bounds.height)];};
 const phoneSize=await fitted();await wait(async()=>JSON.stringify(await size())===JSON.stringify(phoneSize),'the page is laid out at the size of the phone screen');
 await picture('picture at the phone size');await sleep(1200);
 assert(phoneSize[0]<desktop[0]);assert.equal(await remote('devicePixelRatio'),ratio,'only the size changes: the pixel ratio the page reports stays as it was');assert.deepEqual(await remote('[screen.width,screen.height]'),screenBefore,'and so does the screen it reports');
 const bounds=c.runtimes.get(a.id).view.getBounds();assert.deepEqual([bounds.width,bounds.height],phoneSize);
 await wait(async()=>{const s=await look('facetLan.state()');return Math.abs(s.width/s.height-phoneSize[0]/phoneSize[1])<0.03;},'the picture has the shape of the page');
 // 换字号：一个手机点代表更多的页面像素，页面就更宽、字更小更清楚。
 await tapUi('document.getElementById("layout").click()');assert.equal((await look('facetLan.state()')).layout,2);const smaller=await fitted();assert(smaller[0]>=phoneSize[0]);
 await wait(async()=>JSON.stringify(await size())===JSON.stringify(smaller),'the page follows another text size');
 await tapUi('document.getElementById("layout").click()');await tapUi('document.getElementById("layout").click()');assert.equal((await look('facetLan.state()')).layout,0);
 try{await wait(async()=>JSON.stringify(await size())===JSON.stringify(area()),'the computer layout on request');}catch(error){throw Error(error.message+': page '+JSON.stringify(await size())+', computer '+JSON.stringify(area())+' (at the start '+JSON.stringify(desktop)+'), phone '+JSON.stringify(await look('facetLan.state()'))+', cap '+JSON.stringify(c.runtimes.get(a.id).remoteViewport||null)+', casts '+cast.casts.size+'/'+cast.starting.size);}await picture('picture at the computer size');await sleep(1200);const computer=await size();
 assert.equal(await remote('devicePixelRatio'),ratio,'the pixel ratio also stays while the picture is taken at the computer size');
 await tapUi('document.getElementById("layout").click()');assert.equal((await look('facetLan.state()')).layout,1.5);await wait(async()=>JSON.stringify(await size())===JSON.stringify(phoneSize),'back to the standard size');await sleep(300);
 pass(`While the phone watches, the page is laid out for the phone screen (${computer.join('x')} on the computer -> ${phoneSize.join('x')} for this phone; ${smaller.join('x')} with small text); the pixel ratio (${ratio}) and the screen size it reports do not change`);

 // 画面连着重开两次（这里是连点两下「Aa」），而手机对前一次的应答到得晚：晚到的应答不属于现在的画面，电脑要丢掉它。
 // 代替手机的窗口压住对第一次画面的应答，等对第二次的应答要发出时先放它出去——最坏的次序：
 // 没有编号时，电脑把它当成对第二次的应答，真正的应答反而被拒绝，两边一直连不上（约半分钟后才报断开）。
 await picture('picture at the standard size');
 await look(`(()=>{const send=WebSocket.prototype.send;let held=null;window.late={};WebSocket.prototype.send=function(text){let m;try{m=JSON.parse(text);}catch{}
  if(m&&m.type==='signal'&&m.data&&m.data.description&&!window.late.done){const n=m.data.n===undefined?null:m.data.n;
   if(held===null){held=text;window.late.held=n;window.late.holding=true;return;}
   window.late.next=n;window.late.done=true;send.call(this,held);}
  return send.call(this,text);};})()`);
 await tapUi('document.getElementById("layout").click()');await wait(()=>look('window.late.holding===true'),'the answer to the first picture is held back');
 await tapUi('document.getElementById("layout").click()');await wait(()=>look('window.late.done===true'),'both answers went out, the late one first');
 await picture('picture after a late answer to the picture before');
 const late=await look('window.late'),numbers=await cast.window.webContents.executeJavaScript('[...casts.values()].map(x=>x.n)');
 assert(Number.isInteger(late.held)&&late.next>late.held,'the two pictures have their own numbers: '+JSON.stringify(late));assert.deepEqual(numbers,[late.next],'the picture in use is the later one');
 // 标准 → 小字 → 大字（现在）；再点两下经过「电脑排版」回到标准。
 assert.equal((await look('facetLan.state()')).layout,1);
 await tapUi('document.getElementById("layout").click()');await tapUi('document.getElementById("layout").click()');assert.equal((await look('facetLan.state()')).layout,1.5);await wait(async()=>JSON.stringify(await size())===JSON.stringify(phoneSize),'back to the standard size again');await picture('picture back at the standard size');
 pass(`An answer that arrives late, for a picture that has been replaced (number ${late.held}), is dropped; the picture that replaced it (number ${late.next}) connects`);

 // 手指（这里是鼠标）在手机画面上的动作。位置用页面里的坐标给出，换算成手机屏幕上的点。
 const spot=async(x,y)=>{const [w,h]=await size();const p=await look(`facetLan.point(${x/w},${y/h})`);assert(p,'picture is on the phone screen');return {x:Math.round(p.x),y:Math.round(p.y),scale:p.height/h};};
 const press=async(x,y)=>{const p=await spot(x,y);phone.webContents.sendInputEvent({type:'mouseMove',x:p.x,y:p.y});phone.webContents.sendInputEvent({type:'mouseDown',x:p.x,y:p.y,button:'left',clickCount:1});await sleep(40);phone.webContents.sendInputEvent({type:'mouseUp',x:p.x,y:p.y,button:'left',clickCount:1});return p;};
 const logged=()=>remote('log');
 const focusedBefore=BrowserWindow.getFocusedWindow()?.id??null;

 const received=[],originalInput=cast.input;
 cast.input=function(viewerId,message){
  const accepted=originalInput.call(this,viewerId,message);
  received.push({numbered:message.n===this.casts.get(viewerId)?.n&&Number.isInteger(message.n),accepted});
  return accepted;
 };
 const p1=await press(280,150);const click=await wait(async()=>(await logged()).find(row=>row[0]==='click'),'the tap arrives as a click');
 assert.deepEqual(received,[{numbered:true,accepted:true}]);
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
 assert.deepEqual(await size(),phoneSize,'the page keeps the phone size while it is not shown on the computer');
 await press(280,150);const hiddenClick=await wait(async()=>(await logged()).find(row=>row[0]==='click'&&row[1]==='b'),'tap while the instance is not shown');assert(Math.abs(hiddenClick[2]-280)<=slack&&Math.abs(hiddenClick[3]-150)<=slack);
 await press(350,236);await wait(()=>remote('document.activeElement&&document.activeElement.id==="t"'),'caret while not shown');
 await tapUi('document.getElementById("keyboard").click()');phone.webContents.focus();await phone.webContents.insertText('不在屏幕上');
 await wait(()=>remote('document.getElementById("t").value==="不在屏幕上"'),'typing while not shown');
 assert.equal(await remote('document.hasFocus()'),true,'the page behaves as the one in use');assert.equal(c.runtimes.get(a.id).view.getVisible(),false);assert.equal(win.webContents.getURL().includes('index.html'),true);
 await tapUi('document.getElementById("keyboard").click()');
 pass('While the instance is not shown on the computer, taps and typing from the phone still reach its page, and the page keeps behaving as the one in use');
 assert(received.every(row=>row.numbered&&row.accepted),'viewer inputs are bound to the current picture');
 cast.input=originalInput;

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
 pass('A tapped link is followed and the phone shows where the page is; back, forward, reload and an address typed on the phone work; local files and other non-web addresses are refused with the reason, and the phone stays on the picture');

 assert.equal(BrowserWindow.getFocusedWindow()?.id??null,phone.id,'the test itself focused the phone window for typing');assert.notEqual(focusedBefore,undefined);
 await tapUi('document.getElementById("back").click()');await wait(()=>look('!document.getElementById("shell").hidden&&document.getElementById("stage").hidden'),'back to the list');await wait(()=>cast.casts.size===0,'cast ended');
 await wait(async()=>!(await remote('document.hasFocus()')),'after the phone left, the page that is not shown no longer counts as the one in use');
 await cast.queue;
 const restored=await size(),host=c.lastPageSize;
 console.log('PHONE_SIZE',JSON.stringify({initial,desktop,restored,host:[host.width,host.height],capActive:!!c.runtimes.get(a.id).remoteViewport}));
 assert.deepEqual([host.width,host.height],desktop);
 await wait(async()=>JSON.stringify(await size())===JSON.stringify(desktop),'after the phone left, the page is back at the size of the computer window');
 // 实例没显示在电脑上时手机再进来：页面照样按手机的大小排版，离开后再恢复。
 await tapUi('document.querySelector("#instances button").click()');await wait(async()=>{const s=await look('facetLan.state()');return s.peer==='connected'&&s.width>0&&s.playing;},'picture again');
 await wait(async()=>JSON.stringify(await size())===JSON.stringify(phoneSize),'phone size while the instance is not shown');assert.equal(await remote('devicePixelRatio'),ratio);
 // 给没显示的页面换大小时，会把它在窗口右边缘露出一列像素片刻；之后它必须重新隐藏，不能留在设置页上面。
 await sleep(500);assert.equal(c.runtimes.get(a.id).view.getVisible(),false,'the page of an instance that is not shown must not stay visible on the computer');
 await wait(async()=>{const s=await look('facetLan.state()');return Math.abs(s.width/s.height-phoneSize[0]/phoneSize[1])<0.03;},'the picture has the shape of the page again');
 await tapUi('document.getElementById("back").click()');await wait(async()=>JSON.stringify(await size())===JSON.stringify(desktop),'back at the computer size again');await sleep(500);assert.equal(c.runtimes.get(a.id).view.getVisible(),false);
 // 手机刚走又立刻回来、再走：两次改大小不会撞在一起把页面留在屏幕上。
 await tapUi('document.querySelector("#instances button").click()');await sleep(60);await tapUi('document.getElementById("back").click()');await sleep(60);await tapUi('document.querySelector("#instances button").click()');await sleep(80);await tapUi('document.getElementById("back").click()');
 await wait(()=>cast.casts.size===0&&cast.starting.size===0,'quiet again');await sleep(900);assert.equal(c.runtimes.get(a.id).view.getVisible(),false,'still hidden after coming and going quickly');await wait(async()=>JSON.stringify(await size())===JSON.stringify(desktop),'computer size after coming and going quickly');
 pass(`When the phone leaves, the page goes back to its normal state and to the size of the computer window (${desktop.join('x')}), also when the instance is not shown on the computer`);
}catch(e){errors.push(e.stack);console.error(e);}finally{
 try{await closeLan?.();await c?.closeAll();}catch(e){errors.push(e.stack);}
 for(const w of [phone,win])try{w?.destroy();}catch{}
 server?.closeAllConnections();server?.close();
 fs.writeFileSync(path.join(root,'input-result.json'),JSON.stringify({results,errors},null,2));
 app.exit(errors.length?1:0);}});
