'use strict';
// 代理管理 → 获取免费节点。任务在主进程运行，进度随状态快照下发；关闭对话框不会停止任务。
let freeNodesWatched = null;

function freeNodesButtonLabel() {
  const job = state.freeNodes;
  return job?.running ? `正在获取免费节点 ${job.usable} / ${job.target}…` : '获取免费节点';
}
function freeNodesSummary(job) {
  const result = job.result || {}, count = result.imported || 0;
  const skipped = job.filtered ? `（另有 ${job.filtered} 个可用但不符合筛选：${freeNodesFilteredDetail(job)}）` : '';
  if (result.error) return (count ? `已导入 ${count} 个免费节点；任务提前结束：${result.error}` : result.error) + skipped;
  if (result.cancelled) return (count ? `已停止，已导入验证通过的 ${count} 个免费节点` : '已停止，没有导入节点') + skipped;
  if (count) return `完成：验证了 ${job.checked} 个候选，导入 ${count} 个节点到“免费节点”` + skipped;
  if (job.filtered) return `验证了 ${job.checked} 个候选，${job.filtered} 个可用但都不符合筛选（${freeNodesFilteredDetail(job)}），没有导入。可以放宽筛选条件，或调大“最多验证的候选数”`;
  return `验证了 ${job.checked} 个候选，没有找到可用节点。免费节点存活率低，可以稍后再试，或调大“最多验证的候选数”`;
}
function freeNodesFilteredDetail(job) {
  const by = job.filteredBy || {};
  return [['region', '地区'], ['latency', '延迟'], ['purity', '纯净度']].filter(([key]) => by[key]).map(([key, label]) => `${label} ${by[key]}`).join('、');
}
// Country codes from what the user typed: codes (US) or Chinese names (美国、日本、香港), split by commas or spaces.
let freeNodesRegionNames = null, freeNodesRegionLabels = null;
const FREE_NODES_COMMON_REGIONS = ['US', 'JP', 'HK', 'TW', 'SG', 'KR', 'GB', 'DE', 'FR', 'NL', 'CA', 'RU'];
function freeNodesRegionTable() {
  if (!freeNodesRegionNames) {
    freeNodesRegionNames = new Map();
    freeNodesRegionLabels = new Map();
    try {
      const names = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      for (const a of letters) for (const b of letters) {
        const code = a + b;
        // Exit lookups report current ISO codes (GB, RU, DE, VN); aliases and retired codes must not claim their names.
        if (['UK', 'SU', 'DD', 'VD', 'YD', 'YU', 'CS', 'ZR', 'TP', 'BU', 'FX', 'NT', 'AN', 'DY', 'HV', 'RH', 'EU', 'EZ', 'UN', 'QO', 'XA', 'XB'].includes(code)) continue;
        const name = names.of(code);
        if (name && name !== code) {
          if (!freeNodesRegionNames.has(name)) freeNodesRegionNames.set(name, code);
          const short = name.replace(/^中国/, '').replace(/特别行政区$/, '').replace(/[（(].*[)）]$/, '');
          if (short && !freeNodesRegionNames.has(short)) freeNodesRegionNames.set(short, code);
          freeNodesRegionLabels.set(code, short || name);
        }
      }
    } catch {}
    for (const [name, code] of [['阿联酋', 'AE'], ['沙特', 'SA'], ['南韩', 'KR'], ['英格兰', 'GB']]) if (!freeNodesRegionNames.has(name)) freeNodesRegionNames.set(name, code);
  }
  return freeNodesRegionNames;
}
function freeNodesRegionLabel(code) {
  freeNodesRegionTable();
  return freeNodesRegionLabels.get(code) || code;
}
// "日本 JP" entries for the add box's suggestion list, common regions first, then by code.
function freeNodesRegionOptions() {
  freeNodesRegionTable();
  const rest = [...freeNodesRegionLabels.keys()].filter(code => !FREE_NODES_COMMON_REGIONS.includes(code)).sort();
  return [...FREE_NODES_COMMON_REGIONS, ...rest].map(code => `${freeNodesRegionLabel(code)} ${code}`);
}
function freeNodesCountries(text) {
  const table = freeNodesRegionTable();
  const codes = [], unknown = [];
  for (const part of String(text || '').split(/[\s,，、;；]+/).map(item => item.trim()).filter(Boolean)) {
    const code = /^[A-Za-z]{2}$/.test(part) ? part.toUpperCase() : table.get(part);
    if (code) { if (!codes.includes(code)) codes.push(code); } else unknown.push(part);
  }
  return { codes, unknown };
}
function freeNodesStatus(job) {
  const detail = '第 ' + job.round + ' 轮 · 初测通过 ' + job.firstPassed + (job.mode === 'fast' ? '' : ' · 复测通过 ' + job.stable + '/' + job.retested);
  if (!job.running) return freeNodesSummary(job) + ' · ' + detail + (job.scoreSaveFailed ? ' · 来源评分未保存' : '');
  if (job.cancelling) return `正在停止… 已找到 ${job.usable} 个`;
  if (job.stage === 'fetch') return `第 ${job.round} 轮 · 正在下载公开列表 ${job.sources.filter(source => source.state !== 'loading').length} / ${job.sources.length}…`;
  if (job.stage === 'save') return `正在保存 ${job.usable} 个节点…`;
  return `${detail} · 已验证 ${job.checked} 个候选 · 已找到 ${job.usable} / ${job.target} 个（公开代理 ${job.plain} · 加密节点 ${job.encrypted}）${job.filtered ? ` · 不符合筛选 ${job.filtered} 个` : ''}`;
}
function freeNodesProgress(job) {
  if (!job.running) return 1;
  if (job.stage === 'fetch') return job.sources.length ? 0.1 * job.sources.filter(source => source.state !== 'loading').length / job.sources.length : 0;
  if (job.stage === 'save') return 1;
  return 0.1 + 0.9 * Math.min(1, Math.max(job.target ? job.usable / job.target : 0, job.limit ? job.checked / job.limit : 0));
}
function freeNodesRegionsHTML(entry, locked) {
  const off = locked ? ' disabled' : '';
  const picked = entry.countries.length
    ? entry.countries.map(code => `<button type="button" class="node-chip active" data-free-region="remove" data-code="${esc(code)}" title="去掉 ${esc(freeNodesRegionLabel(code))}"${off}>${esc(freeNodesRegionLabel(code))}<small>${esc(code)}</small><span aria-hidden="true">×</span></button>`).join('')
      + (entry.countries.length > 1 ? `<button type="button" class="free-region-clear" data-free-region="clear"${off}>清空</button>` : '')
    : '<span class="free-region-empty">不限，所有地区都要</span>';
  const quick = FREE_NODES_COMMON_REGIONS.map(code => {
    const on = entry.countries.includes(code);
    return `<button type="button" class="node-chip ${on ? 'active' : ''}" data-free-region="toggle" data-code="${code}" aria-pressed="${on}"${off}>${esc(freeNodesRegionLabel(code))}</button>`;
  }).join('');
  return { picked, quick };
}
function paintFreeNodesRegions(locked) {
  const entry = modal?.freeNodes, pickedBox = $('#freeNodesRegionPicked'), quickBox = $('#freeNodesRegionQuick');
  if (!entry || !pickedBox) return;
  const { picked, quick } = freeNodesRegionsHTML(entry, locked);
  const key = picked + quick;
  if (key === entry.regionsHTML) return;
  entry.regionsHTML = key;
  pickedBox.innerHTML = picked;
  quickBox.innerHTML = quick;
}
// Adds whatever is in the add box. Returns false, and keeps the unknown words in the box, when some are not regions.
function addFreeNodesRegions() {
  const entry = modal?.freeNodes, input = $('#freeNodesCountries'), error = $('#freeNodesError');
  if (!entry || !input) return true;
  const { codes, unknown } = freeNodesCountries(input.value);
  for (const code of codes) if (!entry.countries.includes(code)) entry.countries.push(code);
  input.value = unknown.join(' ');
  if (unknown.length) {
    error.textContent = `认不出这些地区：${unknown.join('、')}。请从下拉里选，或写两位代码（如 US、JP）、中文名（如 美国、日本）`;
    error.hidden = false;
  } else if (codes.length) error.hidden = true;
  paintFreeNodes();
  return !unknown.length;
}
// Folded explanation, the same control the node table uses.
function freeNodesHelp(label, text) {
  return `<details class="inline-help"><summary>${icon('info')}<span>${esc(label)}</span></summary><p>${esc(text)}</p></details>`;
}
function openFreeNodes() {
  openModal('library-confirm');
  const job = state.freeNodes, kinds = job?.kinds || ['plain', 'encrypted'], filter = job?.filter || {};
  modal.freeNodes = { starting: false, sources: '', countries: [...(filter.countries || [])], regionsHTML: '' };
  $('#modal').classList.add('proxy-entry-modal', 'free-nodes-modal');
  $('#modal').innerHTML = `<div class="modal-head"><div><h2 id="modalTitle">获取免费节点</h2><div class="actions-note">从公开列表找能用的节点，验证通过后导入“免费节点”源。${freeNodesHelp('怎么验证的', '按近七天表现分轮下载，边下载边通过 Mihomo 验证 HTTPS 出口。均衡和稳定模式每隔两秒重新连接，须全部成功，延迟按最慢一次计算。通过的节点会顺带查一次出口地区、时区和纯净度，查不到不影响导入。')}</div></div><button class="icon-btn" data-action="modal-close" aria-label="关闭">×</button></div>
  <div class="guide free-nodes-risk">免费节点来源不明，别用来登录重要账号。${freeNodesHelp('风险说明', '免费节点由身份不明的第三方运营，存活时间短，速度和稳定性没有保证。公开 HTTP / SOCKS5 代理不加密，对方能看到并改动未加密的流量。请不要用免费节点登录重要账号。')}</div>
  <form id="freeNodesForm"><div class="free-nodes-layout">
  <section class="free-nodes-col" aria-label="获取设置"><span class="entry-label">节点类型</span><div class="free-nodes-kinds"><label><input type="checkbox" id="freeNodesPlain" ${kinds.includes('plain') ? 'checked' : ''}> 公开 HTTP / SOCKS5 代理</label><label><input type="checkbox" id="freeNodesEncrypted" ${kinds.includes('encrypted') ? 'checked' : ''}> 加密协议节点（SS、VMess、VLESS、Trojan 等）</label></div>
  <div class="proxy-field-grid"><label class="field"><span>要找到的节点数（1–500）</span><input id="freeNodesTarget" inputmode="numeric" maxlength="3" autocomplete="off" value="${esc(job?.target || 30)}"></label><label class="field"><span>最多验证的候选数（1–2000）</span><input id="freeNodesLimit" inputmode="numeric" maxlength="4" autocomplete="off" value="${esc(job?.limit || 400)}"></label></div>
  <label class="field"><span>验证模式</span><select id="freeNodesMode"><option value="fast" ${job?.mode === 'fast' ? 'selected' : ''}>极速 · 1 次</option><option value="balanced" ${!job?.mode || job.mode === 'balanced' ? 'selected' : ''}>均衡 · 2 次</option><option value="stable" ${job?.mode === 'stable' ? 'selected' : ''}>稳定 · 3 次</option></select></label>
  <label class="free-nodes-replace"><input type="checkbox" id="freeNodesReplace" ${job?.replace ? 'checked' : ''}> 找到新节点后清空原有免费节点（默认保留原有的，只追加）</label></section>
  <section class="free-nodes-col" aria-label="筛选"><div class="free-nodes-filter-head"><span class="entry-label">筛选</span><span class="free-nodes-hint">只导入符合条件的节点，不填就不限</span>${freeNodesHelp('判断依据', '纯净度同时问 IPPure 和 ip-api.com，优先用 IPPure 的结论。ip-api.com 只看是不是机房或代理，不给系数，也不判断原生，所以设了系数上限或只要原生时，只有 IPPure 回答过的节点能通过；只要住宅时两家的判断都算。两家都没查到的节点会被跳过。条件越严，需要验证的候选越多，建议同时调大“最多验证的候选数”。')}</div>
  <div class="free-region" role="group" aria-labelledby="freeNodesRegionTitle"><span class="free-region-title" id="freeNodesRegionTitle">出口地区（可多选）</span>
  <div class="free-region-picked" id="freeNodesRegionPicked" aria-live="polite"></div>
  <div class="node-chip-row" id="freeNodesRegionQuick" aria-label="常用地区"></div>
  <div class="free-region-add"><label class="field"><input id="freeNodesCountries" list="freeNodesRegionList" maxlength="80" autocomplete="off" placeholder="添加其他地区：搜索或输入，如 德国、DE、马来西亚" aria-label="添加其他地区"></label><datalist id="freeNodesRegionList">${freeNodesRegionOptions().map(option => `<option value="${esc(option)}"></option>`).join('')}</datalist><button class="btn" type="button" data-free-region="add">添加</button></div></div>
  <div class="proxy-field-grid"><label class="field"><span>最大延迟（毫秒，1–8000）</span><input id="freeNodesLatency" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="不限" value="${esc(filter.maxLatencyMs ?? '')}"></label><label class="field"><span>纯净度分数上限（0–100，越低越干净）</span><input id="freeNodesScore" inputmode="numeric" maxlength="3" autocomplete="off" placeholder="不限" value="${esc(filter.maxScore ?? '')}"></label></div>
  <div class="free-nodes-kinds free-nodes-inline"><label><input type="checkbox" id="freeNodesResidential" ${filter.residential ? 'checked' : ''}> 只要住宅 IP</label><label><input type="checkbox" id="freeNodesNative" ${filter.native ? 'checked' : ''}> 只要原生 IP（不要广播 IP）</label></div></section>
  </div>
  <div id="freeNodesProgress" class="free-nodes-progress" hidden><p id="freeNodesStatus" role="status"></p><progress class="update-progress" id="freeNodesBar" max="1" value="0" aria-label="获取免费节点进度"></progress><ul id="freeNodesSources" class="free-nodes-sources" aria-label="公开列表"></ul></div>
  <p id="freeNodesError" class="error" role="alert" hidden></p>
  <div class="modal-actions"><button class="btn subtle" type="button" data-action="modal-close">关闭</button><button class="btn" type="button" data-free-nodes="view" hidden>查看节点</button><button class="btn danger" type="button" data-free-nodes="stop" hidden>停止</button><button class="btn primary" type="submit" data-free-nodes="start">开始获取</button></div></form>`;
  $('#freeNodesForm').addEventListener('submit', event => { event.preventDefault(); startFreeNodes(); });
  const regionInput = $('#freeNodesCountries');
  // Enter adds the typed region instead of starting the task.
  regionInput.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); addFreeNodesRegions(); } });
  // Picking a suggestion adds it right away.
  regionInput.addEventListener('input', () => { if (freeNodesRegionOptions().includes(regionInput.value.trim())) addFreeNodesRegions(); });
  paintFreeNodes();
}
function paintFreeNodes() {
  const entry = modal?.freeNodes;
  if (!entry || !$('#freeNodesForm')) return;
  const job = state.freeNodes, running = !!job?.running, locked = running || entry.starting;
  for (const id of ['freeNodesPlain', 'freeNodesEncrypted', 'freeNodesTarget', 'freeNodesLimit', 'freeNodesMode', 'freeNodesReplace', 'freeNodesCountries', 'freeNodesLatency', 'freeNodesScore', 'freeNodesResidential', 'freeNodesNative']) $('#' + id).disabled = locked;
  $('[data-free-region="add"]').disabled = locked;
  paintFreeNodesRegions(locked);
  const start = $('[data-free-nodes="start"]'), stop = $('[data-free-nodes="stop"]'), view = $('[data-free-nodes="view"]');
  start.hidden = running; start.disabled = entry.starting; start.textContent = job ? '再获取一批' : '开始获取';
  stop.hidden = !running; stop.disabled = !!job?.cancelling; stop.textContent = job?.cancelling ? '正在停止…' : '停止';
  view.hidden = running || !job?.result?.sourceId;
  $('#freeNodesProgress').hidden = !job;
  if (!job) return;
  const status = $('#freeNodesStatus');
  status.textContent = freeNodesStatus(job);
  status.classList.toggle('error', !running && !!job.result?.error && !job.result.imported);
  $('#freeNodesBar').value = freeNodesProgress(job);
  const labels = { loading: '下载中', failed: '下载失败', cancelled: '已停止' };
  const sources = job.sources.map(source => `<li class="${esc(source.state)}"><b>${esc(source.name)}</b><span>${source.state === 'ok' ? source.candidates + ' 个候选' : labels[source.state] || ''}</span></li>`).join('');
  if (sources !== entry.sources) { entry.sources = sources; $('#freeNodesSources').innerHTML = sources; }
}
async function startFreeNodes() {
  const entry = modal?.freeNodes;
  if (!entry || entry.starting || state.freeNodes?.running) return;
  const error = $('#freeNodesError');
  error.hidden = true;
  const kinds = [['plain', 'freeNodesPlain'], ['encrypted', 'freeNodesEncrypted']].filter(([, id]) => $('#' + id).checked).map(([kind]) => kind);
  const target = Number($('#freeNodesTarget').value.trim()), limit = Number($('#freeNodesLimit').value.trim());
  // Text still in the add box counts as picked.
  if ($('#freeNodesCountries').value.trim() && !addFreeNodesRegions()) return;
  const latencyText = $('#freeNodesLatency').value.trim(), scoreText = $('#freeNodesScore').value.trim();
  const latency = latencyText ? Number(latencyText) : null, score = scoreText ? Number(scoreText) : null;
  const problem = !kinds.length ? '请至少选择一种节点类型'
    : !Number.isInteger(target) || target < 1 || target > 500 ? '要找到的节点数须为 1–500 的整数'
    : !Number.isInteger(limit) || limit < 1 || limit > 2000 ? '最多验证的候选数须为 1–2000 的整数'
    : limit < target ? '最多验证的候选数不能小于要找到的节点数'
    : latency !== null && (!Number.isInteger(latency) || latency < 1 || latency > 8000) ? '最大延迟须为 1–8000 的整数（毫秒）'
    : score !== null && (!Number.isInteger(score) || score < 0 || score > 100) ? '纯净度分数上限须为 0–100 的整数' : '';
  const filter = { countries: [...entry.countries], maxLatencyMs: latency, maxScore: score, residential: $('#freeNodesResidential').checked, native: $('#freeNodesNative').checked };
  if (problem) { error.textContent = problem; error.hidden = false; return; }
  entry.starting = true;
  paintFreeNodes();
  try {
    await request('library-free-start', { kinds, target, limit, mode: $('#freeNodesMode').value, replace: $('#freeNodesReplace').checked, filter });
    state = await request('snapshot');
    if (state.freeNodes?.running) freeNodesWatched = state.freeNodes.id;
  } catch (failure) {
    if (modal?.freeNodes === entry) { error.textContent = failure.message; error.hidden = false; }
  } finally {
    entry.starting = false;
    if (modal?.freeNodes === entry) paintFreeNodes();
    paintFreeNodesButton();
  }
}
function paintFreeNodesButton() {
  const label = freeNodesButtonLabel();
  document.querySelectorAll('[data-free-nodes-label]').forEach(element => { if (element.textContent !== label) element.textContent = label; });
}
document.addEventListener('click', event => {
  const button = event.target.closest('[data-free-region]'), entry = modal?.freeNodes;
  if (!button || button.disabled || !entry) return;
  const action = button.dataset.freeRegion, code = button.dataset.code;
  if (action === 'add') addFreeNodesRegions();
  else if (action === 'clear') entry.countries = [];
  else if (action === 'remove') entry.countries = entry.countries.filter(item => item !== code);
  else if (action === 'toggle') entry.countries = entry.countries.includes(code) ? entry.countries.filter(item => item !== code) : [...entry.countries, code];
  paintFreeNodes();
  if (action === 'add' || action === 'remove' || action === 'clear') $('#freeNodesCountries')?.focus();
});
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-free-nodes]');
  if (!button || button.disabled || !modal?.freeNodes) return;
  const action = button.dataset.freeNodes;
  if (action === 'stop') {
    button.disabled = true;
    try { await request('library-free-cancel'); }
    catch (failure) { toast(failure.message); }
    return;
  }
  if (action === 'view') {
    const id = state.freeNodes?.result?.sourceId;
    if (id && state.library?.some(source => source.id === id)) { librarySource = id; librarySearch = ''; libraryRegion = ''; libraryProtocol = ''; libraryPageIndex = 0; librarySelected.clear(); }
    closeModal(true);
    render(true);
  }
});
bridge?.onState(next => {
  const job = next.freeNodes;
  if (job?.running) freeNodesWatched = job.id;
  else if (job && freeNodesWatched === job.id) {
    freeNodesWatched = null;
    // With the dialog open the result is already on screen.
    if (!modal?.freeNodes) toast(freeNodesSummary(job));
  }
  paintFreeNodes();
  paintFreeNodesButton();
},['freeNodes']);
