'use strict';
const {setPageVisible}=require('./background-rendering.cjs');
const gridThumbnails=require('./grid-thumbnails.cjs');
const {GridMotion}=require('./grid-motion.cjs');
const fs=require('node:fs'),path=require('node:path');
const {app,session,screen,BrowserWindow,WebContentsView,View}=require('electron');
const {installWebRTCPolicy}=require('./webrtc-policy.cjs');
// 实例网页里的音量脚本启动时异步取当前音量（只返回一个 0–1 的数字）；由控制器自己注册，不依赖界面 IPC 是否安装。
const volumeOwners=new Set();let volumeIPC=false;
function installVolumeIPC(){if(volumeIPC)return;volumeIPC=true;require('electron').ipcMain.handle('facet:volume-get',event=>{for(const owner of volumeOwners){const v=owner.volumeForSession(event.sender.session,true);if(v!=null)return v;}return 1;});}
const {Store,safeURL,parseNodes,networkConfig}=require('./store.cjs');
const {downloadSubscription}=require('./subscription.cjs');
const {SharedProxyPool}=require('./shared-proxy-pool.cjs');
const {recoverProcessHosts}=require('./process-host.cjs');
const {Workspace,redact}=require('./workspace.cjs');const {applyEnvironment,nativeUserAgent}=require('./environment.cjs');
const {Library}=require('./library.cjs');const {Diagnostics}=require('./diagnostics.cjs');
const deletionJournal=require('./deletion-journal.cjs');
const {commitDeletionMetadata}=require('./deletion-commit.cjs');
// 经代理访问时表示「连不上代理/节点」的页面错误码：-130 代理连接失败、-111 隧道失败、-100/-101 连接关闭或重置、
// -118/-7 超时、-324 空响应、-109 地址不可达。只用于提醒，不会切换节点或改为直连。
const PROXY_FAILURES=new Set([-130,-111,-100,-101,-118,-7,-324,-109]);
// The renderer can fold a newer scroll offset into a queued layout. Recheck
// visibility against that offset, using the same rounded bounds as the canvas.
function saverTileVisible(tile,viewport,scrollTop){
 return tile.x>=0&&tile.x+tile.width<=viewport.width&&
  tile.y>=scrollTop&&tile.y+tile.height<=scrollTop+viewport.height;
}
class Controller {
 constructor(window,dir,binary){installWebRTCPolicy(app);require('./browser-network-policy.cjs').installBrowserNetworkPolicy(app);this.window=window;const existing=fs.existsSync(path.join(dir,'instances.json'));this.store=new Store(dir);this.dir=dir;this.diagnosticOutput=require('./runtime-output.cjs').outputFor(dir);this.networkTrace=new (require('./network-trace.cjs').NetworkTrace)(dir);this.binary=binary;this.runtimes=new Map();this.networkCaptures=new Map();this.queues=new Map();this.logs=new Map();this.activeId=null;this.bounds=null;this.disposing=false;this.startTail=Promise.resolve();if(!this.store.list().length&&!fs.existsSync(this.store.file))this.store.create('主工作区');this.library=new Library(dir,this.store,{trace:this.networkTrace});this.workspace=new Workspace(dir,{onEvent:row=>require('./runtime-output.cjs').writeRuntimeEvent(row,this.diagnosticOutput)});this.extensions=new (require('./extensions.cjs').InstanceExtensions)(this,dir);this.nodeNetwork=new (require('./node-network.cjs').NodeNetwork)(dir);this.diagnostics=new Diagnostics(this);this.freeNodes=new (require('./free-nodes.cjs').FreeNodes)(this);this.transfer=new (require('./instance-transfer.cjs').InstanceTransfer)(this);this.workspace.log('application','应用已就绪；随应用启动按各实例设置执行');this.controlConsole=event=>{if(['warning','error'].includes(event.level))this.diagnosticOutput.record('stderr',event.message,{source:'control'});};window.webContents.on?.('console-message',this.controlConsole);
  try{const recovered=recoverProcessHosts(path.join(dir,'core-runtime'));if(recovered.terminated||recovered.removed||recovered.skipped)this.workspace.log('application',`已恢复代理进程租约：终止 ${recovered.terminated} 个进程，清理 ${recovered.removed} 个标记`+(recovered.skipped?`，跳过 ${recovered.skipped} 个无效标记`:''),recovered.skipped?'WARN':'INFO');}catch{this.workspace.log('application','代理进程租约恢复失败，将在下次启动重试','WARN');}
  this.proxyPool=new SharedProxyPool({binary,dir,network:this.nodeNetwork,trace:{journal:this.networkTrace,output:this.diagnosticOutput},onChange:()=>this.emitSoon(),onWarning:message=>this.workspace.log('application',message,'WARN')});
  this.library.onChange=()=>this.scheduleNodePorts();
  if(this.store.recovered)this.workspace.log('application','实例配置损坏或缺失，已恢复上一代备份；请核对最近变更，未自动启动实例','WARN');
  // 已删除实例的残留分区/内核目录：只在读到已有实例列表时清理，且此时还没有打开任何实例会话。
  if(existing){try{const c=require('./cleanup.cjs').cleanOrphans(dir,this.store.list().map(x=>x.id));if(c.removed||c.failed)this.workspace.log('application',`已清理 ${c.removed} 项已删除实例的残留数据`+(c.failed?`；${c.failed} 项暂未能删除，下次启动再试`:''),c.failed?'WARN':'INFO');}catch{}}
  this.recoverDeletionJournals();
  this.controlState=new (require('./control-state.cjs').ControlState)(window.webContents);
  this.disposeBackgroundRendering=require('./background-rendering.cjs').install(window,this.runtimes);
  const currentIds=new Set(this.store.list().map(x=>x.id));
  for(const id of Object.keys(this.extensions.catalog.data.enabled))if(!currentIds.has(id)){
   try{this.extensions.catalog.forget(id);}catch{this.workspace.log('application','已删除实例的扩展绑定清理失败，下次启动重试','WARN');}
  }
 }
 nodePortNodes(){const {hintNode}=require('./library.cjs'),{nodeKey}=require('./node-port-registry.cjs');return [...new Map(this.library.data.sources.flatMap(source=>source.nodes.filter(node=>!(source.excluded||[]).includes(node.name)&&(!hintNode(node.name)||(source.enabledHints||[]).includes(node.name)))).map(node=>[nodeKey(node,this.nodeNetwork.settings),node])).values()];}
 scheduleNodePorts(){if(this.disposing||this.proxyModeSwitching||!this.proxyPool?.registry.data.enabled)return;clearTimeout(this.nodePortTimer);this.nodePortTimer=setTimeout(()=>{this.syncNodePorts().catch(()=>this.workspace.log('application','节点端口同步失败，可在代理管理重试；已运行实例仍保留节点副本','WARN'));},120);}
 async publishNodePorts(){if(this.disposing)throw Error('应用正在退出');this.nodePortAbort=new AbortController();this.emitSoon();try{const nodes=this.nodePortNodes(),value=await this.proxyPool.publish(nodes,this.nodePortAbort.signal);this.nodePortResult={total:nodes.length,started:value.started,failed:value.failed,at:new Date().toISOString()};this.workspace.log('application',`节点端口服务：${value.started} 个可连接${value.failed.length?`，${value.failed.length} 个启动失败`:''}；仅监听本机，端口启动不代表节点连通`,value.failed.length?'WARN':'INFO');return this.nodePortResult;}finally{this.nodePortAbort=null;this.emitSoon();}}
 syncNodePorts(){return this.queue('node-ports',async()=>{if(!this.proxyPool.registry.data.enabled)throw Error('请先开启节点端口服务');return this.publishNodePorts();});}
 setProxyMode(mode,options){return require('./proxy-mode.cjs').setMode(this,mode,options);}
 setNodePorts(enabled,options){if(typeof enabled!=='boolean')return Promise.reject(Error('节点端口服务开关无效'));return this.setProxyMode(enabled?'node':'instance',options);}
 restoreNodePorts(){return this.proxyPool.registry.data.enabled?this.syncNodePorts():Promise.resolve();}
 recoverDeletionJournals(){const current=new Set(this.store.list().map(x=>x.id));for(const row of deletionJournal.list(this.dir)){if(current.has(row.instanceId)){deletionJournal.finish(this.dir,row.instanceId);continue;}try{const residual=require('./cleanup.cjs').journalResiduals(this.dir,row.instanceId);if(!residual.length&&!Object.hasOwn(this.extensions.catalog.data.enabled,row.instanceId))deletionJournal.finish(this.dir,row.instanceId);else this.workspace.log('application',`实例 ${row.instanceId} 仍有 ${residual.length} 项删除残留，将在下次启动重试`,'WARN');}catch{this.workspace.log('application','删除操作恢复检查失败，将在下次启动重试','WARN');}}}
 queue(id,job){const prior=this.queues.get(id)||Promise.resolve();const next=prior.catch(()=>{}).then(job);this.queues.set(id,next);next.finally(()=>{if(this.queues.get(id)===next)this.queues.delete(id);}).catch(()=>{});return next;}
 log(id,text,level='INFO'){text=redact(text);this.workspace.log('instance',text,level,id);const lines=this.logs.get(id)||[];lines.unshift({time:new Date().toLocaleTimeString('zh-CN',{hour12:false}),level,text});this.logs.set(id,lines.slice(0,100));this.emit();}
 assignment(id,data=this.store.source(id)){const ref=data.assignment;if(!ref)return {status:'本地节点副本 / 未关联来源'};const source=this.library.data.sources.find(s=>s.id===ref.sourceId);if(!source)return {...ref,status:'来源已删除；实例保留副本'};const node=source.nodes.find(n=>n.name===ref.name);const original=data.nodes.find(n=>n.name===ref.name);return {...ref,sourceName:source.name,status:source.excluded?.includes(ref.name)?'来源已本地删除该节点；实例保留副本':!node?'来源已移除此节点':JSON.stringify(node)===JSON.stringify(original)?'配置已同步':'来源配置已变化，重新分配后生效'};}
 snapshot(){
  const warnings=new Map();
  for(const event of this.workspace.events)if(event.instanceId&&!warnings.has(event.instanceId)&&['ERROR','WARN'].includes(event.level))warnings.set(event.instanceId,event);
  return {instanceManagement:require('./instance-groups.cjs').snapshot(this.store.data),nodePorts:{...this.proxyPool.snapshot(),mode:require('./proxy-mode.cjs').modeOf(this),switching:!!this.proxyModeSwitching,busy:!!this.nodePortAbort||!!this.proxyModeSwitching,lastResult:this.nodePortResult||null},transferProgress:this.transfer.progress||null,transferOutcome:this.transferOutcome||null,...this.workspace.snapshot(this.library),extensions:this.extensions.snapshot(),builtinExtensions:require('./builtin-extensions.cjs').listBuiltinExtensions(this.extensions.catalog),control:this.controlApi?.uiSnapshot()||{enabled:false,running:false,apiPort:null,cdpPort:null,token:null,restartRequired:false},lan:this.lanAccess?.uiSnapshot()||{enabled:false,running:false,port:null,error:'',viewers:0,addresses:[]},creationProgress:this.creationProgress||null,batchDeletion:this.batchDeletion?{id:this.batchDeletion.id,running:this.batchDeletion.running,total:this.batchDeletion.total,done:this.batchDeletion.done,removed:this.batchDeletion.removed,failed:this.batchDeletion.failed,cleanupPending:this.batchDeletion.cleanupPending}:null,batchReset:this.batchReset?{id:this.batchReset.id,running:this.batchReset.running,total:this.batchReset.total,done:this.batchReset.done,reset:this.batchReset.reset,failed:this.batchReset.failed}:null,batchCreation:this.batchCreation?{id:this.batchCreation.id,running:this.batchCreation.running,cancelling:this.batchCreation.cancelling,total:this.batchCreation.total,done:this.batchCreation.done,created:this.batchCreation.created,failed:this.batchCreation.failed}:null,versions:{app:require('./application-version.cjs').applicationVersion(app),electron:process.versions.electron},library:require('./node-evidence.cjs').summaries(this),diagnostics:this.diagnostics.snapshot(),freeNodes:this.freeNodes.snapshot(),nodeNetwork:this.nodeNetwork.snapshot(),activeId:this.activeId,coreInstalled:fs.existsSync(this.binary),audioMuted:this.store.muted,instances:this.store.list().map(x=>{const r=this.runtimes.get(x.id),source=this.store.source(x.id),warning=warnings.get(x.id);return {...x,...require('./browser-tabs.cjs').snapshot(x,r),assignment:this.assignment(x.id,source),lastError:warning?.text||'',lastErrorAt:warning?.time||'',lastLoadedAt:r?.lastLoadedAt||'',pageState:r?.pageState||'未启动',coreVersion:r?.coreVersion||'',status:r?.status||'stopped',error:r?.error||'',proxyAlert:r?.status==='running'&&r.proxyAlert?r.proxyAlert.message:'',proxyAlertAt:r?.status==='running'&&r.proxyAlert?r.proxyAlert.at:'',title:r?.title||'',currentURL:r?.url||x.url,canBack:r?.view&&!r.view.webContents.isDestroyed()?r.view.webContents.navigationHistory.canGoBack():false,canForward:r?.view&&!r.view.webContents.isDestroyed()?r.view.webContents.navigationHistory.canGoForward():false,nodeDiagnosticKeys:Object.fromEntries(source.nodes.map(n=>[n.name,require('./instance-node.cjs').nodeDiagnosticKey(x.id,n)])),nodes:source.nodes.map(n=>n.name),subscription:this.store.subscriptionSummary(x.id,source),pid:r?.core?.child?.pid||null,proxyPort:r?.core?.proxyPort||null,logs:this.logs.get(x.id)||[]};})};}
 // 静音：全部静音 或 实例自己静音 时，该实例的网页、弹窗以及同一会话里的扩展页面都不出声。状态写入 instances.json，重启后保持；不需要重启实例。
 mutedFor(id){
  if(this.store.muted)return true;
  const preview=this.runtimes.get(id)?.volumePreview;
  if(preview!==undefined)return preview===0;
  return this.store.list().some(x=>x.id===id&&(x.muted===true||x.volume===0));
 }
 // 音量：Electron 没有单个网页的音量接口。每个实例会话注册一个隔离环境的脚本（volume-preload.cjs，网页脚本看不到），
 // 按实例音量缩放网页里 <video>/<audio> 的音量；包括子框架（nodeIntegrationInSubFrames 只让脚本进子框架，沙盒下不开放 Node）。
 volumeFor(id){const x=this.store.list().find(x=>x.id===id);const v=this.runtimes.get(id)?.volumePreview??x?.volume??100;return Number.isInteger(v)?Math.max(0,Math.min(100,v)):100;}
 volumePreload(s){volumeOwners.add(this);installVolumeIPC();require('./tile-input.cjs').installIPC(this);try{const have=new Set((s.getPreloadScripts?.()||[]).map(p=>p.id));if(!have.has('facet-volume'))s.registerPreloadScript({id:'facet-volume',type:'frame',filePath:path.join(__dirname,'volume-preload.cjs')});if(!have.has('facet-tile-input'))s.registerPreloadScript({id:'facet-tile-input',type:'frame',filePath:path.join(__dirname,'tile-input-preload.cjs')});}catch(e){this.workspace?.log?.('application','音量脚本注册失败：'+e.message,'WARN');}}
 volumeForSession(ses,strict){for(const [id,r] of this.runtimes)if(r.session===ses)return this.volumeFor(id)/100;return strict?null:1;}
 previewVolume(id,volume){
  if(!Number.isInteger(volume)||volume<0||volume>100)throw Error('音量必须为 0–100');
  const r=this.runtimes.get(id);
  if(r?.status!=='running'||r.volumePreview===volume)return;
  r.volumePreview=volume;
  this.applyAudio(id,true);
 }
 cancelVolumePreview(id){
  const r=this.runtimes.get(id);
  if(r?.volumePreview===undefined)return;
  delete r.volumePreview;
  if(r.status==='running')this.applyAudio(id,true);
 }
 setVolume(id,volume){
  const x=this.store.get(id),v=Math.round(Number(volume)),r=this.runtimes.get(id);
  const patch={volume:v};
  if(v>0&&x.muted)patch.muted=false;
  try{
   if(v!==(x.volume??100)||patch.muted===false)this.store.update(id,patch);
  }finally{
   // If saving failed, restore the last durable volume before reporting it.
   if(r)delete r.volumePreview;
   this.applyAudio(id,true);
  }
  this.emitSoon();
  return {volume:this.volumeFor(id),muted:this.store.get(id).muted===true};
 }
 applyAudio(id,sendVolume=false){
  // One enumeration includes unselected tabs, extension pages and popups.
  // Reuse it for both native mute and the per-frame media volume update.
  const sessions=new Map(),targets=new Map();
  const collect=(key,r)=>{
   if(!r)return;
   const muted=this.mutedFor(key),wc=r.view?.webContents;
   if(wc&&!wc.isDestroyed())targets.set(wc,muted);
   const session=r.session||(wc&&!wc.isDestroyed()?wc.session:null);
   if(session&&(r.view||r.status==='starting'))sessions.set(session,muted);
   for(const popup of r.popups||[])if(!popup.isDestroyed())targets.set(popup.webContents,muted);
  };
  if(id==null){for(const [key,r] of this.runtimes)collect(key,r);}
  else collect(id,this.runtimes.get(id));
  if(sessions.size)for(const wc of require('electron').webContents.getAllWebContents()){
   try{
    if(wc.isDestroyed())continue;
    const muted=sessions.get(wc.session);
    if(muted!==undefined)targets.set(wc,muted);
   }catch{} // A popup may close during enumeration.
  }
  const volume=sendVolume?this.volumeFor(id)/100:null;
  for(const [wc,muted]of targets){
   try{wc.setAudioMuted(muted);}catch{}
   if(sendVolume)try{
    if(!sessions.has(wc.session))continue;
    for(const frame of wc.mainFrame.framesInSubtree)try{frame.send('facet:volume',volume);}catch{}
   }catch{}
  }
 }
 setMuted(id,muted){
  if(id==null)this.store.setMuted(muted===true);
  else{this.store.get(id);this.store.update(id,{muted:muted===true});}
  const r=this.runtimes.get(id),restore=r?.volumePreview!==undefined;
  if(restore)delete r.volumePreview;
  this.applyAudio(id,restore);
  this.emit();
  return {global:this.store.muted,instance:id==null?undefined:this.mutedFor(id)};
 }
 emit(){
  if(this.emitTimer){clearTimeout(this.emitTimer);this.emitTimer=null;}
  this.titleChanges=null;
  if(!this.window.isDestroyed()&&!this.disposing)this.controlState.send(this.snapshot());
  this.lanAccess?.changed();
 }
 // 网页标题/加载状态、检测进度这类高频变化合并为一次推送；其他操作仍立即推送。
 emitSoon(titleId){
  // Any non-title event in this batch needs the ordinary full comparison.
  if(!this.emitTimer){
   this.titleChanges=new Set();
   this.emitTimer=setTimeout(()=>this.flushEmit(),60);
  }
  if(typeof titleId==='string')this.titleChanges?.add(titleId);
  else this.titleChanges=null;
 }
 flushEmit(){
  if(!this.emitTimer)return;
  clearTimeout(this.emitTimer);
  this.emitTimer=null;
  const ids=this.titleChanges;
  this.titleChanges=null;
  if(ids?.size&&!this.disposing&&!this.window.isDestroyed()&&
     this.controlState.titles(ids,this.store.list(),this.runtimes)){
   this.lanAccess?.changed();
  }else this.emit();
 }
 revealBrowserView(id,r){if(!r?.view)return;const stillActive=view=>this.activeId===id&&!this.grid&&this.bounds&&this.runtimes.get(id)===r&&r.view===view&&r.status==='running'&&!view.webContents.isDestroyed();
  const show=view=>{if(!stillActive(view))return;setPageVisible(view,true);};
  if(r.viewportTiled&&r.viewportWork){
   const view=r.view;
   r.viewportWork.finally(()=>show(view));
   return;
  }
  show(r.view);}
 hideBrowserView(r){
  if(!r)return;
  if(r.view&&!r.view.webContents.isDestroyed()&&r.view.getVisible())setPageVisible(r.view,false);
  r.devtoolsView?.setVisible(false);
  r.devtoolsHandleView?.setVisible(false);
  r.extensionSidePanel?.setVisible(false);
 }
 choose(id,{selectionOnly=false}={}){
  if(id!==null)this.store.get(id);
  const previous=this.activeId;
  if(id!==previous)this.extensions?.closeAnchoredPopup('context-change');
  this.activeId=id;
  if(this.grid){this.applyGrid();this.emit();return;}
  // Outside the grid only the previous browser view can be on screen. Other
  // instances start hidden and keep their existing rendering policy.
  if(previous!==id)this.hideBrowserView(this.runtimes.get(previous));
  const r=this.runtimes.get(id);
  if(r?.view&&this.bounds&&r.status==='running'){
   this.setDevToolsLayout(r,this.bounds);
   this.revealBrowserView(id,r);
  }else this.hideBrowserView(r);
  if(selectionOnly&&!this.emitTimer&&!this.disposing&&!this.window.isDestroyed()&&
     this.controlState.select(id,this.store.list())){
   this.lanAccess?.changed();
  }else this.emit();
 }
 async capturePageFrame(id){const r=this.runtimes.get(id);if(id!==this.activeId||!this.bounds||r?.status!=='running'||!r.view||r.view.webContents.isDestroyed())return null;const image=await r.view.webContents.capturePage();return image.isEmpty()?null:'data:image/jpeg;base64,'+image.toJPEG(90).toString('base64');}
 layout(id,bounds){if(id!==this.activeId)return;if(!bounds){this.bounds=null;if(!this.grid)this.hideBrowserView(this.runtimes.get(id));return;}const [width,height]=this.window.getContentSize();const b={x:Math.max(0,Math.round(Number(bounds.x))),y:Math.max(0,Math.round(Number(bounds.y))),width:Math.round(Number(bounds.width)),height:Math.round(Number(bounds.height))};if(!Object.values(b).every(Number.isFinite)||b.width<1||b.height<1)return;b.width=Math.min(b.width,width-b.x);b.height=Math.min(b.height,height-b.y);if(b.width<1||b.height<1)return;if(this.grid)this.setGrid(null);this.bounds=b;this.lastPageSize={width:b.width,height:b.height};const r=this.runtimes.get(id);if(r?.view){this.setDevToolsLayout(r,b);if(r.status==='running')this.revealBrowserView(id,r);else setPageVisible(r.view,false);}}
 setDevToolsLayout(r,bounds){if(!r?.view||!bounds)return;const hasPanel=!!r.devtoolsView&&r.devtoolsOpen;const handleWidth=hasPanel?8:0;const maxPanel=Math.max(320,bounds.width-320-handleWidth);const panel=hasPanel?Math.min(maxPanel,Math.max(320,Math.round(r.devtoolsWidth||bounds.width*.38))):0;const sideWidth=r.extensionSidePanel?Math.min(320,Math.max(0,bounds.width-panel-handleWidth-320)):0;const pageWidth=Math.max(1,bounds.width-panel-handleWidth-sideWidth);const page={...bounds,width:pageWidth};if(r.extensionSidePanel){r.extensionSidePanel.setBounds({x:bounds.x+bounds.width-sideWidth,y:bounds.y,width:Math.max(1,sideWidth),height:bounds.height});r.extensionSidePanel.setVisible(sideWidth>0&&r===this.runtimes.get(this.activeId)&&!this.grid);}const shown=require('./viewport.cjs').presentedBounds(r.environment,page,r.remoteViewport);r.view.setBounds(shown);this.fitViewport(r,shown);require("./background-rendering.cjs").scheduleViewportRestore(this.window,r,r.tabs?.get(r.activeTabId));if(r.devtoolsHandleView){r.devtoolsHandleView.setBounds({x:bounds.x+pageWidth,y:bounds.y,width:handleWidth,height:bounds.height});r.devtoolsHandleView.setVisible(hasPanel&&r.status==='running'&&r===this.runtimes.get(this.activeId));}if(r.devtoolsView){r.devtoolsView.setBounds({x:bounds.x+pageWidth+handleWidth,y:bounds.y,width:Math.max(1,panel),height:bounds.height});r.devtoolsView.setVisible(hasPanel&&r.status==='running'&&r===this.runtimes.get(this.activeId));}}
 resizeDevTools(senderId,message={}){const r=[...this.runtimes.values()].find(item=>item.devtoolsHandleView?.webContents?.id===senderId);if(!r||!this.bounds||!r.devtoolsOpen)return;const cursor=screen.getCursorScreenPoint().x;const type=message?.type;if(type==='start'){r.devtoolsResize={cursor,width:r.devtoolsWidth||Math.round(this.bounds.width*.38)};return;}if(type==='end'){r.devtoolsResize=null;return;}if(type!=='move'||!r.devtoolsResize)return;const max=Math.max(320,this.bounds.width-320-8);r.devtoolsWidth=Math.max(320,Math.min(max,Math.round(r.devtoolsResize.width-(cursor-r.devtoolsResize.cursor))));this.setDevToolsLayout(r,this.bounds);}
 // 手机访问：手机在用这个实例时，页面按手机屏幕的大小排版（相当于把浏览器窗口拉窄），仍是 1:1、不缩放；
 // size 为空时恢复。实例显示在电脑上时走平常的排版（页面居中变窄）；没显示时直接改它的页面大小。
 // 宫格里的格子有自己的排版，这里只记下大小，离开宫格后生效。force：实例换了标签页后对新页面再做一次。
 setRemoteViewport(id,size,{force=false}={}){
  const r=this.runtimes.get(id);if(!r?.view||r.status!=='running'||r.view.webContents.isDestroyed())return false;
  const next=size?{width:Math.max(240,Math.min(4000,Math.round(Number(size.width)))),height:Math.max(240,Math.min(4000,Math.round(Number(size.height))))}:null;
  if(next&&!(Number.isFinite(next.width)&&Number.isFinite(next.height)))return false;
  const same=JSON.stringify(next)===JSON.stringify(r.remoteViewport||null);if(same&&!force)return true;
  r.remoteViewport=next;if(this.grid)return true;
  if(id===this.activeId&&this.bounds){this.setDevToolsLayout(r,this.bounds);return true;}
  this.fitOffscreenViewport(r,next);
  return true;
 }
 fitOffscreenViewport(r,cap){
  const [width,height]=this.window.getContentSize(),host=this.bounds||(this.lastPageSize?{x:0,y:0,...this.lastPageSize}:{x:0,y:0,width,height});
  const shown=require('./viewport.cjs').presentedBounds(r.environment,host,cap);
  r.view.setBounds(shown);
  this.fitViewport(r,shown,false,true);
 }
 fitViewport(r,bounds,tile=false,offscreen=false){if(!r.environment||!r.view||r.status!=='running')return;const env=r.environment,vp=require('./viewport.cjs');const send=tile||!!(env.width||env.scale||env.fingerprint?.enabled&&env.fingerprint.hardware);
 // 宫格格子用缩放渲染（tileMetrics）；离开宫格后，不需要视口覆盖的实例清除覆盖，恢复正常。
 const metrics=tile?vp.tileMetrics(env,bounds,this.gridBase(),this.screenSize()):vp.deviceMetrics(env,bounds);
 // A never-shown tab can still have its startup size override. While it is
 // hidden, follow the cast's native bounds, including the return to desktop.
 const temporary=!send&&(offscreen||!!r.tabs?.get(r.activeTabId)?.backgroundViewport)&&
    !r.view.getVisible()&&metrics.width>0&&metrics.height>0;
 require('./tab-viewport.cjs').apply(r,{metrics,tile,send,temporary},require('./tile-input.cjs').changed);}
 requireInstanceGroup(id,expectedGroupId){if(expectedGroupId===undefined)return;const row=this.store.get(id);if((row.groupId??null)!==expectedGroupId)throw Error(`实例「${row.name}」已移出该分组`);}
 async start(id,{autoStart=false,proxyModeTransition=false,expectedGroupId}={}){if(this.proxyModeSwitching&&!proxyModeTransition)throw Error(require('./proxy-mode.cjs').busyMessage);return this.queue(id,()=>{const next=this.startTail.catch(()=>{}).then(async()=>{if(autoStart&&(this.disposing||!this.store.list().some(x=>x.id===id&&x.autoStart===true)))return false;this.requireInstanceGroup(id,expectedGroupId);await this.startInner(id,{proxyModeTransition});return autoStart?true:undefined;});this.startTail=next;return next;});}
 startOnLaunch(){return require('./startup-instances.cjs').startOnLaunch(this);}
 async startInner(id,{proxyModeTransition=false}={}){if(this.disposing)throw Error('应用正在退出');if(this.proxyModeSwitching&&!proxyModeTransition)throw Error(require('./proxy-mode.cjs').busyMessage);const x=this.store.get(id);if(x.resetPending)throw Error('上次环境重置未完成，请再次点击重置环境完成清理后启动');networkConfig(x.network);let old=this.runtimes.get(id);if(old?.status==='running')return;if(old?.core?.child||old?.view||old?.loadedExtensions?.size)await this.stopInner(id);const r={status:'starting',view:null,core:null,error:'',url:x.url,environment:x.environment};this.runtimes.set(id,r);this.log(id,x.network.mode==='direct'?'正在以本机 IP 直连启动':(this.proxyPool.registry.data.enabled?'正在连接节点专用端口（共享代理内核）':'正在启动实例独立代理内核'));
 try{const s=session.fromPartition('persist:arena-core-'+id,{cache:true});r.session=s;this.networkCaptures.get(s)?.();this.networkCaptures.set(s,require('./network-capture.cjs').captureFailures(s,this.networkTrace,()=>!this.disposing&&this.runtimes.get(id)===r&&['starting','running'].includes(r.status)?{instanceId:id,proxy:!!r.core,route:r.core?'instance-proxy':'direct'}:null));this.volumePreload(s);// 只读文件权限：拖入或选择的文件，网页经 FileSystemHandle.getFile() 读取（react-dropzone 等上传组件会这样取文件）；写入仍拒绝。
 // Permit normal web copy (text/HTML/images), but keep clipboard reads and unrelated permissions denied.
 const permitted=(permission,details)=>permission==='clipboard-sanitized-write'||permission==='geolocation'&&!!x.environment.geoEnabled||permission==='fileSystem'&&details?.fileAccessType==='readable';
 s.setPermissionRequestHandler((_wc,permission,cb,details)=>cb(permitted(permission,details)));s.setPermissionCheckHandler((_wc,permission,_origin,details)=>permitted(permission,details));await s.closeAllConnections();
 if(x.network.mode==='mihomo'){const node=this.store.nodes(id).find(n=>n.name===x.network.nodeName);if(!node)throw Error('尚未选择可用节点；可导入节点或明确切换到本机 IP 直连');r.core=require('./proxy-mode.cjs').createCore(this,message=>{if(this.runtimes.get(id)!==r)return;r.status='error';r.error=message;this.destroyView(r);this.log(id,message,'ERROR');},{instanceId:id,kind:'instance'});const {port,version}=await r.core.start(node);r.coreVersion=version;this.log(id,'节点连接：'+r.core.networkSummary.dns+'；'+r.core.networkSummary.route);await s.setProxy({mode:'fixed_servers',proxyRules:`http://127.0.0.1:${port}`,proxyBypassRules:'<-loopback>'});}else await s.setProxy({mode:'direct'});
 if(x.network.mode==='mihomo'&&!r.core?.child)throw Error('代理内核已退出');require('./browser-network-policy.cjs').resumeDictionaries(s);
 await this.transfer.hydrateCookies(id);s.setUserAgent(x.environment.userAgent||nativeUserAgent(),x.environment.language);
 const browserTabs=require('./browser-tabs.cjs');await browserTabs.initialize(this,id,r,x);
 if(this.extensions.catalog.enabled(id).length)await this.extensions.load(r,id);
 r.status='running';this.transfer.consumeCookies(id);
 // An inactive browser starts hidden. The log below publishes its running state.
 if(this.grid||this.activeId===id)this.choose(this.activeId);
 this.log(id,x.network.mode==='direct'?'本机 IP 直连 · 已建立独立持久会话':'代理模式 · 连接失败不会回退直连');browserTabs.navigateRestored(this,id,r);
 }catch(e){r.status='error';r.error=e.message;this.destroyView(r);try{await r.core?.stop();}catch(stopError){r.error+='；'+stopError.message;}this.log(id,r.error,'ERROR');throw Error(r.error);}}
 popupAllowed(id,r){return this.runtimes.get(id)===r&&['starting','running'].includes(r.status)&&(r.popups?.size||0)<4;}
 popupOptions(x){return {action:'allow',overrideBrowserWindowOptions:{parent:this.window,minWidth:360,minHeight:320,autoHideMenuBar:true,title:x.name+' · 弹出窗口',backgroundColor:'#ffffff',webPreferences:{backgroundThrottling:false,sandbox:true,nodeIntegration:false,contextIsolation:true,webSecurity:true}}};}
 adoptPopup(id,r,x,win,details){if(this.runtimes.get(id)!==r||!['starting','running'].includes(r.status)||(r.popups?.size||0)>=4){if(!win.isDestroyed())win.destroy();return;}
  r.popups??=new Set();r.popups.add(win);try{win.webContents.setAudioMuted(this.mutedFor(id));}catch{}win.on('closed',()=>r.popups?.delete(win));try{win.setMenuBarVisibility(false);}catch{}
  const pwc=win.webContents,target=details?.url||'';const resume=()=>require('./background-rendering.cjs').resume(pwc);pwc.on('dom-ready',resume);win.on('minimize',resume);win.on('hide',resume);try{pwc.stop();}catch{}
  pwc.setWindowOpenHandler(({url})=>{try{const next=safeURL(url);setImmediate(()=>{if(!pwc.isDestroyed())pwc.loadURL(next).catch(()=>{});});}catch{}return {action:'deny'};});
  const guard=(event,url)=>{if(url==='about:blank')return;try{safeURL(url);}catch{event.preventDefault();}};pwc.on('will-navigate',guard);pwc.on('will-redirect',guard);
  pwc.on('render-process-gone',()=>{if(!win.isDestroyed())win.destroy();});
  pwc.on('facet-environment-error',error=>this.log(id,error.message,'WARN'));
  (async()=>{try{pwc.debugger.attach('1.3');const b=win.getContentBounds();await applyEnvironment(pwc,{...x.environment,width:0,height:0},r.native||{platform:'',metadata:null},{width:b.width,height:b.height});if(/^https?:/i.test(target)&&!pwc.isDestroyed())await pwc.loadURL(target).catch(()=>{});this.log(id,'网页打开了弹出窗口：与本实例同一登录、代理和环境');}catch(e){this.log(id,'弹出窗口未能套用实例环境，已关闭：'+e.message,'WARN');if(!win.isDestroyed())win.destroy();}})();}
 // 代理断开提醒（被动）：网页的单次主框架加载失败可能只是目标站点拒绝、限流或临时故障，不能据此判断节点断开。
 // 内核错误只作辅助记录；只有两个不同网站在短时间内都失败时才显示全局提醒。只提示，不自动切换节点、不改为直连。
 noteProxyIssue(id,r,message,_strong){if(this.runtimes.get(id)!==r||!r.core||!['running','starting'].includes(r.status))return;const now=Date.now();r.issueTimes=(r.issueTimes||[]).filter(t=>now-t<30000);r.issueTimes.push(now);if(r.issueTimes.length>20)r.issueTimes=r.issueTimes.slice(-20);this.emitSoon();}
 notePageFailure(id,r,code,url){if(this.runtimes.get(id)!==r||!r.core||!PROXY_FAILURES.has(code))return;let key='unknown';try{key=new URL(url||'').origin;}catch{}const now=Date.now();r.pageFailureSites=(r.pageFailureSites||[]).filter(x=>now-x.at<30000);if(!r.pageFailureSites.some(x=>x.key===key))r.pageFailureSites.push({key,at:now});if(r.pageFailureSites.length<2)return;const first=!r.proxyAlert;r.proxyAlert={message:'多个网站经代理加载失败，可能是节点链路异常；单个网站失败不会触发此提醒',at:new Date().toISOString()};if(first)this.log(id,'代理可能已断开：多个网站经代理加载失败。未自动切换节点，也不会改为直连；可在代理管理检测或更换节点','WARN');this.emitSoon();}
 clearProxyAlert(id,r){r.issueTimes=[];r.pageFailureSites=[];if(!r.proxyAlert||this.runtimes.get(id)!==r)return;r.proxyAlert=null;this.log(id,'代理连接已恢复：页面经代理加载成功');this.emitSoon();}
 clearGridReveal(){
  clearTimeout(this.gridRevealTimer);
  this.gridRevealTimer=null;
  this.gridLastReveal=null;
  clearTimeout(this.gridWarmTimer);
  this.gridWarmTimer=null;
 }
 clearViewportRestore(){if(this.viewportRestoreTimer){clearTimeout(this.viewportRestoreTimer);this.viewportRestoreTimer=null;}this.viewportRestoreQueue=[];}
 scheduleViewportRestoreQueue(){if(!this.viewportRestoreQueue?.length||this.viewportRestoreTimer)return;
  const run=()=>{this.viewportRestoreTimer=null;if(this.grid||this.disposing)return;while(this.viewportRestoreQueue.length){const id=this.viewportRestoreQueue.shift(),r=this.runtimes.get(id);if(!r||r.status!=='running'||!r.view||!r.viewportTiled)continue;const target=this.bounds||(this.lastPageSize?{x:0,y:0,...this.lastPageSize}:null);if(target){const shown=require('./viewport.cjs').presentedBounds(r.environment,target,r.remoteViewport);r.view.setBounds(shown);if(r.view.getVisible())this.fitViewport(r,shown);}else if(r.view.getVisible())this.fitViewport(r,{});break;}if(this.viewportRestoreQueue.length){this.viewportRestoreTimer=setTimeout(run,120);this.viewportRestoreTimer.unref?.();}};
  this.viewportRestoreTimer=setTimeout(run,800);this.viewportRestoreTimer.unref?.();}
 gridNodeKey(id){try{const net=this.store.get(id)?.network;return net?.mode==='mihomo'&&net.nodeName?'node:'+net.nodeName:'';}catch{return '';}}
 orderGridReveal(items,viewport,scrollTop){
  const inView=item=>{if(!viewport)return true;const top=item.local.y-scrollTop;return item.local.x<viewport.width&&item.local.x+item.b.width>0&&top<viewport.height&&top+item.b.height>0;};
  const interleave=list=>{const buckets=new Map(),order=[];for(const it of list){const k=it.nodeKey||('u:'+it.id);if(!buckets.has(k)){buckets.set(k,[]);order.push(k);}buckets.get(k).push(it);}const out=[];let more=true;while(more){more=false;for(const k of order){const q=buckets.get(k);if(q.length){out.push(q.shift());if(q.length)more=true;}}}return out;};
  const visible=items.filter(inView),offscreen=items.filter(it=>!inView(it));
  const activeIdx=visible.findIndex(it=>it.id===this.activeId);const activeItem=activeIdx>=0?visible.splice(activeIdx,1):[];
  return [...activeItem,...interleave(visible),...interleave(offscreen)];
 }
 scheduleGridReveal(grid,items,previous){
  if(!items.length)return;
  const baseStep=Math.max(30,Math.min(80,Math.floor(2400/Math.max(1,items.length))));
  this.gridLastReveal=previous;
  let idx=0;
  const next=()=>{
   this.gridRevealTimer=null;
   if(this.grid!==grid||this.disposing||idx>=items.length)return;
   while(idx<items.length){
    const it=items[idx],r=this.runtimes.get(it.id);
    if(r?.status!=='running'||!r.view||r.view.webContents.isDestroyed()){idx++;continue;}
    // A remeasurement can replace the queue just after the first page
    // appeared. Carry the actual last reveal across that layout change.
    const last=this.gridLastReveal,node=it.nodeKey;
    if(last){
     const delay=node||last.node?baseStep+(node&&node===last.node?160:0):16;
     const remaining=Math.ceil(last.at+delay-performance.now());
     if(remaining>0){
      this.gridRevealTimer=setTimeout(next,remaining);
      this.gridRevealTimer.unref?.();
      return;
     }
    }
    idx++;
    this.releaseCapture(r);
    if(it.needViewport)this.fitViewport(r,it.b,true);
    setPageVisible(r.view,true);
    r.gridApplied={...it.b,visible:true,zoom:false};
    this.gridLastReveal={at:performance.now(),node};
   }
   this.gridLastReveal=null;
  };
  next();
 }
 // 宫格总览：控制界面报告每个格子的位置；实时模式保持真实网页层，缩略图模式才隐藏未选中的格子并使用缩略图。
 setGrid(grid){
  gridThumbnails.cancelCapture(this.grid);
  this.gridMotion?.finish(this.gridCanvasBounds);
  if(!grid)this.gridMotion=null;
  clearTimeout(this.gridSettleTimer);
  this.gridSettleTimer=null;
  if(!grid){
   this.clearGridReveal();
   this.gridZoomOverlay?.hide();
   if(!this.grid)return;
   this.grid=null;
   this.clearViewportRestore();
   const root=this.window.contentView;
   for(const [id,r] of this.runtimes){
    this.releaseCapture(r);
    r.gridThumbAt=0;r.gridApplied=null;r.gridBounds=null;
    if(!r.view)continue;
    if(r.gridZoomBg){r.view.setBackgroundColor('#ffffffff');r.gridZoomBg=false;}
    setPageVisible(r.view,false);
    if(r.gridParent&&r.gridParent!==root)root.addChildView(r.view);
    r.gridParent=null;
    if(r.status==='running'){
     if(id===this.activeId)this.fitViewport(r,this.bounds||this.lastPageSize||{});
     else this.viewportRestoreQueue.push(id);
    }
   }
   if(this.gridClip){
    root.removeChildView(this.gridClip);
    this.gridClip=null;this.gridCanvas=null;this.gridClipBounds=null;this.gridCanvasBounds=null;
   }
   this.scheduleViewportRestoreQueue();
   this.lanAccess?.cast?.layoutChanged();
   return;
  }
  this.extensions?.closeAnchoredPopup('context-change');
  this.clearViewportRestore();
  for(const r of this.runtimes.values())r.extensionSidePanel?.setVisible(false);
   const input=Array.isArray(grid.tiles)?grid.tiles:[];if(input.length>this.store.list().length)throw Error('宫格布局数量超过实际实例数');
   const tiles=new Map();for(const t of input){if(typeof t?.id!=='string'||!this.runtimes.has(t.id))continue;const b={x:Math.round(Number(t.x)),y:Math.round(Number(t.y)),width:Math.round(Number(t.width)),height:Math.round(Number(t.height))};if(!Object.values(b).every(Number.isFinite)||Math.abs(b.x)>100000||Math.abs(b.y)>100000||b.width<40||b.height<30||b.width>10000||b.height>10000)continue;tiles.set(t.id,{...b,live:t.live===true,zoom:t.zoom===true});}
  const bw=Math.round(Number(grid.base?.width)),bh=Math.round(Number(grid.base?.height));
  const viewport=grid.viewport,b=viewport&&{x:Math.round(Number(viewport.x)),y:Math.round(Number(viewport.y)),width:Math.round(Number(viewport.width)),height:Math.round(Number(viewport.height))};
  const valid=b&&Object.values(b).every(Number.isFinite)&&b.x>=0&&b.y>=0&&b.width>0&&b.height>0&&b.width<=10000&&b.height<=10000;
  const scroll=Math.round(Number(grid.scrollTop)),height=Math.round(Number(grid.scrollHeight));
  const zoomOverlay=grid.zoomOverlay&&typeof grid.zoomOverlay==='object'?{html:String(grid.zoomOverlay.html||''),attrs:grid.zoomOverlay.attrs&&typeof grid.zoomOverlay.attrs==='object'?grid.zoomOverlay.attrs:{},box:grid.zoomOverlay.box}:null;
  const saverFocus=grid.mode==='saver'&&!grid.overlay&&tiles.has(grid.saverFocus)?grid.saverFocus:null;
  const offset=Number.isFinite(scroll)?Math.max(0,Math.min(100000,scroll)):0;
  if(saverFocus&&valid&&grid.coordinates==='content'){
   const focused=tiles.get(saverFocus);
   focused.live=saverTileVisible(focused,b,offset);
  }
  this.grid={tiles,saverFocus,revision:Number.isSafeInteger(grid.revision)?grid.revision:null,coordinates:grid.coordinates==='content'?'content':'window',mode:grid.mode==='live'?'live':'saver',overlay:grid.overlay===true,zoomOverlay,base:bw>=320&&bh>=240&&bw<=10000&&bh<=10000?{width:bw,height:bh}:null,viewport:valid?b:null,scrollTop:offset,scrollHeight:Number.isFinite(height)?Math.max(1,Math.min(100000,height)):1};this.applyGrid();}
 // 高频滚动不解析列表、不遍历实例，只更新一个原生画布。过期布局的位置消息拒绝并要求重新同步。
 scrollGrid(message,immediate=false){if(!message||!this.grid||!this.grid.viewport||this.grid.overlay||this.grid.coordinates!=='content'||!this.gridCanvas||!Number.isSafeInteger(message.revision)||message.revision!==this.grid.revision)return false;
  const top=Number(message.scrollTop);if(!Number.isFinite(top)||top<0||top>100000)return false;
  const scrollTop=Math.min(Math.round(top),Math.max(0,this.grid.scrollHeight-this.grid.viewport.height));
  if(scrollTop===this.grid.scrollTop){
   // A press and the renderer's end marker can both finish the same move.
   if(immediate&&this.gridSettleTimer)this.settleGridScroll();
   return true;
  }
  this.grid.scrollTop=scrollTop;
  const bounds={...this.gridCanvasBounds,y:-scrollTop};
  if(this.grid.mode==='saver'){
   gridThumbnails.onScroll(this.grid);
   // Only the focused tile can change visibility on a position-only update.
   // A fresh layout is still required for zoom, overlays and focus changes.
   const {saverFocus,tiles,viewport}=this.grid;
   const tile=tiles.get(saverFocus);
   const runtime=tile&&this.runtimes.get(saverFocus);
   const visible=tile&&saverTileVisible(tile,viewport,scrollTop);
   const changing=runtime?.status==='running'&&runtime.view&&!runtime.view.webContents.isDestroyed()&&
     runtime.gridParent===this.gridCanvas&&runtime.gridApplied&&tile.live!==visible;
   // Keep an outgoing page out of the way before moving. Only expose a
   // returning page once both its parent and its own bounds are current.
   if(changing&&!visible){
    this.holdCapture(runtime);
    setPageVisible(runtime.view,false);
   }
   this.gridCanvas.setBounds(bounds);
   this.gridCanvasBounds=bounds;
   if(changing&&visible){
    const {x,y,width,height}=tile;
    const b={x,y,width,height};
    if(runtime.gridBounds?.x!==x||runtime.gridBounds?.y!==y){
     runtime.view.setBounds(b);runtime.gridBounds=b;
    }
    if(!runtime.viewportTiled)this.fitViewport(runtime,b,true);
    this.releaseCapture(runtime);
    setPageVisible(runtime.view,true);
   }
   if(changing)runtime.gridApplied.visible=tile.live=visible;
   return true;
  }
  if(process.platform==='win32'&&!immediate){
   this.gridMotion??=new GridMotion(this.gridClip,this.gridCanvas,new View(),(drag,top)=>{
    if(this.disposing||this.window.isDestroyed()||this.window.webContents.isDestroyed())return;
    this.window.webContents.send('core:grid-position',{revision:this.grid.revision,drag,top});
   });
   this.gridMotion.move(this.gridCanvasBounds,bounds,message.drag);
  }else if(!this.gridMotion?.active)this.gridCanvas.setBounds(bounds);
  this.gridCanvasBounds=bounds;
  if(process.platform==='win32'){
   clearTimeout(this.gridSettleTimer);
   if(immediate)this.settleGridScroll();
   else{
    // The renderer normally ends a gesture after 32 ms. This is a fallback
    // for missing end markers, not a second interval during a long drag.
    this.gridSettleTimer=setTimeout(()=>this.settleGridScroll(),160);
    this.gridSettleTimer.unref();
   }
  }
  return true;}
 settleGridScroll(){
  clearTimeout(this.gridSettleTimer);
  this.gridSettleTimer=null;
  const canvas=this.gridCanvas,bounds=this.gridCanvasBounds;
  this.gridMotion?.finish(bounds);
  if(!this.disposing&&this.grid?.mode==='live'&&canvas&&bounds){
   // Changing the parent marks NativeViewHost children for a deferred layout.
   // Reapplying unchanged bounds lays out only pending work before hit testing.
   canvas.setBounds(bounds);
  }
 }
 gridBase(){return this.grid?.base||this.lastPageSize||{width:1280,height:800};}
 screenSize(){try{const {screen}=require('electron');return screen.getDisplayMatching(this.window.getBounds()).size;}catch{return {};}}
 syncGridCanvas(){const {viewport,scrollTop,scrollHeight}=this.grid;
  if(this.gridMotion?.active)this.settleGridScroll();
  if(viewport){if(!this.gridClip){this.gridClip=new View();this.gridClip.setBorderRadius(0);this.gridCanvas=new View();this.gridClip.addChildView(this.gridCanvas);this.window.contentView.addChildView(this.gridClip);}
   const canvas={x:0,y:-scrollTop,width:viewport.width,height:Math.max(viewport.height,scrollHeight)};
   if(JSON.stringify(viewport)!==JSON.stringify(this.gridClipBounds)){this.gridClip.setBounds(viewport);this.gridClipBounds=viewport;}
   if(JSON.stringify(canvas)!==JSON.stringify(this.gridCanvasBounds)){
    this.gridCanvas.setBounds(canvas);this.gridCanvasBounds=canvas;
   }}}
 applyGrid(){
  if(!this.grid)return;
  const lastReveal=this.gridLastReveal;
  this.clearGridReveal();
  this.syncGridCanvas();
  const grid=this.grid,{viewport,scrollTop}=grid;
  // 实时宫格放大时：用原生半透明遮罩覆盖背景宫格，背景实例保持可见（零 visibilitychange），仅把放大实例提到最顶层并设透明底以避免同窗遮挡检测。
  const liveZoom=grid.mode==='live'&&!!viewport&&[...grid.tiles.values()].some(t=>t.zoom&&t.live);
  const overlayRaised=liveZoom&&grid.zoomOverlay?!!this.gridZoomOverlay?.show(viewport,grid.zoomOverlay):(this.gridZoomOverlay?.hide(),false);
  const revealCandidates=[];
  for(const [id,r]of this.runtimes){if(!r.view)continue;const t=grid.tiles.get(id);if(!t||r.status!=='running'){if(r.gridZoomBg){r.view.setBackgroundColor('#ffffffff');r.gridZoomBg=false;}if(r.gridApplied?.visible)setPageVisible(r.view,false);r.gridApplied=null;this.releaseCapture(r);continue;}
  const live=t.live,zoom=t.zoom===true,zoomedLive=liveZoom&&zoom&&live;
  const parent=zoomedLive?this.window.contentView:(viewport?this.gridCanvas:this.window.contentView);const parentChanged=r.gridParent!==parent;
  // addChildView transfers a child within this window in one step. Removing
  // first would detach each native host from the widget and rebuild it.
  if(parentChanged){parent.addChildView(r.view);r.gridParent=parent;}else if(zoomedLive&&overlayRaised){parent.addChildView(r.view);}
  if(zoomedLive&&!r.gridZoomBg){r.view.setBackgroundColor('#00000000');r.gridZoomBg=true;}else if(!zoomedLive&&r.gridZoomBg){r.view.setBackgroundColor('#ffffffff');r.gridZoomBg=false;}

  const b={x:t.x,y:t.y,width:t.width,height:t.height},local=zoomedLive?{...b,x:grid.coordinates==='content'?t.x+viewport.x:t.x,y:grid.coordinates==='content'?t.y+viewport.y-scrollTop:t.y}:(grid.coordinates==='content'?b:viewport?{...b,x:t.x-viewport.x,y:t.y-viewport.y+scrollTop}:b);
  const prev=r.gridApplied,last=r.gridBounds,sizeChanged=!last||last.width!==b.width||last.height!==b.height,positionChanged=!last||last.x!==local.x||last.y!==local.y,visibilityChanged=!prev||prev.visible!==live,zoomChanged=!prev||prev.zoom!==zoom;
  // 放大查看的格子按 1:1 呈现（与正常浏览相同，不缩放），网页可正常点击人机验证；小格子仍是缩小预览。
  const shown=zoom?require('./viewport.cjs').presentedBounds(r.environment,local):local;
  // 滚动只移动整个画布；网页的尺寸和相对位置保持稳定，裁剪交给原生父容器。
  if(parentChanged||zoomChanged||(live?(positionChanged||sizeChanged):sizeChanged)){r.view.setBounds(shown);r.gridBounds=local;}
  const needViewport=prev?.viewportPending||sizeChanged||zoomChanged||(live&&(zoom?!!r.viewportTiled:!r.viewportTiled));
  if(live&&!zoom&&grid.mode==='live'&&!r.view.getVisible()){
   revealCandidates.push({id,b,local,needViewport,nodeKey:this.gridNodeKey(id)});
   r.gridApplied={...b,visible:false,zoom:false,viewportPending:needViewport};continue;
  }
  if(needViewport)this.fitViewport(r,zoom?shown:b,!zoom);
  if(live){this.releaseCapture(r);if(visibilityChanged)setPageVisible(r.view,true);}else{this.holdCapture(r);if(visibilityChanged||parentChanged){setPageVisible(r.view,false);}}r.gridApplied={...b,visible:live,zoom};}
  if(revealCandidates.length)this.scheduleGridReveal(grid,this.orderGridReveal(revealCandidates,viewport,scrollTop),lastReveal);
  this.lanAccess?.cast?.layoutChanged();
  if(grid.mode==='live'&&!liveZoom&&this.gridZoomOverlay){this.gridWarmTimer=setTimeout(()=>{this.gridWarmTimer=null;if(this.grid===grid&&!this.disposing)this.gridZoomOverlay?.warm();},250);this.gridWarmTimer.unref?.();}}
 // 隐藏的格子仍可截图（capturePage 的 stayHidden 不会让页面变成“可见”）；这里只标记哪些格子需要缩略图。
 holdCapture(r){r.gridCapture=true;}
 releaseCapture(r){r.gridCapture=false;}
 // 缩略图：缩小渲染的网页只画在左上角（格子大小 × DPR），截图后按这个大小裁掉空白再缩放。从未显示过的网页没有绘制表面，
 // 在无弹窗、无放大、未滚动时于本格原位短暂显示到首帧再按布局隐藏（见 grid-thumbnails.cjs）。
 // 仅缩略图模式轮询；隐藏的格子每次截图，选中的实时格每 10 秒保留一张备用。
 async gridThumbs(){if(!this.grid||this.grid.mode==='live')return {};if(this.gridThumbWork)return this.gridThumbWork;const grid=this.grid;this.gridThumbWork=gridThumbnails.capture(this,grid).finally(()=>{this.gridThumbWork=null;});return this.gridThumbWork;}
 destroyView(r){delete r.volumePreview;this.releaseCapture(r);this.extensions.unload(r);for(const w of r.popups||[])if(!w.isDestroyed())w.destroy();r.popups?.clear();this.removeDevToolsView(r,true);require('./browser-tabs.cjs').stopPages(this,r);}
 async stop(id,{proxyModeTransition=false,expectedGroupId}={}){if(this.proxyModeSwitching&&!proxyModeTransition&&!this.disposing)throw Error(require('./proxy-mode.cjs').busyMessage);return this.queue(id,()=>{this.requireInstanceGroup(id,expectedGroupId);return this.stopInner(id);});}
 async stopInner(id){const r=this.runtimes.get(id);if(!r)return;this.destroyView(r);try{await r.core?.stop();if(r.loadedExtensions?.size)throw Error('扩展尚未卸载，请重试停止；实例配置未修改');for(const wc of r.closingViews||[r.closingView])if(wc&&!wc.isDestroyed())await new Promise((resolve,reject)=>{const done=()=>{clearTimeout(timer);resolve();};const timer=setTimeout(()=>{wc.removeListener('destroyed',done);reject(Error('浏览视图尚未关闭，请重试停止；数据未删除'));},5000);wc.once('destroyed',done);});r.closingView=null;r.closingViews=[];this.networkCaptures.get(r.session)?.();this.networkCaptures.delete(r.session);r.status='stopped';r.error='';this.log(id,'实例已停止，登录存储与配置保留');}catch(e){r.status='error';r.error=e.message;this.emit();throw e;}}
 newTab(id,options){this.extensions?.closeAnchoredPopup('context-change');return this.queue(id,()=>require('./browser-tabs.cjs').create(this,id,options));}
 activateTab(id,tabId){this.extensions?.closeAnchoredPopup('context-change');return this.queue(id,()=>require('./browser-tabs.cjs').activate(this,id,tabId));}
 closeTab(id,tabId){this.extensions?.closeAnchoredPopup('context-change');return this.queue(id,()=>require('./browser-tabs.cjs').close(this,id,tabId));}
 async navigate(id,url){
  const value=require('./browser-tabs-state.cjs').tabURL(url),r=this.runtimes.get(id);if(!r?.view||r.status!=='running')throw Error('请先启动实例');
  const activeTab=r.tabs?.get(r.activeTabId);if(activeTab)activeTab.keepAddressFocus=false;
  const view=r.view,epoch=r.navigationEpoch=(r.navigationEpoch||0)+1;
  const replaced=()=>this.runtimes.get(id)!==r||r.status!=='running'||r.view!==view||r.navigationEpoch!==epoch;
  try{await view.webContents.loadURL(value);}catch(error){
   if(replaced()||error?.code==='ERR_ABORTED'||error?.errno===-3)return {cancelled:true};
   throw error;
  }
  if(replaced())return {cancelled:true};
  if(r.tabs)require('./browser-tabs.cjs').persist(this,id,r);else this.store.update(id,{url:value});this.emit();return {loaded:true};
 }
 removeDevToolsView(r,destroy=false){const dv=r?.devtoolsView,handle=r?.devtoolsHandleView,wc=r?.view?.webContents;if(wc&&r?.devtoolsClosedHandler&&destroy){wc.removeListener('devtools-closed',r.devtoolsClosedHandler);r.devtoolsClosedHandler=null;}r.devtoolsOpen=false;r.devtoolsResize=null;if(wc&&!wc.isDestroyed()&&(wc.isDevToolsOpened()||destroy))try{wc.closeDevTools();}catch{}for(const child of [handle,dv])if(child){try{this.window.contentView.removeChildView(child);}catch{}if(destroy){try{if(!child.webContents.isDestroyed())child.webContents.close({waitForBeforeUnload:false});}catch{}}}if(destroy){r.devtoolsView=null;r.devtoolsHandleView=null;}if(r?.view&&this.bounds)this.setDevToolsLayout(r,this.bounds);}
 closeDetachedDevToolsWindows(){for(const win of BrowserWindow.getAllWindows()){if(win===this.window||win.isDestroyed())continue;let title='';try{title=win.getTitle();}catch{}if(/^DevTools(?:\s|-|$)/.test(title))try{win.close();}catch{}}}
 async toggleDevTools(id){const r=this.runtimes.get(id);if(!r?.view||r.status!=='running'||r.view.webContents.isDestroyed())throw Error('实例未运行');this.closeDetachedDevToolsWindows();const wc=r.view.webContents;if(r.devtoolsOpen||wc.isDevToolsOpened()){this.removeDevToolsView(r);return {open:false};}let dv=r.devtoolsView;if(!dv||dv.webContents.isDestroyed()){dv=new WebContentsView({webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,webSecurity:true}});r.devtoolsView=dv;}let handle=r.devtoolsHandleView;if(!handle||handle.webContents.isDestroyed()){handle=new WebContentsView({webPreferences:{preload:path.join(__dirname,'devtools-handle-preload.cjs'),sandbox:true,nodeIntegration:false,contextIsolation:true,webSecurity:true}});r.devtoolsHandleView=handle;await handle.webContents.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<!doctype html><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;cursor:col-resize;background:#6f747c}</style>'));}this.window.contentView.addChildView(handle);try{try{if(wc.isDevToolsOpened())wc.closeDevTools();}catch{}wc.setDevToolsWebContents(dv.webContents);if(r.devtoolsClosedHandler)wc.removeListener('devtools-closed',r.devtoolsClosedHandler);r.devtoolsClosedHandler=()=>this.removeDevToolsView(r);wc.on('devtools-closed',r.devtoolsClosedHandler);r.devtoolsOpen=true;this.setDevToolsLayout(r,this.bounds);wc.openDevTools({mode:'detach',activate:false});this.window.contentView.addChildView(dv);return {open:true};}catch(error){this.removeDevToolsView(r,true);throw Error('开发者工具打开失败：'+error.message);}}
 async action(id,kind){const r=this.runtimes.get(id);if(!r?.view||r.status!=='running')throw Error('实例未运行');const wc=r.view.webContents;if(kind==='back'&&wc.navigationHistory.canGoBack())wc.navigationHistory.goBack();else if(kind==='forward'&&wc.navigationHistory.canGoForward())wc.navigationHistory.goForward();else if(kind==='reload')wc.reload();}
 async settings(id,patch){return this.queue(id,async()=>{const {next,changed}=require('./operations.cjs').prepareSettings(this.store,id,patch);if(!changed)return {changed:false};await this.stopInner(id);this.store.update(id,next);this.log(id,'环境配置已保存；重新启动后生效');return {changed:true};});}
 async resetEnvironment(id){return this.queue(id,()=>require('./reset-instance.cjs').replace(this,id));}
 async remove(id){return this.queue(id,()=>this.removeInner(id));}
 async removeInner(id,{metadataRemoved=false}={}){
  await this.stopInner(id);
  const s=session.fromPartition('persist:arena-core-'+id),cleanupErrors=[];
  if(!metadataRemoved)cleanupErrors.push(...commitDeletionMetadata(this.store,deletionJournal,this.dir,id));
  try{await s.closeAllConnections();await s.clearStorageData();await s.clearCache();deletionJournal.update(this.dir,id,{steps:{browserStorage:'done'}});}catch(e){cleanupErrors.push('浏览数据清理失败：'+e.message);}
  try{if(!require('./cleanup.cjs').cleanNodeSource(this.dir,id))throw Error('节点源或备份仍被占用');deletionJournal.update(this.dir,id,{steps:{nodeSource:'done'}});}catch(e){cleanupErrors.push('节点源清理失败：'+e.message);}
  try{fs.rmSync(this.transfer.cookieFile(id),{force:true});this.extensions.catalog.forget(id);deletionJournal.update(this.dir,id,{steps:{extensionBinding:'done'}});}catch(e){cleanupErrors.push('扩展绑定或导入 Cookie 任务清理失败：'+e.message);}
  try{if(this.dir&&!require('./cleanup.cjs').cleanInstance(this.dir,id))cleanupErrors.push('运行目录清理未完成');else deletionJournal.update(this.dir,id,{steps:{runtimeDirectory:'done'}});}catch(e){cleanupErrors.push('运行目录清理失败：'+e.message);}
  this.runtimes.delete(id);this.logs.delete(id);if(this.activeId===id)this.choose(null);
  if(!cleanupErrors.length){try{if(!require('./cleanup.cjs').journalResiduals(this.dir,id).length&&!deletionJournal.finish(this.dir,id))cleanupErrors.push('删除记录尚未清理');}catch{cleanupErrors.push('删除残留检查未完成');}}
  if(cleanupErrors.length)this.workspace.log('application','实例配置已删除，部分残留数据将在下次启动时重试：'+cleanupErrors.join('；'),'WARN',id);
  this.emit();
  if(cleanupErrors.length)throw Error('实例配置已删除，但部分数据尚未清理；请重启应用重试并查看系统日志');
 }
 async importSubscription(id,url,refresh=false){return this.queue(id,async()=>{this.store.get(id);if(this.disposing)throw Error('应用正在退出');const target=refresh?this.store.source(id).subscription?.url:url;if(!target)throw Error('此实例尚未保存订阅链接');const traceId=this.networkTrace.begin({operation:'instance-subscription',instanceId:id,kind:refresh?'update':'add',route:'system'});let stage='download';try{const downloaded=await downloadSubscription(target,{onStage:value=>this.networkTrace.record(traceId,value)});stage='parse';this.networkTrace.record(traceId,{stage});const nodes=parseNodes(downloaded.text);stage='persist';if(this.disposing)throw Error('应用正在退出，未更改订阅');await this.stopInner(id);this.store.saveNodes(id,nodes,{url:downloaded.url,updatedAt:new Date().toISOString()});this.log(id,`订阅${refresh?'更新':'导入'}成功：${nodes.length} 个节点；网络模式保持不变，请选择节点后保存并启动`);this.networkTrace.record(traceId,{stage:'persisted',nodeCount:nodes.length});this.networkTrace.finish(traceId,{result:'success',nodeCount:nodes.length});return {count:nodes.length};}catch(error){this.networkTrace.record(traceId,{stage:stage+'-error',...(stage==='parse'?{code:'PARSE_FAILED',reason:'节点配置解析或校验失败；未采集订阅原文'}:require('./network-trace.cjs').errorFields(error))});this.networkTrace.finish(traceId,{result:'failed'});throw error;}});}
 async closeAll(){this.clearGridReveal();this.clearViewportRestore();this.aiAgent?.stopAll?this.aiAgent.stopAll():this.aiAgent?.stop();await this.aiAgent?.workPromise;await this.transfer.exportTask?.catch(()=>{});this.workspace.log('application','正在退出，回收实例与检测内核');this.disposing=true;
  gridThumbnails.cancelCapture(this.grid);
  if(this.gridSettleTimer||this.gridMotion?.active)this.settleGridScroll();
  await this.freeNodes.close();await this.queues.get('instance-create')?.catch(()=>{});this.transfer.dispose();await this.queues.get('instance-delete')?.catch(()=>{});await this.queues.get('global-library')?.catch(()=>{});await this.queues.get('node-network')?.catch(()=>{});clearTimeout(this.nodePortTimer);this.nodePortAbort?.abort();await this.queues.get('node-ports')?.catch(()=>{});await this.queues.get('extensions')?.catch(()=>{});await this.diagnostics.close();const ids=this.store.list().map(x=>x.id);const outcomes=await Promise.allSettled(ids.map(id=>this.stop(id)));const failures=outcomes.filter(x=>x.status==='rejected');try{await this.proxyPool.close();}catch(reason){failures.push({reason});}try{this.workspace.flush?.();this.diagnostics.history?.flush();this.networkTrace.flush();this.diagnosticOutput.flush();}catch{}if(failures.length){this.disposing=false;throw Error('存在尚未停止的代理进程，请重试退出');}for(const dispose of this.networkCaptures.values())dispose();this.networkCaptures.clear();volumeOwners.delete(this);require('./tile-input.cjs').releaseOwner(this);this.controlState.dispose();this.disposeBackgroundRendering?.();clearTimeout(this.emitTimer);this.emitTimer=null;this.diagnosticOutput.close();this.window.webContents.removeListener?.('console-message',this.controlConsole);}
}
module.exports={Controller};
