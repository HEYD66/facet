'use strict';
// 手机访问的画面转发：一个不显示的内部页面取得实例页面的画面和声音，再用 WebRTC 直接发给手机。
//   - 取哪个页面由主进程决定：内部页面请求画面时，这里把指定实例当前标签页的画面和声音交给它。
//   - 转发期间，这个实例的声音不在电脑上播放。
//   - 手机在看的时候，实例的页面按手机屏幕的大小排版（viewer.view，见 controller.setRemoteViewport），手机离开后恢复。
//   - 手机在画面上的点按、滑动、打字，做在它正在看的那个页面上（见 lan-input.cjs）；后退、前进、刷新和
//     输地址走应用自己的入口，地址只能是 http/https 网页。
//   - 内部页面只加载应用自带的文件，不能跳转，不能开新窗口。它要和手机直接通信，所以是唯一
//     使用默认 WebRTC 策略的页面；实例页面的防旁路策略不变。
const {BrowserWindow, ipcMain, screen} = require('electron');
const path = require('node:path');
const {LanInput} = require('./lan-input.cjs');

const START_TIMEOUT_MS = 8000;
async function withTimeout(work, delay = START_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('等待画面超时')), delay);
    })]);
  } finally { clearTimeout(timer); }
}
// What a tab shows before its first real page: nothing yet, or the seed page every tab is prepared on.
const STARTING_PAGE = /^(?:|about:blank|file:.*\/renderer\/seed\.html(?:[?#].*)?)$/;

// What the phone lists: every instance with its state and, while it runs, the title of its current page.
function instanceList(controller) {
  return controller.store.list().map(item => {
    const runtime = controller.runtimes.get(item.id), contents = runtime?.view?.webContents;
    const running = runtime?.status === 'running' && contents && !contents.isDestroyed();
    const node = item.network?.mode === 'direct' ? '本机 IP 直连' : String(item.network?.nodeName || '未选择节点');
    return {id: item.id, name: item.name, status: runtime?.status || 'stopped', node, title: running ? contents.getTitle() : ''};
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
    this.starting = new Map();
    this.queuedStarts = new Map();
    this.preparing = null;
    this.serial = 0;
    this.onSignal = (event, id, data) => {
      const cast = this.casts.get(String(id));
      if (event.sender !== this.window?.webContents || !cast || cast.replacing || !data || data.n !== cast.n) return;
      cast.viewer.send(data);
    };
    // The page reports a connection that failed or a source that went away; the phone is told and may ask again.
    this.onEnded = (event, id, n) => {
      if (event.sender !== this.window?.webContents) return;
      const cast = this.casts.get(String(id));
      if (!cast || cast.replacing || n !== cast.n) return;
      this.stop(String(id));
      cast.viewer.push({type: 'stopped', reason: '画面中断了，请重新打开这个实例'});
    };
    ipcMain.on('lan-cast:signal', this.onSignal);
    ipcMain.on('lan-cast:ended', this.onEnded);
  }
  contentsOf(instanceId) {
    const runtime = this.controller.runtimes.get(instanceId), contents = runtime?.view?.webContents;
    return runtime?.status === 'running' && contents && !contents.isDestroyed() ? contents : null;
  }
  // One WebContents has just one layout. Keep the first viewer in charge
  // across rotations and tab switches, so two screen sizes cannot alternate.
  layoutOwner(instanceId) {
    let owner;
    for (const cast of this.casts.values()) {
      if (cast.instanceId === instanceId && (!owner || cast.order < owner.order)) owner = cast;
    }
    return owner;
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
    const id = String(instanceId);
    // Queued requests for one viewer all read viewer.view when they begin.
    // Starting each of them would renegotiate the same final picture repeatedly.
    const queued = this.queuedStarts.get(viewer.id);
    if (queued?.viewer === viewer && queued.id === id) return queued.work;
    const previous = this.casts.get(viewer.id);
    if (previous) previous.replacing = true;
    this.starting.set(id, (this.starting.get(id) || 0) + 1);
    const request = {viewer, id};
    this.queuedStarts.set(viewer.id, request);
    const work = request.work = this.queue.catch(() => {}).then(async () => {
      if (this.queuedStarts.get(viewer.id) !== request) return false;
      this.queuedStarts.delete(viewer.id);
      this.preparing = request;
      try {
        if (await this.begin(request)) return true;
      } catch (error) {
        if (!request.cancelled && !this.queuedStarts.has(viewer.id)) throw error;
      } finally {
        this.preparing = null;
        // A failure before castStart (including a vanished tab) must also
        // release the previous picture and undo any requested phone layout.
        if (!request.ready) {
          if (!this.queuedStarts.has(viewer.id) && this.casts.has(viewer.id)) this.stop(viewer.id);
          else if (request.sized) this.restoreLater(id);
          if (!this.casts.size && !this.queuedStarts.size) this.close();
        }
      }
      return false;
    }).finally(() => {
      const left = (this.starting.get(id) || 1) - 1;
      if (left > 0) this.starting.set(id, left); else this.starting.delete(id);
    });
    this.queue = work.catch(() => {});
    return work;
  }
  // After the last phone left an instance, its pages go back to the size they have on the computer. This waits its
  // turn behind pictures that are being started, and does nothing if a phone has come (back) to the instance by then.
  restoreLater(instanceId) {
    this.queue = this.queue.catch(() => {}).then(() => {
      if (this.starting.has(instanceId) || [...this.casts.values()].some(cast => cast.instanceId === instanceId)) return;
      return this.fitPhone(instanceId, null);
    }).catch(() => {});
  }
  // Resolves when test() is false, on one of the page's events or after the time limit, whichever comes first.
  until(contents, test, request) {
    if (!test()) return Promise.resolve();
    return new Promise(resolve => {
      const events = ['did-navigate', 'did-stop-loading', 'destroyed'];
      const finish = () => { clearTimeout(timer); request.wake = null; for (const name of events) contents.removeListener(name, check); resolve(); };
      const check = () => { if (!test()) finish(); };
      const timer = setTimeout(finish, START_TIMEOUT_MS);
      request.wake = finish;
      for (const name of events) contents.on(name, check);
    });
  }
  // Two things can keep a picture from ever starting, and both are dealt with here, within a few seconds at most.
  //   - A new tab starts on the local seed page and then goes to its address. That step replaces its main frame,
  //     and a picture asked for from the frame that goes away never starts.
  //     (A page that is already on a web address and leaves for another one needs no such care: the picture starts
  //     on the page that is still shown and follows it. Measured on 2026-12-02 with answers after 0.1 to 0.7 s.)
  //   - A tab opened while its instance is not on screen has never been given its size by the system, so there is
  //     nothing to take a picture of. It is shown once for a moment and hidden again; after that it draws like any
  //     other tab that is not on screen. While shown it is parked at the right edge of the window with a single
  //     column of pixels inside: a view that lies wholly outside the window is not shown by the system at all.
  async prepare(view, instanceId, request) {
    const contents = view.webContents, alive = () => !contents.isDestroyed();
    await this.until(contents, () => alive() && contents.isLoadingMainFrame() && STARTING_PAGE.test(contents.mainFrame.url), request);
    if (request.cancelled) return;
    if (!alive() || view.getVisible() || this.sized.has(contents)) { if (alive()) this.sized.add(contents); return; }
    await this.until(contents, () => alive() && contents.isLoadingMainFrame(), request);
    if (!alive() || request.cancelled) return;
    this.sized.add(contents);
    await this.settle(view, instanceId);
    if (!alive()) return;
    require('./background-rendering.cjs').resume(contents);
  }
  // Whether the application itself is showing this instance's page right now (as the current instance, or in the grid).
  displayed(instanceId) {
    const controller = this.controller;
    return !!controller.grid || controller.activeId === instanceId && !!controller.bounds;
  }
  // A view that is not on screen gets its size from the system only when it is shown. It is shown for a moment,
  // parked at the right edge of the window with a single column of pixels inside, and hidden again. Calls are made
  // one after another (see start() and restoreLater()), so two of them never hold the same view at once.
  async settle(view, instanceId) {
    const contents = view?.webContents;
    if (!contents || contents.isDestroyed() || view.getVisible() || this.displayed(instanceId)) return;
    const bounds = view.getBounds(), [width] = this.controller.window.getContentSize();
    const parked = {x: width - 1, y: bounds.y, width: bounds.width, height: bounds.height};
    view.setBounds(parked);
    view.setVisible(true);
    await new Promise(resolve => setTimeout(resolve, 150));
    if (contents.isDestroyed()) return;
    // If the application started to show the instance in the meantime, the view is left exactly as the application
    // placed it. Otherwise it is hidden again, whatever happened to its position.
    if (this.displayed(instanceId)) return;
    const now = view.getBounds();
    view.setVisible(false);
    if (now.x === parked.x && now.y === parked.y && now.width === parked.width && now.height === parked.height) view.setBounds(bounds);
  }
  async begin(request) {
    const {viewer, id: instanceId} = request;
    // The phone may have left, or gone on to another instance, while this was waiting its turn or getting the
    // page ready. Then no picture is started, and the page does not keep the phone's size.
    const wanted = () => !request.cancelled && !viewer.closed && (viewer.watching === undefined || viewer.watching === instanceId);
    if (!wanted()) return;
    let contents = this.contentsOf(instanceId);
    if (!contents) throw Error('实例没有在运行');
    // The page is given the size of the phone's screen before the picture starts, so the first frame already fits.
    request.sized = true;
    const layoutSize = () => (this.layoutOwner(instanceId)?.viewer || viewer).view;
    let size = layoutSize();
    await this.fitPhone(instanceId, size, true);
    // The instance may move to yet another tab while its new tab loads; the picture is taken from the one it ends on.
    for (let i = 0; i < 5; i++) {
      if (!wanted()) return;
      const view = this.controller.runtimes.get(instanceId)?.view;
      if (!view || view.webContents.isDestroyed()) throw Error('实例没有在运行');
      await this.prepare(view, instanceId, request);
      if (!wanted()) return;
      await withTimeout(this.ensure());
      if (!wanted()) return;
      const now = this.contentsOf(instanceId);
      if (!now) throw Error('实例没有在运行');
      if (now === contents && size === layoutSize()) break;
      if (i === 4) throw Error('页面正在切换，请重新打开实例');
      contents = now;
      size = layoutSize();
      await this.fitPhone(instanceId, size, true);
    }
    const order = this.casts.get(viewer.id)?.order ?? this.serial + 1;
    this.drop(viewer.id, true);
    const pixels = this.pixels(instanceId);
    const runtime = this.controller.runtimes.get(instanceId);
    const tile = runtime.viewportTiled ? runtime.view.getBounds() : null;
    const cast = {viewer, instanceId, order, contents, pixels, tile, grid: !!this.controller.grid, n: ++this.serial, ready: false};
    request.capturing = true;
    this.casts.set(viewer.id, cast);
    this.target = contents.mainFrame;
    try {
      const live = await withTimeout(this.run(`castStart(${JSON.stringify(viewer.id)},${pixels.width},${pixels.height},${cast.n})`, true));
      if (!live || !wanted() || this.casts.get(viewer.id) !== cast) return;
      request.ready = cast.ready = true;
      if (this.casts.size > 1) this.layoutChanged();
      return true;
    } catch (error) {
      if (this.casts.get(viewer.id) === cast) this.drop(viewer.id, true);
      // A request that never answers would hold up every later one; the casting page is started afresh.
      if (error?.message === '等待画面超时') this.reset();
      if (!wanted()) return;
      try { this.controller.workspace?.log('application', '手机访问：取得实例画面失败', 'WARN', instanceId); } catch {}
      throw Error('无法取得这个实例的画面');
    } finally {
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
  // keepSize: the same phone goes on with this instance at once (another tab, a fresh picture), so its pages keep the phone's size.
  drop(viewerId, keepSize = false) {
    const cast = this.casts.get(viewerId);
    if (!cast) return false;
    const wasOwner = this.layoutOwner(cast.instanceId) === cast;
    this.casts.delete(viewerId);
    const others = [...this.casts.values()];
    if (!others.some(other => other.contents === cast.contents)) this.inputs.release(cast.contents);
    if (!keepSize && wasOwner) {
      const next = this.layoutOwner(cast.instanceId);
      if (!next) this.restoreLater(cast.instanceId);
      else if (this.window && !next.replacing) this.viewport(next.viewer.id);
    }
    return true;
  }
  // The size of the instance's page on this computer in real pixels. The picture is asked for at exactly this size:
  // asked for more, the browser raises the pixel ratio of the page being shown (up to twice) to deliver it, and the
  // page can see that. An instance must not look different to a site because a phone is watching.
  pixels(instanceId) {
    const bounds = this.controller.runtimes.get(instanceId)?.view?.getBounds() || {width: 0, height: 0};
    let scale = 1;
    try { scale = screen.getDisplayMatching(this.controller.window.getBounds()).scaleFactor || 1; } catch {}
    return {width: Math.max(2, Math.round(bounds.width * scale)), height: Math.max(2, Math.round(bounds.height * scale))};
  }
  // Lays the instance's pages out at the size of the phone's screen (size = {width, height}), or back to normal (null).
  // A page that is not shown on the computer takes the new size only after settle().
  async fitPhone(instanceId, size, force = false) {
    const view = this.controller.runtimes.get(instanceId)?.view;
    if (!view) return;
    const before = view.getBounds();
    try { this.controller.setRemoteViewport?.(instanceId, size || null, {force}); } catch { return; }
    // Wait for the tab's previous grid or startup override to follow the
    // new size before asking Chromium for the first frame.
    const runtime = this.controller.runtimes.get(instanceId);
    if (runtime?.viewportWork) await withTimeout(runtime.viewportWork);
    if (runtime?.view !== view || view.webContents.isDestroyed()) return;
    const after = view.getBounds();
    if (after.width !== before.width || after.height !== before.height) {
      this.inputs.invalidateSize(view.webContents);
      await this.settle(view, instanceId);
    }
  }
  // The phone was turned, or its owner chose another text size. The picture is stopped first and asked for again
  // at the new size, so that it is never asked for larger than the page is (see pixels()).
  viewport(viewerId) {
    const cast = this.casts.get(viewerId);
    if (!cast || this.queuedStarts.has(viewerId)) return;
    // During preparation begin() already picks up a newer viewer.view
    // before asking for media. Don't negotiate that picture twice.
    const request = this.preparing;
    if (request?.viewer === cast.viewer && !request.capturing && !request.cancelled) return;
    this.run(`castStop(${JSON.stringify(viewerId)})`).catch(() => {});
    // start() gives the page its new size before it asks for the picture again.
    this.start(cast.viewer, cast.instanceId).then(ok => { if (ok) cast.viewer.pageChanged?.(); }, error => cast.viewer.push({type: 'stopped', reason: error.message}));
  }
  dropAll() {
    for (const id of [...this.casts.keys()]) this.drop(id);
  }
  // What the phone does in the picture is done on the page it is watching. Returns false when nothing was done.
  input(viewerId, message) {
    const cast = this.casts.get(viewerId);
    // Some older viewers omit the picture number. Still require live
    // ownership, both on receipt and when the page's input queue drains.
    if (!cast || (message?.n !== undefined && message.n !== cast.n)) return false;
    const current = () => this.casts.get(viewerId) === cast && cast.ready && !cast.replacing &&
      !cast.viewer.closed && this.contentsOf(cast.instanceId) === cast.contents;
    return current() && this.inputs.apply(cast.contents, message, current, cast.tile);
  }
  // Back, forward, reload and going to an address use the application's own entries, with the same limits as its address bar.
  async navigate(viewerId, action, url) {
    const cast = this.casts.get(viewerId);
    if (!cast) throw Error('请先打开一个实例');
    if (action === 'go') { await this.controller.navigate(cast.instanceId, url); return; }
    if (!['back', 'forward', 'reload'].includes(action)) throw Error('不认识的操作');
    await this.controller.action(cast.instanceId, action);
  }
  // For the phone's own pages: the tabs of an instance and the web pages its current tab has been on lately.
  tabs(instanceId) {
    const item = this.controller.store.list().find(row => row.id === instanceId);
    if (!item) return null;
    const web = url => /^https?:/i.test(String(url || '')) ? String(url) : '';
    const {tabs} = require('./browser-tabs.cjs').snapshot(item, this.controller.runtimes.get(instanceId));
    const recent = [], contents = this.contentsOf(instanceId);
    try {
      for (const entry of [...(contents?.navigationHistory.getAllEntries() || [])].reverse()) {
        if (web(entry.url) && !recent.some(row => row.url === entry.url)) recent.push({url: entry.url, title: String(entry.title || '').slice(0, 120)});
        if (recent.length >= 8) break;
      }
    } catch {}
    return {tabs: tabs.slice(0, 100).map(tab => ({id: tab.id, title: String(tab.title || '').slice(0, 120), url: web(tab.url), active: !!tab.active, loading: !!tab.loading})), recent};
  }
  // Tabs are switched, closed and opened through the application's own entries, as from its tab strip.
  async tab(instanceId, action, {tabId = '', url = ''} = {}) {
    if (!this.contentsOf(instanceId)) throw Error('请先启动实例');
    if (action === 'new') await this.controller.newTab(instanceId, url ? {url, active: true} : {active: true});
    else if (action === 'activate') await this.controller.activateTab(instanceId, tabId);
    else if (action === 'close') await this.controller.closeTab(instanceId, tabId);
    else throw Error('不认识的操作');
  }
  // Starts going to an address in the instance's current tab; the phone watches the page arrive.
  async open(instanceId, url) {
    if (!this.contentsOf(instanceId)) throw Error('请先启动实例');
    this.controller.navigate(instanceId, url).catch(() => {});
  }
  // What the phone shows around the picture: where the page is and whether it can go back or forward.
  page(viewerId) {
    const contents = this.casts.get(viewerId)?.contents;
    if (!contents || contents.isDestroyed()) return null;
    const url = contents.getURL(), history = contents.navigationHistory;
    return {url: STARTING_PAGE.test(url) ? '' : url, title: contents.getTitle(), back: history.canGoBack(), forward: history.canGoForward(), loading: contents.isLoading()};
  }
  stop(viewerId) {
    this.queuedStarts.delete(viewerId);
    if (this.preparing?.viewer.id === viewerId) {
      this.preparing.cancelled = true;
      this.preparing.wake?.();
    }
    if (!this.drop(viewerId)) return;
    this.run(`castStop(${JSON.stringify(viewerId)})`).catch(() => {});
    if (!this.casts.size) this.close();
  }
  // Geometry-only changes need no instance snapshot and are not announced
  // to the phone list. Only reconsider active video sources after layout.
  layoutChanged() {
    if (!this.casts.size) return;
    clearTimeout(this.layoutTimer);
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null;
      this.refresh();
    }, 80);
    this.layoutTimer.unref?.();
  }
  // After instances change: follow an instance to the tab it now shows, and end casts of instances that stopped.
  refresh() {
    for (const [id, cast] of this.casts) {
      const contents = this.contentsOf(cast.instanceId);
      if (cast.replacing && contents) continue;
      if (contents === cast.contents) {
        // Same page, but its size on this computer changed (window resized, shown in another layout): the picture is
        // asked for again at the new size.
        const now = this.pixels(cast.instanceId);
        if (cast.grid !== !!this.controller.grid || now.width !== cast.pixels.width || now.height !== cast.pixels.height) this.viewport(id);
        continue;
      }
      // If the new tab cannot be shown the phone is told, rather than left with a frozen picture.
      if (contents) this.start(cast.viewer, cast.instanceId).then(ok => { if (ok) cast.viewer.pageChanged?.(); }, error => cast.viewer.push({type: 'stopped', reason: error.message}));
      else {
        this.stop(id);
        cast.viewer.push({type: 'stopped', reason: '这个实例已经停止'});
      }
    }
  }
  close() {
    clearTimeout(this.layoutTimer);
    this.layoutTimer = null;
    const window = this.window;
    this.window = null;
    this.ready = null;
    this.dropAll();
    if (window && !window.isDestroyed()) window.destroy();
  }
  dispose() {
    this.queuedStarts.clear();
    if (this.preparing) this.stop(this.preparing.viewer.id);
    ipcMain.removeListener('lan-cast:signal', this.onSignal);
    ipcMain.removeListener('lan-cast:ended', this.onEnded);
    this.close();
  }
}
// Creates the entry and its casting side for this controller and starts the entry when it was left switched on.
// Returns the function that shuts both down. host and allowLoopback are only given by tests, which stay on the
// loopback address and serve their sites from it (allowLoopback lets the phone's own pages reach 127.0.0.1).
function installLanAccess(controller, dir, {host, allowLoopback = false} = {}) {
  const {LanAccess, loadSettings} = require('./lan-access.cjs');
  const file = path.join(dir, 'lan-access.json'), log = (text, level = 'INFO') => { try { controller.workspace.log('application', text, level); } catch {} };
  let settings;
  try { settings = loadSettings(file); }
  catch (error) { log(error.message + '；手机访问保持关闭', 'WARN'); settings = {enabled: false}; }
  const cast = new LanCast(controller);
  const access = new LanAccess({file, settings, instances: () => instanceList(controller), cast, log, onViewers: () => controller.emit(), ...(host ? {host} : {})});
  // 手机原生网页：每个「实例 + 网站」一个端口，端口记录存在 lan-web-ports.json，换了手机也不变。
  const {LanWeb} = require('./lan-web.cjs');
  access.web = new LanWeb({controller, file: path.join(dir, 'lan-web-ports.json'), keyMatches: header => access.keyMatches(header), lanPort: () => access.settings.port, log, allowLoopback: allowLoopback === true, ...(host ? {host} : {})});
  controller.lanAccess = access;
  if (access.settings.enabled) access.start().catch(error => log(error.message, 'WARN')).finally(() => { if (controller.lanAccess === access) controller.emit(); });
  return async () => {
    if (controller.lanAccess === access) controller.lanAccess = null;
    try { await access.stop(); } catch {}
    cast.dispose();
  };
}
module.exports = {LanCast, instanceList, installLanAccess};
