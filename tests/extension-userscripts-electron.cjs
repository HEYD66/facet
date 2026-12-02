'use strict';
// 真实 Electron 端到端验证：MV3 扩展调用 chrome.userScripts（register / update / unregister /
// getScripts / configureWorld / execute），覆盖 document_start(MAIN) / document_end(USER_SCRIPT) /
// document_idle(file + globs)、跨重启持久化与跨实例隔离。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'facet-userscripts-'));
app.setPath('userData', root);
const { Controller } = require('../src/main/controller.cjs');
const { installIPC } = require('../src/main/ipc.cjs');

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

function makeExtension(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'UserScripts Test Ext',
      version: '1.0.0',
      permissions: ['userScripts', 'tabs'],
      host_permissions: ['http://127.0.0.1/*'],
      background: { service_worker: 'bg.js' },
      action: { default_popup: 'popup.html' },
    })
  );
  fs.writeFileSync(path.join(dir, 'bg.js'), 'self.addEventListener("install",()=>self.skipWaiting());');
  fs.writeFileSync(path.join(dir, 'popup.html'), '<!doctype html><title>US Popup</title><script src="popup.js"></script>');
  fs.writeFileSync(path.join(dir, 'popup.js'), 'window.__ready = true;');
  fs.writeFileSync(path.join(dir, 'injected.js'), 'window.__usIdleFile = "from-file";');
}

app.whenReady().then(async () => {
  try {
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><title>${req.url}</title><script>window.__seenAtInline = window.__usStart || 'none';</script><body>ok</body>`
      );
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;

    win = new BrowserWindow({
      width: 1100,
      height: 760,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../src/main/preload.cjs'),
        sandbox: true,
        contextIsolation: true,
      },
    });
    c = new Controller(win, root, path.join(root, 'unused'));
    installIPC(win, c);

    const extSrc = path.join(root, 'ext-src');
    makeExtension(extSrc);
    const imported = c.extensions.catalog.stage(extSrc);
    c.extensions.catalog.accept(imported);
    assert.ok(imported.riskPermissions.includes('userScripts'), 'userScripts should be marked high risk');
    ok('Extension catalog recognizes userScripts as elevated permission');

    const a = c.store.list()[0];
    const b = c.store.create('隔离实例B');
    c.store.update(a.id, { name: '脚本实例A', url: base + '/init' });
    c.store.update(b.id, { url: base + '/target' });
    c.extensions.catalog.setEnabled(a.id, imported.id, true);

    await c.start(a.id);
    await c.start(b.id);
    const A = () => c.runtimes.get(a.id).view.webContents;
    const B = () => c.runtimes.get(b.id).view.webContents;
    await wait(() => !A().isLoading() && A().getURL().startsWith(base), 'A ready');
    await wait(() => !B().isLoading() && B().getURL().startsWith(base), 'B ready');

    // Open extension popup window to call chrome.userScripts in real extension context
    const loadedExt = [...c.runtimes.get(a.id).loadedExtensions.values()][0];
    assert.ok(loadedExt?.id, 'extension loaded');
    const pop = new BrowserWindow({
      show: false,
      webPreferences: {
        session: c.runtimes.get(a.id).session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await pop.loadURL(`chrome-extension://${loadedExt.id}/popup.html`);
    await wait(() => pop.webContents.executeJavaScript('window.__ready===true && !!chrome.userScripts'), 'popup compat ready');
    const extEval = (code) => pop.webContents.executeJavaScript(`(async()=>{ ${code} })()`);

    const worldsEnum = await extEval('return chrome.userScripts.ExecutionWorld;');
    assert.deepEqual(worldsEnum, { MAIN: 'MAIN', USER_SCRIPT: 'USER_SCRIPT' });

    await extEval(`
      await chrome.userScripts.configureWorld({ csp: "script-src 'self'", messaging: true });
      await chrome.userScripts.register([
        {
          id: 'start-main',
          matches: ['http://127.0.0.1/*'],
          js: [{ code: 'window.__usStart = "early-v1";' }],
          runAt: 'document_start',
          world: 'MAIN'
        },
        {
          id: 'end-isolated',
          matches: ['http://127.0.0.1/*'],
          js: [{ code: 'window.__isolatedOnly = 123; document.documentElement.dataset.usEnd = "ok";' }],
          runAt: 'document_end',
          world: 'USER_SCRIPT'
        },
        {
          id: 'idle-file',
          matches: ['http://127.0.0.1/*'],
          includeGlobs: ['*target*'],
          excludeGlobs: ['*skip*'],
          js: [{ file: 'injected.js' }],
          runAt: 'document_idle',
          world: 'MAIN'
        }
      ]);
    `);
    const listed = await extEval('return await chrome.userScripts.getScripts();');
    assert.equal(listed.length, 3);
    const worldCfgs = await extEval('return await chrome.userScripts.getWorldConfigurations();');
    assert.equal(worldCfgs.length, 1);
    assert.equal(worldCfgs[0].messaging, true);
    ok('register / getScripts / configureWorld / getWorldConfigurations work in real extension context');

    await c.navigate(a.id, base + '/target');
    const state1 = await wait(async () => {
      const s = await A().executeJavaScript(
        '({seen:window.__seenAtInline, start:window.__usStart, end:document.documentElement.dataset.usEnd, leak:window.__isolatedOnly, idle:window.__usIdleFile})'
      );
      return s.seen === 'early-v1' && s.end === 'ok' && s.idle === 'from-file' ? s : null;
    }, 'all 3 userScripts injected on /target', 60).catch(async (e) => {
      const s = await A().executeJavaScript(
        '({url:location.href, seen:window.__seenAtInline, start:window.__usStart, end:document.documentElement.dataset.usEnd, leak:window.__isolatedOnly, idle:window.__usIdleFile})'
      );
      throw Error(e.message + ' actual=' + JSON.stringify(s));
    });
    assert.equal(state1.leak, undefined, 'USER_SCRIPT world must stay isolated from MAIN window');
    ok('document_start (MAIN), document_end (USER_SCRIPT isolated), and document_idle (file + glob) all executed properly');

    await c.navigate(a.id, base + '/target-skip');
    await sleep(300);
    const skipState = await A().executeJavaScript('({seen:window.__seenAtInline, idle:window.__usIdleFile})');
    assert.equal(skipState.seen, 'early-v1');
    assert.equal(skipState.idle, undefined);
    ok('excludeGlobs prevented idle-file from running on /target-skip');

    const tabId = A().id;
    const execRes = await extEval(`
      return await chrome.userScripts.execute({
        target: { tabId: ${tabId} },
        js: [{ code: '20 + 22' }],
        world: 'MAIN'
      });
    `);
    assert.equal(execRes[0].result, 42);
    ok('chrome.userScripts.execute ran ad-hoc code and returned value');

    await extEval(`
      await chrome.userScripts.update([{
        id: 'start-main',
        js: [{ code: 'window.__usStart = "early-v2";' }]
      }]);
    `);
    await c.navigate(a.id, base + '/target?v=2');
    const seenV2 = await wait(() => A().executeJavaScript('window.__seenAtInline === "early-v2"'), 'updated script v2');
    assert.equal(seenV2, true);
    ok('chrome.userScripts.update updated document_start script');

    pop.destroy();

    // Restart instance A: persisted scripts must still inject without re-registering
    await c.stop(a.id);
    await c.start(a.id);
    await wait(() => !A().isLoading() && A().getURL().startsWith(base), 'A restarted');
    await c.navigate(a.id, base + '/target?after=restart');
    const afterRestart = await wait(async () => {
      const s = await A().executeJavaScript(
        '({seen:window.__seenAtInline, end:document.documentElement.dataset.usEnd, idle:window.__usIdleFile})'
      );
      return s.seen === 'early-v2' && s.end === 'ok' && s.idle === 'from-file' ? s : null;
    }, 'persisted scripts after instance restart');
    assert.equal(afterRestart.seen, 'early-v2');
    ok('Registered userScripts persist and auto-inject across instance restart');

    // Instance B must not receive any injection
    const bState = await B().executeJavaScript(
      '({seen:window.__seenAtInline, end:document.documentElement.dataset.usEnd, idle:window.__usIdleFile})'
    );
    assert.equal(bState.seen, 'none');
    assert.equal(bState.end, undefined);
    assert.equal(bState.idle, undefined);
    ok('Other instances remain strictly isolated from userScripts');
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
