'use strict';
const {BrowserWindow,screen,nativeTheme}=require('electron');const fs=require('node:fs'),path=require('node:path');
const {ExtensionCatalog,extensionIcon,missingFiles,incompleteMessage}=require('./extension-catalog.cjs');
// Chromium's load error without its absolute package path (it repeats the user profile folder).
function loadReason(message){return require('./workspace.cjs').redact(String(message||'').replace(/^Loading extension at .*? failed with:\s*/s,'').replace(/[A-Za-z]:\\[^\s'"“”]+/g,'[路径]')).slice(0,300)||'未知错误';}
const {extensionWindowOptions,sanitizeAnchor,attachPopupSizing}=require('./extension-popup.cjs');
class InstanceExtensions{
 constructor(controller,dir){this.c=controller;this.catalog=new ExtensionCatalog(dir);this.icons=new Map();this.descriptions=new Map();this.missing=new Map();this.windowKinds=new WeakMap();this.anchoredPopup=null;this.lastAnchoredClosed=null;}
 forget(key){this.icons.delete(key);this.descriptions.delete(key);this.missing.delete(key);}
 // Manifest-referenced files absent from the stored package (packages imported before the import check).
 incomplete(key){if(!this.missing.has(key)){let value=[];try{value=missingFiles(this.catalog.folder(key));}catch{}this.missing.set(key,value);}return this.missing.get(key);}
 // Manifest description, resolving __MSG_x__ from _locales (Chinese first, then the default locale).
 describe(key){if(!this.descriptions.has(key)){let value='';try{const dir=this.catalog.folder(key),read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,'')),m=read(path.join(dir,'manifest.json'));value=typeof m.description==='string'?m.description:'';const msg=value.match(/^__MSG_(\w+)__$/);if(msg){value='';for(const loc of [...new Set(['zh_CN','zh',m.default_locale,'en'].filter(Boolean))]){try{const hit=Object.entries(read(path.join(dir,'_locales',String(loc),'messages.json'))).find(([k])=>k.toLowerCase()===msg[1].toLowerCase());if(hit?.[1]?.message){value=String(hit[1].message);break;}}catch{}}}}catch{}this.descriptions.set(key,value.trim().slice(0,300));}return this.descriptions.get(key);}
 chromeId(key){for(const r of this.c.runtimes.values()){const e=r.loadedExtensions?.get(key);if(e?.id)return e.id;}return '';}
 icon(key){if(!this.icons.has(key)){let value=null;try{value=extensionIcon(this.catalog.folder(key));}catch{}this.icons.set(key,value);}return this.icons.get(key);}
 snapshot(){return this.catalog.data.items.map(({key,...row})=>({...row,icon:this.icon(row.id),description:this.describe(row.id),chromeId:this.chromeId(row.id),incomplete:this.incomplete(row.id).slice(0,40),missingCount:this.incomplete(row.id).length,instances:this.c.store.list().map(x=>{const r=this.c.runtimes.get(x.id);return {id:x.id,enabled:this.catalog.enabled(x.id).includes(row.id),loaded:!!r?.loadedExtensions?.has(row.id),action:{...r?.extensionHost?.compat?.state.data.action[r?.loadedExtensions?.get(row.id)?.id],...r?.extensionHost?.compat?.state.data.action[r?.loadedExtensions?.get(row.id)?.id+':'+r?.view?.webContents?.id]},sidePanelOpen:r?.extensionSidePanelOwner===r?.loadedExtensions?.get(row.id)?.id&&!!r?.extensionSidePanel,error:r?.extensionErrors?.[row.id]||''};})}));}
 async load(r,id){r.loadedExtensions=new Map();r.extensionErrors={};const enabled=this.catalog.enabled(id);r.extensionHost=new (require('./extension-host.cjs').ExtensionHost)(this.c,r,id,enabled.map(key=>this.catalog.folder(key)));for(const key of enabled){try{const e=await r.session.extensions.loadExtension(this.catalog.folder(key),{allowFileAccess:false});if([...r.loadedExtensions.values()].some(x=>x.id===e.id))throw Error('扩展ID重复');r.loadedExtensions.set(key,e);if(r.status!=='starting'||this.c.disposing||r.core&&!r.core.child)throw Error('实例已停止或代理内核退出');}catch(e){
     // Name the extension and the real cause so the start error is actionable without opening logs.
     let name='';try{name=this.catalog.get(key).name;}catch{}this.missing.delete(key);const missing=this.incomplete(key);
     const reason=missing.length?'文件不完整，缺少 '+missing.length+' 个清单引用的文件（'+missing.slice(0,3).join('、')+(missing.length>3?' 等':'')+'）':loadReason(e.message);
     r.extensionErrors[key]='加载失败：'+reason;this.unload(r);throw Error('扩展加载失败：'+(name?'「'+name+'」':'')+reason+'。请在扩展中心停用它，或导入完整版本后再启动');}}await this.applyStaticRulesets(r,id);await r.extensionHost?.compat?.userScripts?.syncAllDocumentStart();}
 closeAnchoredPopup(reason='request'){
  const entry=this.anchoredPopup;if(!entry)return false;
  this.anchoredPopup=null;
  this.lastAnchoredClosed={id:entry.id,key:entry.key,at:Date.now(),reason};
  try{entry.cleanup?.();}catch{}
  if(entry.win&&!entry.win.isDestroyed()){try{entry.win.destroy();}catch{}}
  if(reason==='escape'&&this.c?.window&&!this.c.window.isDestroyed()){try{this.c.window.focus();}catch{}}
  return true;
 }
 unload(r){if(this.anchoredPopup?.runtime===r)this.closeAnchoredPopup('unload');r.extensionHost?.close();r.extensionHost=null;for(const w of r.extensionWindows||[]){if(!w.isDestroyed())w.destroy();}r.extensionWindows?.clear();for(const e of r.loadedExtensions?.values()||[]){try{r.session.extensions.removeExtension(e.id);}catch(error){r.extensionUnloadError=error.message;return;}}r.loadedExtensions?.clear();}
 // Chrome enables manifest-default static DNR rulesets on install/update; Electron does not. Never blocks the start.
 async applyStaticRulesets(r,id){const items=[...r.loadedExtensions].map(([key,extension])=>{const row=this.catalog.get(key);return {key,extension,fingerprint:row.sha256||row.updatedAt||row.importedAt||row.version};});if(!items.some(x=>x.extension?.manifest?.declarative_net_request))return;const {redact}=require('./workspace.cjs');try{for(const x of await require('./extension-dnr-rulesets.cjs').applyDefaultRulesets(r.session,items)){const name=this.catalog.get(x.key).name;if(!x.ok)this.c.log(id,'扩展静态拦截规则未能启用（'+name+'）：'+redact(x.error)+'；下次启动时重试');else if(x.value?.enabled?.length)this.c.log(id,'已按扩展清单启用静态拦截规则（'+name+'）：'+x.value.enabled.join('、'));}}catch(e){this.c.log(id,'扩展静态拦截规则检查失败：'+redact(e.message));}}
 async configure(id,key,enabled){return this.c.queue(id,async()=>{
  const instance=this.c.store.get(id);this.catalog.get(key);if(typeof enabled!=='boolean')throw Error('启用状态无效');if(this.c.disposing)throw Error('应用正在退出');
  const result={id,extensionId:key,enabled,changed:false,stopped:[],restarted:[],restartFailed:[]};if(this.catalog.enabled(id).includes(key)===enabled)return result;
  // Refuse before stopping anything: enabling a package Chromium cannot load would leave the instance unable to start.
  if(enabled){this.missing.delete(key);const missing=this.incomplete(key);if(missing.length)throw Error(incompleteMessage(missing)+'；未更改实例');}
  const running=this.c.runtimes.get(id)?.status==='running';await this.c.stopInner(id);if(running)result.stopped.push(instance.name);
  let saveError;try{if(this.c.disposing)throw Error('应用正在退出');this.catalog.setEnabled(id,key,enabled);result.changed=true;this.c.log(id,'扩展选择已保存'+(running?'；正在恢复实例运行':'；下次启动时生效'));}catch(e){saveError=e;}
  if(running){try{
   // Already inside this instance's queue: calling start(id) here would deadlock.
   // Keep the same global start serialization as Controller.start.
   const next=this.c.startTail.catch(()=>{}).then(()=>this.c.startInner(id));this.c.startTail=next;await next;
   const runtime=this.c.runtimes.get(id);if(runtime?.status!=='running'||!!runtime.loadedExtensions?.has(key)!==this.catalog.enabled(id).includes(key))throw Error('实例或扩展未恢复到预期状态');
   result.restarted.push(instance.name);this.c.log(id,saveError?'扩展选择保存失败；已按原配置恢复运行':'扩展选择更改后已自动恢复运行');
  }catch(e){const error=require('./workspace.cjs').redact(e.message);result.restartFailed.push({id,name:instance.name,error});this.c.log(id,'扩展选择更改后恢复运行失败：'+error,'ERROR');}}
  this.c.emit();if(saveError)throw Error('扩展选择未保存：'+require('./workspace.cjs').redact(saveError.message)+(result.restarted.length?'；已按原配置恢复运行':result.restartFailed.length?'；恢复运行失败：'+result.restartFailed[0].error:''));return result;
 });}
 async open(id,key,kind,options={}){if(!['popup','options'].includes(kind))throw Error('无效的扩展界面');const r=this.c.runtimes.get(id),loaded=r?.loadedExtensions?.get(key),entry=kind==='popup'?(r?.extensionHost?.compat?.state.data.action[loaded?.id+':'+r?.view?.webContents?.id]?.popup??r?.extensionHost?.compat?.state.data.action[loaded?.id]?.popup??this.catalog.get(key).entries[kind]):this.catalog.get(key).entries[kind];if(!r||r.status!=='running'||!loaded)throw Error('请先启用扩展并启动对应实例');if(!entry)throw Error('此扩展未声明该界面');
 if(r.extensionHost?.compat&&r.view?.webContents){r.extensionHost.compat.tabs.focusedId=r.view.webContents.id;r.extensionHost.compat.grantActive({id:loaded.id,manifest:loaded.manifest});}const url=new URL(entry,'chrome-extension://'+loaded.id+'/').href;
 if(kind==='options'&&options?.inTab&&r.tabs){
  this.closeAnchoredPopup('context-change');
  return require('./browser-tabs.cjs').openExtensionTab(this.c,id,{url,extensionId:loaded.id,title:this.catalog.get(key).name+' · 设置'});
 }
 const anchor=kind==='popup'?sanitizeAnchor(options?.anchor):null;
 r.extensionWindows??=new Set();
 if(anchor){
  if(this.anchoredPopup&&!this.anchoredPopup.win.isDestroyed()){
   const same=this.anchoredPopup.id===id&&this.anchoredPopup.key===key&&this.anchoredPopup.url===url;
   this.closeAnchoredPopup('toggle');
   if(same)return;
  }
  if(this.lastAnchoredClosed?.reason==='blur'&&this.lastAnchoredClosed.id===id&&this.lastAnchoredClosed.key===key&&Date.now()-this.lastAnchoredClosed.at<350){
   this.lastAnchoredClosed=null;return;
  }
  try{this.c.overlay?.hide('request');}catch{}
 }else{
  for(const w of r.extensionWindows){if(this.anchoredPopup?.win===w)continue;if(!w.isDestroyed()&&w.webContents.getURL()===url&&this.windowKinds.get(w)===kind){w.focus();return;}}
  if(r.extensionWindows.size>=4)throw Error('请先关闭已有扩展窗口（最多4个）');
 }
 const bgColor=anchor?(/^#[0-9a-f]{6}$/i.test(String(options?.bgColor||''))?String(options.bgColor):(nativeTheme.shouldUseDarkColors?'#22211f':'#ffffff')):undefined;
 const win=new BrowserWindow({parent:this.c.window,...extensionWindowOptions(kind,{anchored:!!anchor}),...(bgColor?{backgroundColor:bgColor}:{}),show:false,title:this.catalog.get(key).name+' · '+this.c.store.get(id).name,autoHideMenuBar:true,webPreferences:{session:r.session,preload:path.join(__dirname,'extension-target-preload.cjs'),sandbox:true,nodeIntegration:false,contextIsolation:true,webSecurity:true,enablePreferredSizeMode:kind==='popup'}});require('./extension-target.cjs').bindExtensionTarget(win,r,key,loaded.id);this.windowKinds.set(win,kind);const sizing=kind==='popup'?attachPopupSizing(win,screen,{host:this.c.window,anchor}):null;r.extensionWindows.add(win);
 let cleanupAnchor=null;
 if(anchor){
  const host=this.c.window;
  const hostEvents=['move','resize','minimize','hide'];
  const onHostChange=()=>{if(this.anchoredPopup?.win===win)this.closeAnchoredPopup('host-change');};
  cleanupAnchor=()=>{if(host&&!host.isDestroyed())for(const ev of hostEvents)host.removeListener(ev,onHostChange);};
  if(host&&!host.isDestroyed())for(const ev of hostEvents)host.on(ev,onHostChange);
  this.anchoredPopup={win,id,key,url,runtime:r,cleanup:cleanupAnchor};
  win.on('blur',()=>{setTimeout(()=>{if(this.anchoredPopup?.win===win&&!win.isDestroyed()&&!win.isFocused())this.closeAnchoredPopup('blur');},0);});
  win.webContents.on('before-input-event',(event,input)=>{if(input.type==='keyDown'&&input.key==='Escape'){event.preventDefault();this.closeAnchoredPopup('escape');}});
 }
 // A panel can cover/defocus the page. Keep its IntersectionObserver and rendering alive
 // while the extension is operating; closing the last panel restores the chosen mode.
 const page=r.view?.webContents;if(page){if(r.extensionPanelThrottle===undefined)r.extensionPanelThrottle=page.getBackgroundThrottling();require('./background-rendering.cjs').setThrottling(r,false);}
 win.on('closed',()=>{if(cleanupAnchor)try{cleanupAnchor();}catch{}if(this.anchoredPopup?.win===win)this.anchoredPopup=null;r.extensionWindows.delete(win);if(!r.extensionWindows.size&&r.extensionPanelThrottle!==undefined){require('./background-rendering.cjs').setThrottling(r,this.c.grid?this.c.grid.mode!=='live':r.extensionPanelThrottle);delete r.extensionPanelThrottle;}});
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));const guard=(event,target)=>{if(!target.startsWith('chrome-extension://'+loaded.id+'/'))event.preventDefault();};win.webContents.on('will-navigate',guard);win.webContents.on('will-redirect',guard);
 try{await win.loadURL(url);if(sizing)await sizing.ready;if(!win.isDestroyed()&&r.status==='running'&&(!anchor||this.anchoredPopup?.win===win))win.show();}catch{if(this.anchoredPopup?.win===win)this.closeAnchoredPopup('error');else if(!win.isDestroyed())win.destroy();throw Error('扩展界面未能打开；请检查扩展兼容性');}}
}
module.exports={InstanceExtensions};
