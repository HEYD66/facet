'use strict';
// 解析标准油猴脚本元数据块（==UserScript==）并构造 chrome.userScripts 注册项。
(function (root) {
  function parseHeader(code) {
    const meta = {
      name: '未命名脚本',
      version: '1.0.0',
      description: '',
      matches: [],
      excludeMatches: [],
      includeGlobs: [],
      excludeGlobs: [],
      runAt: 'document_idle',
      world: 'MAIN',
      allFrames: true,
    };
    const block = /\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/i.exec(String(code || ''));
    if (!block) return meta;
    for (const line of block[1].split(/\r?\n/)) {
      const m = /^\s*\/\/\s*@([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = (m[2] || '').trim();
      if (key === 'name' && val) meta.name = val.slice(0, 120);
      else if (key === 'version' && val) meta.version = val.slice(0, 40);
      else if (key === 'description' && val) meta.description = val.slice(0, 300);
      else if (key === 'match' && val) meta.matches.push(val);
      else if (key === 'exclude-match' && val) meta.excludeMatches.push(val);
      else if (key === 'include' && val) meta.includeGlobs.push(val);
      else if (key === 'exclude' && val) meta.excludeGlobs.push(val);
      else if (key === 'noframes') meta.allFrames = false;
      else if (key === 'run-at') {
        if (val === 'document-start') meta.runAt = 'document_start';
        else if (val === 'document-end' || val === 'document-body') meta.runAt = 'document_end';
        else meta.runAt = 'document_idle';
      } else if (key === 'world') {
        if (val.toUpperCase() === 'USER_SCRIPT') meta.world = 'USER_SCRIPT';
        else if (val.toUpperCase() === 'MAIN') meta.world = 'MAIN';
      }
    }
    if (!meta.matches.length) {
      meta.matches = ['<all_urls>'];
    }
    return meta;
  }

  function wrapUserScript(script) {
    const meta = parseHeader(script.code);
    const keyPrefix = '__facet_gm_' + script.id + ':';
    const info = JSON.stringify({
      script: { name: meta.name, version: meta.version, description: meta.description },
      scriptHandler: '千面用户脚本',
      version: '1.0.0',
    });
    return `(function(){
const unsafeWindow = window;
const GM_info = ${info};
function GM_addStyle(css){
  const el = document.createElement('style');
  el.textContent = String(css || '');
  (document.head || document.documentElement).appendChild(el);
  return el;
}
function GM_getValue(k, def){
  try{ const v = localStorage.getItem(${JSON.stringify(keyPrefix)} + k); return v === null ? def : JSON.parse(v); }catch{ return def; }
}
function GM_setValue(k, v){
  try{ localStorage.setItem(${JSON.stringify(keyPrefix)} + k, JSON.stringify(v)); }catch{}
}
function GM_deleteValue(k){
  try{ localStorage.removeItem(${JSON.stringify(keyPrefix)} + k); }catch{}
}
const GM = { info: GM_info, addStyle: GM_addStyle, getValue: async (k, d) => GM_getValue(k, d), setValue: async (k, v) => GM_setValue(k, v), deleteValue: async (k) => GM_deleteValue(k) };
try {
${script.code}
} catch (err) {
  console.error('[千面用户脚本]', ${JSON.stringify(meta.name)}, err);
}
})();`;
  }

  function toRegistered(script) {
    const meta = parseHeader(script.code);
    const out = {
      id: 'us-' + script.id,
      matches: meta.matches,
      js: [{ code: wrapUserScript(script) }],
      runAt: meta.runAt,
      world: meta.world,
      allFrames: meta.allFrames,
    };
    if (meta.excludeMatches.length) out.excludeMatches = meta.excludeMatches;
    if (meta.includeGlobs.length) out.includeGlobs = meta.includeGlobs;
    if (meta.excludeGlobs.length) out.excludeGlobs = meta.excludeGlobs;
    return out;
  }

  root.FacetUserScriptMeta = { parseHeader, wrapUserScript, toRegistered };
})(typeof self !== 'undefined' ? self : window);
