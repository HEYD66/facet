'use strict';
const STORAGE_KEY = 'facetUserScripts';
const $ = (id) => document.getElementById(id);

function setStatus(text, err = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', err);
}

async function loadAndRender() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const list = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
  const host = $('list');
  host.replaceChildren();
  if (!list.length) {
    host.innerHTML = '<div class="pop-empty">还没有添加脚本。<br>点右上角「管理 / 新建」粘贴或导入 .user.js。</div>';
    setStatus('就绪 · 0 个脚本');
    return;
  }
  let activeCount = 0;
  for (const s of list) {
    const meta = window.FacetUserScriptMeta.parseHeader(s.code);
    if (s.enabled !== false) activeCount++;
    const row = document.createElement('div');
    row.className = 'pop-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = s.enabled !== false;
    cb.addEventListener('change', async () => {
      s.enabled = cb.checked;
      await chrome.storage.local.set({ [STORAGE_KEY]: list });
      const res = await chrome.runtime.sendMessage({ action: 'sync' }).catch((e) => ({ ok: false, error: e.message }));
      if (!res?.ok) setStatus(res?.error || '同步失败', true);
      else setStatus((s.enabled ? '已启用：' : '已停用：') + meta.name);
    });
    const info = document.createElement('div');
    info.className = 'pop-item-info';
    info.innerHTML = `<div class="pop-item-name"></div><div class="pop-item-meta"></div>`;
    info.querySelector('.pop-item-name').textContent = meta.name;
    info.querySelector('.pop-item-meta').textContent = `v${meta.version} · ${meta.runAt} · ${meta.matches.length} 条规则`;
    row.append(cb, info);
    host.append(row);
  }
  setStatus(`已启用 ${activeCount} / ${list.length} 个脚本（按当前实例隔离）`);
}

$('openManager').addEventListener('click', () => {
  const url = chrome.runtime.getURL('manager.html');
  if (typeof chrome.tabs?.create === 'function') {
    Promise.resolve(chrome.tabs.create({ url })).catch(() => { location.href = url; });
  } else {
    location.href = url;
  }
});

loadAndRender().catch((e) => setStatus(e.message || '读取失败', true));
