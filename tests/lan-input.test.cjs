'use strict';
// 手机访问的操作：手机发来的请求先过检查，再换成页面里的坐标和输入送进去。这里用替身页面记下送进去的每一条。
const test = require('node:test'), assert = require('node:assert/strict');
const {LanInput, cleanInput, KEYS, MAX_TEXT, MAX_PENDING} = require('../src/main/lan-input.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A page of 1000 x 500 of its own pixels. answer(method, params) may return a promise to delay or refuse a command.
function fakePage({size = [1000, 500], answer = () => ({}), attached = true} = {}) {
  const sent = [];
  return {
    sent, destroyed: false,
    isDestroyed() { return this.destroyed; },
    executeJavaScriptInIsolatedWorld: async () => { if (!size) throw Error('not ready'); return size; },
    debugger: {
      isAttached: () => attached,
      sendCommand: async (method, params) => { sent.push([method, params]); return answer(method, params); }
    }
  };
}
const mouse = page => page.sent.filter(([method]) => method === 'Input.dispatchMouseEvent').map(([, p]) => [p.type, p.x, p.y, p.deltaX, p.deltaY].filter(value => value !== undefined));

test('缩小的实时宫格按画面定位，滑动距离按网页排版换算', async () => {
  const input = new LanInput(), page = fakePage(), tile = {width: 400, height: 200};
  assert(input.apply(page, {kind: 'tap', x: .95, y: .9}, undefined, tile));
  assert(input.apply(page, {kind: 'scroll', x: .4, y: .6, dx: -.1, dy: .25}, undefined, tile));
  await input.chains.get(page).tail;
  assert.deepEqual(mouse(page), [
    ['mouseMoved', 380, 180], ['mousePressed', 380, 180], ['mouseReleased', 380, 180],
    ['mouseWheel', 160, 120, -100, 125]
  ]);
});

test('转屏或断开后首次点击读取新尺寸，之前的慢查询不能覆盖新结果', async () => {
  const input = new LanInput(), page = fakePage();
  let release;
  page.executeJavaScriptInIsolatedWorld = () => new Promise(resolve => { release=resolve; });
  const old = input.viewport(page);
  input.invalidateSize(page);
  page.executeJavaScriptInIsolatedWorld = async () => [800,360];
  assert.equal((await input.viewport(page)).width,800);
  release([360,800]);
  await old;
  assert.equal((await input.viewport(page)).width,800);
  input.release(page);
  page.executeJavaScriptInIsolatedWorld = async () => [1000,600];
  assert.equal((await input.viewport(page)).height,600);
});

test('只认列出的操作：位置在画面内、滑动有限度、文字有上限、按键在名单里', () => {
  assert.deepEqual(cleanInput({kind: 'tap', x: 0.25, y: 1, extra: 'dropped'}), {kind: 'tap', x: 0.25, y: 1});
  assert.deepEqual(cleanInput({kind: 'scroll', x: 0, y: 0, dx: 0, dy: -0.5}), {kind: 'scroll', x: 0, y: 0, dx: 0, dy: -0.5});
  assert.deepEqual(cleanInput({kind: 'text', text: '你好'}), {kind: 'text', text: '你好'});
  assert.deepEqual(cleanInput({kind: 'key', key: 'Enter'}), {kind: 'key', key: 'Enter', repeat: 1});
  assert.deepEqual(cleanInput({kind: 'key', key: 'Backspace', repeat: 200}), {kind: 'key', key: 'Backspace', repeat: 200});
  for (const bad of [
    null, 'tap', {}, {kind: 'tap', x: 1.01, y: 0}, {kind: 'tap', x: -0.1, y: 0}, {kind: 'tap', x: '0.5', y: 0.5}, {kind: 'tap', x: NaN, y: 0.5},
    {kind: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 0}, {kind: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 5}, {kind: 'scroll', x: 0.5, y: 0.5, dx: Infinity, dy: 0},
    {kind: 'text', text: ''}, {kind: 'text', text: 'x'.repeat(MAX_TEXT + 1)}, {kind: 'text', text: 5},
    {kind: 'key', key: 'F12'}, {kind: 'key', key: 'toString'}, {kind: 'key', key: 'Enter', repeat: 0}, {kind: 'key', key: 'Enter', repeat: 201}, {kind: 'key', key: 'Enter', repeat: 1.5},
    {kind: 'eval', text: 'alert(1)'}, {kind: 'drag', x: 0.5, y: 0.5}
  ]) assert.equal(cleanInput(bad), null, JSON.stringify(bad));
  // Nothing in the list opens developer tools or leaves the page.
  assert.deepEqual(Object.keys(KEYS).sort(), ['ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'Backspace', 'Delete', 'End', 'Enter', 'Escape', 'Home', 'PageDown', 'PageUp', 'Space', 'Tab']);
});

test('点按换成页面坐标上的移动、按下、松开；滑动换成滚轮；先把页面当作正在使用的页面', async () => {
  const input = new LanInput(), page = fakePage();
  assert.equal(input.apply(page, {kind: 'tap', x: 0.28, y: 0.3}), true);
  assert.equal(input.apply(page, {kind: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 0.25}), true);
  assert.equal(input.apply(page, {kind: 'tap', x: 1, y: 1}), true);
  await sleep(30);
  assert.deepEqual(page.sent[0], ['Emulation.setFocusEmulationEnabled', {enabled: true}]);
  assert.equal(page.sent.filter(([method]) => method === 'Emulation.setFocusEmulationEnabled').length, 1, 'once per page');
  assert.deepEqual(mouse(page), [
    ['mouseMoved', 280, 150], ['mousePressed', 280, 150], ['mouseReleased', 280, 150],
    ['mouseWheel', 500, 250, 0, 125],
    // The far corner is the last pixel of the page, not one past it.
    ['mouseMoved', 999, 499], ['mousePressed', 999, 499], ['mouseReleased', 999, 499]
  ]);
  const pressed = page.sent.find(([, p]) => p.type === 'mousePressed')[1];
  assert.deepEqual([pressed.button, pressed.buttons, pressed.clickCount], ['left', 1, 1]);

  input.release(page);
  assert.deepEqual(page.sent.at(-1), ['Emulation.setFocusEmulationEnabled', {enabled: false}]);
  input.release(page);
  assert.equal(page.sent.filter(([method]) => method === 'Emulation.setFocusEmulationEnabled').length, 2, 'released once');
});

test('文字整段输入；回车带换行、退格可重复；按到来的顺序做', async () => {
  const input = new LanInput(), page = fakePage();
  input.apply(page, {kind: 'text', text: 'hello 你好'});
  input.apply(page, {kind: 'key', key: 'Backspace', repeat: 2});
  input.apply(page, {kind: 'key', key: 'Enter'});
  await sleep(30);
  const rows = page.sent.slice(1).map(([method, p]) => method === 'Input.insertText' ? ['text', p.text] : [p.type, p.key, p.windowsVirtualKeyCode, p.text]);
  assert.deepEqual(rows, [
    ['text', 'hello 你好'],
    ['rawKeyDown', 'Backspace', 8, undefined], ['keyUp', 'Backspace', 8, undefined],
    ['rawKeyDown', 'Backspace', 8, undefined], ['keyUp', 'Backspace', 8, undefined],
    ['keyDown', 'Enter', 13, '\r'], ['keyUp', 'Enter', 13, undefined]
  ]);
});

test('页面读不到大小时用排版数据；不能操作的页面和不合规的请求不收', async () => {
  const loading = fakePage({size: null, answer: method => method === 'Page.getLayoutMetrics' ? {cssLayoutViewport: {clientWidth: 800, clientHeight: 600}} : {}});
  const input = new LanInput();
  assert.equal(input.apply(loading, {kind: 'tap', x: 0.5, y: 0.5}), true);
  await sleep(30);
  assert.deepEqual(mouse(loading)[1], ['mousePressed', 400, 300]);

  assert.equal(input.apply(fakePage({attached: false}), {kind: 'tap', x: 0.5, y: 0.5}), false);
  const gone = fakePage();
  gone.destroyed = true;
  assert.equal(input.apply(gone, {kind: 'tap', x: 0.5, y: 0.5}), false);
  assert.equal(input.apply(null, {kind: 'tap', x: 0.5, y: 0.5}), false);
  const page = fakePage();
  assert.equal(input.apply(page, {kind: 'key', key: 'F12'}), false);
  await sleep(10);
  assert.deepEqual(page.sent, []);
});

test('页面不应答时不会越排越长：滑动先被丢弃，其余到上限为止；应答超时后继续做后面的', async () => {
  let release;
  const stuck = new Promise(resolve => { release = resolve; });
  // The first mouse command never answers until released, like a page blocked by a dialog.
  let first = true;
  const page = fakePage({answer: method => { if (method === 'Input.dispatchMouseEvent' && first) { first = false; return stuck; } return {}; }});
  const input = new LanInput({commandTimeout: 60});
  assert.equal(input.apply(page, {kind: 'tap', x: 0.1, y: 0.1}), true);
  let scrolls = 0, taps = 0;
  for (let i = 0; i < 20; i++) if (input.apply(page, {kind: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 0.1})) scrolls++;
  for (let i = 0; i < MAX_PENDING + 20; i++) if (input.apply(page, {kind: 'tap', x: 0.2, y: 0.2})) taps++;
  assert.equal(scrolls, 7, 'swipes are dropped once a few requests are waiting');
  assert.equal(taps, MAX_PENDING - 8, 'and everything is dropped at the limit');
  // After the time limit the stuck request is given up and the queue drains.
  await sleep(400);
  release({});
  assert.equal(input.apply(page, {kind: 'tap', x: 0.3, y: 0.3}), true);
  await sleep(40);
  assert.deepEqual(mouse(page).at(-1), ['mouseReleased', 300, 150]);
});
