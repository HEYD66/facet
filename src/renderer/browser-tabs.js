'use strict';
let browserMenu=null,browserMenuKey='',browserMenuClosedAt=0,browserTabBusy=false;
// Only the active browser shell displays document titles. Keep its buttons
// mounted while background pages change their titles, including during a
// click, keyboard navigation or an address edit. The bridge freezes its data.
function patchBrowserTitles(rows){
 const instances=state.instances.slice();
 for(const {index,id,title,changes} of rows){
  const old=instances[index];
  if(old?.id!==id)continue;
  const values=new Map(changes);
  const tabs=old.tabs.map(tab=>values.has(tab.id)?{...tab,title:values.get(tab.id)}:tab);
  const next=instances[index]={...old,title,tabs};
  if(view!=='browser'||id!==activeId)continue;
  const shell=document.querySelector('#content>.browser-shell');
  // A structural update may already be waiting for the next paint.
  if(shell?.dataset.browserInstance!==id||shell._tabsHTML!==browserTabsHTML(old))continue;
  const buttons=shell.querySelectorAll('.browser-tab-select');
  if(buttons.length!==tabs.length||tabs.some((tab,i)=>buttons[i].dataset.browserTab!==tab.id))continue;
  tabs.forEach((tab,i)=>{
   if(!values.has(tab.id))return;
   const button=buttons[i];
   button.lastElementChild.textContent=tab.title||(tab.url==='about:blank'?'新标签页':tab.url);
   button.nextElementSibling.setAttribute('aria-label','关闭 '+(tab.title||'网页标签'));
  });
  shell._tabsHTML=browserTabsHTML(next);
 }
 state={...state,instances};
}
function browserTabsHTML(x){return `<div class="browser-tabs-bar"><div class="browser-tabs" role="tablist" aria-label="当前实例的网页标签">${(x.tabs||[]).map(tab=>`<div class="browser-tab ${tab.active?'active':''}"><button type="button" class="browser-tab-select" role="tab" aria-selected="${!!tab.active}" data-browser-tab="${esc(tab.id)}" ${x.status!=='running'?'disabled':''} title="${esc(tab.url)}"><span class="browser-tab-icon ${tab.loading?'loading':''}">${icon(tab.loading?'refresh':'globe')}</span><span>${esc(tab.title||(tab.url==='about:blank'?'新标签页':tab.url))}</span></button><button type="button" class="icon-btn browser-tab-close" data-browser-close="${esc(tab.id)}" ${x.status!=='running'?'disabled':''} title="关闭此网页标签" aria-label="关闭 ${esc(tab.title||'网页标签')}">×</button></div>`).join('')||'<span class="actions-note">启动实例后可打开多个网页</span>'}</div><button type="button" class="icon-btn browser-tab-new" data-browser-new title="新建网页标签（Ctrl + T）" aria-label="新建网页标签" ${x.status!=='running'?'disabled':''}>${icon('plus')}</button></div>`;}
function browserMenuHTML(kind){if(kind==='instances')return `<div class="browser-collection"><header><strong>实例切换</strong><small>${state.instances.length} 个实例</small></header><div class="browser-collection-list">${state.instances.map(x=>`<button type="button" class="browser-collection-item ${x.id===activeId?'selected':''}" data-browser-menu-action="instance" data-instance-id="${esc(x.id)}"><i class="dot ${x.status}"></i><span><b>${esc(x.name)}</b><small>${esc(statusText(x))} · ${esc(networkText(x))}</small></span>${x.id===activeId?icon('check'):''}</button>`).join('')}</div><button type="button" class="browser-collection-footer" data-browser-menu-action="manage-instances">${icon('grid')}实例管理</button></div>`;
 const x=current();return `<div class="browser-collection"><header><strong>收藏网站</strong><small>在当前标签打开</small></header><div class="browser-collection-list">${(state.quickLinks||[]).map(link=>`<button type="button" class="browser-collection-item" data-browser-menu-action="quick" data-quick-id="${esc(link.id)}" data-instance-id="${esc(x?.id)}" ${x?.status!=='running'?'disabled':''}>${icon('star')}<span><b>${esc(link.name)}</b><small>${esc(link.url)}</small></span>${icon('arrow')}</button>`).join('')||'<p class="actions-note">还没有收藏网站</p>'}</div><button type="button" class="browser-collection-footer" data-browser-menu-action="manage-quick">${icon('settings')}管理收藏网站</button></div>`;}
function closeBrowserMenu(){if(!browserMenu)return;browserMenu=null;browserMenuKey='';document.querySelectorAll('[data-browser-menu]').forEach(b=>b.setAttribute('aria-expanded','false'));if(window.facet?.onOverlay)window.facet.request('overlay-hide').catch(()=>{});else{document.getElementById('browserCollectionMenu')?.close();layout();}}
async function openBrowserMenu(kind){closeExtensionMenu();closePrivacySitesMenu();closeBrowserMenu();browserMenu=kind;await syncBrowserMenu(false);}
async function syncBrowserMenu(update=true){if(!browserMenu)return;const button=$(`[data-browser-menu="${browserMenu}"]`);if(!button||modal||browserMenu==='favorites'&&view!=='browser'){closeBrowserMenu();return;}button.setAttribute('aria-expanded','true');const r=button.getBoundingClientRect(),html=browserMenuHTML(browserMenu),attrs=extensionMenuAttrs(),key=JSON.stringify([html,attrs,r.right,r.bottom]);if(update&&key===browserMenuKey)return;browserMenuKey=key;
 if(window.facet?.onOverlay){try{await request('overlay-show',{html,attrs,anchor:{right:r.right,bottom:r.bottom},width:320,label:browserMenu==='instances'?'实例切换':'收藏网站',update});}catch(e){closeBrowserMenu();toast(e.message);}return;}
 let d=$('#browserCollectionMenu');if(!d){d=document.createElement('dialog');d.id='browserCollectionMenu';d.className='ext-menu';d.setAttribute('data-browser-overlay','');document.body.append(d);}d.innerHTML=html;d.style.width='320px';d.style.left=Math.max(8,Math.min(r.right-320,innerWidth-328))+'px';d.style.top=(r.bottom+6)+'px';if(!d.open)d.show();layout();
}
async function browserMenuAction(data){closeBrowserMenu();try{if(data.browserMenuAction==='instance'){if(state.instances.some(x=>x.id===data.instanceId))await route('browser',data.instanceId);}else if(data.browserMenuAction==='manage-instances')await route('overview');else if(data.browserMenuAction==='manage-quick')await openQuickLinksManager();else if(data.browserMenuAction==='quick'&&data.instanceId===activeId){const id=activeId;quickNavigating.add(id);try{await request('quick-link-open',{id,linkId:data.quickId});}finally{quickNavigating.delete(id);render();}}}catch(e){toast(e.message);}}
async function browserTabAction(action,tabId){const x=current();if(browserTabBusy||x?.status!=='running')return;browserTabBusy=true;try{const res=await request(action,{id:x.id,...(tabId?{tabId}:{}),...(action==='tab-new'?{focusAddress:true}:{})});state=await request('snapshot');render(true);if(action==='tab-new'||res?.lastTabReplaced){const field=$('#addressField');field?.focus();field?.select();}}catch(e){toast(e.message);}finally{browserTabBusy=false;}}
window.facet?.onOverlay?.(e=>{if(e?.type==='closed'&&browserMenu){browserMenu=null;browserMenuKey='';browserMenuClosedAt=Date.now();document.querySelectorAll('[data-browser-menu]').forEach(b=>b.setAttribute('aria-expanded','false'));}if(e?.type==='action'&&e.data?.browserMenuAction)void browserMenuAction(e.data);});
window.facet?.onFocusAddress?.(async({id}={})=>{if(state.instances.some(x=>x.id===id)){if(view!=='browser'||activeId!==id)await route('browser',id);await uiFocusAddress();}});
window.facet?.onNewInstance?.(()=>{if(!uiBlocked())openModal('new');});
document.addEventListener('click',e=>{const b=e.target.closest('button');if(!b||b.disabled)return;if(b.hasAttribute('data-browser-menu')){if(browserMenu)closeBrowserMenu();else if(Date.now()-browserMenuClosedAt>250)void openBrowserMenu(b.dataset.browserMenu);}else if(b.dataset.browserMenuAction)void browserMenuAction(b.dataset);else if(b.hasAttribute('data-browser-new'))void browserTabAction('tab-new');else if(b.dataset.browserTab)void browserTabAction('tab-activate',b.dataset.browserTab);else if(b.dataset.browserClose)void browserTabAction('tab-close',b.dataset.browserClose);});
document.addEventListener('mousedown',e=>{if(browserMenu&&!e.target.closest('[data-browser-menu],#browserCollectionMenu'))closeBrowserMenu();},true);
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&browserMenu){e.preventDefault();closeBrowserMenu();}},true);
document.addEventListener('wheel',e=>{const tabs=e.target.closest?.('.browser-tabs');if(!tabs||e.ctrlKey||tabs.scrollWidth<=tabs.clientWidth)return;if(Math.abs(e.deltaY)>Math.abs(e.deltaX)){tabs.scrollLeft+=e.deltaY;e.preventDefault();}},{passive:false});
window.addEventListener('resize',()=>void syncBrowserMenu());
