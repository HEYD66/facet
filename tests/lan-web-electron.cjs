'use strict';
// 手机原生网页（src/main/lan-web.cjs）的真实 Electron 测试：Electron 的 net 和真实会话，本机的假网站和一个本机正向代理。
// 「手机」是这个进程里的 node http 客户端：连到 127.0.0.1，Host 写成 127.0.0.2:<端口>（手机连电脑用的地址），
// 这样假网站（127.0.0.1）和手机地址不是同一个主机，网页里的地址改写才看得出来。
// 全部只监听 127.0.0.1，不访问公网；数据目录是临时目录，结束时删掉。
//
// 超时：REQUEST_TIMEOUT_MS（从 lan-web.cjs 读出）默认被缩短成 SHORT_TIMEOUT_MS：测试把全局 setTimeout 里等于这个值的
// 延时换成短的，先用一个永不应答的地址确认缩短确实作用在 forward() 上，再用一个比缩短后的超时更久的慢下载证明
// 「回答开始以后不再按总时长掐断」。设 LAN_WEB_REAL_TIMEOUT=1 时不缩短，慢下载持续 REQUEST_TIMEOUT_MS + 10 秒。
const {app, session} = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

const SOURCE_FILE = path.join(__dirname, '../src/main/lan-web.cjs');
const SOURCE_TEXT = fs.readFileSync(SOURCE_FILE, 'utf8');
const constant = name => { const m = new RegExp(`\\b${name}\\s*=\\s*([\\d_\\s*]+)[,;]`).exec(SOURCE_TEXT); return m ? m[1].replace(/_/g, '').split('*').reduce((a, b) => a * Number(b.trim()), 1) : 0; };
const REQUEST_TIMEOUT_MS = constant('REQUEST_TIMEOUT_MS'), IDLE_TIMEOUT_MS = constant('IDLE_TIMEOUT_MS');
const REAL_TIMEOUT = process.env.LAN_WEB_REAL_TIMEOUT === '1';
const SHORT_TIMEOUT_MS = 5000;
const EFFECTIVE_TIMEOUT_MS = REAL_TIMEOUT || !REQUEST_TIMEOUT_MS ? REQUEST_TIMEOUT_MS : SHORT_TIMEOUT_MS;
const EFFECTIVE_IDLE_MS = REAL_TIMEOUT || !IDLE_TIMEOUT_MS ? IDLE_TIMEOUT_MS : SHORT_TIMEOUT_MS;
if (!REAL_TIMEOUT && REQUEST_TIMEOUT_MS) {
  const scaled = new Set([REQUEST_TIMEOUT_MS, IDLE_TIMEOUT_MS].filter(Boolean));
  const original = globalThis.setTimeout;
  globalThis.setTimeout = function (fn, ms, ...rest) { return original.call(this, fn, scaled.has(ms) ? SHORT_TIMEOUT_MS : ms, ...rest); };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'facet-lan-web-'));
// 结束时 Chromium 还占着数据目录里的文件，常常删不掉；下次运行时删掉以前这个测试留下的（十分钟以前、里面有 lan-web.json 的）。
for (const name of fs.readdirSync(os.tmpdir())) {
  const dir = path.join(os.tmpdir(), name);
  if (!/^facet-lan-web-[A-Za-z0-9]{6}$/.test(name) || dir === root) continue;
  try { if (fs.existsSync(path.join(dir, 'lan-web.json')) && Date.now() - fs.statSync(dir).mtimeMs > 600000) fs.rmSync(dir, {recursive: true, force: true}); } catch {}
}
app.setPath('userData', root);
const {LanWeb, COOKIE} = require('../src/main/lan-web.cjs');

const PHONE = '127.0.0.2';
const VIDEO_SIZE = 20 * 1024 * 1024, VIDEO_CHUNK = 256 * 1024;
const VIDEO = Buffer.alloc(VIDEO_SIZE);
for (let i = 0; i < VIDEO_SIZE; i++) VIDEO[i] = (i * 7 + (i >>> 12)) & 255;
const IMAGE = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(3000)]);
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const NAV = {'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none', 'sec-fetch-user': '?1', accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8', 'upgrade-insecure-requests': '1', 'user-agent': UA};

const results = [], failures = [], observations = [], logs = [], sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = async (fn, label, ms = 5000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { if ((last = await fn())) return last; } catch {} await sleep(50); } throw Error('Timeout: ' + label); };
process.on('uncaughtException', error => { failures.push({name: 'uncaught', error: String(error?.stack || error)}); console.error(error); });
setTimeout(() => { console.error('WATCHDOG'); app.exit(2); }, (REAL_TIMEOUT ? REQUEST_TIMEOUT_MS * 2 : 0) + 240000).unref();

async function step(name, fn) {
  const started = Date.now();
  try { const note = await fn(); results.push({name, ms: Date.now() - started, note: note || ''}); console.log(`PASS ${name}${note ? ' — ' + note : ''} (${Date.now() - started} ms)`); }
  catch (error) { failures.push({name, error: String(error?.stack || error)}); console.error(`FAIL ${name}\n${error?.stack || error}`); }
}
// 只记录、不算失败：行为取决于设计取舍，结果写在输出里给人看。
async function observe(name, fn) {
  try { const note = await fn(); observations.push({name, note}); console.log(`OBSERVE ${name} — ${note}`); }
  catch (error) { observations.push({name, note: 'error ' + error.message}); console.log(`OBSERVE ${name} — error ${error.message}`); }
}

// ---- 假网站 ----
function makeSite(label, routes) {
  const site = {label, hits: [], videoRuns: [], hanging: new Set(), port: 0, origin: ''};
  site.server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://x');
    site.hits.push({path: url.pathname, url: request.url, headers: request.headers, at: Date.now()});
    const route = routes[url.pathname];
    if (!route) { response.writeHead(404, {'content-type': 'text/plain'}); return response.end('not found'); }
    route(request, response, url, site);
  });
  return site;
}
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
const count = (site, pathName) => site.hits.filter(h => !pathName || h.path === pathName).length;
const echo = (request, response, url) => { response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}); response.end(JSON.stringify({url: request.url, method: request.method, headers: request.headers})); };

function serveVideo(request, response, url, site) {
  const interval = Number(url.searchParams.get('ms')) || 100;
  let start = 0, end = VIDEO_SIZE - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), VIDEO_SIZE - 1) : VIDEO_SIZE - 1; }
    else { start = Math.max(0, VIDEO_SIZE - Number(m[2])); }
    if (start > end || start >= VIDEO_SIZE) { response.writeHead(416, {'content-range': `bytes */${VIDEO_SIZE}`}); return response.end(); }
    status = 206;
  }
  const headers = {'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'cache-control': 'no-store'};
  if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${VIDEO_SIZE}`;
  response.writeHead(status, headers);
  const run = {range: request.headers.range || '', started: Date.now(), firstAt: 0, endedAt: 0, closedEarly: false, written: 0, total: end - start + 1};
  site.videoRuns.push(run);
  let pos = start, timer = null;
  const tick = () => {
    if (response.destroyed) return;
    const next = Math.min(pos + VIDEO_CHUNK, end + 1);
    response.write(VIDEO.subarray(pos, next));
    if (!run.firstAt) run.firstAt = Date.now();
    run.written += next - pos; pos = next;
    if (pos > end) { run.endedAt = Date.now(); response.end(); } else timer = setTimeout(tick, interval);
  };
  response.on('close', () => { clearTimeout(timer); if (!run.endedAt) run.closedEarly = true; });
  tick();
}
// 尽快地发 20 MB，但遵守背压：发出去的字节数说明下游有没有在手机不读的时候停下来。
function serveFast(request, response, url, site) {
  response.writeHead(200, {'content-type': 'video/mp4', 'content-length': VIDEO_SIZE, 'cache-control': 'no-store'});
  const run = {fast: true, started: Date.now(), written: 0, endedAt: 0, closedEarly: false};
  site.videoRuns.push(run);
  let pos = 0;
  const pump = () => {
    while (pos < VIDEO_SIZE) {
      if (response.destroyed) return;
      const next = Math.min(pos + 65536, VIDEO_SIZE);
      const ok = response.write(VIDEO.subarray(pos, next));
      run.written += next - pos; pos = next;
      if (!ok) { response.once('drain', pump); return; }
    }
    run.endedAt = Date.now(); response.end();
  };
  response.on('close', () => { if (!run.endedAt) run.closedEarly = true; });
  pump();
}

// ---- 本机正向代理（普通请求 + CONNECT），计数 ----
function makeProxy(label) {
  const proxy = {label, requests: 0, connects: 0, targets: [], port: 0};
  proxy.server = http.createServer((request, response) => {
    let u;
    try { u = new URL(request.url); } catch { response.writeHead(400); return response.end(); }
    proxy.requests++; proxy.targets.push(u.host);
    const headers = {...request.headers, 'x-test-proxy': label};
    delete headers['proxy-connection'];
    const upstream = http.request({host: u.hostname, port: u.port || 80, method: request.method, path: u.pathname + u.search, headers, agent: false}, answer => {
      response.writeHead(answer.statusCode, answer.headers);
      answer.pipe(response);
    });
    upstream.on('error', () => response.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });
  proxy.server.on('connect', (request, socket, head) => {
    proxy.connects++; proxy.targets.push('CONNECT ' + request.url);
    const i = request.url.lastIndexOf(':'), host = request.url.slice(0, i), port = Number(request.url.slice(i + 1));
    const upstream = net.connect(port, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket); socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy()); upstream.on('close', () => socket.destroy());
  });
  return proxy;
}

// ---- 「手机」 ----
let currentKey = crypto.randomBytes(18).toString('base64url');
const cookieOf = (header, name) => { for (const part of String(header || '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); } return ''; };
const keyMatches = header => !!currentKey && cookieOf(header, COOKIE) === currentKey;
function phone(port, pathName, {method = 'GET', headers = {}, host, key = 'current', body} = {}) {
  return new Promise((resolve, reject) => {
    const h = {host: host ?? `${PHONE}:${port}`, ...headers};
    const jar = [key === 'current' ? `${COOKIE}=${currentKey}` : key ? `${COOKIE}=${key}` : '', headers.cookie || ''].filter(Boolean).join('; ');
    if (jar) h.cookie = jar; else delete h.cookie;
    const request = http.request({host: '127.0.0.1', port, path: pathName, method, headers: h, agent: false}, response => {
      const chunks = [];
      response.on('data', c => chunks.push(c));
      response.on('end', () => { const b = Buffer.concat(chunks); resolve({status: response.statusCode, headers: response.headers, body: b, text: b.toString('utf8')}); });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}
// 流式读：记下第一批数据到达的时间、结束或被掐断。onFirst 可以在第一批数据到达时做事（比如暂停读）。
function phoneStream(port, pathName, {headers = {}, onFirst} = {}) {
  return new Promise(resolve => {
    const out = {status: 0, headers: {}, chunks: [], bytes: 0, startedAt: Date.now(), firstAt: 0, endedAt: 0, error: '', aborted: false};
    const request = http.request({host: '127.0.0.1', port, path: pathName, headers: {host: `${PHONE}:${port}`, cookie: `${COOKIE}=${currentKey}`, ...headers}, agent: false}, response => {
      out.status = response.statusCode; out.headers = response.headers;
      response.on('data', c => { out.chunks.push(c); out.bytes += c.length; if (!out.firstAt) { out.firstAt = Date.now(); onFirst?.(response, out); } });
      response.on('end', () => { out.endedAt = Date.now(); resolve(out); });
      response.on('aborted', () => { out.aborted = true; });
      response.on('error', e => { out.error = e.message; out.endedAt = Date.now(); resolve(out); });
      response.on('close', () => { if (!out.endedAt) { out.endedAt = Date.now(); out.error ||= 'closed before end'; resolve(out); } });
    });
    request.on('error', e => { out.error = e.message; out.endedAt = Date.now(); resolve(out); });
    request.end();
  });
}
const refused = port => new Promise(resolve => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); resolve(false); }); s.once('error', e => resolve(e.code === 'ECONNREFUSED')); });
const phonePort = text => { const m = new RegExp(`^http://${PHONE.replace(/\./g, '\\.')}:(\\d+)/`).exec(text); assert.ok(m, 'phone address: ' + text); return Number(m[1]); };
const forbiddenPage = (r, pattern, what = '') => { assert.equal(r.status, 403, `${what} expected 403, got ${r.status}: ${(/<p>(.*?)<\/p>/.exec(r.text) || [, r.text.slice(0, 200)])[1]}`); if (pattern) assert.match(r.text, pattern); };

let site1, site2, proxy1, proxy2, wss, web, web2;
const sockets = new Set();
app.whenReady().then(async () => {
  try {
    console.log(`lan-web.cjs sha256 ${crypto.createHash('sha256').update(SOURCE_TEXT).digest('hex').slice(0, 16)}; REQUEST_TIMEOUT_MS=${REQUEST_TIMEOUT_MS}, IDLE_TIMEOUT_MS=${IDLE_TIMEOUT_MS}; effective ${EFFECTIVE_TIMEOUT_MS}/${EFFECTIVE_IDLE_MS}${REAL_TIMEOUT ? ' (real)' : ' (shortened in this test)'}`);
    // 第二个来源：图片和一个网页。
    site2 = makeSite('site2', {
      '/img.png': (request, response) => { response.writeHead(200, {'content-type': 'image/png', 'cache-control': 'max-age=60'}); response.end(IMAGE); },
      '/page': (request, response) => { response.writeHead(200, {'content-type': 'text/html; charset=utf-8'}); response.end('<!doctype html><html><head><title>two</title></head><body><p id="two">second origin</p></body></html>'); },
      '/echo': echo
    });
    site2.port = await listen(site2.server); site2.origin = 'http://127.0.0.1:' + site2.port;
    site1 = makeSite('site1', {
      '/': (request, response, url, site) => {
        response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'", 'x-frame-options': 'DENY', 'strict-transport-security': 'max-age=1', 'cache-control': 'no-store'});
        response.end(`<!doctype html><html><head><meta charset="utf-8"><title>one</title></head><body>
<a id="abs" href="${site.origin}/abs?x=1">abs</a>
<a id="rel" href="/rel">rel</a>
<a id="proto" href="//127.0.0.1:${site1.port}/proto">proto</a>
<form id="form" action="${site.origin}/submit"></form>
<img id="img" src="${site2.origin}/img.png">
<a id="other" href="${site2.origin}/page">other</a>
<video id="v" src="${site.origin}/video"></video>
</body></html>`);
      },
      '/echo': echo,
      '/set': (request, response) => { response.writeHead(200, {'content-type': 'text/plain', 'set-cookie': ['s200=v1; Path=/; HttpOnly; SameSite=Lax', 'tmp=gone; Path=/; Max-Age=0']}); response.end('set'); },
      '/redir': (request, response, url, site) => { response.writeHead(302, {location: site.origin + '/landing', 'set-cookie': 's302=v2; Path=/; SameSite=Lax'}); response.end(); },
      '/landing': (request, response) => { response.writeHead(200, {'content-type': 'text/plain'}); response.end('landing'); },
      '/video': serveVideo,
      '/fast': serveFast,
      '/hang': (request, response, url, site) => { site.hanging.add(response); response.on('close', () => site.hanging.delete(response)); }
    });
    site1.port = await listen(site1.server); site1.origin = 'http://127.0.0.1:' + site1.port;
    wss = new WebSocket.Server({noServer: true});
    site1.wsHandshakes = [];
    site1.server.on('upgrade', (request, socket, head) => {
      site1.wsHandshakes.push(request.headers);
      wss.handleUpgrade(request, socket, head, ws => ws.on('message', (data, binary) => ws.send(binary ? data : 'echo:' + data.toString())));
    });
    proxy1 = makeProxy('p1'); proxy1.port = await listen(proxy1.server);
    proxy2 = makeProxy('p2'); proxy2.port = await listen(proxy2.server);
    for (const s of [site1.server, site2.server, proxy1.server, proxy2.server]) s.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });

    // 假实例：A 走代理（实例会话真的设了代理，resolveProxy 给出 PROXY），B 直连模式，C 代理模式但代理没有就绪（DIRECT）。
    const sesA = session.fromPartition('lan-web-test-a'), sesB = session.fromPartition('lan-web-test-b'), sesC = session.fromPartition('lan-web-test-c');
    await sesA.setProxy({mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + proxy1.port, proxyBypassRules: '<-loopback>'});
    await sesB.setProxy({mode: 'direct'});
    await sesC.setProxy({mode: 'direct'});
    assert.equal(await sesA.resolveProxy(site1.origin + '/'), 'PROXY 127.0.0.1:' + proxy1.port);
    assert.equal(await sesB.resolveProxy(site1.origin + '/'), 'DIRECT');
    const A = 'inst-a', B = 'inst-b', C = 'inst-c';
    const modes = {[A]: 'proxy', [B]: 'direct', [C]: 'proxy'};
    const controller = {
      runtimes: new Map([[A, {status: 'running', session: sesA}], [B, {status: 'running', session: sesB}], [C, {status: 'running', session: sesC}]]),
      store: {get: id => (modes[id] ? {network: {mode: modes[id]}, environment: {language: 'ja-JP'}} : null)}
    };
    const file = path.join(root, 'lan-web.json');
    web = new LanWeb({controller, file, host: '127.0.0.1', keyMatches, lanPort: () => 0, log: (text, level) => logs.push((level || 'INFO') + ' ' + text), allowLoopback: true});

    let portA = 0, portB = 0, portC = 0, portA2 = 0;

    await step('1. open() 给出手机地址；带密钥 Cookie 打开拿到页面，注入了 /__facet/shim.js，绝对地址改成了手机地址', async () => {
      const urlA = await web.open(A, site1.origin + '/?from=phone#top', PHONE);
      portA = phonePort(urlA);
      assert.equal(urlA, `http://${PHONE}:${portA}/?from=phone#top`);
      assert.equal(await web.open(A, site1.origin + '/other', PHONE), `http://${PHONE}:${portA}/other`, 'same instance + origin → same port');
      const before = count(site1, '/');
      const r = await phone(portA, '/?from=phone', {headers: NAV});
      assert.equal(r.status, 200, r.text.slice(0, 300));
      assert.match(r.headers['content-type'], /text\/html/);
      assert.equal(count(site1, '/'), before + 1);
      const html = r.text;
      assert.match(html, /<head><script>window\.__FACET__=\{[^<]*\}<\/script><script src="\/__facet\/shim\.js"><\/script><meta charset="utf-8">/, 'shim injected right after <head>');
      const config = JSON.parse(/window\.__FACET__=(\{.*?\})<\/script>/.exec(html)[1]);
      assert.equal(config.origin, site1.origin);
      const attr = id => { const m = new RegExp(`id="${id}" (?:href|src|action)="([^"]*)"`).exec(html); assert.ok(m, 'element ' + id); return m[1]; };
      const base = `http://${PHONE}:${portA}/`;
      assert.equal(attr('abs'), '/abs?x=1'); assert.equal(new URL(attr('abs'), base).href, `http://${PHONE}:${portA}/abs?x=1`);
      assert.equal(attr('rel'), '/rel');
      assert.equal(attr('proto'), '/proto');
      assert.equal(attr('form'), '/submit');
      assert.equal(attr('v'), '/video');
      assert.equal(attr('img'), `/__facet/x/http/127.0.0.1:${site2.port}/img.png`);
      assert.equal(attr('other'), `/__facet/x/http/127.0.0.1:${site2.port}/page`);
      assert.ok(!html.includes(site1.origin + '/abs') && !html.includes(site2.origin + '/img'), 'no real absolute address left in the attributes');
      for (const h of ['content-security-policy', 'x-frame-options', 'strict-transport-security', 'set-cookie']) assert.equal(r.headers[h], undefined, h + ' dropped');
      const hit = site1.hits.filter(h => h.path === '/').at(-1);
      assert.equal(hit.headers['user-agent'], UA, 'the phone UA goes to the site');
      assert.equal(hit.headers['accept-language'], 'ja-JP,ja;q=0.9', 'Accept-Language from the instance');
      assert.equal(cookieOf(hit.headers.cookie, COOKIE), '', 'the phone-access key never reaches the site');
      const shim = await phone(portA, '/__facet/shim.js');
      assert.equal(shim.status, 200); assert.match(shim.headers['content-type'], /javascript/); assert.match(shim.text, /FACET_FACTORY/);
      return `port ${portA}`;
    });

    await step('2. 没有密钥 Cookie、密钥不对、更换密钥后的旧 Cookie、Host 不对 → 403，网站没收到请求', async () => {
      const before = site1.hits.length;
      forbiddenPage(await phone(portA, '/echo', {key: ''}), /没有访问密钥/);
      forbiddenPage(await phone(portA, '/echo', {key: 'wrong-' + currentKey}), /密钥/);
      const old = currentKey;
      currentKey = crypto.randomBytes(18).toString('base64url');   // 「更换密钥」
      forbiddenPage(await phone(portA, '/echo', {key: old}), /密钥已更换/);
      assert.equal((await phone(portA, '/echo')).status, 200, 'the new key works');
      forbiddenPage(await phone(portA, '/echo', {host: `example.com:${portA}`}), /地址不对/);
      forbiddenPage(await phone(portA, '/echo', {host: `${PHONE}:${portA + 1}`}), /地址不对/);
      forbiddenPage(await phone(portA, '/echo', {host: `8.8.8.8:${portA}`}), /地址不对/);
      forbiddenPage(await phone(portA, '/echo', {host: `${PHONE}`}), /地址不对/);
      forbiddenPage(await phone(portA, '/__facet/shim.js', {key: ''}), /没有访问密钥/);
      assert.equal(site1.hits.length, before + 1, 'only the request with the new key reached the site');
    });

    await step('3. Set-Cookie（200 回答和 302 跳转）写回实例会话，下一次请求带上；手机的密钥 Cookie 不给网站', async () => {
      const set = await phone(portA, '/set');
      assert.equal(set.status, 200); assert.equal(set.text, 'set'); assert.equal(set.headers['set-cookie'], undefined, 'Set-Cookie not passed to the phone');
      const redir = await phone(portA, '/redir', {headers: NAV});
      assert.equal(redir.status, 302); assert.equal(redir.headers['set-cookie'], undefined);
      assert.equal(new URL(redir.headers.location, `http://${PHONE}:${portA}/redir`).href, `http://${PHONE}:${portA}/landing`, 'Location rewritten: ' + redir.headers.location);
      assert.equal(count(site1, '/landing'), 0, 'the redirect is handed to the phone, not followed on the computer');
      const names = async () => (await sesA.cookies.get({url: site1.origin + '/'})).map(c => c.name + '=' + c.value).sort();
      await wait(async () => { const n = await names(); return n.includes('s200=v1') && n.includes('s302=v2'); }, 'cookies in the instance session', 3000);
      const stored = await sesA.cookies.get({url: site1.origin + '/'});
      assert.equal(stored.find(c => c.name === 's200').httpOnly, true, 'HttpOnly kept');
      assert.ok(!stored.some(c => c.name === 'tmp'), 'Max-Age=0 not stored');
      const companion = await session.fromPartition('arena-core-lan-web-' + A).cookies.get({});
      assert.ok(!companion.some(c => ['s200', 's302'].includes(c.name)), 'companion session keeps no cookies of its own');
      await sesA.cookies.set({url: site1.origin + '/', name: 'pc', value: 'desk'});   // 电脑上实例里的登录
      const landing = await phone(portA, new URL(redir.headers.location, `http://${PHONE}:${portA}/`).pathname);
      assert.equal(landing.text, 'landing');
      const e = JSON.parse((await phone(portA, '/echo')).text);
      const sent = e.headers.cookie || '';
      for (const want of ['s200=v1', 's302=v2', 'pc=desk']) assert.ok(sent.split('; ').includes(want), `site got ${want}: ${sent}`);
      assert.equal(cookieOf(sent, COOKIE), '', 'phone-access key not forwarded');
      return 'site saw: ' + sent;
    });

    await step('4. 两个实例打开同一个来源是两个端口；Origin/Referer 是另一个实例的端口 → 403', async () => {
      portB = phonePort(await web.open(B, site1.origin + '/', PHONE));
      assert.notEqual(portB, portA);
      const before = site1.hits.length;
      forbiddenPage(await phone(portB, '/echo', {headers: {origin: `http://${PHONE}:${portA}`}}), /另一个实例/);
      forbiddenPage(await phone(portB, '/echo', {headers: {referer: `http://${PHONE}:${portA}/`}}), /另一个实例/);
      forbiddenPage(await phone(portA, '/echo', {headers: {origin: `http://${PHONE}:${portB}`, referer: `http://${PHONE}:${portA}/`}}), /另一个实例/);
      assert.equal(site1.hits.length, before, 'nothing reached the site');
      const own = await phone(portB, '/echo', {headers: {referer: `http://${PHONE}:${portB}/page`}});
      assert.equal(own.status, 200);
      const e = JSON.parse(own.text);
      assert.ok(!/s200|s302|pc=/.test(e.headers.cookie || ''), 'B does not get A’s cookies: ' + e.headers.cookie);
      assert.equal(e.headers.referer, site1.origin + '/page', 'Referer turned back into the real address');
      return `A ${portA}, B ${portB}`;
    });

    await step('5. 实例停止后拒绝（runtime.status = stopped）', async () => {
      const rB = controller.runtimes.get(B);
      rB.status = 'stopped';
      try {
        const before = site1.hits.length;
        const r = await phone(portB, '/echo');
        assert.equal(r.status, 503, 'refused as unavailable, got ' + r.status);
        assert.match(r.text, /没有在运行/);
        assert.equal(site1.hits.length, before);
        await assert.rejects(web.open(B, site1.origin + '/x', PHONE), /没有在运行/);
        controller.runtimes.delete(B);
        const gone = await phone(portB, '/echo');
        assert.ok(gone.status >= 400 && /没有在运行/.test(gone.text), 'runtime removed → refused');
        assert.equal(site1.hits.length, before);
        return 'status ' + r.status;
      } finally { rB.status = 'running'; controller.runtimes.set(B, rB); }
    });

    await step('6. 代理没就绪（代理模式 + resolveProxy 给出 DIRECT）→ 失败，不直连', async () => {
      portC = phonePort(await web.open(C, site1.origin + '/', PHONE));
      const before = site1.hits.length, p1 = proxy1.requests + proxy1.connects, p2 = proxy2.requests + proxy2.connects;
      const r = await phone(portC, '/echo');
      assert.equal(r.status, 503, 'refused as unavailable, got ' + r.status);
      assert.match(r.text, /实例的代理还没有就绪；不会改用直连/);
      const ws = await new Promise(resolve => {
        const s = new WebSocket(`ws://127.0.0.1:${portC}/ws`, {headers: {host: `${PHONE}:${portC}`, cookie: `${COOKIE}=${currentKey}`}, origin: `http://${PHONE}:${portC}`});
        s.on('open', () => { s.close(); resolve('open'); }); s.on('error', e => resolve('error ' + e.message)); s.on('unexpected-response', () => resolve('refused'));
      });
      assert.notEqual(ws, 'open', 'WebSocket refused too');
      await sleep(300);
      assert.equal(site1.hits.length, before, 'the site got nothing'); assert.equal(site1.wsHandshakes.length, 0);
      assert.equal(proxy1.requests + proxy1.connects + proxy2.requests + proxy2.connects, p1 + p2);
      return `status ${r.status}; ws ${ws}`;
    });

    await step('7. 走实例的代理：代理计数增加，网站收到经代理来的请求；实例换代理后跟上；直连实例不经代理', async () => {
      const p = proxy1.requests, hits = site1.hits.length;
      const e = JSON.parse((await phone(portA, '/echo?n=7')).text);
      assert.equal(e.headers['x-test-proxy'], 'p1');
      assert.equal(proxy1.requests, p + 1); assert.equal(site1.hits.length, hits + 1);
      assert.ok(proxy1.targets.includes('127.0.0.1:' + site1.port));
      // 实例的代理换了（例如实例重启换了端口）
      await sesA.setProxy({mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + proxy2.port, proxyBypassRules: '<-loopback>'});
      const q = proxy2.requests;
      const e2 = JSON.parse((await phone(portA, '/echo?n=7b')).text);
      assert.equal(e2.headers['x-test-proxy'], 'p2'); assert.equal(proxy2.requests, q + 1);
      await sesA.setProxy({mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + proxy1.port, proxyBypassRules: '<-loopback>'});
      const before = [proxy1.requests, proxy2.requests];
      const d = JSON.parse((await phone(portB, '/echo?n=7c')).text);
      assert.equal(d.headers['x-test-proxy'], undefined);
      assert.deepEqual([proxy1.requests, proxy2.requests], before, 'direct instance does not use a proxy');
      const back = JSON.parse((await phone(portA, '/echo?n=7d')).text);
      assert.equal(back.headers['x-test-proxy'], 'p1');
      return `proxy1 requests ${proxy1.requests}, proxy2 ${proxy2.requests}`;
    });

    await step('8a. 大文件 Range：bytes=1000000-1999999 → 206、Content-Range、字节正确（经代理）', async () => {
      const r = await phone(portA, '/video?ms=100', {headers: {range: 'bytes=1000000-1999999', 'sec-fetch-dest': 'video', accept: '*/*'}});
      assert.equal(r.status, 206);
      assert.equal(r.headers['content-range'], `bytes 1000000-1999999/${VIDEO_SIZE}`);
      assert.equal(r.headers['content-type'], 'video/mp4'); assert.equal(r.headers['accept-ranges'], 'bytes');
      assert.equal(r.body.length, 1000000);
      assert.ok(r.body.equals(VIDEO.subarray(1000000, 2000000)), 'bytes match');
      const tail = await phone(portA, '/video?ms=10', {headers: {range: `bytes=${VIDEO_SIZE - 300000}-`}});
      assert.equal(tail.status, 206); assert.equal(tail.headers['content-range'], `bytes ${VIDEO_SIZE - 300000}-${VIDEO_SIZE - 1}/${VIDEO_SIZE}`);
      assert.ok(tail.body.equals(VIDEO.subarray(VIDEO_SIZE - 300000)));
      return 'content-length header from proxy: ' + (r.headers['content-length'] ?? '(none, chunked)');
    });

    let hangMs = 0;
    await step(`8c-0. 一直不回答的网站：${EFFECTIVE_TIMEOUT_MS} ms 后 504（确认测试缩短的超时确实作用在 forward() 上）`, async () => {
      const t = Date.now();
      const r = await phone(portA, '/hang');
      hangMs = Date.now() - t;
      assert.equal(r.status, 504, 'got ' + r.status + ' ' + r.text.slice(0, 200));
      assert.ok(hangMs >= EFFECTIVE_TIMEOUT_MS - 200 && hangMs < EFFECTIVE_TIMEOUT_MS + 4000, `took ${hangMs} ms`);
      await wait(() => site1.hanging.size === 0, 'the hanging upstream request is closed', 5000);
      return `504 after ${hangMs} ms`;
    });

    const interval = REAL_TIMEOUT ? Math.ceil((REQUEST_TIMEOUT_MS + 10000) / (VIDEO_SIZE / VIDEO_CHUNK)) : 125;
    const plannedMs = interval * (VIDEO_SIZE / VIDEO_CHUNK - 1);
    let full = null, run = null;
    await step(`8b. 流式转发：20 MB 慢慢发（每 ${interval} ms 256 KB，约 ${Math.round(plannedMs / 1000)} 秒），网站还没发完手机已经收到第一批数据`, async () => {
      const runs = site1.videoRuns.length;
      full = await phoneStream(portA, `/video?ms=${interval}`, {headers: {'sec-fetch-dest': 'video', accept: '*/*', range: 'bytes=0-'}});
      run = site1.videoRuns[runs];
      assert.ok(run, 'the site served it');
      assert.equal(full.status, 206);
      assert.ok(full.firstAt, 'some data arrived');
      const firstAfter = full.firstAt - full.startedAt;
      assert.ok(firstAfter < 3000, `first bytes after ${firstAfter} ms`);
      assert.ok(!run.endedAt || full.firstAt < run.endedAt - plannedMs / 2, 'first bytes arrived long before the site finished');
      return `first bytes after ${firstAfter} ms; site ${run.endedAt ? 'finished after ' + (run.endedAt - run.started) + ' ms' : 'did not finish (' + run.written + ' bytes written)'}`;
    });
    await step(`8c. 比超时（${EFFECTIVE_TIMEOUT_MS} ms）更久的慢下载不被中途掐断，20 MB 全部收到且字节正确`, async () => {
      assert.ok(full && run, 'needs 8b');
      if (!REAL_TIMEOUT) assert.ok(hangMs && hangMs < REQUEST_TIMEOUT_MS / 2, 'the shortened timeout is in effect (8c-0)');
      const took = (full.endedAt || Date.now()) - full.startedAt;
      const detail = `took ${took} ms, got ${full.bytes} of ${VIDEO_SIZE} bytes, error "${full.error}", aborted ${full.aborted}, site wrote ${run.written} closedEarly ${run.closedEarly}`;
      assert.ok(plannedMs > EFFECTIVE_TIMEOUT_MS, 'the download is longer than the timeout');
      assert.equal(full.error, '', detail);
      assert.equal(full.bytes, VIDEO_SIZE, detail);
      assert.ok(Buffer.concat(full.chunks).equals(VIDEO), 'bytes match');
      assert.ok(took > EFFECTIVE_TIMEOUT_MS, detail);
      return detail;
    });
    await step('8d. 背压：手机暂停读 2 秒时，网站那头也停下来（不把 20 MB 全读进电脑内存）', async () => {
      const runs = site1.videoRuns.length;
      let snapshot = -1;
      const out = await phoneStream(portA, '/fast', {headers: {'sec-fetch-dest': 'video', accept: '*/*'}, onFirst: response => {
        response.pause();
        setTimeout(() => { snapshot = site1.videoRuns[runs]?.written ?? -1; response.resume(); }, 2000);
      }});
      const r = site1.videoRuns[runs];
      const detail = `site had written ${(snapshot / 1048576).toFixed(1)} MB of 20 MB while the phone was not reading; phone got ${out.bytes} bytes, error "${out.error}"`;
      assert.equal(out.bytes, VIDEO_SIZE, detail);
      assert.ok(Buffer.concat(out.chunks).equals(VIDEO), 'bytes match');
      assert.ok(r && snapshot >= 0, 'snapshot taken');
      assert.ok(snapshot < VIDEO_SIZE * 0.6, detail);
      return detail;
    });
    await step('8f. 手机中途断开（视频跳到别处）：电脑这头也停止向网站要数据', async () => {
      const runs = site1.videoRuns.length;
      let request = null;
      const got = await new Promise((resolve, reject) => {
        request = http.request({host: '127.0.0.1', port: portA, path: '/video?ms=100', headers: {host: `${PHONE}:${portA}`, cookie: `${COOKIE}=${currentKey}`, range: 'bytes=0-'}, agent: false}, response => {
          let bytes = 0;
          response.on('data', c => { bytes += c.length; if (bytes >= 600000) { request.destroy(); resolve(bytes); } });
          response.on('error', () => {});
        });
        request.on('error', () => {});
        setTimeout(() => reject(Error('no data')), 10000);
        request.end();
      });
      const run = await wait(() => site1.videoRuns[runs]?.closedEarly && site1.videoRuns[runs], 'the site’s answer is closed', 4000);
      assert.ok(run.written < VIDEO_SIZE / 2, 'stopped early: ' + run.written);
      return `phone took ${got} bytes and left; site stopped after ${run.written} bytes`;
    });
    await step(`8e. 手机暂停读超过空闲超时（${EFFECTIVE_IDLE_MS} ms + 2 s，像暂停的视频）再继续读：传输没有断`, async () => {
      assert.ok(IDLE_TIMEOUT_MS, 'IDLE_TIMEOUT_MS in lan-web.cjs');
      const runs = site1.videoRuns.length;
      const out = await phoneStream(portA, '/fast', {headers: {'sec-fetch-dest': 'video', accept: '*/*'}, onFirst: response => {
        response.pause();
        setTimeout(() => response.resume(), EFFECTIVE_IDLE_MS + 2000);
      }});
      const r = site1.videoRuns[runs];
      assert.equal(out.bytes, VIDEO_SIZE, `cut: phone got ${out.bytes} of ${VIDEO_SIZE} bytes, error "${out.error}", site wrote ${r?.written}, closedEarly ${r?.closedEarly}`);
      return `complete (${out.bytes} bytes)`;
    });

    await step('9. 跨来源资源走网关 /__facet/x/http/<host:port>/…；从网关打开别的来源的网页 → 302 到那个来源自己的端口', async () => {
      const hits = count(site2, '/img.png'), p = proxy1.requests;
      const img = await phone(portA, `/__facet/x/http/127.0.0.1:${site2.port}/img.png`, {headers: {'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors', referer: `http://${PHONE}:${portA}/`, accept: 'image/*'}});
      assert.equal(img.status, 200); assert.equal(img.headers['content-type'], 'image/png');
      assert.ok(img.body.equals(IMAGE), 'image bytes');
      assert.equal(count(site2, '/img.png'), hits + 1); assert.ok(proxy1.requests > p, 'through the instance proxy');
      const seen = site2.hits.filter(h => h.path === '/img.png').at(-1).headers;
      assert.equal(seen.referer, site1.origin + '/', 'cross-origin Referer is the real origin only');
      assert.equal(seen['sec-fetch-site'], 'same-site', 'Sec-Fetch-Site recomputed from real addresses (127.0.0.1 vs 127.0.0.1 is same-site)');
      const pageHits = count(site2, '/page');
      const nav = await phone(portA, `/__facet/x/http/127.0.0.1:${site2.port}/page?q=1`, {headers: {...NAV, 'sec-fetch-site': 'same-origin', referer: `http://${PHONE}:${portA}/`}});
      assert.equal(nav.status, 302);
      assert.equal(count(site2, '/page'), pageHits, 'the redirect is answered without fetching');
      portA2 = phonePort(nav.headers.location);
      assert.ok(![portA, portB, portC].includes(portA2), 'own port for the second origin');
      assert.equal(nav.headers.location, `http://${PHONE}:${portA2}/page?q=1`);
      assert.equal(await web.open(A, site2.origin + '/page?q=1', PHONE), nav.headers.location, 'open() agrees');
      const two = await phone(portA2, '/page?q=1', {headers: NAV});
      assert.equal(two.status, 200); assert.match(two.text, /second origin/); assert.match(two.text, /\/__facet\/shim\.js/);
      return `second origin port ${portA2}`;
    });

    await step('10. 禁止的地址经网关 → 403；open() 也拒绝', async () => {
      const before = [proxy1.requests, proxy1.connects];
      for (const target of ['http/192.168.1.1/', 'http/10.0.0.1:8080/admin', 'https/172.16.0.1/', 'http/169.254.169.254/latest/meta-data', 'http/[fd00::1]/', 'http/[fe80::1]:8080/', 'http/[::ffff:192.168.1.1]/', 'http/printer/', 'http/router.lan/', 'http/0.0.0.0:' + site1.port + '/echo', 'http/100.64.0.1/']) {
        forbiddenPage(await phone(portA, '/__facet/x/' + target), /本机、局域网和保留地址/, target);
        forbiddenPage(await phone(portA, '/__facet/x/' + target, {headers: NAV}), /本机、局域网和保留地址/, target + ' (document)');
      }
      forbiddenPage(await phone(portA, `/__facet/x/http/user:pw@127.0.0.1:${site1.port}/echo`), null, 'user:pw@');
      assert.deepEqual([proxy1.requests, proxy1.connects], before, 'nothing went out');
      await assert.rejects(web.open(A, 'http://192.168.1.1/', PHONE), /本机、局域网和保留地址/);
      await assert.rejects(web.open(A, 'http://10.0.0.1/', PHONE), /本机、局域网和保留地址/);
      await assert.rejects(web.open(A, 'file:///C:/Windows/win.ini', PHONE));
      await assert.rejects(web.open(A, site1.origin + '/', 'example.com'), /地址不对/);
    });

    let relay = null;
    await step('可选. WebSocket 经实例的代理（CONNECT 隧道）转发，Origin 换回真实来源、Cookie 用实例的；别的实例或没有密钥的握手被拒', async () => {
      const connects = proxy1.connects;
      const messages = [];
      relay = await new Promise((resolve, reject) => {
        const s = new WebSocket(`ws://127.0.0.1:${portA}/ws`, {headers: {host: `${PHONE}:${portA}`, cookie: `${COOKIE}=${currentKey}`}, origin: `http://${PHONE}:${portA}`});
        s.on('message', d => messages.push(d.toString()));
        s.once('open', () => resolve(s)); s.once('error', reject); s.once('unexpected-response', (q, res) => reject(Error('unexpected ' + res.statusCode)));
      });
      relay.send('hi');
      await wait(() => messages.includes('echo:hi'), 'echo over the relay');
      assert.equal(proxy1.connects, connects + 1, 'tunnel through the instance proxy');
      const hs = site1.wsHandshakes.at(-1);
      assert.equal(hs.origin, site1.origin);
      assert.ok((hs.cookie || '').split('; ').includes('s200=v1'), 'instance cookie: ' + hs.cookie);
      assert.equal(cookieOf(hs.cookie, COOKIE), '');
      const refusedWs = opts => new Promise(resolve => {
        const s = new WebSocket(`ws://127.0.0.1:${opts.port}/ws`, {headers: {host: `${PHONE}:${opts.port}`, ...(opts.key ? {cookie: `${COOKIE}=${currentKey}`} : {})}, origin: opts.origin});
        s.on('open', () => { s.close(); resolve(false); }); s.on('error', () => resolve(true)); s.on('unexpected-response', () => resolve(true));
      });
      const handshakes = site1.wsHandshakes.length;
      assert.equal(await refusedWs({port: portB, key: true, origin: `http://${PHONE}:${portA}`}), true, 'Origin of another instance');
      assert.equal(await refusedWs({port: portA, key: false, origin: `http://${PHONE}:${portA}`}), true, 'no key');
      assert.equal(await refusedWs({port: portA, key: true, origin: 'http://evil.example'}), true, 'foreign origin');
      assert.equal(site1.wsHandshakes.length, handshakes);
    });

    await step('11. close() 之后所有端口不再监听，WebSocket 断开；端口记在文件里，下次同一实例和来源用回同一个端口', async () => {
      const ports = [portA, portB, portC, portA2].filter(Boolean);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(saved.ports[`${A} ${site1.origin}`], portA); assert.equal(saved.ports[`${B} ${site1.origin}`], portB);
      const closed = relay ? new Promise(resolve => (relay.readyState === WebSocket.CLOSED ? resolve() : relay.once('close', resolve))) : null;
      await web.close();
      for (const port of ports) assert.equal(await refused(port), true, 'port ' + port + ' closed');
      if (closed) await Promise.race([closed, sleep(3000).then(() => { throw Error('WebSocket still open'); })]);
      web2 = new LanWeb({controller, file, host: '127.0.0.1', keyMatches, lanPort: () => 0, log: () => {}, allowLoopback: true});
      assert.equal(await web2.open(A, site1.origin + '/again', PHONE), `http://${PHONE}:${portA}/again`);
      assert.equal((await phone(portA, '/echo')).status, 200);
      await web2.close();
      assert.equal(await refused(portA), true);
      return 'closed ports ' + ports.join(', ');
    });
  } catch (error) {
    failures.push({name: 'setup', error: String(error?.stack || error)}); console.error(error);
  } finally {
    try { await web?.close(); } catch {}
    try { await web2?.close(); } catch {}
    for (const s of [site1, site2]) for (const r of s?.hanging || []) try { r.destroy(); } catch {}
    try { for (const c of wss?.clients || []) c.terminate(); wss?.close(); } catch {}
    for (const socket of sockets) socket.destroy();
    for (const s of [site1?.server, site2?.server, proxy1?.server, proxy2?.server]) try { s?.closeAllConnections?.(); s?.close(); } catch {}
    console.log(`\n${results.length} passed, ${failures.length} failed`);
    for (const f of failures) console.log('FAILED: ' + f.name + '\n  ' + f.error.split('\n').slice(0, 3).join('\n  '));
    for (const o of observations) console.log('OBSERVED: ' + o.name + ' — ' + o.note);
    if (logs.length) console.log('LanWeb log:\n  ' + logs.slice(0, 20).join('\n  '));
    const code = failures.length ? 1 : 0;
    setTimeout(() => { try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}); } catch {} app.exit(code); }, 200);
  }
});
