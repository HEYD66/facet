'use strict';
const STORAGE_KEY = 'facetUserScripts';
const $ = (id) => document.getElementById(id);

const TEMPLATE = `// ==UserScript==
// @name         新用户脚本
// @version      1.0.0
// @description  示例脚本
// @match        https://*/*
// @run-at       document-idle
// ==/UserScript==

console.log('[千面用户脚本] 已运行:', location.href);
`;

let scripts = [];
let activeId = null;

function setStatus(text, err = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', err);
}

function uid() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function renderList() {
  const host = $('scriptList');
  host.replaceChildren();
  if (!scripts.length) {
    host.innerHTML = '<div class="pop-empty">暂无脚本，点上方「新建脚本」或「导入 .user.js」。</div>';
    return;
  }
  for (const s of scripts) {
    const meta = window.FacetUserScriptMeta.parseHeader(s.code);
    const row = document.createElement('div');
    row.className = 'script-row' + (s.id === activeId ? ' active' : '');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = s.enabled !== false;
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', async () => {
      s.enabled = cb.checked;
      if (s.id === activeId) $('enabledToggle').checked = s.enabled;
      await persistAndSync();
    });
    const text = document.createElement('div');
    text.className = 'script-row-text';
    text.innerHTML = '<div class="script-row-name"></div><div class="script-row-sub"></div>';
    text.querySelector('.script-row-name').textContent = meta.name;
    text.querySelector('.script-row-sub').textContent = `v${meta.version} · ${meta.matches.join(', ')}`;
    row.append(cb, text);
    row.addEventListener('click', () => selectScript(s.id));
    host.append(row);
  }
}

function selectScript(id) {
  activeId = id;
  const s = scripts.find((x) => x.id === id) || null;
  if (!s) {
    $('editorTitle').textContent = '请选择或新建脚本';
    $('code').value = '';
    $('code').disabled = true;
    $('enabledToggle').disabled = true;
    $('saveBtn').disabled = true;
    $('deleteBtn').disabled = true;
  } else {
    const meta = window.FacetUserScriptMeta.parseHeader(s.code);
    $('editorTitle').textContent = meta.name;
    $('code').value = s.code;
    $('code').disabled = false;
    $('enabledToggle').disabled = false;
    $('enabledToggle').checked = s.enabled !== false;
    $('saveBtn').disabled = false;
    $('deleteBtn').disabled = false;
  }
  renderList();
}

async function persistAndSync() {
  await chrome.storage.local.set({ [STORAGE_KEY]: scripts });
  const res = await chrome.runtime.sendMessage({ action: 'sync' }).catch((e) => ({ ok: false, error: e.message }));
  if (!res?.ok) {
    setStatus('同步到内核失败：' + (res?.error || '未知错误'), true);
    return false;
  }
  setStatus(`已保存并同步（共 ${res.count} 个启用脚本）`);
  return true;
}

$('newBtn').addEventListener('click', () => {
  const item = { id: uid(), enabled: true, code: TEMPLATE };
  scripts.unshift(item);
  selectScript(item.id);
  setStatus('已创建草稿，请编辑后点「保存并生效」');
});

$('importBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const code = await file.text();
  const item = { id: uid(), enabled: true, code };
  scripts.unshift(item);
  selectScript(item.id);
  await persistAndSync();
});

$('saveBtn').addEventListener('click', async () => {
  const s = scripts.find((x) => x.id === activeId);
  if (!s) return;
  s.code = $('code').value;
  s.enabled = $('enabledToggle').checked;
  selectScript(s.id);
  await persistAndSync();
});

$('deleteBtn').addEventListener('click', async () => {
  if (!activeId) return;
  scripts = scripts.filter((x) => x.id !== activeId);
  selectScript(scripts[0]?.id || null);
  await persistAndSync();
});

async function init() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  scripts = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
  selectScript(scripts[0]?.id || null);
}

init().catch((e) => setStatus(e.message || '初始化失败', true));
