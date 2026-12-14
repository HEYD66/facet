// 宫格总览：所有实例在一个页面里并排显示。
// 实时模式：所有运行中的格子都保持真实网页（按正常浏览尺寸排版后缩小渲染，可点击、输入），滚动不会切换缩略图。
// 缩略图模式：只有选中的格子实时显示，其余每 2 秒刷新一次缩略图。已停止的实例只显示占位，不占内存。
// 注意：本文件在 app.js 之前加载，只能在函数内部引用 app.js 的全局变量（bridge、state、view 等）。
let gridPrefs=(()=>{try{const v=JSON.parse(localStorage.getItem('facet-grid')||'{}');return {mode:v.mode==='saver'?'saver':'live',filter:v.filter==='running'?'running':'all',cols:[2,3,4,5,6].includes(v.cols)?v.cols:'auto'};}catch{return {mode:'live',filter:'all',cols:'auto'};}})();
let gridZoom=null,gridMetrics={},gridFocus=null,gridTimer=null,gridFrame=0,gridSig='',gridActive=false,lastBrowserHostSize=null,gridLiveIds=new Set(),gridQuickPoll=0,gridScrollTimer=0,gridScrolling=false,gridLayoutKey='';
let gridGeometryDirty=true,gridContextKey='',gridRevision=0,gridSentScroll=null,gridPending=null,gridInFlight=false,gridObserver=null,gridResyncUnsub=null,gridZoomOverlayUnsub=null,gridLeaveWork=null;
const gridThumbCache=new Map();
let gridThumbBusy=false;
// 每个格子标题栏里的实例占用（来自 window-bar.js 每 2 秒广播的 facet-metrics）。GPU 由所有实例共用一个进程，无法拆分，只在顶部显示总数。
function gridResText(id){const m=gridMetrics[id];return m?`CPU ${m.cpuComplete===false?'≥':''}${window.facetPct?window.facetPct(m.cpu):Math.round(m.cpu)+'%'} · ${m.memoryKind==='private-commit'?'提交 ':'内存 '}${m.memoryComplete===false?'≥':''}${window.facetSize?window.facetSize(m.memoryMB):Math.round(m.memoryMB)+' MB'}`:'';}
function gridResTitle(id){const m=gridMetrics[id];return m?`该实例占用：全部标签页、弹窗、扩展页面共 ${m.processes} 个进程${m.coreMB?`，含 Mihomo 内核约 ${window.facetSize?.(m.coreMB)||Math.round(m.coreMB)+' MB'}`:''}${m.hostMB?`，进程保护约 ${window.facetSize?.(m.hostMB)||Math.round(m.hostMB)+' MB'}`:''}。\n${m.memoryKind==='private-commit'?'内存为私有提交量，不是实际驻留物理内存。':''}CPU 和内存包含代理与进程保护；共享代理按 ${m.sharedCoreUsers||1} 个运行实例分摊，顶部只计一次。${m.cpuComplete===false||m.memoryComplete===false?'≥ 表示正在建立 CPU 基线或采样不完整，仅显示已采集部分。':''}\n共用的 GPU 进程和无法归属实例的后台进程只计入顶部总数。`:'';}
function gridRes(x){return x.status==='running'?`<span class="grid-res" data-res-id="${esc(x.id)}" title="${esc(gridResTitle(x.id))}">${esc(gridResText(x.id))}</span>`:'';}
// 格子和放大框上的喇叭：左键静音，右键调节音量（volume.js）。
function gridMuteBtn(x){return volButton(x,'grid-vol');}
const gridZoomIcon='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5"></path></svg>';
window.addEventListener('facet-metrics',e=>{gridMetrics=e.detail?.instances||{};if(view!=='grid')return;for(const el of document.querySelectorAll('.grid-res[data-res-id]')){const id=el.dataset.resId,t=gridResText(id),title=gridResTitle(id);if(el.textContent!==t){el.textContent=t;if(el.closest('.grid-zoom')&&gridZoom&&gridPrefs.mode==='live')bridge?.updateGridZoomMetrics?.({id,text:t,title});}el.title=title;}});
function gridSave(){try{localStorage.setItem('facet-grid',JSON.stringify(gridPrefs));}catch{}}
// 页面按“正常浏览页面”的尺寸排版；还没打开过浏览页面时按内容区估算。
function gridBaseSize(){if(lastBrowserHostSize)return lastBrowserHostSize;const c=document.getElementById('content')?.getBoundingClientRect();return c&&c.width>=320&&c.height>=240?{width:Math.round(c.width),height:Math.round(c.height)}:{width:1280,height:800};}
function gridAspect(x,base){const e=x.environment||{};return e.width&&e.height?`${e.width}/${e.height}`:`${base.width}/${base.height}`;}
function gridColumns(n){if(gridPrefs.cols!=='auto')return gridPrefs.cols;const board=document.getElementById('content')?.clientWidth||1200;return Math.max(1,Math.min(Math.ceil(Math.sqrt(n)),Math.floor((board-40)/240)));}
function gridRows(){const all=typeof orderedInstances==='function'?orderedInstances():state.instances;return gridPrefs.filter==='running'?all.filter(x=>x.status==='running'):all;}
function gridSignature(){const all=typeof orderedInstances==='function'?orderedInstances():state.instances;return gridPrefs.filter+'|'+gridPrefs.mode+'|'+gridPrefs.cols+'|'+(state.audioMuted?1:0)+'|'+all.map(i=>[i.id,i.name,i.status,i.muted?1:0,volOf(i)===0?0:volOf(i)<50?1:2,i.proxyAlert&&i.status==='running'?1:0,i.environment?.width||0,i.environment?.height||0].join(':')).join(',');}
function gridBodyHtml(x){const running=x.status==='running',starting=x.status==='starting';
 return running?(gridPrefs.mode==='saver'?`<img class="grid-thumb" alt="">`:''):`<div class="grid-placeholder">${starting?'<span>启动中…</span>':`<button class="grid-play" data-grid-act="start" title="启动 ${esc(x.name)}" aria-label="启动 ${esc(x.name)}">${icon('play')}</button><span>${x.status==='error'?'异常 · 点击重新启动':'未启动 · 不占内存'}</span>`}</div>`;}
function gridTools(x,zoomed){const running=x.status==='running',starting=x.status==='starting';return `<span class="grid-tools">${gridMuteBtn(x)}${running?`<button class="icon-btn" data-grid-act="reload" title="刷新页面" aria-label="刷新 ${esc(x.name)}">${icon('refresh')}</button>`:''}${running||starting?`<button class="icon-btn grid-stop" data-grid-act="stop" title="停止实例" aria-label="停止 ${esc(x.name)}">${icon('stop')}</button>`:`<button class="icon-btn" data-grid-act="start" title="启动实例" aria-label="启动 ${esc(x.name)}">${icon('play')}</button>`}${zoomed?'':`<button class="icon-btn" data-grid-act="zoom" title="放大查看（双击标题栏也可以），不离开宫格" aria-label="放大 ${esc(x.name)}">${gridZoomIcon}</button>`}<button class="icon-btn" data-grid-act="open" title="在浏览页面打开" aria-label="在浏览页面打开 ${esc(x.name)}">${icon('arrow')}</button>${zoomed?`<button class="icon-btn" data-grid-act="unzoom" title="还原到宫格（Esc）" aria-label="还原到宫格">${icon('close')}</button>`:''}</span>`;}
function gridTile(x,base){const body=gridBodyHtml(x);
 return `<article class="grid-tile ${gridPrefs.mode==='saver'&&gridFocus===x.id?'focused':''}" data-grid-id="${esc(x.id)}"><header class="grid-tile-head" draggable="true" title="拖动标题栏调整顺序，双击放大查看"><span class="grid-name" title="${esc(x.name)} · ${esc(networkText(x))}">${esc(x.name)}</span>${status(x)}${gridRes(x)}${gridTools(x,false)}</header><div class="grid-body" style="aspect-ratio:${gridAspect(x,base)}">${body}</div></article>`;}
function gridZoomHtml(x){return `<div class="grid-zoom" role="region" aria-label="放大查看 ${esc(x.name)}"><div class="grid-zoom-box" data-grid-id="${esc(x.id)}"><header class="grid-tile-head grid-zoom-head"><span class="grid-name" title="${esc(x.name)} · ${esc(networkText(x))}">${esc(x.name)}</span>${status(x)}${gridRes(x)}${gridTools(x,true)}</header><div class="grid-body grid-zoom-body">${gridBodyHtml(x)}</div></div></div>`;}
// 放大框按实例的页面比例，在宫格区域内尽量放大；原生网页层随后按框内区域摆放。
function gridPlaceZoom(){const content=$('#content'),zoom=content?.querySelector('.grid-zoom');if(!zoom)return;const c=content.getBoundingClientRect();Object.assign(zoom.style,{left:c.left+'px',top:c.top+'px',width:c.width+'px',height:c.height+'px'});
 const x=state.instances.find(i=>i.id===gridZoom),base=gridBaseSize(),e=x?.environment||{},ar=e.width&&e.height?e.width/e.height:base.width/base.height,head=35,aw=Math.max(200,c.width-48),ah=Math.max(150,c.height-48-head);let w=Math.min(aw,ah*ar),h=w/ar;w=Math.floor(w);h=Math.floor(h);
 const box=zoom.querySelector('.grid-zoom-box'),body=zoom.querySelector('.grid-zoom-body');box.style.width=w+'px';body.style.width=w+'px';body.style.height=h+'px';}
function gridSetZoom(id){const content=$('#content');if(!content)return;const x=id&&state.instances.find(i=>i.id===id);gridZoom=x?id:null;content.querySelector('.grid-zoom')?.remove();content.classList.toggle('grid-zoomed',!!gridZoom);
 if(gridZoom){content.insertAdjacentHTML('beforeend',gridZoomHtml(x));gridPlaceZoom();gridPaintThumbs();content.querySelector('.grid-zoom [data-grid-act="unzoom"]')?.focus();}
 gridSendLayout(true);}
function gridPage(){gridActive=true;const all=state.instances,list=gridRows(),base=gridBaseSize(),running=all.filter(i=>i.status==='running').length,idle=all.filter(i=>i.status==='stopped'||i.status==='error').length,live=gridPrefs.mode==='live';
 for(const id of [...gridThumbCache.keys()])if(!list.some(i=>i.id===id&&i.status==='running'))gridThumbCache.delete(id);
 if(gridFocus&&!list.some(i=>i.id===gridFocus&&i.status==='running'))gridFocus=null;
 if(!gridFocus)gridFocus=(list.find(i=>i.id===activeId&&i.status==='running')||list.find(i=>i.status==='running'))?.id||null;
 $('#content').innerHTML=`<div class="grid-toolbar"><div class="segments" role="group" aria-label="实例筛选"><button type="button" data-grid-filter="all" class="${gridPrefs.filter!=='running'?'active':''}" aria-pressed="${gridPrefs.filter!=='running'}">全部</button><button type="button" data-grid-filter="running" class="${gridPrefs.filter==='running'?'active':''}" aria-pressed="${gridPrefs.filter==='running'}">正在运行</button></div><div class="segments" role="group" aria-label="格子显示方式"><button data-grid-mode="live" class="${live?'active':''}" aria-pressed="${live}" title="可见的格子都显示真实网页，可直接操作">实时</button><button data-grid-mode="saver" class="${live?'':'active'}" aria-pressed="${!live}" title="所有网页持续运行，选中格实时显示，其余每两秒刷新预览">缩略图</button></div><label class="grid-cols">列数<select id="gridCols" aria-label="列数"><option value="auto" ${gridPrefs.cols==='auto'?'selected':''}>自动</option>${[2,3,4,5,6].map(n=>`<option value="${n}" ${gridPrefs.cols===n?'selected':''}>${n} 列</option>`).join('')}</select></label><span class="grid-hint">${live?'完整可见的格子是真实网页，可直接点击和输入；滚出视野的格子显示缩略图。':'点击格子让它实时显示，其余每 2 秒刷新缩略图，更省 CPU 和显卡。'}</span><span class="grid-count"><b>${running}</b> / ${all.length} 运行</span><button class="btn tiny" data-grid-act="start-all" ${idle?'':'disabled'}>${icon('play')}全部启动</button><button class="btn tiny danger" data-grid-act="stop-all" ${running?'':'disabled'}>${icon('stop')}全部停止</button></div>${list.length?`<div class="grid-board" style="--grid-cols:${gridColumns(list.length)}">${list.map(x=>gridTile(x,base)).join('')}</div>`:`<div class="grid-empty">${gridPrefs.filter==='running'?'<p>暂无正在运行的实例。</p><button class="btn soft" data-view="overview">前往实例管理</button>':`<p>还没有实例。</p><button class="btn primary" data-action="new">${icon('plus')}新建实例</button>`}</div>`}`;
  if(live){const hint=$('#content .grid-hint');if(hint)hint.textContent='所有运行中的格子都保持实时网页，可直接点击和输入；滚动不会切换缩略图。';}
  if(gridZoom&&!list.some(i=>i.id===gridZoom))gridZoom=null;$('#content').classList.toggle('grid-zoomed',!!gridZoom);$('#content').classList.toggle('grid-live',live);if(gridZoom){$('#content').insertAdjacentHTML('beforeend',gridZoomHtml(list.find(i=>i.id===gridZoom)));gridPlaceZoom();}
 gridSig=gridSignature();gridLayoutKey='';gridGeometryDirty=true;gridObserver?.disconnect();gridObserver=new ResizeObserver(()=>gridSendLayout(true));gridObserver.observe($('#content'));const board=$('#content .grid-board');if(board)gridObserver.observe(board);if(!gridResyncUnsub)gridResyncUnsub=bridge?.onGridResync?.(revision=>{if(view==='grid'&&revision===gridRevision)gridSendLayout(true);});if(!gridZoomOverlayUnsub)gridZoomOverlayUnsub=bridge?.onGridZoomOverlay?.(msg=>{if(view!=='grid'||!gridZoom)return;if(msg?.type==='unzoom'){gridSetZoom(null);return;}const box=$('#content .grid-zoom-box');if(!box)return;if(msg?.type==='act'&&msg.act){box.querySelector(`[data-grid-act="${CSS.escape(msg.act)}"]`)?.click();return;}const vol=box.querySelector('[data-vol]');if(!vol)return;if(msg?.type==='vol-click')vol.click();else if(msg?.type==='vol-menu')vol.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));});gridPaintThumbs();gridStartTimer();window.facetMetricsNow?.();}
function gridPaintThumbs(){if(gridPrefs.mode!=='saver')return;for(const el of document.querySelectorAll('.grid-tile,.grid-zoom-box')){const img=el.querySelector('.grid-thumb'),url=gridThumbCache.get(el.dataset.gridId);if(img&&url&&img.getAttribute('src')!==url)img.src=url;}}
function gridStartTimer(){if(gridPrefs.mode!=='saver'){gridThumbCache.clear();clearInterval(gridTimer);gridTimer=null;return;}if(gridTimer)return;gridTimer=setInterval(gridPollThumbs,2000);setTimeout(gridPollThumbs,350);}
async function gridPollThumbs(){if(view!=='grid'){gridLeave();return;}if(gridThumbBusy||gridPrefs.mode!=='saver'||document.hidden||!bridge)return;gridThumbBusy=true;const revision=gridRevision;try{const res=await bridge.request('grid-thumbs',{});if(!res?.ok||view!=='grid'||gridPrefs.mode!=='saver'||revision!==gridRevision)return;for(const [id,url] of Object.entries(res.value||{}))if(typeof url==='string'&&url.startsWith('data:image/')&&state.instances.some(x=>x.id===id&&x.status==='running'))gridThumbCache.set(id,url);gridPaintThumbs();}catch{}finally{gridThumbBusy=false;}}
// 完整布局最多一个请求在途、一个最新状态待发。位置单向发送，主进程合并最新位置，不等待逐帧回执。
function gridQueue(action,payload){if(action==='grid-scroll'&&gridPending?.action==='grid-layout'&&gridPending.payload.grid.revision===payload.revision)gridPending.payload.grid.scrollTop=payload.scrollTop;else gridPending={action,payload};gridFlush();}
function gridFlush(){if(gridInFlight||!gridPending)return;const next=gridPending;gridPending=null;gridInFlight=true;const revision=next.payload.grid?.revision??next.payload.revision;
 if(next.action==='grid-scroll'){gridInFlight=false;bridge.scrollGrid(next.payload);return;}
 let work;try{work=bridge.request(next.action,next.payload);}catch(e){work=Promise.reject(e);}
 Promise.resolve(work).then(res=>{if(!res?.ok)throw Error('宫格布局需重新同步');}).catch(()=>{if(view==='grid'&&revision===gridRevision){gridGeometryDirty=true;gridSentScroll=null;gridPending=null;gridSendLayout();}}).finally(()=>{gridInFlight=false;gridFlush();});}
// 完整布局只在结构/尺寸/显示状态变化时重建。实时滚动只发送位置，既不读每个格子的 DOM，也不发送实例列表。
function gridSendPosition(scrollTop){
 if(scrollTop===gridSentScroll)return;
 gridSentScroll=scrollTop;
 gridQueue('grid-scroll',{revision:gridRevision,scrollTop});
}
function gridOnScroll(content){
 if(gridPrefs.mode!=='live'||gridGeometryDirty||gridSentScroll===null||!bridge)return gridSendLayout();
 gridSendPosition(Math.round(content.scrollTop));
}
function gridSendLayout(invalidate=false){if(invalidate)gridGeometryDirty=true;if(view!=='grid'||!bridge||gridFrame)return;gridFrame=requestAnimationFrame(()=>{gridFrame=0;if(view!=='grid')return;const content=$('#content');if(!content)return;
 const board=content.querySelector('.grid-board');if(board){const cols=String(gridColumns(board.childElementCount));if(board.style.getPropertyValue('--grid-cols')!==cols)board.style.setProperty('--grid-cols',cols);}
 const c=content.getBoundingClientRect(),covered=!!modal||!!document.querySelector('dialog[data-browser-overlay][open],details.row-menu[open]'),tiles=[],scrollTop=Math.round(content.scrollTop),base=gridBaseSize();
 const viewport={x:Math.round(c.x),y:Math.round(c.y),width:content.clientWidth,height:content.clientHeight};
 const contextKey=JSON.stringify({viewport,height:content.scrollHeight,base,covered,zoom:gridZoom,mode:gridPrefs.mode,focus:gridFocus,cols:gridPrefs.cols});
 if(gridPrefs.mode==='live'&&!gridGeometryDirty&&contextKey===gridContextKey){gridSendPosition(scrollTop);return;}
 const instances=new Map(state.instances.map(x=>[x.id,x]));
 gridPlaceZoom();const zoomBody=gridZoom&&content.querySelector('.grid-zoom-body');
 for(const el of content.querySelectorAll('.grid-tile')){const x=instances.get(el.dataset.gridId);if(x?.status!=='running')continue;if(zoomBody&&x.id===gridZoom){const z=zoomBody.getBoundingClientRect();if(z.width>=40&&z.height>=30)tiles.push({id:x.id,x:Math.round(z.x)-viewport.x,y:Math.round(z.y)-viewport.y+scrollTop,width:Math.round(z.width),height:Math.round(z.height),live:!covered,zoom:true});continue;}const b=el.querySelector('.grid-body')?.getBoundingClientRect();if(!b||b.width<40||b.height<30)continue;
  const inside=b.top>=c.top-0.5&&b.bottom<=c.bottom+0.5&&b.left>=c.left-0.5&&b.right<=c.right+0.5;
   // 实时模式下放大不再隐藏背景实例（由原生遮罩覆盖背景），避免放大/还原触发全员 visibilitychange 续期风暴。
   const live=gridPrefs.mode==='live'?!covered:(!gridScrolling&&!covered&&!zoomBody&&inside&&gridFocus===x.id);
   tiles.push({id:x.id,x:Math.round(b.x)-viewport.x,y:Math.round(b.y)-viewport.y+scrollTop,width:Math.round(b.width),height:Math.round(b.height),live});}
  let zoomOverlay=null;
  if(gridPrefs.mode==='live'&&zoomBody&&!covered){const zoomBox=content.querySelector('.grid-zoom-box');if(zoomBox){const zr=zoomBox.getBoundingClientRect(),attrs={};for(const attr of document.documentElement.attributes)if(/^(class|style|data-[a-z0-9-]+)$/.test(attr.name))attrs[attr.name]=attr.value;zoomOverlay={html:zoomBox.outerHTML,attrs,box:{x:Math.round(zr.x)-viewport.x,y:Math.round(zr.y)-viewport.y,width:Math.round(zr.width),height:Math.round(zr.height)}};}}
  // overlay：缩略图模式下有弹窗、菜单、放大或正在滚动，主进程不得为补首帧临时显示原生网页。
  const payload={coordinates:'content',mode:gridPrefs.mode,overlay:gridPrefs.mode==='saver'&&(covered||!!zoomBody||gridScrolling),zoomOverlay,base,viewport,scrollTop,scrollHeight:content.scrollHeight,tiles},key=JSON.stringify(payload);if(gridGeometryDirty||key!==gridLayoutKey){gridLayoutKey=key;payload.revision=++gridRevision;gridSentScroll=scrollTop;gridQueue('grid-layout',{grid:payload});}gridGeometryDirty=false;gridContextKey=contextKey;
 // 缩略图模式中有格子从实时切到缩略图时尽快刷新一次。
  const live=new Set(tiles.filter(t=>t.live).map(t=>t.id));if(gridPrefs.mode==='saver'&&[...gridLiveIds].some(id=>!live.has(id))&&!gridQuickPoll)gridQuickPoll=setTimeout(()=>{gridQuickPoll=0;gridPollThumbs();},120);gridLiveIds=live;});}
function gridLeave(){gridThumbCache.clear();if(!gridActive)return gridLeaveWork||Promise.resolve();gridActive=false;gridZoom=null;gridScrolling=false;gridLayoutKey='';gridContextKey='';gridGeometryDirty=true;gridSentScroll=null;gridPending=null;gridRevision++;gridObserver?.disconnect();gridObserver=null;gridResyncUnsub?.();gridResyncUnsub=null;gridZoomOverlayUnsub?.();gridZoomOverlayUnsub=null;clearTimeout(gridScrollTimer);gridScrollTimer=0;$('#content')?.classList.remove('grid-zoomed','grid-live');gridLiveIds=new Set();clearTimeout(gridQuickPoll);gridQuickPoll=0;clearInterval(gridTimer);gridTimer=null;if(gridFrame){cancelAnimationFrame(gridFrame);gridFrame=0;}const work=Promise.resolve(bridge?.request('grid-layout',{grid:null})).catch(()=>{}).finally(()=>{if(gridLeaveWork===work)gridLeaveWork=null;});gridLeaveWork=work;return work;}
function gridSetFocus(id){if(gridFocus===id)return;gridFocus=id;document.querySelectorAll('.grid-tile').forEach(el=>el.classList.toggle('focused',gridPrefs.mode==='saver'&&el.dataset.gridId===gridFocus));gridSendLayout(true);}
document.addEventListener('click',async e=>{if(view!=='grid')return;const t=e.target;
 const scope=t.closest('[data-grid-filter]');if(scope){const next=scope.dataset.gridFilter;if(['all','running'].includes(next)&&gridPrefs.filter!==next){gridPrefs.filter=next;gridZoom=null;gridSave();render(true);$('#content').scrollTop=0;gridSendLayout(true);}return;}
 const mode=t.closest('[data-grid-mode]');if(mode){if(gridPrefs.mode!==mode.dataset.gridMode){gridPrefs.mode=mode.dataset.gridMode;gridSave();render(true);}return;}
 if(t.classList?.contains('grid-zoom')){gridSetZoom(null);return;}
 const act=t.closest('[data-grid-act]'),tile=t.closest('.grid-tile,.grid-zoom-box'),id=tile?.dataset.gridId;
 if(act){const a=act.dataset.gridAct;
  // 全部启动 / 全部停止复用实例管理的批量确认弹窗（依次执行）。
  if(a==='start-all'||a==='stop-all'){const ids=state.instances.filter(i=>a==='start-all'?i.status==='stopped'||i.status==='error':i.status==='running'||i.status==='starting').map(i=>i.id);if(!ids.length)return;const keep=[...selected];selected.clear();ids.forEach(i=>selected.add(i));openModal(a==='start-all'?'batch-start':'batch-stop');selected.clear();keep.forEach(i=>selected.add(i));return;}
  if(!id)return;
  if(a==='mute'){const x=state.instances.find(i=>i.id===id);if(x){act.disabled=true;await call('audio-mute',{id,muted:!x.muted});act.disabled=false;}return;}
  if(a==='zoom'){gridSetZoom(id);return;}if(a==='unzoom'){gridSetZoom(null);return;}
  if(a==='start'||a==='stop'){act.disabled=true;if(a==='start')gridFocus=gridFocus||id;await call(a,{id});}
  else if(a==='reload')await call('reload',{id});
  else if(a==='open')await route('browser',id);
  return;}
 if(id&&gridPrefs.mode==='saver'&&t.closest('.grid-body')&&state.instances.find(i=>i.id===id)?.status==='running')gridSetFocus(id);
});
// 双击格子标题栏放大；双击放大框标题栏还原。Esc 还原（焦点在网页里时按键归网页，用右上角 ✕）。
document.addEventListener('dblclick',e=>{if(view!=='grid'||modal)return;const head=e.target.closest?.('.grid-tile-head');if(!head||e.target.closest('button,select,input,a'))return;if(head.classList.contains('grid-zoom-head')){gridSetZoom(null);return;}const id=head.closest('.grid-tile')?.dataset.gridId;if(id)gridSetZoom(id);});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&view==='grid'&&gridZoom&&!modal&&!document.querySelector('details.row-menu[open]')){e.preventDefault();gridSetZoom(null);}});
document.addEventListener('change',e=>{if(e.target?.id!=='gridCols'||view!=='grid')return;gridPrefs.cols=e.target.value==='auto'?'auto':Number(e.target.value);gridSave();render(true);});

// 顶部实例标签栏与宫格标题栏手动拖动排序（共用后端 instance-row-reorder 持久化顺序，三处同步）。
let dragReorderState=null,dragReorderBusy=false;
function clearReorderVisuals(){
 document.querySelectorAll('.tab.dragging,.tab.drop-before,.tab.drop-after,.grid-tile.dragging,.grid-tile.grid-drop-before,.grid-tile.grid-drop-after').forEach(el=>{
  el.classList.remove('dragging','drop-before','drop-after','grid-drop-before','grid-drop-after');
 });
}
// 拖到另一个标签或格子上就占它的位置：目标排在被拖项前面就插到它前面，排在后面就插到它后面，指针不必越过目标的中线。
// 任何一项不在当前顺序里时，退回按指针所在的半边判断。
function reorderDropSide(ids,dragId,targetId,firstHalf){const from=ids.indexOf(dragId),to=ids.indexOf(targetId);if(from<0||to<0||from===to)return firstHalf?'before':'after';return to<from?'before':'after';}
async function commitReorder(dragId,targetId,position,ids){
 if(dragReorderBusy||!dragId||!targetId||dragId===targetId||!ids.includes(dragId)||!ids.includes(targetId))return;
 const from=ids.indexOf(dragId),to=ids.indexOf(targetId);
 if((position==='before'&&from===to-1)||(position==='after'&&from===to+1))return;
 dragReorderBusy=true;
 try{
  await request('instance-row-reorder',{id:dragId,targetId,position,groupId:'all',ids});
  state=await request('snapshot');
  render(true);
  if(view==='grid')gridSendLayout(true);
 }catch(err){toast?.(err.message||'排序保存失败');}
 finally{dragReorderBusy=false;}
}
document.addEventListener('dragstart',e=>{
 if(dragReorderBusy||modal)return;
 const tab=e.target.closest?.('#tabs .tab[data-tab-id]');
 if(tab){
  if(e.target.closest('.tab-vol,.tab-close')){e.preventDefault();return;}
  const id=tab.dataset.tabId;if(!id)return;
  dragReorderState={kind:'tab',id};
  tab.classList.add('dragging');
  e.dataTransfer.effectAllowed='move';
  try{e.dataTransfer.setData('text/plain',id);}catch{}
  return;
 }
 if(view!=='grid'||gridZoom)return;
 const head=e.target.closest?.('.grid-tile .grid-tile-head[draggable="true"]');
 if(head){
  if(e.target.closest('button,select,input,a')){e.preventDefault();return;}
  const tile=head.closest('.grid-tile'),id=tile?.dataset.gridId;if(!id)return;
  dragReorderState={kind:'grid',id};
  tile.classList.add('dragging');
  e.dataTransfer.effectAllowed='move';
  try{e.dataTransfer.setData('text/plain',id);}catch{}
 }
});
document.addEventListener('dragover',e=>{
 if(!dragReorderState)return;
 if(dragReorderState.kind==='tab'){
  const tab=e.target.closest?.('#tabs .tab[data-tab-id]');
  if(!tab||tab.dataset.tabId===dragReorderState.id)return;
  e.preventDefault();e.dataTransfer.dropEffect='move';
  const r=tab.getBoundingClientRect(),pos=reorderDropSide(runningTabs().map(x=>x.id),dragReorderState.id,tab.dataset.tabId,e.clientX<r.left+r.width/2);
  document.querySelectorAll('#tabs .tab.drop-before,#tabs .tab.drop-after').forEach(el=>{if(el!==tab)el.classList.remove('drop-before','drop-after');});
  tab.classList.toggle('drop-before',pos==='before');tab.classList.toggle('drop-after',pos==='after');
  dragReorderState.targetId=tab.dataset.tabId;dragReorderState.position=pos;
  return;
 }
 if(dragReorderState.kind==='grid'&&view==='grid'){
  const tile=e.target.closest?.('.grid-tile[data-grid-id]');
  if(!tile||tile.dataset.gridId===dragReorderState.id)return;
  e.preventDefault();e.dataTransfer.dropEffect='move';
  const r=tile.getBoundingClientRect(),pos=reorderDropSide(gridRows().map(x=>x.id),dragReorderState.id,tile.dataset.gridId,e.clientX<r.left+r.width/2);
  document.querySelectorAll('.grid-tile.grid-drop-before,.grid-tile.grid-drop-after').forEach(el=>{if(el!==tile)el.classList.remove('grid-drop-before','grid-drop-after');});
  tile.classList.toggle('grid-drop-before',pos==='before');tile.classList.toggle('grid-drop-after',pos==='after');
  dragReorderState.targetId=tile.dataset.gridId;dragReorderState.position=pos;
 }
});
document.addEventListener('drop',e=>{
 if(!dragReorderState)return;
 const currentDrag=dragReorderState;
 dragReorderState=null;clearReorderVisuals();
 if(!currentDrag.targetId||!currentDrag.position)return;
 e.preventDefault();
 const ids=currentDrag.kind==='tab'?runningTabs().map(x=>x.id):gridRows().map(x=>x.id);
 void commitReorder(currentDrag.id,currentDrag.targetId,currentDrag.position,ids);
});
document.addEventListener('dragend',()=>{dragReorderState=null;clearReorderVisuals();});
