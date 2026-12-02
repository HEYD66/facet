'use strict';
importScripts('metadata.js');

const STORAGE_KEY = 'facetUserScripts';

async function syncScripts() {
  if (!chrome.userScripts) return { ok: false, error: '当前内核未提供 chrome.userScripts 接口' };
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const list = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
  const enabled = list.filter((s) => s && s.enabled !== false && typeof s.code === 'string' && s.code.trim());
  await chrome.userScripts.unregister();
  if (enabled.length) {
    await chrome.userScripts.register(enabled.map((s) => self.FacetUserScriptMeta.toRegistered(s)));
  }
  return { ok: true, count: enabled.length };
}

chrome.runtime.onInstalled.addListener(() => {
  void syncScripts().catch(() => {});
});

chrome.runtime.onStartup?.addListener(() => {
  void syncScripts().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    void syncScripts().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.action === 'sync') {
    syncScripts()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
});
