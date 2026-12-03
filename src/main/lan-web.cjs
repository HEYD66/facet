'use strict';
// 手机原生网页（局域网，实验）：网页在手机浏览器里原生打开，请求经电脑上所选实例的节点转发，Cookie 用这个实例自己的。
//
// 地址：每个「实例 + 网页来源」在电脑上占一个端口，http://<电脑IP>:<端口>/<路径>。网页的相对地址不用改；同一个网站
// 在两个实例下是两个端口，手机上的本地存储也就分开。别的来源的资源走当前端口上的网关 /__facet/x/<协议>/<主机>/<路径>，
// 打开别的来源的网页时跳到那个来源自己的端口（lan-web-rewrite.cjs）。网页运行时拼出来的地址由注入的脚本改（web-shim.js）。
//
// 网络：请求用 Electron 的 net 发出（Chromium 的网络栈），走实例当前的代理；实例的代理没有就绪时拒绝，不改用直连。
// 实例自己的会话上不挂任何 webRequest 监听（会让扩展的 DNR 规则失效，见 network-capture.cjs），所以每个实例另有一个只给
// 手机用的会话：代理和实例相同，Referer、Sec-Fetch-* 在这个会话上改；Cookie 每次从实例会话读出来带上，网站回的
// Set-Cookie 写回实例会话。手机上打开的网页和电脑上的实例因此是同一个登录。
//
// 网站看到的 UA 和网页里运行的脚本都是手机自己的：实例的环境配置（指纹）管不到手机上打开的网页。
const http = require('node:http'), tls = require('node:tls'), nodeNet = require('node:net'), fs = require('node:fs'), path = require('node:path'), dns = require('node:dns').promises, crypto = require('node:crypto');
const R = require('./lan-web-rewrite.cjs');
const {privateAddress, plainAddress, webURL, COOKIE} = require('./lan-access.cjs');

const VERSION = 1;
const MIN_PORT = 20000, MAX_PORT = 60000;
const MAX_PORTS = 400;
const BODY_LIMIT = 50 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60000, IDLE_TIMEOUT_MS = 60000, PHONE_IDLE_MS = 10 * 60000;
const PREFETCH_LIMIT = 150, PREFETCH_PARALLEL = 48, PREFETCH_TTL_MS = 60000, PREFETCH_MAX_BYTES = 8 * 1024 * 1024;
const SHIM_FILE = path.join(__dirname, '../lan-viewer/web-shim.js');
const SKIP_REQUEST = new Set(['host', 'cookie', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'upgrade', 'te', 'trailer', 'transfer-encoding', 'accept-encoding', 'accept-language', 'origin', 'referer', 'content-length', 'expect', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user', 'priority', 'x-facet']);
const DROP_RESPONSE = new Set(['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'strict-transport-security', 'alt-svc', 'cross-origin-embedder-policy', 'cross-origin-embedder-policy-report-only', 'cross-origin-opener-policy', 'cross-origin-opener-policy-report-only', 'cross-origin-resource-policy', 'report-to', 'reporting-endpoints', 'nel', 'clear-site-data', 'link', 'origin-agent-cluster', 'expect-ct', 'public-key-pins', 'location', 'refresh']);
const PAGE_HEADERS = {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer'};

const escapeHTML = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
// A request that is turned away on purpose: the status the phone gets and the reason it is shown.
const refusal = (status, text) => Object.assign(Error(text), {status});
// 粗略的「同站」：最后两段相同（不认 co.uk 这类后缀）。只用来算 Sec-Fetch-Site、Referer 的裁剪和 SameSite。
// IP 地址没有「站」可言，整个地址才算同站。
const siteOf = host => { const h = String(host).replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase(); return nodeNet.isIP(h) || !h.includes('.') ? h : h.split('.').slice(-2).join('.'); };
const relation = (from, to) => !from ? 'none' : from.origin === to.origin ? 'same-origin' : siteOf(from.hostname) === siteOf(to.hostname) ? 'same-site' : 'cross-site';
const header = (headers, name) => { for (const [k, v] of Object.entries(headers || {})) if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v; return undefined; };
const headerList = (headers, name) => { const out = []; for (const [k, v] of Object.entries(headers || {})) if (k.toLowerCase() === name) out.push(...(Array.isArray(v) ? v : [v])); return out; };

// 不转发到这些地址：本机、局域网、保留地址和单段主机名，免得手机借电脑去碰本机服务（包括本地控制 API）或家里的设备。
// 结尾的点（localhost.、printer.local.）是同一个名字，先去掉再判断。
function forbiddenHost(hostname, allowLoopback = false) {
  const h = String(hostname).replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (allowLoopback && (h === '127.0.0.1' || h === 'localhost' || h === '::1')) return false;
  if (!h || h === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h)) return true;
  if (nodeNet.isIP(h)) {
    if (privateAddress(h)) return true;
    if (nodeNet.isIPv4(h)) {
      const [a, b, c] = h.split('.').map(Number);
      // 0/8、组播和以上、100.64/10、198.18/15，以及文档用的 192.0.2/24、198.51.100/24、203.0.113/24、192.0.0/24。
      return a === 0 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
    }
    // 以 :: 开头的（未指定、本机、旧的 IPv4 兼容写法）、IPv4 映射、NAT64、2001:2::/48、文档用的 2001:db8::/32。
    return h.startsWith('::') || /^(::ffff:|64:ff9b:|2001:2:|2001:db8:)/.test(h);
  }
  return !h.includes('.');
}

// Set-Cookie → Electron cookies.set 的参数；不该存的返回 null。Max-Age 小于等于 0 或 Expires 已过时返回 {remove: true}。
function parseSetCookie(text, requestURL, now = Date.now()) {
  const url = new URL(requestURL);
  const [pair, ...attributes] = String(text).split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
  if (!name || /[\s;,=]/.test(name)) return null;
  const directory = url.pathname.lastIndexOf('/') > 0 ? url.pathname.slice(0, url.pathname.lastIndexOf('/')) : '/';
  const cookie = {url: url.origin + '/', name, value, path: directory, secure: false, httpOnly: false, sameSite: 'unspecified'};
  let expires = null, maxAge = null;
  for (const attribute of attributes) {
    const i = attribute.indexOf('='), key = (i >= 0 ? attribute.slice(0, i) : attribute).trim().toLowerCase(), v = i >= 0 ? attribute.slice(i + 1).trim() : '';
    if (key === 'domain' && v) {
      const domain = v.replace(/^\./, '').toLowerCase();
      if (url.hostname !== domain && !url.hostname.endsWith('.' + domain)) return null;
      if (!domain.includes('.')) return null;
      cookie.domain = domain;
    } else if (key === 'path') cookie.path = v.startsWith('/') ? v : directory;
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'samesite') cookie.sameSite = /^none$/i.test(v) ? 'no_restriction' : /^strict$/i.test(v) ? 'strict' : 'lax';
    else if (key === 'max-age' && /^-?\d+$/.test(v)) maxAge = Number(v);
    else if (key === 'expires') { const t = Date.parse(v); if (!Number.isNaN(t)) expires = t; }
  }
  if (cookie.secure && url.protocol !== 'https:') return null;
  if (cookie.sameSite === 'no_restriction' && !cookie.secure) return null;
  const end = maxAge !== null ? now + maxAge * 1000 : expires;
  if (end !== null && end <= now) return {...cookie, remove: true};
  if (end !== null) cookie.expirationDate = end / 1000;
  return cookie;
}
// 请求要带的 Cookie。跨站时按 SameSite 只给 None 的，顶层 GET 打开网页时再加上 Lax 和没写的。
async function cookieHeader(session, url, {site, top}) {
  let list = [];
  try { list = await session.cookies.get({url: url.href}); } catch { return ''; }
  const usable = list.filter(c => (!c.secure || url.protocol === 'https:') && (site !== 'cross-site' || c.sameSite === 'no_restriction' || (top && c.sameSite !== 'strict')));
  usable.sort((a, b) => String(b.path || '/').length - String(a.path || '/').length);
  return usable.map(c => c.name + '=' + c.value).join('; ');
}
// Google 的网页（YouTube 等）给自己的接口请求签名：SAPISIDHASH <时间>_<sha1(时间 SAPISID 来源)>，1P / 3P 两种用
// 另外两个 Cookie。来源在手机上是 http://<IP>:<端口>，网站认的是真实来源，签名就对不上。这里用实例里同一个 Cookie、
// 按真实来源重算一次，和浏览器自己算是同一件事。只有确认原签名正是按手机地址算出来的才换，其余（带 _u 等后缀的新写法、
// 算不出来的）原样转发。
const SIGNING = {SAPISIDHASH: ['SAPISID', '__Secure-3PAPISID'], SAPISID1PHASH: ['__Secure-1PAPISID'], SAPISID3PHASH: ['__Secure-3PAPISID']};
async function resign(value, session, url, phoneOrigin, realOrigin) {
  if (!/\bSAPISID(?:1P|3P)?HASH /.test(value) || !realOrigin || phoneOrigin === realOrigin) return value;
  let list = [];
  try { list = await session.cookies.get({url: url.href}); } catch { return value; }
  const sha1 = text => crypto.createHash('sha1').update(text).digest('hex');
  return value.replace(/\b(SAPISID(?:1P|3P)?HASH) (\d+)_([0-9a-f]{40})(?=\s|$)/g, (all, scheme, time, hash) => {
    for (const name of SIGNING[scheme]) {
      const sid = list.find(c => c.name === name)?.value;
      if (sid && sha1(`${time} ${sid} ${phoneOrigin}`) === hash) return `${scheme} ${time}_${sha1(`${time} ${sid} ${realOrigin}`)}`;
    }
    return all;
  });
}
async function storeCookie(session, requestURL, text, {fromScript = false} = {}) {
  const cookie = parseSetCookie(text, requestURL);
  if (!cookie || (fromScript && cookie.httpOnly)) return;
  if (cookie.remove) {
    const target = (cookie.secure ? 'https://' : new URL(requestURL).protocol + '//') + (cookie.domain || new URL(requestURL).hostname) + cookie.path;
    await session.cookies.remove(target, cookie.name).catch(() => {});
    return;
  }
  const {remove, ...details} = cookie;
  details.url = new URL(requestURL).protocol + '//' + (cookie.domain || new URL(requestURL).hostname) + cookie.path;
  await session.cookies.set(details);
}
// 实例语言（例如 ja-JP 或 ja-JP,ja）→ Accept-Language。
function acceptLanguage(language) {
  const parts = String(language || '').split(',').map(s => s.trim()).filter(s => /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(s));
  if (!parts.length) return '';
  if (parts.length === 1 && parts[0].includes('-')) parts.push(parts[0].split('-')[0]);
  return parts.map((p, i) => (i ? `${p};q=${Math.max(0.1, 1 - i * 0.1).toFixed(1)}` : p)).join(',');
}
function canListen(port, host) {
  return new Promise(resolve => { const s = nodeNet.createServer(); s.once('error', () => resolve(false)); s.listen({port, host}, () => s.close(() => resolve(true))); });
}
function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    request.on('data', c => { size += c.length; if (size > limit) { reject(Error('请求太大')); request.destroy(); } else chunks.push(c); });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}
const isNavigation = request => {
  const dest = request.headers['sec-fetch-dest'];
  if (dest) return ['document', 'iframe', 'frame'].includes(dest);
  return request.method === 'GET' && /text\/html/.test(request.headers.accept || '') && request.headers['upgrade-insecure-requests'] === '1';
};
function page(title, text, home) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHTML(title)}</title><style>body{margin:0;padding:28px 20px;font:16px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#222;background:#f6f4f1}a{color:#9b2f45}</style></head><body><h1 style="font-size:22px">${escapeHTML(title)}</h1><p>${escapeHTML(text)}</p>${home ? `<p><a href="${escapeHTML(home)}">回到手机访问首页</a></p>` : ''}</body></html>`;
}
// 经实例的代理（Mihomo 的 HTTP 入口）打一条到 host:port 的隧道。
function tunnel(proxy, host, port, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const [proxyHost, proxyPort] = [proxy.slice(0, proxy.lastIndexOf(':')), Number(proxy.slice(proxy.lastIndexOf(':') + 1))];
    const socket = nodeNet.connect(proxyPort, proxyHost);
    const timer = setTimeout(() => { socket.destroy(); reject(Error('代理隧道超时')); }, timeoutMs);
    let buffer = Buffer.alloc(0);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) { if (buffer.length > 16384) { socket.destroy(); reject(Error('代理回答无效')); } return; }
      socket.removeListener('data', onData);
      clearTimeout(timer);
      if (!/^HTTP\/1\.[01] 200/.test(buffer.slice(0, end).toString('latin1'))) { socket.destroy(); return reject(Error('代理拒绝了连接')); }
      const rest = buffer.slice(end + 4);
      if (rest.length) socket.unshift(rest);
      resolve(socket);
    };
    socket.once('connect', () => socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    socket.on('data', onData);
    socket.once('error', error => { clearTimeout(timer); reject(error); });
  });
}

// controller：千面的控制器（runtimes、store）。keyMatches(cookieHeader)：手机访问的密钥 Cookie 对不对。
// lanPort()：手机访问入口的端口（⌂ 回到那里）。allowLoopback 只给测试用：允许转发到 127.0.0.1 上的假网站。
class LanWeb {
  constructor({controller, file = '', host = '0.0.0.0', keyMatches = () => false, lanPort = () => 0, log = () => {}, allowLoopback = false, session = null, net = null} = {}) {
    const electron = session && net ? null : require('electron');
    Object.assign(this, {controller, file, host, keyMatches, lanPort, log, allowLoopback, electronSession: session || electron.session, electronNet: net || electron.net});
    this.ports = new Map();       // "实例ID 来源" → 端口
    this.servers = new Map();     // 端口 → {server, instanceId, origin}
    this.pending = new Map();
    this.companions = new Map();  // 实例ID → {ses, inst, rule, writes}
    this.relays = new Set();      // 正在转发的 WebSocket
    this.prefetched = new Map();  // "实例ID 网址" → {at, promise, resolve, job}
    this.queue = [];
    this.running = 0;
    this.escapes = new Map();
    this.notes = new Map();
    this.shim = '';
    this.sweeper = null;
    this.loadPorts();
  }
  loadPorts() {
    if (!this.file) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [key, port] of Object.entries(data?.ports || {})) if (/^[\w-]{1,80} https?:\/\/[^\s/]+$/.test(key) && Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT) this.ports.set(key, port);
    } catch {}
  }
  savePorts() {
    if (!this.file) return;
    const temp = this.file + '.tmp';
    try { fs.writeFileSync(temp, JSON.stringify({version: VERSION, ports: Object.fromEntries(this.ports)}, null, 1)); fs.renameSync(temp, this.file); } catch (error) { this.log('手机原生网页：端口记录保存失败：' + error.message, 'WARN'); }
  }
  forbidden(hostname) { return forbiddenHost(hostname, this.allowLoopback); }
  runtime(instanceId) {
    const r = this.controller?.runtimes?.get(instanceId);
    if (!r || r.status !== 'running' || !r.session) throw refusal(503, '这个实例没有在运行，请先在电脑上启动它');
    return r;
  }
  // 手机要用 instanceId 打开 target：给出手机该去的地址。phoneHost 是手机连到电脑时用的电脑地址。
  async open(instanceId, target, phoneHost) {
    const text = webURL(target);
    if (!text) throw Error('仅允许不含用户名密码的 HTTP/HTTPS 网址');
    const url = new URL(text);
    if (this.forbidden(url.hostname)) throw Error('本机、局域网和保留地址不经手机打开');
    this.runtime(instanceId);
    const host = plainAddress(phoneHost);
    if (!nodeNet.isIPv4(host)) throw Error('手机连到电脑用的地址不对');
    const port = await this.portFor(instanceId, url.origin);
    return `http://${host}:${port}${url.pathname}${url.search}${url.hash}`;
  }
  async portFor(instanceId, origin) {
    const key = instanceId + ' ' + origin;
    const listening = [...this.servers].find(([, s]) => s.instanceId === instanceId && s.origin === origin);
    if (listening) return listening[0];
    if (this.pending.has(key)) return this.pending.get(key);
    const work = (async () => {
      if (!this.shim) this.shim = '"use strict";const FACET_FACTORY=' + R.factory.toString() + ';\n' + fs.readFileSync(SHIM_FILE, 'utf8');
      if (!this.sweeper) { this.sweeper = setInterval(() => this.sweep(), 15000); this.sweeper.unref?.(); }
      let port = this.ports.get(key);
      if (!port || [...this.servers.keys()].includes(port) || !(await canListen(port, this.host))) {
        if (!this.ports.has(key) && this.ports.size >= MAX_PORTS) throw Error('手机打开过的网站太多，请在电脑上关闭再打开手机访问');
        const used = new Set([...this.ports.values(), ...this.servers.keys(), this.lanPort()]);
        port = Math.min(MAX_PORT, Math.max(MIN_PORT, (this.lanPort() || 30000) + 1));
        for (let tries = 0; ; tries++) {
          if (tries > 2000) throw Error('没有空闲的端口');
          if (!used.has(port) && await canListen(port, this.host)) break;
          port = port >= MAX_PORT ? MIN_PORT : port + 1;
        }
      }
      await this.listen(port, instanceId, origin);
      this.ports.set(key, port);
      this.savePorts();
      return port;
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }
  async listen(port, instanceId, origin) {
    const server = http.createServer((request, response) => this.handle(request, response, port).catch(error => {
      const text = String(error?.message || error).slice(0, 200);
      // A refusal (instance stopped, proxy not ready, a forbidden address) is said on the page; the log gets one line
      // per reason and instance at most every half minute, since a page asks for many files at once.
      this.note(instanceId + ' ' + text, () => this.log('手机原生网页：' + (error?.status ? '' : '转发出错：') + text, 'WARN'));
      if (!response.headersSent) this.fail(response, error?.status || 502, error?.status ? '打不开' : '转发出错', text); else response.destroy();
    }));
    server.on('upgrade', (request, socket, head) => this.upgrade(request, socket, head, port).catch(() => socket.destroy()));
    server.keepAliveTimeout = 30000;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen({port, host: this.host}, () => { server.removeListener('error', reject); resolve(); }); });
    this.servers.set(port, {server, instanceId, origin});
  }
  // 关闭手机访问时：所有端口、正在转发的连接和预取都停掉。
  async close() {
    clearInterval(this.sweeper);
    this.sweeper = null;
    this.dropSockets();
    for (const entry of this.prefetched.values()) entry.resolve?.(null);
    this.prefetched.clear();
    this.queue = [];
    const servers = [...this.servers.values()];
    this.servers.clear();
    await Promise.all(servers.map(({server}) => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); })));
    for (const c of this.companions.values()) c.ses.closeAllConnections().catch(() => {});
    this.companions.clear();
    this.shim = '';
  }
  // 更换密钥时：已经在转发的 WebSocket 断开（普通请求每次都重新验密钥）。
  dropSockets() { for (const socket of this.relays) socket.destroy(); this.relays.clear(); }
  // Runs write() at most once every 30 s for the same mark.
  note(mark, write) {
    const now = Date.now();
    if (now - (this.notes.get(mark) || 0) < 30000) return;
    if (this.notes.size > 500) this.notes.clear();
    this.notes.set(mark, now);
    write();
  }
  sweep() { const now = Date.now(); for (const [k, v] of this.prefetched) if (now - v.at > PREFETCH_TTL_MS) { v.resolve?.(null); this.prefetched.delete(k); } }

  fail(response, status, title, text, home) {
    response.writeHead(status, PAGE_HEADERS);
    response.end(page(title, text || '', home));
  }
  // 谁能进：私有网段来的、Host 是 IP:这个端口、带着手机访问的密钥 Cookie（在首页扫码时存下的）。
  denied(request, port) {
    if (!privateAddress(request.socket.remoteAddress)) return '设备不在局域网里';
    const host = /^(\d{1,3}(?:\.\d{1,3}){3}|localhost):(\d{1,5})$/.exec(String(request.headers.host || ''));
    if (!host || Number(host[2]) !== port || (host[1] !== 'localhost' && !privateAddress(host[1]))) return '地址不对，请从手机访问首页打开';
    if (!this.keyMatches(request.headers.cookie)) return '没有访问密钥，或密钥已更换：请扫电脑上的二维码重新打开';
    return '';
  }
  // 手机上的地址（http://<IP>:<端口>/…）→ 端口记录。
  entryOf(value) {
    try { const u = new URL(value); return {entry: this.servers.get(Number(u.port)) || null, url: u}; } catch { return {entry: null, url: null}; }
  }
  // 手机上的地址 → 真实网址（Referer、Origin 用）；只认同一个实例的端口。
  realURL(value, instanceId) {
    const {entry, url} = this.entryOf(value);
    if (!entry || entry.instanceId !== instanceId) return '';
    return R.gatewayTarget(url.pathname + url.search) || entry.origin + url.pathname + url.search;
  }
  realOrigin(value, instanceId) { const real = this.realURL(String(value) + '/', instanceId); try { return real ? new URL(real).origin : ''; } catch { return ''; } }
  // 请求是不是从另一个实例的网页发来的：同一部手机上的两个实例，不能借对方的登录发请求。
  foreign(request, instanceId) {
    for (const value of [request.headers.origin, request.headers.referer]) {
      if (!value || value === 'null') continue;
      const {entry} = this.entryOf(value);
      if (entry && entry.instanceId !== instanceId) return true;
    }
    return false;
  }

  async handle(request, response, port) {
    const entry = this.servers.get(port);
    if (!entry) return this.fail(response, 404, '没有这个页面');
    const hostIP = String(request.headers.host || '').split(':')[0];
    const home = this.lanPort() ? `http://${hostIP}:${this.lanPort()}/` : '';
    const why = this.denied(request, port);
    if (why) return this.fail(response, 403, '打不开', why, home);
    if (this.foreign(request, entry.instanceId)) return this.fail(response, 403, '打不开', '不能从另一个实例的网页访问这里', home);
    const ctx = {port, instanceId: entry.instanceId, origin: entry.origin, home, phoneHost: hostIP};
    const url = new URL(request.url, 'http://facet.invalid');
    const p = url.pathname;
    if (p.startsWith('/__facet/')) {
      if (p === '/__facet/shim.js') { response.writeHead(200, {'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache'}); return response.end(this.shim); }
      // 下面几个只给本页面自己的脚本用：要求自定义请求头，别的来源的网页发不出这种请求（没有预检应答）。
      if (['/__facet/cookie', '/__facet/escape', '/__facet/origin'].includes(p) && request.headers['x-facet'] !== '1') return this.fail(response, 403, '不允许');
      if (p === '/__facet/cookie') return this.cookieBridge(request, response, ctx, url);
      if (p === '/__facet/origin') { response.writeHead(200, {'content-type': 'text/plain; charset=utf-8'}); return response.end(this.realOrigin(url.searchParams.get('o') || '', ctx.instanceId)); }
      if (p === '/__facet/escape') {
        const host = (await readBody(request, 2048)).toString('utf8').split(' ')[0].slice(0, 200), mark = ctx.instanceId + ' ' + host, now = Date.now();
        if (host && now - (this.escapes.get(mark) || 0) > 600000) { if (this.escapes.size > 500) this.escapes.clear(); this.escapes.set(mark, now); this.log(`手机原生网页：有请求没经过电脑，手机直接去了 ${host}（打开的是 ${ctx.origin}）`, 'WARN'); }
        response.writeHead(204); return response.end();
      }
      const target = R.gatewayTarget(p + url.search);
      if (!target) return this.fail(response, 404, '没有这个页面');
      let t;
      try { t = new URL(target); } catch { return this.fail(response, 400, '地址不对'); }
      if (this.forbidden(t.hostname) || t.username || t.password) return this.fail(response, 403, '打不开', '本机、局域网和保留地址不转发', home);
      if (isNavigation(request)) {
        // 打开别的来源的网页：跳到它在这个实例下自己的端口，网页才有自己的来源（存储、相对地址都对）。
        const to = await this.portFor(ctx.instanceId, t.origin);
        response.writeHead(request.method === 'GET' || request.method === 'HEAD' ? 302 : 307, {location: `http://${hostIP}:${to}${t.pathname}${t.search}`, 'cache-control': 'no-store'});
        return response.end();
      }
      return this.forward(request, response, t, ctx);
    }
    return this.forward(request, response, new URL(ctx.origin + request.url), ctx);
  }

  // 每个实例给手机用的会话：代理跟着实例走（实例重启换了端口也跟上），实例在直连模式时才直连。
  async route(instanceId, url) {
    const r = this.runtime(instanceId);
    const inst = r.session;
    const rule = String(await inst.resolveProxy(url.href) || '').trim();
    const proxy = /^PROXY\s+([^;\s]+)/i.exec(rule);
    const direct = this.controller.store?.get(instanceId)?.network?.mode === 'direct';
    if (!proxy && !(direct && /^DIRECT/i.test(rule))) throw refusal(503, '实例的代理还没有就绪；不会改用直连');
    let c = this.companions.get(instanceId);
    if (!c) {
      const ses = this.electronSession.fromPartition('arena-core-lan-web-' + instanceId, {cache: true});
      c = {ses, inst, rule: '', writes: Promise.resolve()};
      ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const h = {...details.requestHeaders};
        const take = name => { const v = h[name]; delete h[name]; return v; };
        const referer = take('X-Facet-Referer'), dest = take('X-Facet-Dest'), mode = take('X-Facet-Mode'), site = take('X-Facet-Site'), user = take('X-Facet-User');
        if (referer) h.Referer = referer;
        if (dest) { h['Sec-Fetch-Dest'] = dest; h['Sec-Fetch-Mode'] = mode || 'no-cors'; h['Sec-Fetch-Site'] = site || 'same-origin'; if (user) h['Sec-Fetch-User'] = user; else delete h['Sec-Fetch-User']; }
        callback({requestHeaders: h});
      });
      // 跳转回答里的 Set-Cookie，net 的 redirect 事件拿不到，这里每个回答都能看到。
      ses.webRequest.onHeadersReceived((details, callback) => {
        const list = headerList(details.responseHeaders, 'set-cookie');
        if (list.length) { const at = details.url, target = c.inst; c.writes = c.writes.then(() => Promise.all(list.map(text => storeCookie(target, at, text).catch(() => {})))).catch(() => {}); }
        callback({});
      });
      this.companions.set(instanceId, c);
    }
    c.inst = inst;
    const want = proxy ? proxy[1] : 'DIRECT';
    if (c.rule !== want) {
      await c.ses.setProxy(proxy ? {mode: 'fixed_servers', proxyRules: 'http://' + proxy[1], proxyBypassRules: '<-loopback>'} : {mode: 'direct'});
      await c.ses.closeAllConnections();
      c.rule = want;
    }
    if (!proxy) await this.checkResolved(url.hostname);
    return {c, inst, proxy: proxy ? proxy[1] : ''};
  }
  // 直连时名字在这台电脑上解析：一个公网名字可以解析到局域网或本机（例如 127.0.0.1.nip.io），先查一遍。
  // Clash 等 TUN 的 Fake-IP（198.18.0.0/15、2001:2::/48）是正常的回答，放行。解析不了时交给网络栈去报错。
  // 查和真正连接之间名字的解析结果可能变（DNS 重绑定），这里只挡住常见的情况。
  async checkResolved(hostname) {
    const h = String(hostname).replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (nodeNet.isIP(h)) return;
    let rows = [];
    try { rows = await dns.lookup(h, {all: true}); } catch { return; }
    const fake = address => /^198\.1[89]\./.test(address) || /^2001:2:/i.test(address);
    if (rows.some(row => !fake(row.address) && this.forbidden(row.address))) throw refusal(403, h + ' 解析到本机或局域网地址，不经手机打开');
  }
  language(instanceId) { return acceptLanguage(this.controller.store?.get(instanceId)?.environment?.language); }
  // 网页顶部「实例搜索栏」里显示的实例名。
  instanceName(instanceId) { try { return String(this.controller.store?.get(instanceId)?.name || '').slice(0, 40); } catch { return ''; } }

  async forward(request, response, url, ctx) {
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || this.forbidden(url.hostname)) return this.fail(response, 403, '打不开', '本机、局域网和保留地址不转发', ctx.home);
    const body = ['GET', 'HEAD'].includes(request.method) ? null : await readBody(request, BODY_LIMIT);
    const navigation = isNavigation(request);
    const prefetchKey = ctx.instanceId + ' ' + url.href;
    // 预取过的脚本和样式直接从内存给（只用一次）；还在排队没开始取的不等，撤下来直接去要。
    if (request.method === 'GET' && !navigation && !request.headers.range && this.prefetched.has(prefetchKey)) {
      const entry = this.prefetched.get(prefetchKey);
      this.prefetched.delete(prefetchKey);
      const queued = this.queue.indexOf(entry.job);
      if (queued >= 0) { this.queue.splice(queued, 1); entry.resolve(null); }
      else { const hit = await entry.promise; if (hit) return this.serve(response, hit, url, ctx, false); }
    }
    const {c, inst} = await this.route(ctx.instanceId, url);
    await c.writes;
    const referer = request.headers.referer ? this.realURL(request.headers.referer, ctx.instanceId) : '';
    const fromOrigin = request.headers.origin === 'null' ? 'null' : request.headers.origin ? this.realOrigin(request.headers.origin, ctx.instanceId) : '';
    const initiator = fromOrigin && fromOrigin !== 'null' ? new URL(fromOrigin) : referer ? new URL(referer) : null;
    // 手机上所有来源都在同一个 IP 上，发起方和目标的关系按真实网址重新算；找不到发起方算用户自己打开（none）。
    const site = relation(initiator, url);
    const outgoing = this.electronNet.request({method: request.method, url: url.href, session: c.ses, useSessionCookies: false, redirect: 'manual'});
    for (const [name, value] of Object.entries(request.headers)) {
      if (SKIP_REQUEST.has(name) || name.startsWith('x-facet')) continue;
      try { outgoing.setHeader(name, Array.isArray(value) ? value.join(', ') : value); } catch {}
    }
    const language = this.language(ctx.instanceId) || request.headers['accept-language'];
    if (language) outgoing.setHeader('Accept-Language', language);
    const jar = await cookieHeader(inst, url, {site, top: navigation && request.method === 'GET'});
    if (jar) outgoing.setHeader('Cookie', jar);
    if (fromOrigin) outgoing.setHeader('Origin', fromOrigin);
    // Some sites name the page's origin in a header of their own (Google: X-Origin) and sign requests with it.
    const phoneOrigin = request.headers.origin && request.headers.origin !== 'null' ? request.headers.origin : `http://${ctx.phoneHost}:${ctx.port}`;
    const pageOrigin = fromOrigin && fromOrigin !== 'null' ? fromOrigin : ctx.origin;
    if (request.headers['x-origin']) { const mapped = this.realOrigin(request.headers['x-origin'], ctx.instanceId); if (mapped) outgoing.setHeader('X-Origin', mapped); }
    if (request.headers.authorization) outgoing.setHeader('Authorization', await resign(String(request.headers.authorization), inst, url, phoneOrigin, pageOrigin));
    // 默认的 strict-origin-when-cross-origin：跨来源只给来源。
    if (referer) { const r = new URL(referer); outgoing.setHeader('X-Facet-Referer', r.origin === url.origin ? referer : r.origin + '/'); }
    if (request.headers['sec-fetch-dest']) {
      outgoing.setHeader('X-Facet-Dest', request.headers['sec-fetch-dest']);
      outgoing.setHeader('X-Facet-Mode', request.headers['sec-fetch-mode'] || 'no-cors');
      outgoing.setHeader('X-Facet-Site', site);
      if (request.headers['sec-fetch-user']) outgoing.setHeader('X-Facet-User', request.headers['sec-fetch-user']);
    }
    await new Promise(resolve => {
      let done = false, idle = null;
      // Until the answer starts: REQUEST_TIMEOUT_MS. After that the transfer may take as long as it takes (a video,
      // a big download), and is only ended when nothing at all arrives for IDLE_TIMEOUT_MS.
      const timer = setTimeout(() => { if (!done) { outgoing.abort(); if (!response.headersSent) this.fail(response, 504, '打不开', url.host + ' 太久没有回答', ctx.home); else response.destroy(); finish(); } }, REQUEST_TIMEOUT_MS);
      const finish = () => { if (!done) { done = true; clearTimeout(timer); clearTimeout(idle); resolve(); } };
      // The phone went away (a video seeks to another place, the page was closed): stop fetching for it.
      response.on('close', () => { if (!done) { outgoing.abort(); finish(); } });
      outgoing.on('redirect', (status, method, redirectUrl, headers) => {
        outgoing.abort();
        const out = this.responseHeaders(headers, ctx);
        out.location = R.phoneURL(redirectUrl, ctx.origin, url.href, true, ctx.phoneHost);
        response.writeHead(status, out); response.end(); finish();
      });
      outgoing.on('response', upstream => {
        const type = String(header(upstream.headers, 'content-type') || '').toLowerCase();
        const empty = request.method === 'HEAD' || [204, 304].includes(upstream.statusCode);
        const rewrite = !empty && /text\/html|application\/xhtml\+xml|text\/css/.test(type);
        if (!rewrite) {
          clearTimeout(timer);
          const out = this.responseHeaders(upstream.headers, ctx);
          // The body comes through as it was sent when it was not compressed, so its length still holds; media players
          // use it. A compressed body is unpacked by the network stack and its length is no longer known.
          const length = header(upstream.headers, 'content-length'), encoding = header(upstream.headers, 'content-encoding');
          if (!empty && length && /^\d+$/.test(String(length)) && (!encoding || /^identity$/i.test(String(encoding)))) out['content-length'] = String(length);
          response.writeHead(upstream.statusCode, out);
          // Nothing from the site for IDLE_TIMEOUT_MS ends the transfer. While the phone is not reading (a paused video)
          // the site is held back on purpose and sends nothing; that is waited for up to PHONE_IDLE_MS.
          let since = Date.now();
          const stall = () => {
            clearTimeout(idle);
            idle = setTimeout(() => {
              if (response.writableNeedDrain && Date.now() - since < PHONE_IDLE_MS) { stall(); return; }
              outgoing.abort(); response.destroy(); finish();
            }, IDLE_TIMEOUT_MS);
          };
          stall();
          upstream.on('data', () => { since = Date.now(); stall(); });
          response.on('drain', () => { since = Date.now(); stall(); });
          // pipe: reading from the site waits while the phone is behind, so a fast node and a slow phone do not fill memory.
          upstream.pipe(response);
          upstream.on('end', finish);
          upstream.on('error', () => { response.destroy(); finish(); });
          return;
        }
        const chunks = [];
        upstream.on('data', chunk => chunks.push(chunk));
        upstream.on('error', () => { response.destroy(); finish(); });
        upstream.on('end', () => {
          const raw = Buffer.concat(chunks);
          if (navigation && /html/.test(type)) this.prefetchFrom(raw.toString('latin1'), url.href, request, ctx);
          this.serve(response, {status: upstream.statusCode, headers: upstream.headers, body: raw}, url, ctx, navigation);
          finish();
        });
      });
      outgoing.on('error', error => {
        if (done) return;
        if (!response.headersSent) this.fail(response, 502, '打不开', url.host + '：' + error.message, ctx.home); else response.destroy();
        finish();
      });
      if (body && body.length) outgoing.write(body);
      outgoing.end();
    });
  }
  responseHeaders(headers, ctx) {
    const out = {};
    for (const [name, value] of Object.entries(headers || {})) {
      const n = name.toLowerCase();
      if (DROP_RESPONSE.has(n)) continue;
      if (n === 'access-control-allow-origin') {
        const v = Array.isArray(value) ? value[0] : value;
        if (v === '*' || v === 'null') out[n] = v;
        else { const hit = [...this.servers].find(([, s]) => s.instanceId === ctx.instanceId && s.origin === v); if (hit) out[n] = `http://${ctx.phoneHost}:${hit[0]}`; }
        continue;
      }
      out[n] = value;
    }
    return out;
  }
  // 整段拿到的回答：HTML 和 CSS 改写地址，打开网页时再注入脚本。
  serve(response, hit, url, ctx, page) {
    const type = String(header(hit.headers, 'content-type') || '').toLowerCase();
    const out = this.responseHeaders(hit.headers, ctx);
    const kind = [204, 304].includes(hit.status) ? '' : /text\/html|application\/xhtml\+xml/.test(type) ? 'html' : /text\/css/.test(type) ? 'css' : '';
    if (!kind) { response.writeHead(hit.status, out); return response.end(hit.body); }
    // latin1 来回转换不改变任何字节，非 UTF-8 的网页也安全；改写只碰 ASCII 的地址。
    let text = hit.body.toString('latin1');
    const map = v => R.phoneURL(v, ctx.origin, url.href, true, ctx.phoneHost);
    if (kind === 'css') text = R.css(text, map);
    else { text = R.html(text, map); if (page) text = inject(text, {origin: ctx.origin, home: ctx.home, instance: this.instanceName(ctx.instanceId)}); }
    response.writeHead(hit.status, out);
    response.end(Buffer.from(text, 'latin1'));
  }

  // 预取：手机到电脑是 http/1.1，每个端口同时只有 6 个连接，网页的上百个脚本要排队。电脑拿到网页时就把里面列出的脚本、
  // 样式、预加载并发取回来（真实浏览器的预扫描也是提前并发去要），手机来要时从内存给。
  prefetchFrom(html, docUrl, request, ctx) {
    let base = docUrl;
    const b = html.match(/<base\b[^>]*>/i);
    if (b && attrOf(b[0], 'href')) { try { base = new URL(attrOf(b[0], 'href'), docUrl).href; } catch {} }
    let count = 0;
    for (const m of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
      const tag = m[0];
      let raw, dest, cors = /\scrossorigin\b/i.test(tag);
      if (m[1].toLowerCase() === 'script') { raw = attrOf(tag, 'src'); dest = 'script'; if (/\stype\s*=\s*["']?module/i.test(tag)) cors = true; }
      else {
        const rel = attrOf(tag, 'rel').toLowerCase(), as = attrOf(tag, 'as').toLowerCase();
        if (/stylesheet/.test(rel)) dest = 'style';
        else if (/modulepreload/.test(rel)) { dest = 'script'; cors = true; }
        else if (/preload/.test(rel) && ['script', 'style', 'font'].includes(as)) { dest = as; if (as === 'font') cors = true; }
        else continue;
        raw = attrOf(tag, 'href');
      }
      if (!raw) continue;
      let u;
      try { u = new URL(raw.replace(/&amp;/g, '&'), base); } catch { continue; }
      const key = ctx.instanceId + ' ' + u.href;
      if (!/^https?:$/.test(u.protocol) || this.forbidden(u.hostname) || this.prefetched.has(key)) continue;
      const entry = {at: Date.now()};
      entry.promise = new Promise(resolve => { entry.resolve = resolve; });
      entry.job = () => this.fetchRaw(u, request, dest, cors, docUrl, ctx).then(entry.resolve, () => entry.resolve(null));
      this.prefetched.set(key, entry);
      this.queue.push(entry.job);
      this.pump();
      if (++count >= PREFETCH_LIMIT) break;
    }
  }
  pump() {
    while (this.running < PREFETCH_PARALLEL && this.queue.length) {
      const job = this.queue.shift();
      this.running++;
      job().finally(() => { this.running--; this.pump(); });
    }
  }
  // 照着手机打开网页时的请求头去要：UA、客户端提示用手机的，语言用实例的，Referer、Sec-Fetch-*、Cookie 按真实网络算。
  async fetchRaw(url, request, dest, cors, docUrl, ctx) {
    const {c, inst} = await this.route(ctx.instanceId, url);
    await c.writes;
    const doc = new URL(docUrl), site = relation(doc, url);
    const jar = await cookieHeader(inst, url, {site, top: false});
    return new Promise(resolve => {
      const outgoing = this.electronNet.request({method: 'GET', url: url.href, session: c.ses, useSessionCookies: false, redirect: 'manual'});
      for (const name of ['user-agent', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']) if (request.headers[name]) { try { outgoing.setHeader(name, request.headers[name]); } catch {} }
      const language = this.language(ctx.instanceId) || request.headers['accept-language'];
      if (language) outgoing.setHeader('Accept-Language', language);
      outgoing.setHeader('Accept', dest === 'style' ? 'text/css,*/*;q=0.1' : '*/*');
      if (jar && (!cors || site !== 'cross-site')) outgoing.setHeader('Cookie', jar);
      outgoing.setHeader('X-Facet-Referer', doc.origin === url.origin ? docUrl : doc.origin + '/');
      if (cors && doc.origin !== url.origin) outgoing.setHeader('Origin', doc.origin);
      outgoing.setHeader('X-Facet-Dest', dest);
      outgoing.setHeader('X-Facet-Mode', cors ? 'cors' : 'no-cors');
      outgoing.setHeader('X-Facet-Site', site);
      let settled = false;
      const end = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => { outgoing.abort(); end(null); }, 30000);
      outgoing.on('redirect', () => { outgoing.abort(); end(null); });
      outgoing.on('response', upstream => {
        const chunks = []; let size = 0;
        upstream.on('data', chunk => { size += chunk.length; if (size > PREFETCH_MAX_BYTES) { outgoing.abort(); end(null); } else chunks.push(chunk); });
        upstream.on('end', () => end(upstream.statusCode === 200 ? {status: 200, headers: upstream.headers, body: Buffer.concat(chunks)} : null));
        upstream.on('error', () => end(null));
      });
      outgoing.on('error', () => end(null));
      outgoing.end();
    });
  }

  // document.cookie 的读写：只给这个来源、这个路径能看到的、不是 HttpOnly 的 Cookie；脚本写不了 HttpOnly 的。
  async cookieBridge(request, response, ctx, url) {
    const pathName = url.searchParams.get('p') || '/';
    const target = new URL(ctx.origin + (pathName.startsWith('/') ? pathName : '/'));
    const inst = this.runtime(ctx.instanceId).session;
    if (request.method === 'GET') {
      let list = [];
      try { list = await inst.cookies.get({url: target.href}); } catch {}
      response.writeHead(200, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
      return response.end(list.filter(c => !c.httpOnly && (!c.secure || target.protocol === 'https:')).map(c => c.name + '=' + c.value).join('; '));
    }
    if (request.method !== 'POST') return this.fail(response, 405, '不允许');
    const text = (await readBody(request, 8192)).toString('utf8');
    await storeCookie(inst, target.href, text, {fromScript: true}).catch(() => {});
    response.writeHead(204); response.end();
  }

  // WebSocket：经实例的代理打隧道连到网站，把手机的握手（Origin 换回真实的、Cookie 换成实例的）转过去，之后两边原样对接。
  async upgrade(request, socket, head, port) {
    const entry = this.servers.get(port);
    if (!entry || this.denied(request, port)) return socket.destroy();
    const from = request.headers.origin ? this.realOrigin(request.headers.origin, entry.instanceId) : '';
    if (!from) return socket.destroy();
    const u = new URL(request.url, 'http://facet.invalid');
    const m = u.pathname.match(/^\/__facet\/ws\/(wss?)\/([^/]+)(\/.*)?$/);
    const origin = new URL(entry.origin);
    const target = m ? new URL(m[1] + '://' + m[2] + (m[3] || '/') + u.search) : new URL((origin.protocol === 'https:' ? 'wss://' : 'ws://') + origin.host + request.url);
    if (this.forbidden(target.hostname)) return socket.destroy();
    const secure = target.protocol === 'wss:', targetPort = Number(target.port) || (secure ? 443 : 80);
    const httpURL = new URL((secure ? 'https://' : 'http://') + target.host + target.pathname + target.search);
    const {inst, proxy} = await this.route(entry.instanceId, httpURL);
    const jar = await cookieHeader(inst, httpURL, {site: relation(new URL(from), httpURL), top: false});
    const raw = proxy ? await tunnel(proxy, target.hostname, targetPort) : await new Promise((resolve, reject) => { const s = nodeNet.connect(targetPort, target.hostname, () => resolve(s)); s.once('error', reject); });
    const upstream = secure ? tls.connect({socket: raw, servername: target.hostname, ALPNProtocols: ['http/1.1']}) : raw;
    if (secure) await new Promise((resolve, reject) => { upstream.once('secureConnect', resolve); upstream.once('error', reject); });
    const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`, 'Upgrade: websocket', 'Connection: Upgrade', `Origin: ${from}`];
    for (const name of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions', 'user-agent', 'pragma', 'cache-control']) if (request.headers[name]) lines.push(name + ': ' + request.headers[name]);
    const language = this.language(entry.instanceId);
    if (language) lines.push('Accept-Language: ' + language);
    if (jar) lines.push('Cookie: ' + jar);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream); upstream.pipe(socket);
    this.relays.add(socket);
    const close = () => { this.relays.delete(socket); socket.destroy(); upstream.destroy(); };
    for (const s of [socket, upstream]) { s.on('error', close); s.on('close', close); }
  }
}
function attrOf(tag, name) {
  const m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : '';
}
// 在 <head> 后面插入页面配置和注入脚本；配置很短，不会把网页的 <meta charset> 挤出前 1024 个字节。
// 网页按 latin1 逐字节改写，配置里只能有 ASCII：其余字符（中文的实例名）写成 \uXXXX，不管网页是什么编码都不会乱。
function inject(text, config) {
  const json = JSON.stringify(config).replace(/[<\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const tag = `<script>window.__FACET__=${json}</script><script src="/__facet/shim.js"></script>`;
  for (const pattern of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /^\s*<!doctype[^>]*>/i]) {
    const m = text.match(pattern);
    if (m) return text.slice(0, m.index + m[0].length) + tag + text.slice(m.index + m[0].length);
  }
  return tag + text;
}
module.exports = {LanWeb, forbiddenHost, parseSetCookie, cookieHeader, storeCookie, acceptLanguage, relation, inject, resign, COOKIE};
