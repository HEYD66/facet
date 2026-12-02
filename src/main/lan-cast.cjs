'use strict';
// 手机访问的画面转发：一个不显示的内部页面取得实例页面的画面和声音，再用 WebRTC 直接发给手机。
//   - 取哪个页面由主进程决定：内部页面请求画面时，这里把指定实例当前标签页的画面和声音交给它。
//   - 转发期间，这个实例的声音不在电脑上播放。
//   - 手机在画面上的点按、滑动、打字，做在它正在看的那个页面上（见 lan-input.cjs）；后退、前进、刷新和
//     输地址走应用自己的入口，地址只能是 http/https 网页。
//   - 内部页面只加载应用自带的文件，不能跳转，不能开新窗口。它要和手机直接通信，所以是唯一
//     使用默认 WebRTC 策略的页面；实例页面的防旁路策略不变。
const {BrowserWindow, ipcMain} = require('electron');
const path = require('node:path');
const {LanInput} = require('./lan-input.cjs');

const START_TIMEOUT_MS = 8000;
// What a tab shows before its first real page: nothing yet, or the seed page every tab is prepared on.
const STARTING_PAGE = /^(?:|about:blank|file:.*\/renderer\/seed\.html(?:[?#].*)?)$/;

// What the phone lists: every instance with its state and, while it runs, the title of its current page.
function instanceList(controller) {
  return controller.store.list().map(item => {
    const runtime = controller.runtimes.get(item.id), contents = runtime?.view?.webContents;
    const running = runtime?.status === 'running' && contents && !contents.isDestroyed();
    return {id: item.id, name: item.name, status: runtime?.status || 'stopped', title: running ? contents.getTitle() : ''};
  });
}

class LanCast {
  constructor(controller) {
    this.controller = controller;
    this.window = null;
    this.ready = null;
    this.casts = new Map();
    this.sized = new WeakSet();
    this.queue = Promise.resolve();
    this.target = null;
    this.inputs = new LanInput();
    this.onSignal = (event, id, data) => {
      if (event.sender === this.window?.webContents && data && typeof data === 'object') this.casts.get(String(id))?.viewer.send(data);
    };
    // The page reports a connection that failed or a source that went away; the phone is told and may ask again.
    this.onEnded = (event, id) => {
      if (event.sender !== this.window?.webContents) return;
      const cast = this.casts.get(String(id));
      if (!cast) return;
      this.drop(String(id));
      cast.viewer.push({type: 'stopped', reason: '画面中断了，请重新打开这个实例'});
    };
    ipcMain.on('lan-cast:signal', this.onSignal);
    ipcMain.on('lan-cast:ended', this.onEnded);
  }
  contentsOf(instanceId) {
    const runtime = this.controller.runtimes.get(instanceId), contents = runtime?.view?.webContents;
    return runtime?.status === 'running' && contents && !contents.isDestroyed() ? contents : null;
  }
  ensure() {
    if (this.window && !this.window.isDestroyed()) return this.ready;
    const window = this.window = new BrowserWindow({
      show: false, width: 320, height: 240, skipTaskbar: true, focusable: false,
      webPreferences: {preload: path.join(__dirname, 'lan-cast-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false, partition: 'facet-lan-cast'}
    });
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({action: 'deny'}));
    contents.on('will-navigate', event => event.preventDefault());
    contents.setWebRTCIPHandlingPolicy('default');
    contents.session.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'display-capture' || permission === 'media'));
    contents.session.setDisplayMediaRequestHandler((request, callback) => {
      const frame = this.target;
      // Only the casting page itself, and only while the main process has named a page to show.
      if (!frame || frame.isDestroyed?.() || request.frame?.frameTreeNodeId !== contents.mainFrame.frameTreeNodeId) { try { callback({}); } catch {} return; }
      callback({video: frame, audio: frame, enableLocalEcho: false});
    });
    window.on('closed', () => { if (this.window === window) { this.window = null; this.ready = null; this.dropAll(); } });
    this.ready = window.loadFile(path.join(__dirname, '../renderer/lan-cast.html'));
    return this.ready;
  }
  run(code, gesture = false) {
    const window = this.window;
    if (!window || window.isDestroyed()) return Promise.reject(Error('画面转发页面不可用'));
    return window.webContents.executeJavaScript(code, gesture);
  }
  // One at a time: the page that is handed over is named in a single shared slot.
  start(viewer, instanceId) {
    const work = this.queue.catch(() => {}).then(() => this.begin(viewer, String(instanceId)));
    this.queue = work.catch(() => {});
    return work;
  }
  // Resolves when test() is false, on one of the page's events or after the time limit, whichever comes first.
  until(contents, test) {
    if (!test()) return Promise.resolve();
    return new Promise(resolve => {
      const events = ['did-navigate', 'did-stop-loading', 'destroyed'];
      const finish = () => { clearTimeout(timer); for (const name of events) contents.removeListener(name, check); resolve(); };
      const check = () => { if (!test()) finish(); };
      const timer = setTimeout(finish, START_TIMEOUT_MS);
      for (const name of events) contents.on(name, check);
    });
  }
  // Two things can keep a picture from ever starting, and both are dealt with here, within a few seconds at most.
  //   - A new tab starts on the local seed page and then goes to its address. That step replaces its main frame,
  //     and a picture asked for from the frame that goes away never starts.
  //   - A tab opened while its instance is not on screen has never been given its size by the system, so there is
  //     nothing to take a picture of. It is shown once for a moment and hidden again; after that it draws like any
  //     other tab that is not on screen. While shown it is parked at the right edge of the window with a single
  //     column of pixels inside: a view that lies wholly outside the window is not shown by the system at all.
  async prepare(view) {
    const contents = view.webContents, alive = () => !contents.isDestroyed();
    await this.until(contents, () => alive() && contents.isLoadingMainFrame() && STARTING_PAGE.test(contents.mainFrame.url));
    if (!alive() || view.getVisible() || this.sized.has(contents)) { if (alive()) this.sized.add(contents); return; }
    await this.until(contents, () => alive() && contents.isLoadingMainFrame());
    if (!alive()) return;
    this.sized.add(contents);
    if (!view.getVisible()) {
      const bounds = view.getBounds(), [width] = this.controller.window.getContentSize();
      const parked = {x: width - 1, y: bounds.y, width: bounds.width, height: bounds.height};
      view.setBounds(parked);
      view.setVisible(true);
      await new Promise(resolve => setTimeout(resolve, 150));
      if (!alive()) return;
      const now = view.getBounds();
      // If the application placed the view itself in the meantime, it stays where the application put it.
      if (now.x === parked.x && now.y === parked.y && now.width === parked.width && now.height === parked.height) { view.setVisible(false); view.setBounds(bounds); }
    }
    require('./background-rendering.cjs').resume(contents);
  }
  async begin(viewer, instanceId) {
    let contents = this.contentsOf(instanceId);
    if (!contents) throw Error('实例没有在运行');
    // The instance may move to yet another tab while its new tab loads; the picture is taken from the one it ends on.
    for (let i = 0; i < 5; i++) {
      await this.prepare(this.controller.runtimes.get(instanceId).view);
      const now = this.contentsOf(instanceId);
      if (!now) throw Error('实例没有在运行');
      if (now === contents) break;
      contents = now;
    }
    await this.ensure();
    if (viewer.closed) return;
    this.drop(viewer.id);
    this.casts.set(viewer.id, {viewer, instanceId, contents});
    this.target = contents.mainFrame;
    let timer;
    try {
      await Promise.race([
        this.run(`castStart(${JSON.stringify(viewer.id)})`, true),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('等待画面超时')), START_TIMEOUT_MS); })
      ]);
    } catch (error) {
      if (this.casts.get(viewer.id)?.contents === contents) this.drop(viewer.id);
      try { this.controller.workspace?.log('application', '手机访问：取得实例画面失败：' + String(error?.message || error).slice(0, 200), 'WARN', instanceId); } catch {}
      // A request that never answers would hold up every later one; the casting page is started afresh.
      if (error?.message === '等待画面超时') this.reset();
      throw Error('无法取得这个实例的画面');
    } finally {
      clearTimeout(timer);
      this.target = null;
    }
  }
  // Closes the casting page; phones that were being served are told so they can ask again.
  reset() {
    const others = [...this.casts.values()];
    this.close();
    for (const cast of others) cast.viewer.push({type: 'stopped', reason: '画面中断了，请重新打开这个实例'});
  }
  signal(viewerId, data) {
    if (!this.casts.has(viewerId)) return;
    this.run(`castSignal(${JSON.stringify(viewerId)},${JSON.stringify(data)})`).catch(() => {});
  }
  // Ends the bookkeeping of one cast. A page that no phone is using any more stops being treated as the page in use.
  drop(viewerId) {
    const cast = this.casts.get(viewerId);
    if (!cast) return false;
    this.casts.delete(viewerId);
    if (![...this.casts.values()].some(other => other.contents === cast.contents)) this.inputs.release(cast.contents);
    return true;
  }
  dropAll() {
    for (const id of [...this.casts.keys()]) this.drop(id);
  }
  // What the phone does in the picture is done on the page it is watching. Returns false when nothing was done.
  input(viewerId, message) {
    const cast = this.casts.get(viewerId);
    return cast ? this.inputs.apply(cast.contents, message) : false;
  }
  // Back, forward, reload and going to an address use the application's own entries, with the same limits as its address bar.
  async navigate(viewerId, action, url) {
    const cast = this.casts.get(viewerId);
    if (!cast) throw Error('请先打开一个实例');
    if (action === 'go') { await this.controller.navigate(cast.instanceId, url); return; }
    if (!['back', 'forward', 'reload'].includes(action)) throw Error('不认识的操作');
    await this.controller.action(cast.instanceId, action);
  }
  // What the phone shows around the picture: where the page is and whether it can go back or forward.
  page(viewerId) {
    const contents = this.casts.get(viewerId)?.contents;
    if (!contents || contents.isDestroyed()) return null;
    const url = contents.getURL(), history = contents.navigationHistory;
    return {url: STARTING_PAGE.test(url) ? '' : url, title: contents.getTitle(), back: history.canGoBack(), forward: history.canGoForward(), loading: contents.isLoading()};
  }
  stop(viewerId) {
    if (!this.drop(viewerId)) return;
    this.run(`castStop(${JSON.stringify(viewerId)})`).catch(() => {});
    if (!this.casts.size) this.close();
  }
  // After instances change: follow an instance to the tab it now shows, and end casts of instances that stopped.
  refresh() {
    for (const [id, cast] of this.casts) {
      const contents = this.contentsOf(cast.instanceId);
      if (contents === cast.contents) continue;
      // If the new tab cannot be shown the phone is told, rather than left with a frozen picture.
      if (contents) this.start(cast.viewer, cast.instanceId).then(() => cast.viewer.pageChanged?.(), error => cast.viewer.push({type: 'stopped', reason: error.message}));
      else {
        this.stop(id);
        cast.viewer.push({type: 'stopped', reason: '这个实例已经停止'});
      }
    }
  }
  close() {
    const window = this.window;
    this.window = null;
    this.ready = null;
    this.dropAll();
    if (window && !window.isDestroyed()) window.destroy();
  }
  dispose() {
    ipcMain.removeListener('lan-cast:signal', this.onSignal);
    ipcMain.removeListener('lan-cast:ended', this.onEnded);
    this.close();
  }
}
// Creates the entry and its casting side for this controller and starts the entry when it was left switched on.
// Returns the function that shuts both down. host is only given by tests, which stay on the loopback address.
function installLanAccess(controller, dir, {host} = {}) {
  const {LanAccess, loadSettings} = require('./lan-access.cjs');
  const file = path.join(dir, 'lan-access.json'), log = (text, level = 'INFO') => { try { controller.workspace.log('application', text, level); } catch {} };
  let settings;
  try { settings = loadSettings(file); }
  catch (error) { log(error.message + '；手机访问保持关闭', 'WARN'); settings = {enabled: false}; }
  const cast = new LanCast(controller);
  const access = new LanAccess({file, settings, instances: () => instanceList(controller), cast, log, onViewers: () => controller.emit(), ...(host ? {host} : {})});
  controller.lanAccess = access;
  if (access.settings.enabled) access.start().catch(error => log(error.message, 'WARN')).finally(() => { if (controller.lanAccess === access) controller.emit(); });
  return async () => {
    if (controller.lanAccess === access) controller.lanAccess = null;
    try { await access.stop(); } catch {}
    cast.dispose();
  };
}
module.exports = {LanCast, instanceList, installLanAccess};
