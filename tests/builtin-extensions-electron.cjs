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
    const mgr = new BrowserWindow({
      show: false,
      webPreferences: {
        session: r.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await mgr.loadURL(`chrome-extension://${usLoaded.id}/manager.html`);
    await wait(() => mgr.webContents.executeJavaScript('!!document.getElementById("newBtn")'), 'manager ready');
    await mgr.webContents.executeJavaScript(`
      document.getElementById('newBtn').click();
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
    mgr.destroy();

    await c.navigate(a.id, base + '/page2');
    const usCheck = await wait(async () => {
      const s = await r.view.webContents.executeJavaScript(
        '({name: window.__facetBuiltinUS, outline: getComputedStyle(document.body).outlineColor})'
      );
      return s.name === '测试脚本' && s.outline === 'rgb(12, 34, 56)' ? s : null;
    }, 'builtin userscript injected on /page2');
    assert.equal(usCheck.name, '测试脚本');
    ok('Builtin facet-userscripts manager saves and injects userscript with GM_addStyle + GM_info');

    // 5. Test linguist-compact adapted popup + options button (no openOptionsPage error)
    await c.extensions.open(a.id, trRes.id, 'popup');
    const pop = [...r.extensionWindows][0];
    assert.ok(pop, 'linguist popup opened');
    await wait(() => pop.webContents.executeJavaScript('!document.getElementById("translate").disabled'), 'linguist popup connected');
    await pop.webContents.executeJavaScript('document.getElementById("more").click(); document.getElementById("advanced").click();');
    await wait(() => {
      const all = [...r.extensionHost.compat.tabs.rows.values()];
      return all.some((row) => row.wc.getURL().includes('/pages/options/options.html'));
    }, 'linguist advanced options page opened via tabs.create');
    ok('Builtin linguist-compact popup connects and opens advanced options cleanly in Electron');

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
