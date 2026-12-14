'use strict';
// 端到端真实 Electron 验证：内置扩展专区（facet-userscripts 油猴管理器 + linguist-compact 适配版翻译插件）。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'facet-builtin-ext-'));
app.setPath('userData', root);
const { Controller } = require('../src/main/controller.cjs');
const { installIPC } = require('../src/main/ipc.cjs');
const { listBuiltinExtensions, installBuiltinExtension } = require('../src/main/builtin-extensions.cjs');

let win, c, server;
const results = [];
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(fn, label, n = 200) {
  for (let i = 0; i < n; i++) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(50);
  }
  throw Error('Timeout ' + label);
}
const ok = (msg) => {
  results.push(msg);
  console.log('PASS ' + msg);
};
setTimeout(() => app.exit(2), 120000).unref();

app.whenReady().then(async () => {
  try {
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Test ${req.url}</title></head><body><p id="sample">Hello world from Facet builtin extension test.</p></body></html>`
      );
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;

    win = new BrowserWindow({
      width: 1200,
      height: 820,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../src/main/preload.cjs'),
        sandbox: true,
        contextIsolation: true,
      },
    });
    c = new Controller(win, root, path.join(root, 'unused'));
    installIPC(win, c);

    // 1. Builtin catalog lists both extensions
    const builtins = listBuiltinExtensions(c.extensions.catalog);
    assert.equal(builtins.length, 2);
    assert.ok(builtins.some((x) => x.id === 'facet-userscripts' && !x.installed));
    assert.ok(builtins.some((x) => x.id === 'linguist-compact' && !x.installed));
    ok('Builtin catalog lists both facet-userscripts and linguist-compact');

    // 2. Install both via installBuiltinExtension
    const usRes = await installBuiltinExtension(c, 'facet-userscripts');
    const trRes = await installBuiltinExtension(c, 'linguist-compact');
    assert.equal(usRes.installed, true);
    assert.equal(trRes.installed, true);
    const afterInstall = listBuiltinExtensions(c.extensions.catalog);
    assert.ok(afterInstall.every((x) => x.installed && !x.needsRepair));
    ok('One-click install installs both builtin extensions cleanly');

    // 3. Enable both on instance A and start
    const a = c.store.list()[0];
    c.store.update(a.id, { name: '内置扩展验证', url: base + '/page1' });
    c.extensions.catalog.setEnabled(a.id, usRes.id, true);
    c.extensions.catalog.setEnabled(a.id, trRes.id, true);
    await c.start(a.id);
    const r = c.runtimes.get(a.id);
    await wait(() => !r.view.webContents.isLoading() && r.view.webContents.getURL().startsWith(base), 'page1 loaded');

    // 4. Test facet-userscripts manager UI + real script injection + GM_addStyle
    const usLoaded = r.loadedExtensions.get(usRes.id);
    assert.ok(usLoaded?.id, 'facet-userscripts loaded');
    const original = r.activeTabId, originalPage = r.view.webContents;
    const anchor = { right: 980, bottom: 88 };
    const openManager = async () => {
      await c.extensions.open(a.id, usRes.id, 'popup', { anchor });
      const panel = c.extensions.anchoredPopup.win;
      await panel.webContents.executeJavaScript('setTimeout(()=>document.getElementById("openManager").click(),0);true');
      await wait(() => [...r.extensionHost.compat.tabs.rows.values()].some(row => row.wc.getURL().endsWith('/manager.html')), 'manager opened');
      assert.equal(r.extensionHost.compat.tabs.groups.size, 0, 'no separate extension browser window');
      await wait(() => r.view.webContents.getURL().endsWith('/manager.html') && panel.isDestroyed(), 'manager selected and popup dismissed');
      assert.equal(r.tabs.size, 2);
      assert.equal(r.extensionWindows.size, 0);
    };
    await openManager();
    const mgr = r.view, managerId = r.activeTabId;
    await wait(() => mgr.webContents.executeJavaScript('!!document.getElementById("newBtn")'), 'manager ready');
    await mgr.webContents.executeJavaScript('document.getElementById("newBtn").click(); document.getElementById("code").value = "// unsaved draft"');
    await c.activateTab(a.id, original);
    await openManager();
    assert.equal(r.activeTabId, managerId);
    assert.equal(await mgr.webContents.executeJavaScript('document.getElementById("code").value'), '// unsaved draft');
    assert.ok(c.store.get(a.id).browserTabs.items.every(item => !item.url.startsWith('chrome-extension:')));
    ok('Manager button opens and reuses an instance tab without a separate window or reload');
    await mgr.webContents.executeJavaScript(`
      document.getElementById('code').value = \`// ==UserScript==
// @name         测试脚本
// @version      1.0.0
// @match        http://127.0.0.1/*
// @run-at       document-end
// ==/UserScript==
GM_addStyle('body { outline: 3px solid rgb(12, 34, 56); }');
window.__facetBuiltinUS = GM_info.script.name;
\`;
      document.getElementById('saveBtn').click();
    `);
    await wait(
      () => mgr.webContents.executeJavaScript('document.getElementById("status").textContent.includes("已保存并同步")'),
      'userscript saved and synced'
    );
    await c.closeTab(a.id, managerId);
    assert.equal(r.view.webContents, originalPage);

    await c.navigate(a.id, base + '/page2');
    const usCheck = await wait(async () => {
      const s = await r.view.webContents.executeJavaScript(
        '({name: window.__facetBuiltinUS, outline: getComputedStyle(document.body).outlineColor})'
      );
      return s.name === '测试脚本' && s.outline === 'rgb(12, 34, 56)' ? s : null;
    }, 'builtin userscript injected on /page2');
    assert.equal(usCheck.name, '测试脚本');
    ok('Builtin facet-userscripts manager saves and injects userscript with GM_addStyle + GM_info');

    // 5. Test linguist-compact adapted popup as Chrome-style anchored frameless popover
    await c.extensions.open(a.id, trRes.id, 'popup', { anchor, bgColor: '#22211f' });
    const pop = c.extensions.anchoredPopup?.win;
    assert.ok(pop && !pop.isDestroyed(), 'linguist anchored popover opened');
    assert.equal(pop.isResizable(), false, 'anchored popover should be frameless non-resizable');
    const popBounds = pop.getBounds(), popContent = pop.getContentSize();
    assert.ok(popBounds.height - popContent[1] <= 4, 'anchored popover should have no OS titlebar');
    const hostContent = win.getContentBounds();
    const expectedRight = hostContent.x + anchor.right;
    const expectedTop = hostContent.y + anchor.bottom + 6;
    assert.ok(Math.abs(popBounds.x + popBounds.width - expectedRight) <= 12, 'anchored popover aligns with toolbar icon right edge');
    assert.ok(Math.abs(popBounds.y - expectedTop) <= 12, 'anchored popover sits directly below toolbar icon');
    await wait(() => pop.webContents.executeJavaScript('!document.getElementById("translate").disabled'), 'linguist popup connected');
    // Verify Escape closes the anchored popover
    pop.webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
    assert.equal(c.extensions.anchoredPopup, null, 'Escape closes anchored popover');
    assert.equal(r.extensionWindows.size, 0, 'anchored popover removed from runtime.extensionWindows');
    // Re-open anchored and verify toggle on repeat click
    await c.extensions.open(a.id, trRes.id, 'popup', { anchor });
    assert.ok(c.extensions.anchoredPopup?.win, 'anchored popover re-opened');
    await c.extensions.open(a.id, trRes.id, 'popup', { anchor });
    assert.equal(c.extensions.anchoredPopup, null, 'clicking same icon again toggles popover closed');
    // Re-open anchored, click advanced options -> opens in tab via tabs.create
    await c.extensions.open(a.id, trRes.id, 'popup', { anchor });
    const pop2 = c.extensions.anchoredPopup?.win;
    await wait(() => pop2.webContents.executeJavaScript('!document.getElementById("translate").disabled'), 'linguist popup connected again');
    await pop2.webContents.executeJavaScript('document.getElementById("more").click(); setTimeout(()=>document.getElementById("advanced").click(),0);true');
    await wait(() => {
      const all = [...r.extensionHost.compat.tabs.rows.values()];
      return all.some((row) => row.wc.getURL().includes('/pages/options/options.html'));
    }, 'linguist advanced options page opened via tabs.create');
    assert.equal(r.extensionHost.compat.tabs.groups.size, 0);
    assert.ok(r.view.webContents.getURL().endsWith('/pages/options/options.html'));
    assert.ok(pop2.isDestroyed());
    await c.closeTab(a.id, r.activeTabId);
    ok('Builtin linguist-compact opens as anchored frameless popover, toggles, handles Escape, and opens options cleanly');

    // 5b. Test extension options opening in instance browser tab bar (Chrome-style, no standalone BrowserWindow)
    const tabsBefore = r.tabs.size;
    const optTab1 = await c.extensions.open(a.id, trRes.id, 'options', { inTab: true });
    assert.ok(optTab1?.tabId, 'options opened in browser tab');
    assert.equal(optTab1.reused, false, 'first options open creates a tab');
    assert.equal(r.extensionWindows.size, 0, 'in-tab options does not create standalone BrowserWindow');
    assert.equal(r.tabs.size, tabsBefore + 1, 'instance tab count increased by 1');
    assert.equal(r.activeTabId, optTab1.tabId, 'options tab becomes active tab');
    await wait(() => r.view.webContents.getURL().includes('/pages/options/options.html') && !r.view.webContents.isLoading(), 'options tab loaded');
    const optTab2 = await c.extensions.open(a.id, trRes.id, 'options', { inTab: true });
    assert.equal(optTab2.tabId, optTab1.tabId, 'reopening options reuses existing tab');
    assert.equal(optTab2.reused, true, 'second open reports reused');
    assert.equal(r.tabs.size, tabsBefore + 1, 'no duplicate options tab created');
    const persisted = c.store.get(a.id).browserTabs?.items || [];
    assert.ok(persisted.every((item) => !item.url.startsWith('chrome-extension:')), 'extension options URL is not persisted to browserTabs');
    await c.closeTab(a.id, optTab1.tabId);
    assert.equal(r.tabs.size, tabsBefore, 'closing options tab restores original tab count');
    ok('Extension options opens inside instance tab bar, reuses existing tab, and keeps persisted tabs clean');

    // 6. Test in-place reinstall/repair preserves instance running state
    const updated = await installBuiltinExtension(c, 'facet-userscripts');
    assert.equal(updated.updated, true);
    assert.equal(updated.restarted.length, 1);
    assert.equal(c.runtimes.get(a.id).status, 'running');
    ok('Re-installing builtin extension updates in place and restarts running instance');
  } catch (e) {
    errors.push(e.stack || String(e));
    console.error(e);
  } finally {
    try {
      await c?.closeAll();
    } catch (e) {
      errors.push(e.message);
    }
    win?.destroy();
    server?.close();
    console.log(JSON.stringify({ passed: results.length, errors }, null, 2));
    app.exit(errors.length ? 1 : 0);
  }
});
