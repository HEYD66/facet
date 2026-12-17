'use strict';
// 手机访问（局域网）：打开开关后，在本机开一个网页入口。同一局域网里的手机用浏览器打开千面给出的地址，
// 就能看到正在运行的实例，并通过 lan-cast.cjs 收到实例的实时画面和声音。
//
// 入口的规矩：
//   - 默认关闭；关闭时不监听任何端口。
//   - 只接受私有网段（家里的局域网）和本机的来访地址，Host 也必须是 IP 字面量，域名一律拒绝。
//   - 每个请求都要带访问密钥：在地址里（k 参数），或在上次访问存下的 HttpOnly Cookie 里；没有密钥的设备进不来。
//   - 手机能做的事是一张固定的名单（见 docs/LAN-ACCESS.md）：看画面、在画面里操作、让正在运行的实例打开地址和
//     管标签页、保存常用站点。不能启动或停止实例，不提供本地控制 API 的任何能力。
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VERSION = 1;
const COOKIE = 'facet_lan';
const MIN_PORT = 20000;
const MAX_PORT = 49000;
const MAX_VIEWERS = 4;
const MAX_INPUTS_PER_SECOND = 300;
const VIEWER_DIR = path.join(__dirname, '../lan-viewer');
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'],
  '/viewer.css': ['viewer.css', 'text/css; charset=utf-8']
};
const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; connect-src 'self' ws:; media-src 'self' blob: mediastream:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
};

const randomKey = () => crypto.randomBytes(18).toString('base64url');
const validPort = value => { const port = Number(value); return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null; };
// The shortcuts on the phone's home page until the user edits them.
const DEFAULT_SITES = [
  {name: 'YouTube', url: 'https://www.youtube.com/'},
  {name: 'Google 新闻', url: 'https://news.google.com/'},
  {name: 'BBC 中文', url: 'https://www.bbc.com/zhongwen/simp'},
  {name: 'Hacker News', url: 'https://news.ycombinator.com/'},
  {name: 'Reuters', url: 'https://www.reuters.com/'},
  {name: '维基百科', url: 'https://zh.wikipedia.org/'},
  {name: '联合早报', url: 'https://www.zaobao.com.sg/'},
  {name: 'GitHub', url: 'https://github.com/'}
];
const MAX_SITES = 40;
// How long a picture waits for a tab the same phone has just asked to open or switch to.
const PENDING_WAIT_MS = 5000;
// A web address the phone may ask an instance to open: http or https, no user name or password.
function webURL(value) {
  let text = String(value ?? '').trim();
  if (!text || text.length > 2048) return '';
  if (!/^[a-z][a-z\d+.-]*:/i.test(text)) text = 'https://' + text;
  try {
    const url = new URL(text);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}
// Shortcuts as the phone sent them or as they were saved: only complete entries are kept; null when it is not a list.
function cleanSites(value) {
  if (!Array.isArray(value)) return null;
  const sites = [];
  for (const item of value) {
    const name = String(item?.name ?? '').trim().slice(0, 24), url = webURL(item?.url);
    if (name && url && !sites.some(site => site.url === url)) sites.push({name, url});
    if (sites.length >= MAX_SITES) break;
  }
  return sites;
}
function normalizeSettings(value) {
  const input = value && typeof value === 'object' ? value : {};
  return {
    version: VERSION,
    enabled: input.enabled === true,
    port: validPort(input.port),
    key: typeof input.key === 'string' && /^[A-Za-z0-9_-]{20,100}$/.test(input.key) ? input.key : randomKey(),
    sites: cleanSites(input.sites) || DEFAULT_SITES.map(site => ({...site}))
  };
}
function loadSettings(file) {
  try { return normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch (error) {
    if (error.code !== 'ENOENT') throw Error('手机访问配置损坏，请删除 lan-access.json 后重启应用');
    return normalizeSettings(null);
  }
}
function saveSettings(file, value) {
  const next = normalizeSettings(value), temp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', {encoding: 'utf8', mode: 0o600});
  fs.renameSync(temp, file);
  return next;
}
// An IPv4-mapped IPv6 address is the IPv4 address it carries.
const plainAddress = value => { const text = String(value || ''); return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(text) ? text.slice(7) : text; };
// Loopback, the RFC 1918 ranges, link-local, and IPv6 unique-local / link-local. Everything else is the internet.
function privateAddress(value) {
  const address = plainAddress(value);
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (net.isIPv6(address)) { const text = address.toLowerCase(); return text === '::1' || /^f[cd]/.test(text) || /^fe[89ab]/.test(text); }
  return false;
}
// The addresses a phone can be told to open, most likely home network first. Adapters of virtual machines
// and containers also carry private addresses; they are listed last because a phone cannot reach them.
function lanAddresses(interfaces = os.networkInterfaces()) {
  const rows = [];
  for (const [name, list] of Object.entries(interfaces || {})) for (const item of list || []) {
    if (item.internal || item.family !== 'IPv4' || !privateAddress(item.address) || item.address.startsWith('169.254.')) continue;
    const virtual = /vethernet|wsl|hyper-v|vmware|virtualbox|docker|loopback|tailscale|zerotier|tap|tun/i.test(name);
    const rank = (virtual ? 10 : 0) + (item.address.startsWith('192.168.') ? 0 : item.address.startsWith('10.') ? 1 : 2);
    rows.push({name, address: item.address, virtual, rank});
  }
  return rows.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name)).map(({rank, ...row}) => row);
}
function sameText(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}
// Browsers hide local addresses in ICE candidates behind random ".local" names that the other side often
// cannot resolve. Both sides are already talking to each other over this server, so the name is replaced
// with the address the connection really uses.
function rewriteCandidate(data, address) {
  const candidate = data?.candidate;
  if (!candidate || typeof candidate.candidate !== 'string' || !net.isIP(plainAddress(address))) return data;
  const parts = candidate.candidate.split(' ');
  if (parts.length < 8 || !/\.local$/i.test(parts[4])) return data;
  parts[4] = plainAddress(address);
  return {...data, candidate: {...candidate, candidate: parts.join(' ')}};
}
function canListen(port, host) {
  return new Promise(resolve => {
    const server = net.createServer();
    const done = value => { server.removeAllListeners(); try { server.close(); } catch {} resolve(value); };
    server.once('error', () => done(false));
    server.listen({port, host}, () => done(true));
  });
}
async function choosePort(host) {
  for (let i = 0; i < 80; i++) {
    const port = MIN_PORT + Math.floor(Math.random() * (MAX_PORT - MIN_PORT + 1));
    if (await canListen(port, host)) return port;
  }
  throw Error('无法为手机访问分配端口');
}
// Why a visitor is turned away. The visitor is told on the page it gets, and the reason goes to the application log,
// so "it does not open" can be answered from either side.
const REASONS = {
  address: ['这部设备不在电脑所在的局域网里', '手机要和电脑连在同一个 Wi-Fi 或局域网，并且访问这个地址时不能走代理或 VPN。'],
  host: ['地址不对', '请用电脑上千面「应用设置 → 手机访问」里显示的完整地址打开：数字地址加端口，不能用域名。'],
  nokey: ['地址里没有访问密钥', '请扫描电脑上千面「应用设置 → 手机访问」里的二维码，或输入那里显示的完整地址，包括 ?k= 后面的一段。'],
  badkey: ['访问密钥不对', '密钥可能已经更换。请重新扫描电脑上千面「应用设置 → 手机访问」里的二维码。'],
  page: ['没有这个页面', '请扫描电脑上千面「应用设置 → 手机访问」里的二维码。']
};
const DENIED_HEADERS = {...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"};
function deniedPage(reason) {
  const [title, advice] = REASONS[reason] || REASONS.page;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>千面 · 手机访问</title><body style="font:16px/1.6 system-ui,sans-serif;margin:32px;color:#222"><h1 style="font-size:20px">无法打开：${title}</h1><p>${advice}</p></body></html>`;
}
// The page's own files are asked for with the key in their address as well, for browsers that keep no cookies.
function keyedPage(body, key) {
  return String(body).replace('href="/viewer.css"', `href="/viewer.css?k=${key}"`).replace('src="/viewer.js"', `src="/viewer.js?k=${key}"`);
}

// The size a phone asks its pages to be laid out at, in page pixels. Anything unusable counts as "no wish".
function cleanView(value) {
  const width = Number(value?.width), height = Number(value?.height);
  return Number.isFinite(width) && Number.isFinite(height) && width >= 240 && width <= 4000 && height >= 240 && height <= 4000 ? {width: Math.round(width), height: Math.round(height)} : null;
}

// instances(): [{id, name, status, title}] for the list shown on the phone.
// cast: {start(viewer, instanceId), signal(viewerId, data), stop(viewerId)}; viewer = {id, localAddress, remoteAddress, send(data), end(reason)}.
// web: 手机原生网页（lan-web.cjs 的 LanWeb），{open(instanceId, url, phoneHost), close(), dropSockets()}；没有时只能看画面。
class LanAccess {
  constructor({file, settings, instances = () => [], cast = null, web = null, host = '0.0.0.0', interfaces = () => os.networkInterfaces(), log = () => {}, onViewers = () => {}} = {}) {
    this.file = file;
    this.settings = normalizeSettings(settings);
    this.instances = instances;
    this.cast = cast;
    this.web = web;
    this.host = host;
    this.interfaces = interfaces;
    this.log = log;
    // Called when a phone connects or leaves, so the settings card can show how many are connected.
    this.onViewers = onViewers;
    this.server = null;
    this.sockets = null;
    this.viewers = new Map();
    this.listening = false;
    this.error = '';
    this.timer = null;
    this.denials = new Map();
    this.pages = null;
  }
  // What the settings card needs. The key is only handed out inside the addresses, and those only exist while the entry is open.
  uiSnapshot() {
    const {enabled, port, key} = this.settings;
    return {
      enabled, running: this.listening, port, error: this.error, viewers: this.viewers.size,
      addresses: this.listening ? lanAddresses(this.interfaces()).map(row => ({...row, url: `http://${row.address}:${port}/?k=${key}`})) : []
    };
  }
  async save(patch = {}) {
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw Error('手机访问开关无效');
    const next = normalizeSettings({...this.settings, enabled: patch.enabled === undefined ? this.settings.enabled : patch.enabled});
    if (patch.regenerateKey === true) next.key = randomKey();
    const rekeyed = next.key !== this.settings.key;
    this.settings = this.file ? saveSettings(this.file, next) : next;
    // A new key ends every session opened with the old one.
    if (rekeyed) { this.dropViewers('密钥已更换，请重新扫码'); this.web?.dropSockets(); }
    if (!next.enabled) await this.stop();
    else {
      // A switch that could not be turned on is saved as off; the reason stays visible in the settings card.
      try { await this.start(); }
      catch (error) {
        const off = {...this.settings, enabled: false};
        this.settings = this.file ? saveSettings(this.file, off) : normalizeSettings(off);
        throw error;
      }
    }
    return this.uiSnapshot();
  }
  async start() {
    if (!this.settings.enabled || this.server) return this.uiSnapshot();
    this.error = '';
    try {
      if (!this.settings.port || !await canListen(this.settings.port, this.host)) {
        this.settings.port = await choosePort(this.host);
        if (this.file) this.settings = saveSettings(this.file, this.settings);
      }
      // The phone page is read once, when the entry opens: what a running application serves always fits the
      // application that is running, also while its files on disk are being replaced by a newer version.
      this.pages = Object.fromEntries(Object.entries(FILES).map(([route, [name, type]]) => [route, {type, body: fs.readFileSync(path.join(VIEWER_DIR, name))}]));
      const server = http.createServer((request, response) => this.handle(request, response));
      const {WebSocketServer} = require('ws');
      this.sockets = new WebSocketServer({noServer: true, maxPayload: 64 * 1024});
      server.on('upgrade', (request, socket, head) => this.upgrade(request, socket, head));
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({host: this.host, port: this.settings.port}, () => { server.removeListener('error', reject); resolve(); });
      });
      this.server = server;
      this.listening = true;
      this.log('手机访问已开启，端口 ' + this.settings.port);
    } catch (error) {
      this.sockets = null;
      this.pages = null;
      this.error = '手机访问启动失败：' + String(error?.message || error).replace(/[\r\n]/g, ' ').slice(0, 200);
      throw Error(this.error);
    }
    return this.uiSnapshot();
  }
  async stop() {
    const server = this.server;
    this.server = null;
    this.listening = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.dropViewers('电脑上已关闭手机访问');
    this.sockets = null;
    this.pages = null;
    try { await this.web?.close(); } catch {}
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
      this.log('手机访问已关闭');
    }
  }
  // What the phone's own pages ask for: which instance they are about, its tabs, an address to open, the shortcuts.
  // Only instances that are already running can be used: the phone cannot start or stop one.
  // Something that cannot be done is answered with a note; the phone stays where it is.
  async home(viewer, message) {
    const note = error => viewer.push({type: 'note', text: String(error?.message || '没有做成').slice(0, 200)});
    const second = Math.floor(Date.now() / 1000);
    if (viewer.second !== second) { viewer.second = second; viewer.count = 0; }
    if (++viewer.count > MAX_INPUTS_PER_SECOND) return;
    try {
      if (message.type === 'use') {
        viewer.instance = typeof message.id === 'string' && this.list().some(row => row.id === message.id) ? message.id : null;
        viewer.tabs = '';
        this.pushTabs(viewer);
      } else if (message.type === 'sites-save') {
        const sites = cleanSites(message.sites);
        if (!sites) throw Error('常用站点的内容不对');
        this.settings = this.file ? saveSettings(this.file, {...this.settings, sites}) : normalizeSettings({...this.settings, sites});
        for (const other of this.viewers.values()) other.push({type: 'sites', sites: this.settings.sites});
      } else {
        if (!viewer.instance) throw Error('请先在「我的」里选一个实例');
        if (message.type === 'open') {
          const url = webURL(message.url);
          if (!url) throw Error('仅允许不含用户名密码的 HTTP/HTTPS 网址');
          await this.cast?.open?.(viewer.instance, url);
        } else if (message.type === 'web') {
          // 手机原生打开：手机自己去这个地址，网页经所选实例转发（lan-web.cjs）。
          const url = webURL(message.url);
          if (!url) throw Error('仅允许不含用户名密码的 HTTP/HTTPS 网址');
          if (!this.web) throw Error('手机原生网页还没有准备好');
          viewer.push({type: 'goto', url: await this.web.open(viewer.instance, url, viewer.localAddress)});
          return;
        } else {
          const action = String(message.action || '');
          if (!['activate', 'close', 'new'].includes(action)) throw Error('不认识的操作');
          const url = message.url === undefined ? '' : webURL(message.url);
          if (message.url !== undefined && !url) throw Error('仅允许不含用户名密码的 HTTP/HTTPS 网址');
          await this.cast?.tab?.(viewer.instance, action, {tabId: typeof message.tabId === 'string' ? message.tabId.slice(0, 100) : '', url});
        }
        this.pushTabs(viewer);
      }
    } catch (error) { note(error); }
  }
  // Tells a phone the tabs of the instance its pages are about, when they have changed.
  pushTabs(viewer) {
    if (!viewer.instance || viewer.closed) return;
    let info = null;
    try { info = this.cast?.tabs?.(viewer.instance) || null; } catch {}
    if (!info) return;
    const text = JSON.stringify(info);
    if (text === viewer.tabs) return;
    viewer.tabs = text;
    viewer.push({type: 'tabs', id: viewer.instance, ...info});
  }
  // Tells a phone where the page it is watching is now, when that has changed.
  pushPage(viewer) {
    if (!viewer.watching || viewer.closed) return;
    let page = null;
    try { page = this.cast?.page?.(viewer.id) || null; } catch {}
    if (!page) return;
    const text = JSON.stringify(page);
    if (text === viewer.page) return;
    viewer.page = text;
    viewer.push({type: 'page', ...page});
  }
  dropViewers(reason) {
    for (const viewer of [...this.viewers.values()]) viewer.end(reason);
  }
  // Called by the application whenever instances start, stop or change title; phones get one update at most every 300 ms.
  changed() {
    if (!this.listening) return;
    // A cast follows its instance to another tab at once, or ends when the instance stops.
    try { this.cast?.refresh?.(); } catch {}
    if (!this.viewers.size || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const instances = this.list();
      for (const viewer of this.viewers.values()) { viewer.push({type: 'instances', instances}); this.pushPage(viewer); this.pushTabs(viewer); }
    }, 300);
    this.timer.unref?.();
  }
  list() {
    try { return (this.instances() || []).slice(0, 200).map(row => ({id: String(row.id), name: String(row.name || '').slice(0, 80), status: String(row.status || 'stopped'), node: String(row.node || '').slice(0, 80), title: String(row.title || '').slice(0, 120)})); }
    catch { return []; }
  }
  // 手机原生网页的端口用同一个密钥 Cookie（Cookie 不分端口，首页存下的那个各端口都收得到）。
  keyMatches(cookieHeader) {
    const cookie = cookieValue(cookieHeader, COOKIE);
    return !!cookie && !!this.settings.key && sameText(cookie, this.settings.key);
  }
  // Who is asking, by what name, and with which key.
  // Who is asking and whether they hold the key: in the address (?k=) or in the cookie from an earlier visit.
  admitted(request, url) {
    const remote = request.socket.remoteAddress;
    if (!privateAddress(remote)) return {ok: false, reason: 'address'};
    const host = /^(\d{1,3}(?:\.\d{1,3}){3}|localhost):(\d{1,5})$/.exec(String(request.headers.host || ''));
    if (!host || Number(host[2]) !== this.settings.port || (host[1] !== 'localhost' && !privateAddress(host[1]))) return {ok: false, reason: 'host'};
    const given = url.searchParams.get('k'), cookie = cookieValue(request.headers.cookie, COOKIE);
    const byKey = given !== null && sameText(given, this.settings.key), byCookie = sameText(cookie, this.settings.key);
    return {ok: true, host: host[0], authorized: byKey || byCookie, byKey, byCookie, reason: byKey || byCookie ? '' : given !== null || cookie ? 'badkey' : 'nokey'};
  }
  // One line in the application log per visitor and reason, at most every half minute.
  refused(request, reason) {
    const remote = plainAddress(request.socket.remoteAddress) || '未知地址', mark = remote + ' ' + reason, now = Date.now();
    if (now - (this.denials.get(mark) || 0) < 30000) return;
    if (this.denials.size > 200) this.denials.clear();
    this.denials.set(mark, now);
    this.log(`手机访问：没有让 ${remote} 进来（${(REASONS[reason] || REASONS.page)[0]}）`, 'WARN');
  }
  handle(request, response) {
    const deny = (status, reason) => { this.refused(request, reason); response.writeHead(status, DENIED_HEADERS); response.end(request.method === 'HEAD' ? undefined : deniedPage(reason)); };
    let url;
    try { url = new URL(request.url, 'http://facet.invalid'); } catch { return deny(400, 'page'); }
    const who = this.admitted(request, url);
    if (!who.ok) return deny(403, who.reason);
    if (request.method !== 'GET' && request.method !== 'HEAD') return deny(405, 'page');
    if (!who.authorized) return deny(403, who.reason);
    const headers = {...HEADERS};
    // The page asks this once to learn whether the browser kept the cookie; if so it takes the key out of the address bar.
    if (url.pathname === '/check') {
      response.writeHead(200, {...headers, 'content-type': 'application/json; charset=utf-8'});
      return response.end(request.method === 'HEAD' ? undefined : JSON.stringify({cookie: who.byCookie}));
    }
    const file = this.pages?.[url.pathname];
    if (!file) return deny(404, 'page');
    let {body} = file;
    // Opened with the key in the address: the page is given at once, and the key is also kept as a cookie for later
    // visits. There is no redirect to an address without the key on purpose: when a link is opened from another
    // application (a QR scanner, a chat), browsers hold back a cookie set a moment ago, and the phone would be
    // turned away although it had the right key.
    if (url.pathname === '/' && who.byKey) {
      headers['set-cookie'] = `${COOKIE}=${this.settings.key}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`;
      body = keyedPage(body, this.settings.key);
    }
    response.writeHead(200, {...headers, 'content-type': file.type});
    response.end(request.method === 'HEAD' ? undefined : body);
  }
  upgrade(request, socket, head) {
    const refuse = status => { try { socket.write(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\n\r\n`); } catch {} socket.destroy(); };
    let url;
    try { url = new URL(request.url, 'http://facet.invalid'); } catch { return refuse(400); }
    const who = this.admitted(request, url);
    if (!who.ok || !who.authorized) { this.refused(request, who.reason); return refuse(403); }
    // A page from another site must not be able to open this channel with the phone's cookie.
    if (url.pathname !== '/ws' || request.headers.origin !== 'http://' + who.host) return refuse(403);
    if (!this.sockets || this.viewers.size >= MAX_VIEWERS) return refuse(503);
    this.sockets.handleUpgrade(request, socket, head, ws => this.accept(ws, request));
  }
  accept(ws, request) {
    const viewer = {
      id: crypto.randomUUID(), watching: null, closed: false, page: '', second: 0, count: 0, view: null, instance: null, tabs: '', pending: null,
      remoteAddress: plainAddress(request.socket.remoteAddress), localAddress: plainAddress(request.socket.localAddress),
      push: message => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); },
      // What the casting page says goes to the phone; its hidden local name becomes this computer's address on the phone's network.
      send: data => viewer.push({type: 'signal', data: rewriteCandidate(data, viewer.localAddress)}),
      end: reason => { viewer.push({type: 'ended', reason: String(reason || '')}); ws.close(); },
      // Called by the casting side after the picture moved to another tab of the instance.
      pageChanged: () => this.pushPage(viewer)
    };
    this.viewers.set(viewer.id, viewer);
    const count = () => { try { this.onViewers(this.viewers.size); } catch {} };
    count();
    // Two visits to the same instance are different requests. A pending tab
    // change or a late failure from the first visit must not affect the next.
    let visit = 0;
    const leave = () => {
      visit++;
      if (viewer.watching) { viewer.watching = null; try { this.cast?.stop(viewer.id); } catch {} }
    };
    ws.on('close', () => { viewer.closed = true; leave(); this.viewers.delete(viewer.id); count(); });
    ws.on('error', () => {});
    ws.on('message', async raw => {
      let message;
      try { message = JSON.parse(String(raw)); } catch { return; }
      if (!message || typeof message !== 'object') return;
      let requested = visit;
      try {
        if (message.type === 'watch' && typeof message.id === 'string') {
          if (!this.cast) throw Error('画面转发还没有准备好');
          leave();
          requested = visit;
          viewer.watching = message.id;
          viewer.instance = message.id;
          viewer.view = cleanView(message.view);
          viewer.page = '';
          if (viewer.pending) {
            let timer;
            try { await Promise.race([viewer.pending, new Promise(resolve => { timer = setTimeout(resolve, PENDING_WAIT_MS); })]); }
            finally { clearTimeout(timer); }
            if (viewer.closed || visit !== requested) return;
          }
          await this.cast.start(viewer, message.id);
          if (viewer.closed || visit !== requested) return;
          this.pushPage(viewer);
        } else if (message.type === 'signal' && viewer.watching && message.data && typeof message.data === 'object') {
          this.cast?.signal(viewer.id, rewriteCandidate(message.data, viewer.remoteAddress));
        } else if (message.type === 'view' && viewer.watching) {
          // The size of the phone's screen, for laying out the page; nothing (or an unusable size) means the computer's own layout.
          viewer.view = cleanView(message);
          this.cast?.viewport?.(viewer.id);
        } else if (message.type === 'input' && viewer.watching) {
          // Taps, swipes and typing from one phone: a few hundred a second is far more than a hand produces.
          const second = Math.floor(Date.now() / 1000);
          if (viewer.second !== second) { viewer.second = second; viewer.count = 0; }
          if (++viewer.count <= MAX_INPUTS_PER_SECOND) this.cast?.input?.(viewer.id, message);
        } else if (message.type === 'nav' && viewer.watching) {
          // A mistyped address must not throw the phone back to the list: it gets a note and stays on the picture.
          try { await this.cast?.navigate?.(viewer.id, String(message.action || ''), typeof message.url === 'string' ? message.url.slice(0, 2048) : ''); }
          catch (error) { viewer.push({type: 'note', text: String(error?.message || '没有做成').slice(0, 200)}); }
          this.pushPage(viewer);
        } else if (message.type === 'leave') leave();
        else if (['use', 'open', 'web', 'tab', 'sites-save'].includes(message.type)) {
          // Remembered so that a picture asked for right after it starts on the tab this opens or switches to.
          const work = this.home(viewer, message);
          viewer.pending = work;
          await work;
          if (viewer.pending === work) viewer.pending = null;
        }
      } catch (error) {
        if (viewer.closed || visit !== requested) return;
        viewer.watching = null;
        viewer.push({type: 'stopped', reason: String(error?.message || '无法打开这个实例').slice(0, 200)});
      }
    });
    viewer.push({type: 'hello', instances: this.list(), sites: this.settings.sites});
  }
}
module.exports = {LanAccess, loadSettings, saveSettings, normalizeSettings, privateAddress, plainAddress, lanAddresses, rewriteCandidate, cleanView, cleanSites, webURL, DEFAULT_SITES, COOKIE, MAX_VIEWERS, MAX_INPUTS_PER_SECOND};
