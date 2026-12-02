'use strict';
// 应用设置里的「手机访问」卡片：开关、给手机的地址和二维码、更换密钥。
// 地址由主进程给出（state.lan.addresses），这里只负责显示；有多个网卡时由用户选手机连得上的那个。
let lanAccessChoice='',lanAccessShown='';
// 卡片上会随状态变的内容；它变了才重画卡片，免得打断正在操作的下拉框。
function lanAccessSignature(){const l=state.lan||{};return JSON.stringify([!!l.enabled,!!l.running,l.error||'',(l.addresses||[]).map(row=>row.url)]);}
function lanAccessStatusText(l){return l.running?(l.viewers?`已开启 · ${l.viewers} 部手机在线`:'已开启'):'已关闭';}
function lanAccessCardHTML(){
 const l=state.lan||{enabled:false,running:false,port:null,error:'',viewers:0,addresses:[]};lanAccessShown=lanAccessSignature();
 const rows=l.addresses||[],chosen=rows.find(row=>row.address===lanAccessChoice)||rows[0];
 const status=lanAccessStatusText(l);
 const picker=rows.length>1?`<label class="field"><span>电脑的地址（选手机所在的那个网络）</span><select id="lanAccessAddress">${rows.map(row=>`<option value="${esc(row.address)}" ${row===chosen?'selected':''}>${esc(row.address)} · ${esc(row.name)}${row.virtual?'（虚拟网卡，手机一般连不上）':''}</option>`).join('')}</select></label>`:'';
 const entry=l.running&&chosen?`<div class="lan-access-entry"><div class="lan-access-qr">${qrSVG(chosen.url,{title:'手机访问地址的二维码'})}</div><div class="lan-access-text"><b>用手机扫这个二维码，或在手机浏览器里打开：</b><code id="lanAccessUrl">${esc(chosen.url)}</code>${picker}<div class="row"><button class="btn soft" type="button" id="lanAccessCopy">复制地址</button><button class="btn subtle" type="button" id="lanAccessRekey" title="换一把新密钥：已连接的手机会断开，旧地址失效">更换密钥</button></div><span>手机要和电脑连在同一个 Wi-Fi 或局域网。第一次打开时 Windows 防火墙可能询问是否允许千面联网，请点「允许」；手机打不开这个地址时，多半是被防火墙拦住了。</span></div></div>`:'';
 const missing=l.running&&!rows.length?'<p class="actions-note">没有找到局域网地址。请先让电脑连上 Wi-Fi 或有线网络。</p>':'';
 return `<section class="settings-card full" id="lanAccessCard"><h3>${icon('monitor')}手机访问 <span class="tag">实验</span></h3><div class="inner"><div class="control-api-row"><label class="switch-row"><input id="lanAccessEnabled" class="switch" type="checkbox" role="switch" ${l.enabled?'checked':''}><b>允许同一局域网里的手机使用实例</b></label><span class="status ${l.running?'running':'stopped'}"><i class="dot ${l.running?'running':'stopped'}"></i><span id="lanAccessStatus">${status}</span></span></div><p class="actions-note">打开后，手机用浏览器打开下面的地址，就能看到正在运行的实例：实时看画面、听声音，也能在画面上点按、滑动、打字来操作。网页走的仍是电脑上这个实例的节点，手机不用开 VPN。地址里带着访问密钥：拿到地址的人能进到登录着账号的实例里，所以不要把地址发给别人，也不要在不信任的网络（宿舍、公司、公共 Wi-Fi）上打开这个开关。</p>${entry}${missing}<p id="lanAccessMessage" class="actions-note" role="status">${esc(l.error||'')}</p></div></section>`;
}
function lanAccessMount(){
 const card=$('#lanAccessCard');if(!card)return;
 const message=text=>{const el=$('#lanAccessMessage');if(el)el.textContent=text;};
 const save=async payload=>{state.lan=await request('lan-save',payload);lanAccessRedraw();};
 const toggle=$('#lanAccessEnabled');toggle?.addEventListener('change',async()=>{
  toggle.disabled=true;
  try{await save({enabled:toggle.checked});}
  catch(error){toggle.checked=!toggle.checked;toggle.disabled=false;message(error.message);}
 });
 $('#lanAccessAddress')?.addEventListener('change',event=>{lanAccessChoice=event.target.value;lanAccessRedraw();});
 $('#lanAccessRekey')?.addEventListener('click',async()=>{try{await save({regenerateKey:true});message('已更换密钥。已连接的手机已断开，请重新扫码。');}catch(error){message(error.message);}});
 $('#lanAccessCopy')?.addEventListener('click',async()=>{try{await request('lan-copy',{text:$('#lanAccessUrl').textContent});message('地址已复制');}catch{message('复制失败，请检查系统剪贴板权限');}});
}
function lanAccessRedraw(){const card=$('#lanAccessCard');if(!card)return;card.outerHTML=lanAccessCardHTML();lanAccessMount();}
// 状态推送时调用（设置页开着的时候）：在线手机数直接改字；开关、地址、错误变了才重画这一张卡片。
function lanAccessRefresh(){
 if(!$('#lanAccessCard'))return;
 if(lanAccessSignature()!==lanAccessShown){lanAccessRedraw();return;}
 const el=$('#lanAccessStatus'),text=lanAccessStatusText(state.lan||{});if(el&&el.textContent!==text)el.textContent=text;
}
