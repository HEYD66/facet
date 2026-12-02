'use strict';
// 真实 Electron 验证：拖动实例标签和宫格标题栏排序时，拖到谁身上就占谁的位置，
// 指针不必越过目标的中线。使用隔离数据目录和本机测试页面，不碰正在使用的千面。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {execFile, spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {promisify} = require('node:util');
const {chromium} = require('playwright');
const {Store} = require('../src/main/store.cjs');
const runtime = require('../scripts/electron-runtime.cjs');

const temp = fs.realpathSync(os.tmpdir());
const profile = fs.mkdtempSync(path.join(temp, 'facet-tab-grid-reorder-'));
const server = http.createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><title>拖动排序验证</title>');
});
let child, browser, page;
const errors = [];

async function waitFor(check, label, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = check();
    if (result) return result;
    await delay(50);
  }
  throw Error(`Timeout waiting for ${label}`);
}

async function launch(instanceCount) {
  const env = runtime.childEnvironment();
  const executablePath = runtime.resolveRuntime({executable: require('electron'), version: require('electron/package.json').version, env});
  const portFile = path.join(profile, 'DevToolsActivePort');
  child = spawn(executablePath, [path.resolve(__dirname, '..'), `--user-data-dir=${profile}`, '--remote-debugging-port=0'], {env, stdio: 'ignore'});
  let launchError;
  child.once('error', error => { launchError = error; });
  await waitFor(() => {
    if (launchError) throw launchError;
    if (child.exitCode !== null) throw Error(`Electron exited with code ${child.exitCode}`);
    return fs.existsSync(portFile);
  }, 'the local CDP port');
  const port = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  page = await waitFor(() => browser.contexts().flatMap(context => context.pages()).find(target => target.url().includes('/src/renderer/index.html')), 'the controls window');
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(count => window.facet && typeof route === 'function' && state.instances.length === count, instanceCount);
}

async function close() {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    if (process.platform === 'win32') {
      await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `if (-not (Get-Process -Id ${child.pid}).CloseMainWindow()) { exit 1 }`], {windowsHide: true});
    } else {
      await page.close();
    }
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'normal Electron exit');
    assert.equal(child.exitCode, 0);
  }
  await browser?.close();
  child = browser = page = null;
}

async function request(action, payload = {}) {
  return page.evaluate(({action, payload}) => window.facet.request(action, payload), {action, payload});
}

const tab = id => page.locator(`#tabs .tab[data-tab-id="${id}"]`);
const tileHead = id => page.locator(`.grid-tile[data-grid-id="${id}"] .grid-tile-head`);

async function expectOrder(selector, attribute, ids, label) {
  try {
    await page.waitForFunction(({selector, attribute, expected}) => {
      const shown = [...document.querySelectorAll(selector)].map(element => element.dataset[attribute]);
      return !dragReorderBusy && JSON.stringify(shown) === JSON.stringify(expected);
    }, {selector, attribute, expected: ids});
  } catch {
    const shown = await page.evaluate(({selector, attribute}) => [...document.querySelectorAll(selector)].map(element => element.dataset[attribute]), {selector, attribute});
    assert.deepEqual(shown, ids, label);
  }
}
const expectTabs = (ids, label) => expectOrder('#tabs .tab[data-tab-id]', 'tabId', ids, label);
const expectTiles = (ids, label) => expectOrder('.grid-tile[data-grid-id]', 'gridId', ids, label);

// 把 source 拖到 target 上，落点在 target 宽度的 fraction 处（0 为最左，1 为最右）。
async function dragOnto(source, target, fraction) {
  const from = await source.boundingBox(), to = await target.boundingBox();
  assert(from && to, 'drag source and target must be visible');
  await source.dragTo(target, {
    sourcePosition: {x: Math.min(24, from.width / 2), y: from.height / 2},
    targetPosition: {x: Math.max(3, Math.min(to.width - 3, to.width * fraction)), y: to.height / 2}
  });
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const store = new Store(profile);
  const ids = ['甲', '乙', '丙', '丁'].map((name, index) => {
    const {id} = store.create(name);
    store.update(id, {url: `http://127.0.0.1:${server.address().port}/instance-${index}`});
    return id;
  });
  const [a, b, c, d] = ids;
  fs.writeFileSync(path.join(profile, 'app-settings.json'), JSON.stringify({confirmExit: false}));

  await launch(ids.length);
  for (const id of ids) {
    const started = await request('start', {id});
    assert(started.ok, started.error);
  }
  await page.waitForFunction(count => state.instances.filter(row => row.status === 'running').length === count, ids.length);
  await page.locator('#sidebar [data-view="overview"]').click();
  await expectTabs([a, b, c, d], 'tabs follow the stored order');

  // 往前拖：丙拖到乙的后半边。旧规则算「插在乙后面」，等于原地不动。
  await dragOnto(tab(c), tab(b), 0.85);
  await expectTabs([a, c, b, d], 'dragging a tab onto the far half of the previous tab moves it in front');
  // 往后拖：甲拖到丙的前半边。旧规则算「插在丙前面」，等于原地不动。
  await dragOnto(tab(a), tab(c), 0.15);
  await expectTabs([c, a, b, d], 'dragging a tab onto the near half of the next tab moves it behind');
  // 隔着几个往前拖：丁拖到丙上，直接占第一位。
  await dragOnto(tab(d), tab(c), 0.85);
  await expectTabs([d, c, a, b], 'dragging a tab across several tabs takes the slot of the tab under the pointer');

  await page.locator('#sidebar [data-view="grid"]').click();
  await expectTiles([d, c, a, b], 'grid tiles follow the same order as the tabs');
  // 宫格往前拖：乙的标题栏拖到甲标题栏的后半边。
  await dragOnto(tileHead(b), tileHead(a), 0.85);
  await expectTiles([d, c, b, a], 'dragging a tile onto the far half of the previous tile moves it in front');
  // 宫格往后拖：丁的标题栏拖到丙标题栏的前半边。
  await dragOnto(tileHead(d), tileHead(c), 0.15);
  await expectTiles([c, d, b, a], 'dragging a tile onto the near half of the next tile moves it behind');
  await expectTabs([c, d, b, a], 'tabs follow the order set in the grid');

  const snapshot = await request('snapshot');
  assert(snapshot.ok, snapshot.error);
  assert.deepEqual(snapshot.value.instanceManagement.order, [c, d, b, a]);
  assert.deepEqual(errors, []);
  console.log('PASS tab and grid drag ordering: the dragged item takes the slot of the item under the pointer without crossing its middle, and tabs, grid and stored order agree');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    await close();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'the test process to stop');
    }
    await browser?.close();
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(fs.realpathSync(profile)), temp);
    assert(path.basename(profile).startsWith('facet-tab-grid-reorder-') && !fs.lstatSync(profile).isSymbolicLink());
    fs.rmSync(profile, {recursive: true, maxRetries: 10, retryDelay: 200});
  }
});
