'use strict';
const {WebContentsView}=require('electron');
const crypto=require('node:crypto'),path=require('node:path');
const {MAX_TABS,tabURL,forInstance}=require('./browser-tabs-state.cjs');
const PAGE_FIELDS=['url','title','pageState','lastLoadedAt','error','loadFailed'];
function focusAddress(c,id){if(!c.window.isDestroyed()){c.window.webContents.focus();c.window.webContents.send('core:focus-address',{id});}}
function current(r,tab){return r.activeTabId===tab.id;}
function sync(r,tab){if(current(r,tab)){for(const key of PAGE_FIELDS)r[key]=tab[key];r.native=tab.native||r.native;}}
function isExtensionURL(url,extensionId){if(!extensionId||typeof url!=='string')return false;try{const u=new URL(url);return u.protocol==='chrome-extension:'&&u.hostname===extensionId;}catch{return false;}}
function allowedTabURL(tab,value){if(isExtensionURL(value,tab?.extensionId))return new URL(value).href;return tabURL(value);}
function saved(r){const items=[...r.tabs.values()].filter(tab=>tab.url==='about:blank'||/^https?:/i.test(tab.url)).map(tab=>({id:tab.id,url:tab.url}));if(!items.length)return null;const activeId=items.some(x=>x.id===r.activeTabId)?r.activeTabId:items[items.length-1].id;return {activeId,items};}
// Coalesce same-document navigation bursts. A real navigation, tab change
// or teardown always flushes the current list synchronously.
function schedulePersist(c,id,r){
 if(r.pendingTabSave)return;
 const flush=()=>{try{persist(c,id,r);}catch{c.log(id,'网页标签地址保存失败，当前页面仍保留','WARN');}};
 const timer=setTimeout(flush,150);timer.unref?.();
 r.pendingTabSave={timer,flush};
}
function persist(c,id,r){
 if(r.pendingTabSave){clearTimeout(r.pendingTabSave.timer);delete r.pendingTabSave;}
 if(c.runtimes.get(id)!==r||r.tabsClosing||!r.tabs?.size)return;
 const browserTabs=saved(r);if(!browserTabs)return;
 const x=c.store.get(id),active=r.tabs.get(r.activeTabId),patch={browserTabs};
 if(/^https?:/i.test(active?.url||''))patch.url=active.url;
 if(JSON.stringify(x.browserTabs)!==JSON.stringify(browserTabs)||patch.url&&patch.url!==x.url)c.store.update(id,patch);
}
function snapshot(x,r){
 const items=r?.tabs?[...r.tabs.values()]:x.browserTabs?.items||[];
 return {activeTabId:r?.activeTabId||x.browserTabs?.activeId||null,tabs:items.map(tab=>({id:tab.id,url:tab.url,title:tab.title||(tab.url==='about:blank'?'新标签页':''),active:tab.id===(r?.activeTabId||x.browserTabs?.activeId),loaded:!!tab.view&&!tab.view.webContents.isDestroyed(),loading:!!tab.view&&!tab.view.webContents.isDestroyed()&&tab.view.webContents.isLoading(),error:tab.error||''}))};
}
async function loadPage(c,id,r,tab,willShow=true){
 if(tab.view&&!tab.view.webContents.isDestroyed())return tab;
 // Running browser tabs keep timers/rendering alive when another instance or window is selected.
 const x=c.store.get(id),view=new WebContentsView({webPreferences:{session:r.session,sandbox:true,nodeIntegration:false,nodeIntegrationInSubFrames:true,contextIsolation:true,webSecurity:true,backgroundThrottling:false}}),wc=view.webContents;
 tab.view=view;view.setVisible(false);c.window.contentView.addChildView(view);wc.setAudioMuted(c.mutedFor(id));
 // Background tabs also need native bounds before their first document. Without
 // these, clearing the minimized-window override restores a 0x0 native viewport.
 const [windowWidth,windowHeight]=c.window.getContentSize(),initialBounds=c.bounds||c.lastPageSize||{width:windowWidth,height:windowHeight};
 // Same 1:1 size the tab will be presented at, so a background tab never lays out larger than its screen.
 const initial=require('./viewport.cjs').presentedBounds(r.environment,{width:initialBounds.width,height:initialBounds.height},willShow?r.remoteViewport:null);
 view.setBounds({x:0,y:0,width:initial.width,height:initial.height});
 const alive=()=>!wc.isDestroyed()&&c.runtimes.get(id)===r&&r.tabs?.get(tab.id)===tab;
 // Each committed document can replace its native rendering widget. Reapply
 // the same unthrottled policy in all layouts after commit.
 const resumeRendering=()=>{if(alive())require('./background-rendering.cjs').resume(wc);};
 wc.on('dom-ready',resumeRendering);wc.on('did-finish-load',resumeRendering);
 const changed=()=>{if(!alive())return;const url=wc.getURL();if(url==='about:blank'||/^https?:/i.test(url)||isExtensionURL(url,tab.extensionId))tab.url=url;tab.title=wc.getTitle()||tab.fallbackTitle||'';sync(r,tab);c.emitSoon();};
 // 新建标签页首次加载默认页时，Chromium 提交跨进程导航会自动把原生焦点抢给网页视图；
 // 在用户实际点击网页或主动跳转之前，把焦点还回控制窗口，避免打断地址栏输入或掉进网页搜索框。
 const restoreAddressFocus=()=>{if(tab.keepAddressFocus&&alive()&&current(r,tab)&&c.activeId===id&&!c.grid&&!c.window.isDestroyed()&&c.window.isFocused()&&wc.isFocused())c.window.webContents.focus();};
 const navigated=()=>{changed();restoreAddressFocus();if(alive())try{persist(c,id,r);}catch{c.log(id,'网页标签地址保存失败，当前页面仍保留','WARN');}};
 wc.on('input-event',(_event,input)=>{if(tab.keepAddressFocus&&(input.type==='mouseDown'||input.type==='touchStart'||input.type==='gestureTap'))tab.keepAddressFocus=false;});
 wc.on('before-input-event',(event,input)=>{
  if(input.type!=='keyDown'||input.isAutoRepeat)return;
  if(input.key==='F12'){event.preventDefault();if(!current(r,tab))return;c.toggleDevTools(id).catch(error=>c.log(id,'开发者工具切换失败：'+error.message,'WARN'));return;}
  if(!input.control||input.alt||input.meta)return;const key=input.key.toLowerCase();
  if(key==='t'&&!input.shift){event.preventDefault();c.newTab(id,{focusAddress:true}).then(()=>focusAddress(c,id)).catch(error=>c.log(id,error.message,'WARN'));}
  else if(key==='w'&&!input.shift){event.preventDefault();c.closeTab(id,tab.id).then(res=>{if(res?.lastTabReplaced)focusAddress(c,id);}).catch(error=>c.log(id,error.message,'WARN'));}
  else if(key==='tab'){event.preventDefault();const list=[...r.tabs.keys()],index=list.indexOf(r.activeTabId);c.activateTab(id,list[(index+(input.shift?-1:1)+list.length)%list.length]).catch(()=>{});}
  else if(/^[1-9]$/.test(key)&&!input.shift){event.preventDefault();const list=[...r.tabs.keys()];c.activateTab(id,list[key==='9'?list.length-1:Math.min(Number(key)-1,list.length-1)]).catch(()=>{});}
  else if(key==='n'&&input.shift){event.preventDefault();c.window.webContents.send('core:new-instance');}
  else if(key==='l'&&!input.shift){event.preventDefault();focusAddress(c,id);}
  else if(key==='f'&&!input.shift){event.preventDefault();if(current(r,tab))try{require('./page-tools.cjs').open(c,id);}catch(error){c.log(id,error.message,'WARN');}}
 });
 require('./page-tools.cjs').attach(c,id,r,tab,wc);
 wc.setWindowOpenHandler(({url,disposition})=>{
  const popup=disposition==='new-window'&&c.popupAllowed(id,r);let checked;try{checked=tabURL(url);}catch{return popup&&url==='about:blank'?c.popupOptions(x):{action:'deny'};}
  if(popup)return c.popupOptions(x);
  setImmediate(()=>c.newTab(id,{url:checked,active:disposition!=='background-tab'}).catch(error=>c.log(id,error.message,'WARN')));return {action:'deny'};
 });
 wc.on('did-create-window',(win,details)=>c.adoptPopup(id,r,x,win,details));
 const guard=(event,url)=>{try{allowedTabURL(tab,url);}catch{event.preventDefault();}};wc.on('will-navigate',guard);wc.on('will-redirect',guard);
 wc.on('did-navigate',navigated);wc.on('did-navigate-in-page',(_e,_url,main)=>{if(main===false||!alive())return;changed();restoreAddressFocus();schedulePersist(c,id,r);});wc.on('did-stop-loading',changed);
 wc.on('page-title-updated',()=>{
  if(!alive())return;
  if(r.status!=='running'||wc.isLoading()||wc.getURL()!==tab.url)return changed();
  const title=wc.getTitle()||tab.fallbackTitle||'';
  if(tab.title===title)return;
  tab.title=title;
  if(current(r,tab))r.title=title;
  c.emitSoon(id);
 });
 wc.on('did-start-navigation',(_event,_url,inPlace,main)=>{if(main&&!inPlace)tab.loadFailed=false;});
 wc.on('did-start-loading',()=>{if(!alive())return;tab.pageState='加载中';sync(r,tab);c.emitSoon();});
 wc.on('did-finish-load',()=>{if(!alive())return;tab.pageState='已完成加载（不代表所有资源可用）';tab.lastLoadedAt=new Date().toISOString();tab.error='';if(!tab.loadFailed&&/^https?:/i.test(wc.getURL()))c.clearProxyAlert(id,r);sync(r,tab);c.emitSoon();});
 wc.on('did-fail-load',(_event,code,description,url,main)=>{
  if(!alive()||code===-3)return;if(main)tab.loadFailed=true;let host;try{host=new URL(url).hostname;}catch{}
  const trace=c.networkTrace.begin({operation:'page-load',instanceId:id,host,proxy:!!r.core,route:r.core?'instance-proxy':'direct'});c.networkTrace.record(trace,{stage:'page-error',errorNumber:code,reason:description,mainFrame:main});c.networkTrace.finish(trace,{result:'failed'});
  if(main){restoreAddressFocus();tab.pageState='加载失败';tab.error=`页面加载失败：${description} (${code})`+(r.core?.recentIssue()?'；内核提示：'+r.core.recentIssue():'');sync(r,tab);c.log(id,tab.error,'WARN');c.notePageFailure(id,r,code,url);}
 });
 wc.on('render-process-gone',(_event,details)=>{if(!alive())return;tab.pageState='浏览进程退出';tab.error='此标签页的浏览进程退出，请刷新标签页';sync(r,tab);const trace=c.networkTrace.begin({operation:'renderer-exit',instanceId:id});c.networkTrace.record(trace,{stage:'process-exit',reason:details?.reason,exitCode:details?.exitCode});c.networkTrace.finish(trace,{result:'failed'});c.log(id,tab.error,'ERROR');});
 wc.on('facet-environment-error',error=>c.log(id,error.message,'WARN'));
 try{
  await wc.loadFile(path.join(__dirname,'../renderer/seed.html'));
  const {emptyViewport,...native}=await wc.executeJavaScript(`(async()=>({emptyViewport:innerWidth<1||innerHeight<1,platform:navigator.platform,metadata:navigator.userAgentData?await navigator.userAgentData.getHighEntropyValues(['architecture','bitness','model','platformVersion','fullVersionList','wow64']):null}))()`);tab.native=native;
  wc.debugger.attach('1.3');await require('./environment.cjs').applyEnvironment(wc,r.environment,native,{width:initial.width,height:initial.height});
  // Clicks and wheel over cross-site iframes while this tab is a scaled grid tile.
  require('./tile-input.cjs').attach(c,r,wc);
  // A WebContentsView first loaded while hidden can report a 0x0 document
  // despite nonzero native bounds, even in a foreground window. Supply the
  // normal size before the first navigation, leaving explicit metrics alone.
  const env=r.environment;
  if((emptyViewport||c.window.isMinimized())&&!env.width&&!env.scale&&!(env.fingerprint?.enabled&&env.fingerprint.hardware)){
   await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride',require('./viewport.cjs').deviceMetrics(env,initial));
   tab.backgroundViewport=true;
  }
  if(!alive()||c.disposing||!['starting','running'].includes(r.status)||r.core&&!r.core.child)throw Error('实例已停止或代理内核退出');
  const drawing=await require('./background-rendering.cjs').prepareDrawing(wc,emptyViewport,initial);
  if(drawing===false&&alive())c.log(id,'无法启用后台持续绘制，网页仍会正常加载','WARN');
  if(!alive()||c.disposing)throw Error('实例已停止');
  r.extensionHost?.bindPage(wc);return tab;
 }catch(error){r.extensionHost?.unbindPage(wc);try{c.window.contentView.removeChildView(view);}catch{}if(!wc.isDestroyed())wc.close({waitForBeforeUnload:false});tab.view=null;throw error;}
}
function show(c,id,r,tab,{focus='page'}={}){
 const old=r.view,changed=r.activeTabId!==tab.id;
 if(old!==tab.view){
  c.releaseCapture(r);
  c.removeDevToolsView(r,true);
  if(old){
   require('./background-rendering.cjs').setPageVisible(old,false);
   if(r.gridParent&&r.gridParent!==c.window.contentView)c.window.contentView.addChildView(old);
   r.gridParent=null;
   // The phone follows the newly selected tab. Restore the old one while
   // its own viewport queue still belongs to it, without showing it again.
   if(r.remoteViewport&&!c.grid&&!old.webContents.isDestroyed())c.fitOffscreenViewport(r,null);
  }
  require('./tab-viewport.cjs').select(r,tab.view);
  r.gridApplied=null;r.gridBounds=null;
  r.gridThumbAt=0;r.gridPrimeAt=0;r.gridPrimed=null;
 }
 r.activeTabId=tab.id;r.view=tab.view;sync(r,tab);if(changed)require('./page-tools.cjs').changed(c,id,r);
 if(old&&old!==tab.view){
  const input=require('./tile-input.cjs');
  input.changed(r,old.webContents);
  input.changed(r,tab.view.webContents);
 }
 if(r.extensionHost?.compat?.tabs){const compat=r.extensionHost.compat;compat.tabs.focusedId=tab.view.webContents.id;if(changed)compat.broadcast('tabs.onActivated',[{tabId:tab.view.webContents.id,windowId:compat.tabs.primaryWindowId}]);}
 if(focus!=='address')tab.keepAddressFocus=false;
 if(c.grid)c.applyGrid();else if(c.activeId===id&&c.bounds){c.setDevToolsLayout(r,c.bounds);require('./background-rendering.cjs').setPageVisible(tab.view,r.status==='running');if(r.status==='running'){if(focus==='address'){if(!c.window.isDestroyed())c.window.webContents.focus();}else if(focus==='page')tab.view.webContents.focus();}}
 require('./background-rendering.cjs').scheduleViewportRestore(c.window,r,tab);
 persist(c,id,r);c.emitSoon();
}
function navigatePage(c,id,r,tab){if(tab.started)return;tab.started=true;tab.view.webContents.loadURL(tab.url).catch(error=>{if(error.code!=='ERR_ABORTED'&&c.runtimes.get(id)===r)c.log(id,'网页未能完成加载，请检查网址或网络','WARN');});}
async function initialize(c,id,r,x){
 const plan=forInstance(x);r.tabs=new Map(plan.items.map(item=>[item.id,{...item,title:'',pageState:'等待加载',error:'',view:null}]));r.activeTabId=plan.activeId;
 const active=r.tabs.get(plan.activeId);
 await loadPage(c,id,r,active);
 // Bind every saved page to the instance before extensions load. Only show the selected tab.
 for(const tab of r.tabs.values()){
  if(tab===active)continue;
  try{await loadPage(c,id,r,tab);}
  catch(error){
   if(c.disposing||r.status!=='starting'||c.runtimes.get(id)!==r)throw error;
   tab.pageState='加载失败';tab.loadFailed=true;tab.error='后台标签初始化失败，请点击标签重试';
   c.log(id,tab.error,'WARN');
  }
 }
 show(c,id,r,active);
}
function navigateRestored(c,id,r){
 const active=r.tabs.get(r.activeTabId);
 navigatePage(c,id,r,active);
 for(const tab of r.tabs.values())if(tab!==active&&tab.view)navigatePage(c,id,r,tab);
}
function runtime(c,id){if(c.disposing)throw Error('应用正在退出');if(c.proxyModeSwitching)throw Error(require('./proxy-mode.cjs').busyMessage);if(c.transfer.progress?.running&&c.transfer.progress.ids.includes(id))throw Error('所选实例正在导出，请等待完成');const r=c.runtimes.get(id);if(!r?.view||r.tabsClosing||r.status!=='running')throw Error('请先启动实例');return r;}
async function create(c,id,{url=require('./browser-tabs-state.cjs').NEW_TAB_URL,active=true,focusAddress:keepAddress=false}={}){
 const r=runtime(c,id);if(r.tabs.size>=MAX_TABS)throw Error('每个实例最多打开 32 个网页标签');
 const tab={id:crypto.randomUUID(),url:tabURL(url),title:'',pageState:'准备加载',error:'',view:null,keepAddressFocus:keepAddress===true};r.tabs.set(tab.id,tab);
 try{await loadPage(c,id,r,tab,active);if(active)show(c,id,r,tab,{focus:keepAddress?'address':'page'});else persist(c,id,r);navigatePage(c,id,r,tab);c.emit();return {tabId:tab.id,webContentsId:tab.view.webContents.id};}
 catch(error){r.tabs.delete(tab.id);throw error;}
}
async function openExtensionTab(c,id,{url,extensionId,title=''}={}){
 const r=runtime(c,id);if(!isExtensionURL(url,extensionId))throw Error('扩展页面地址无效');
 const target=new URL(url).href;
 for(const existing of r.tabs.values()){
  const currentURL=existing.view&&!existing.view.webContents.isDestroyed()?existing.view.webContents.getURL():existing.url;
  if(existing.extensionId===extensionId&&(existing.url===target||currentURL===target)){
   await activate(c,id,existing.id);
   return {tabId:existing.id,webContentsId:existing.view?.webContents?.id||null,reused:true};
  }
 }
 if(r.tabs.size>=MAX_TABS)throw Error('每个实例最多打开 32 个网页标签');
 const tab={id:crypto.randomUUID(),url:target,extensionId,title:title||'',fallbackTitle:title||'',pageState:'准备加载',error:'',view:null,keepAddressFocus:false};r.tabs.set(tab.id,tab);
 try{await loadPage(c,id,r,tab);show(c,id,r,tab,{focus:'page'});navigatePage(c,id,r,tab);c.emit();return {tabId:tab.id,webContentsId:tab.view.webContents.id,reused:false};}
 catch(error){r.tabs.delete(tab.id);throw error;}
}
async function activate(c,id,tabId){const r=runtime(c,id),tab=r.tabs.get(tabId);if(!tab)throw Error('网页标签不存在或不属于此实例');await loadPage(c,id,r,tab);show(c,id,r,tab);navigatePage(c,id,r,tab);c.emit();return {tabId:tab.id};}
async function close(c,id,tabId){
 const r=runtime(c,id),tab=r.tabs.get(tabId);if(!tab)throw Error('网页标签不存在或不属于此实例');
 if(r.tabs.size===1){const created=await create(c,id,{focusAddress:true});await close(c,id,tabId);return {...created,lastTabReplaced:true};}
 if(current(r,tab)){const list=[...r.tabs.keys()],index=list.indexOf(tabId);await activate(c,id,list[index+1]||list[index-1]);}
 r.tabs.delete(tabId);clearTimeout(tab.backgroundViewportTimer);if(tab.view){const wc=tab.view.webContents,row=r.extensionHost?.compat?.tabs.rows.get(wc.id);if(row)row.lastTab=r.extensionHost.compat.tabs.tab(row);r.extensionHost?.unbindPage(wc);try{c.window.contentView.removeChildView(tab.view);}catch{}if(!wc.isDestroyed()){wc.stop();wc.close({waitForBeforeUnload:false});}}
 persist(c,id,r);c.emit();return {closed:tabId};
}
function stopPages(c,r){
 r.pendingTabSave?.flush();
 r.tabsClosing=true;r.find=null;r.pageMenu?.closePopup();r.pageMenu=null;
 const pages=r.tabs?[...r.tabs.values()]:r.view?[{view:r.view}]:[];r.closingViews=[];
 for(const tab of pages){clearTimeout(tab.backgroundViewportTimer);const view=tab.view;if(!view)continue;const wc=view.webContents;try{(view===r.view&&r.gridParent?r.gridParent:c.window.contentView).removeChildView(view);}catch{}if(!wc.isDestroyed()){r.closingViews.push(wc);wc.stop();wc.close({waitForBeforeUnload:false});}tab.view=null;}
 r.closingView=r.closingViews[0]||null;r.view=null;r.gridParent=null;r.gridBounds=null;
}
module.exports={initialize,navigatePage,navigateRestored,snapshot,create,openExtensionTab,activate,close,stopPages,persist};
