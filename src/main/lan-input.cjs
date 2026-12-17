'use strict';
// 手机访问的操作：把手机上的点按、滑动、文字和按键，照样做在实例当前的页面上。
//   - 输入通过页面的调试通道送进去（实例的每个标签页本来就挂着它）：不动电脑上的鼠标和键盘焦点，
//     页面没显示在电脑屏幕上也收得到。
//   - 手机给的是画面里的相对位置（0 到 1），这里换成页面里的坐标。
//   - 只认下面列出的操作和按键；文字有长度上限；页面不应答时不让后面的操作一直排队。

// An isolated world of the page, used only to read the size of its viewport; the page's own scripts cannot see it.
const WORLD = 1207;
const MAX_TEXT = 2000, MAX_REPEAT = 200, MAX_PENDING = 40, COMMAND_TIMEOUT_MS = 3000, SIZE_TTL_MS = 400;
const KEYS = {
  Enter: {key: 'Enter', code: 'Enter', vk: 13, text: '\r'},
  Backspace: {key: 'Backspace', code: 'Backspace', vk: 8},
  Tab: {key: 'Tab', code: 'Tab', vk: 9},
  Escape: {key: 'Escape', code: 'Escape', vk: 27},
  Space: {key: ' ', code: 'Space', vk: 32, text: ' '},
  Delete: {key: 'Delete', code: 'Delete', vk: 46},
  ArrowLeft: {key: 'ArrowLeft', code: 'ArrowLeft', vk: 37},
  ArrowUp: {key: 'ArrowUp', code: 'ArrowUp', vk: 38},
  ArrowRight: {key: 'ArrowRight', code: 'ArrowRight', vk: 39},
  ArrowDown: {key: 'ArrowDown', code: 'ArrowDown', vk: 40},
  Home: {key: 'Home', code: 'Home', vk: 36},
  End: {key: 'End', code: 'End', vk: 35},
  PageUp: {key: 'PageUp', code: 'PageUp', vk: 33},
  PageDown: {key: 'PageDown', code: 'PageDown', vk: 34}
};
const unit = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
// A swipe moves the page by at most a few screens per message.
const span = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 4;

// What the phone may ask for, checked before anything reaches the page. Returns the cleaned request or null.
function cleanInput(message) {
  if (!message || typeof message !== 'object') return null;
  const {kind} = message;
  if (kind === 'tap') return unit(message.x) && unit(message.y) ? {kind, x: message.x, y: message.y} : null;
  if (kind === 'scroll') return unit(message.x) && unit(message.y) && span(message.dx) && span(message.dy) && (message.dx || message.dy) ? {kind, x: message.x, y: message.y, dx: message.dx, dy: message.dy} : null;
  if (kind === 'text') return typeof message.text === 'string' && message.text.length > 0 && message.text.length <= MAX_TEXT ? {kind, text: message.text} : null;
  if (kind === 'key') {
    const repeat = message.repeat === undefined ? 1 : message.repeat;
    return Object.hasOwn(KEYS, message.key) && Number.isInteger(repeat) && repeat >= 1 && repeat <= MAX_REPEAT ? {kind, key: message.key, repeat} : null;
  }
  return null;
}

class LanInput {
  constructor({commandTimeout = COMMAND_TIMEOUT_MS} = {}) {
    this.commandTimeout = commandTimeout;
    this.sizes = new WeakMap();
    this.chains = new WeakMap();
    this.attended = new WeakSet();
  }
  usable(contents) {
    return !!contents && !contents.isDestroyed() && contents.debugger.isAttached();
  }
  command(contents, method, params) {
    let timer;
    return Promise.race([
      contents.debugger.sendCommand(method, params),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('页面没有应答')), this.commandTimeout); })
    ]).finally(() => clearTimeout(timer));
  }
  // Size of the page's viewport in its own pixels; the picture on the phone shows exactly this area.
  invalidateSize(contents) {
    // A size read started before a rotation can also finish after it.
    this.sizes.set(contents, {at: -Infinity});
  }
  async viewport(contents) {
    const known = this.sizes.get(contents);
    if (known && Date.now() - known.at < SIZE_TTL_MS) return known;
    let width = 0, height = 0, timer;
    try {
      [width, height] = await Promise.race([
        contents.executeJavaScriptInIsolatedWorld(WORLD, [{code: '[innerWidth,innerHeight]'}]),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), 500); })
      ]);
    } catch {} finally { clearTimeout(timer); }
    if (!(width > 0 && height > 0)) {
      // A page that is still loading may not answer; the layout numbers leave out a scrollbar but are close.
      const metrics = await this.command(contents, 'Page.getLayoutMetrics');
      width = metrics.cssLayoutViewport.clientWidth;
      height = metrics.cssLayoutViewport.clientHeight;
    }
    if (!(width > 0 && height > 0)) throw Error('页面还没有大小');
    const size = {width, height, at: Date.now()};
    if (this.sizes.get(contents) === known) this.sizes.set(contents, size);
    return size;
  }
  // The page is treated as the one in use: its fields take text and show the caret although the computer's
  // own keyboard focus stays wherever it is.
  async attend(contents) {
    if (this.attended.has(contents)) return;
    this.attended.add(contents);
    try { await this.command(contents, 'Emulation.setFocusEmulationEnabled', {enabled: true}); }
    catch { this.attended.delete(contents); }
  }
  release(contents) {
    if (contents) this.invalidateSize(contents);
    if (!contents || !this.attended.delete(contents) || !this.usable(contents)) return;
    contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled: false}).catch(() => {});
  }
  // Requests for one page are carried out in the order they came. Returns false when the request was not taken.
  apply(contents, message, current = () => true, tile = null) {
    const input = cleanInput(message);
    if (!input || !this.usable(contents)) return false;
    const chain = this.chains.get(contents) || {tail: Promise.resolve(), pending: 0};
    this.chains.set(contents, chain);
    // A page that has stopped answering must not collect an endless queue; swipes are dropped first.
    if (chain.pending >= MAX_PENDING || input.kind === 'scroll' && chain.pending >= 8) return false;
    chain.pending++;
    chain.tail = chain.tail.then(() => this.perform(contents, input, current, tile)).catch(() => {}).finally(() => { chain.pending--; });
    return true;
  }
  async perform(contents, input, current, tile) {
    if (!current() || !this.usable(contents)) return;
    await this.attend(contents);
    if (!current()) return;
    const send = (method, params) => this.command(contents, method, params);
    if (input.kind === 'text') { await send('Input.insertText', {text: input.text}); return; }
    if (input.kind === 'key') {
      const {key, code, vk, text} = KEYS[input.key], base = {key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk};
      for (let i = 0; i < input.repeat; i++) {
        if (!current()) return;
        await send('Input.dispatchKeyEvent', text ? {type: 'keyDown', ...base, text, unmodifiedText: text} : {type: 'rawKeyDown', ...base});
        await send('Input.dispatchKeyEvent', {type: 'keyUp', ...base});
      }
      return;
    }
    // The grid presents the normal CSS layout at a smaller scale. Mouse
    // coordinates refer to the picture's actual surface in device-independent
    // pixels, including any margins around a fixed-size page.
    // The wheel's target is on that surface too, but Chromium scrolls the
    // document by the requested number of layout pixels even inside a tile.
    const layout = tile && input.kind !== 'scroll' ? tile : await this.viewport(contents);
    const {width, height} = tile || layout;
    if (!current()) return;
    const x = Math.min(width - 1, Math.max(0, Math.round(input.x * width))), y = Math.min(height - 1, Math.max(0, Math.round(input.y * height)));
    if (input.kind === 'scroll') {
      await send('Input.dispatchMouseEvent', {type: 'mouseWheel', x, y, button: 'none', buttons: 0, deltaX: Math.round(input.dx * layout.width), deltaY: Math.round(input.dy * layout.height)});
      return;
    }
    await send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, button: 'none', buttons: 0});
    if (!current()) return;
    // Once pressed, always send the matching release to this same page.
    await send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1});
    await send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1});
  }
}
module.exports = {LanInput, cleanInput, KEYS, MAX_TEXT, MAX_PENDING};
