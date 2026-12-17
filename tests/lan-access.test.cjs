'use strict';
// 手机访问的入口：谁能进、凭什么进、能拿到什么。不启动 Electron；画面转发用替身。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const {WebSocket} = require('ws');
const {LanAccess, loadSettings, normalizeSettings, privateAddress, lanAddresses, rewriteCandidate, cleanSites, webURL, DEFAULT_SITES, COOKIE, MAX_VIEWERS, MAX_INPUTS_PER_SECOND} = require('../src/main/lan-access.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function get(port, pathname, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    // A new connection for every request, so a closed server shows as a refused connection.
    const request = http.request({host: '127.0.0.1', port, path: pathname, method, agent: false, headers: {host: '127.0.0.1:' + port, ...headers}}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers, body}));
    });
    request.on('error', reject);
    request.end();
  });
}
// Resolves with the socket and a reader that waits for the next message of a type.
function open(port, key, {origin, cookie, path: pathname = '/ws'} = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {headers: {cookie: cookie ?? `${COOKIE}=${key}`}, origin: origin ?? `http://127.0.0.1:${port}`});
    const inbox = [], waiting = [];
    socket.on('message', raw => {
      const message = JSON.parse(String(raw));
      const index = waiting.findIndex(item => item.type === message.type);
      if (index >= 0) waiting.splice(index, 1)[0].resolve(message); else inbox.push(message);
    });
    const next = (type, ms = 2000) => {
      const index = inbox.findIndex(item => item.type === type);
      if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
      return new Promise((done, fail) => { const item = {type, resolve: done}; waiting.push(item); setTimeout(() => fail(Error('no ' + type + ' message')), ms); });
    };
    socket.on('open', () => resolve({socket, next, send: message => socket.send(JSON.stringify(message))}));
    socket.on('unexpected-response', (_request, response) => reject(Object.assign(Error('refused'), {status: response.statusCode})));
    socket.on('error', error => reject(error));
  });
}
function setup(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facet-lan-test-')), file = path.join(dir, 'lan-access.json');
  const rows = [{id: 'a', name: '实例 1', status: 'running', node: '日本 01', title: 'YouTube'}, {id: 'b', name: '实例 2', status: 'stopped', node: '本机 IP 直连', title: ''}];
  const calls = [];
  const cast = {
    viewers: new Map(),
    async start(viewer, id) { calls.push(['start', id, viewer.localAddress, viewer.remoteAddress]); if (id === 'b') throw Error('实例没有在运行'); this.viewers.set(viewer.id, viewer); },
    signal(id, data) { calls.push(['signal', data]); },
    stop(id) { calls.push(['stop']); this.viewers.delete(id); },
    // Operating the page: what the phone asks for is recorded; where the page is can be set by a test.
    where: null,
    input(id, message) { calls.push(['input', message.kind]); return true; },
    async navigate(id, action, url) { calls.push(['nav', action, url]); if (action === 'go' && !/^https?:/.test(url)) throw Error('仅允许不含用户名密码的 HTTP/HTTPS 网址'); },
    page(id) { return this.viewers.has(id) ? this.where : null; },
    // The phone's own pages: tabs of an instance and opening an address. slow: how long opening a tab takes.
    slow: 0,
    tabList: {tabs: [{id: 't1', title: 'YouTube', url: 'https://www.youtube.com/', active: true, loading: false}], recent: []},
    tabs(id) { return id === 'a' ? this.tabList : null; },
    async tab(id, action, detail) {
      calls.push(['tab', id, action, detail.tabId, detail.url]);
      if (this.slow) { await sleep(this.slow); calls.push(['tab done']); }
      if (action === 'close' && detail.tabId === 'last') throw Error('至少保留一个标签页');
    },
    async open(id, url) { calls.push(['open', id, url]); }
  };
  const access = new LanAccess({file, settings: loadSettings(file), instances: () => rows, cast, host: '127.0.0.1', interfaces: () => ({'WLAN': [{address: '192.168.1.20', family: 'IPv4', internal: false}]}), ...extra});
  t.after(async () => { await access.stop(); fs.rmSync(dir, {recursive: true, force: true}); });
  return {access, file, rows, calls, cast};
}

test('默认关闭，密钥随机生成并保存；配置损坏时明确报错', t => {
  const {access, file} = setup(t);
  assert.deepEqual([access.settings.enabled, access.listening, access.uiSnapshot().addresses.length], [false, false, 0]);
  assert.match(access.settings.key, /^[A-Za-z0-9_-]{24}$/);
  assert.notEqual(normalizeSettings(null).key, normalizeSettings(null).key);
  assert.equal(normalizeSettings({enabled: 'yes', port: 80, key: 'short'}).enabled, false);
  assert.equal(normalizeSettings({port: 80}).port, null);
  fs.writeFileSync(file, '{broken');
  assert.throws(() => loadSettings(file), /手机访问配置损坏/);
});

test('只把私有网段和本机算作局域网；给手机的地址先列家用网段，虚拟网卡排最后', () => {
  for (const address of ['192.168.1.5', '10.0.0.8', '172.16.0.1', '172.31.255.254', '127.0.0.1', '169.254.3.4', '::1', 'fe80::1', 'fd12::5', '::ffff:192.168.1.5']) assert.equal(privateAddress(address), true, address);
  for (const address of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '100.64.0.1', '192.169.1.1', '2001:db8::1', '::ffff:8.8.8.8', '', 'example.com', undefined]) assert.equal(privateAddress(address), false, String(address));
  const rows = lanAddresses({
    'vEthernet (WSL)': [{address: '172.26.128.1', family: 'IPv4', internal: false}],
    'Loopback': [{address: '127.0.0.1', family: 'IPv4', internal: true}],
    '以太网': [{address: '10.1.2.3', family: 'IPv4', internal: false}, {address: 'fe80::1', family: 'IPv6', internal: false}],
    'WLAN': [{address: '192.168.1.20', family: 'IPv4', internal: false}],
    '宽带': [{address: '203.0.113.9', family: 'IPv4', internal: false}],
    '自动专用': [{address: '169.254.10.1', family: 'IPv4', internal: false}]
  });
  assert.deepEqual(rows.map(row => [row.address, row.virtual]), [['192.168.1.20', false], ['10.1.2.3', false], ['172.26.128.1', true]]);
});

test('候选地址里的 .local 隐藏名换成双方实际通信的地址，其余不动', () => {
  const hidden = {candidate: {candidate: 'candidate:1 1 udp 2113937151 3f6c1f8e-1b2a-4c5d-9e7f-aabbccddeeff.local 51234 typ host generation 0', sdpMid: '0', sdpMLineIndex: 0}};
  assert.equal(rewriteCandidate(hidden, '::ffff:192.168.1.20').candidate.candidate, 'candidate:1 1 udp 2113937151 192.168.1.20 51234 typ host generation 0');
  assert.equal(rewriteCandidate(hidden, '192.168.1.20').candidate.sdpMid, '0');
  assert.equal(hidden.candidate.candidate.includes('.local'), true, 'the original is not modified');
  const plain = {candidate: {candidate: 'candidate:1 1 udp 2113937151 192.168.1.7 51234 typ host', sdpMid: '0'}};
  assert.equal(rewriteCandidate(plain, '192.168.1.20'), plain);
  assert.equal(rewriteCandidate(hidden, 'not-an-address'), hidden);
  const description = {description: {type: 'offer', sdp: 'v=0'}};
  assert.equal(rewriteCandidate(description, '192.168.1.20'), description);
});

test('开启后才监听；没有密钥、密钥不对、用域名访问、从公网来访都进不来，并说明原因', async t => {
  const lines = [], {access, file} = setup(t, {log: (text, level) => lines.push([level, text])});
  const on = await access.save({enabled: true});
  assert.equal(on.running, true);
  const {port, key} = access.settings;
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).enabled, true);
  assert.deepEqual(on.addresses, [{name: 'WLAN', address: '192.168.1.20', virtual: false, url: `http://192.168.1.20:${port}/?k=${key}`}]);

  const bare = await get(port, '/');
  assert.equal(bare.status, 403);
  assert.match(bare.body, /无法打开：地址里没有访问密钥/);
  assert.match(bare.body, /包括 \?k= 后面的一段/);
  assert.equal(bare.headers['set-cookie'], undefined);
  const wrong = await get(port, '/?k=' + 'x'.repeat(24));
  assert.equal(wrong.status, 403);
  assert.match(wrong.body, /无法打开：访问密钥不对/);
  assert.equal(wrong.headers['set-cookie'], undefined);
  assert.match((await get(port, '/', {cookie: `${COOKIE}=${'y'.repeat(24)}`})).body, /访问密钥不对/, 'a cookie from before the key was changed');
  assert.equal((await get(port, '/viewer.js')).status, 403, 'page files need the key as well');
  assert.equal((await get(port, '/check')).status, 403);
  // The reasons are in the application log too, once per visitor and reason.
  assert.deepEqual(lines.filter(([level]) => level === 'WARN'), [['WARN', '手机访问：没有让 127.0.0.1 进来（地址里没有访问密钥）'], ['WARN', '手机访问：没有让 127.0.0.1 进来（访问密钥不对）']]);

  const cookie = {cookie: `${COOKIE}=${key}`};
  const page = await get(port, '/', cookie);
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>千面 · 手机访问<\/title>/);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(page.headers['cache-control'], 'no-store');
  for (const [pathname, type] of [['/viewer.js', 'text/javascript'], ['/viewer.css', 'text/css']]) {
    const file = await get(port, pathname, cookie);
    assert.equal(file.status, 200);
    assert(file.headers['content-type'].startsWith(type));
  }
  assert.equal((await get(port, '/v1/instances', cookie)).status, 404, 'nothing of the control API is served here');
  assert.equal((await get(port, '/../main/main.cjs', cookie)).status, 404);
  assert.equal((await get(port, '/', cookie, 'POST')).status, 405);
  // A name instead of an address is how a hostile web page would reach a local server (DNS rebinding).
  const named = await get(port, '/', {...cookie, host: 'evil.example:' + port});
  assert.equal(named.status, 403);
  assert.match(named.body, /无法打开：地址不对/);
  assert.equal((await get(port, '/', {...cookie, host: '127.0.0.1:1'})).status, 403);
  assert.equal((await get(port, '/', {...cookie, host: '8.8.8.8:' + port})).status, 403);

  // A visitor from a public address is refused whatever it sends.
  const answer = {};
  access.handle({url: '/?k=' + key, method: 'GET', headers: {host: '203.0.113.9:' + port}, socket: {remoteAddress: '203.0.113.50'}}, {writeHead(status) { answer.status = status; }, end(body) { answer.body = body; }});
  assert.equal(answer.status, 403);
  assert.match(answer.body, /无法打开：这部设备不在电脑所在的局域网里/);

  await access.save({enabled: false});
  assert.equal(access.listening, false);
  await assert.rejects(get(port, '/', cookie), /ECONNREFUSED/);
});

test('带密钥的地址直接给出页面，不靠跳转和 Cookie：从扫码工具打开、或浏览器不留 Cookie 时也能用', async t => {
  const {access} = setup(t);
  await access.save({enabled: true});
  const {port, key} = access.settings;

  // No cookie is sent with any of these requests, as from a browser that holds it back or keeps none.
  const entry = await get(port, '/?k=' + key);
  assert.equal(entry.status, 200, 'no redirect: a phone that drops the cookie on a redirect would be turned away');
  assert.equal(entry.headers.location, undefined);
  assert.match(entry.body, /<title>千面 · 手机访问<\/title>/);
  assert.match(entry.headers['set-cookie'][0], new RegExp(`^${COOKIE}=${key}; Path=/; HttpOnly; SameSite=Lax; Max-Age=`));
  // The page's own files carry the key in their address.
  const links = [...entry.body.matchAll(/(?:href|src)="(\/viewer\.[a-z]+[^"]*)"/g)].map(match => match[1]);
  assert.deepEqual(links, [`/viewer.css?k=${key}`, `/viewer.js?k=${key}`]);
  for (const link of links) assert.equal((await get(port, link)).status, 200, link);
  assert.deepEqual(JSON.parse((await get(port, '/check?k=' + key)).body), {cookie: false});
  const phone = await open(port, key, {cookie: '', path: '/ws?k=' + key});
  assert.equal((await phone.next('hello')).instances.length, 2);
  phone.socket.close();
  await assert.rejects(open(port, key, {cookie: '', path: '/ws?k=' + 'x'.repeat(24)}), error => error.status === 403);

  // With the cookie the browser is recognised without the key; the page then has plain addresses.
  const cookie = {cookie: `${COOKIE}=${key}`};
  assert.deepEqual(JSON.parse((await get(port, '/check?k=' + key, cookie)).body), {cookie: true});
  assert.deepEqual(JSON.parse((await get(port, '/check', cookie)).body), {cookie: true});
  const later = await get(port, '/', cookie);
  assert.equal(later.headers['set-cookie'], undefined);
  assert.equal(later.body.includes('?k='), false);
  // An old key in the address does not lock out a browser that holds the right cookie.
  assert.equal((await get(port, '/?k=' + 'x'.repeat(24), cookie)).status, 200);
});

test('开不起来时开关保存为关闭，原因留给界面显示', async t => {
  // 203.0.113.1 不是这台电脑的地址，监听一定失败。
  const {access, file} = setup(t, {host: '203.0.113.1'});
  await assert.rejects(access.save({enabled: true}), /手机访问启动失败/);
  assert.deepEqual([access.settings.enabled, access.listening, JSON.parse(fs.readFileSync(file, 'utf8')).enabled], [false, false, false]);
  assert.match(access.uiSnapshot().error, /手机访问启动失败/);
  assert.deepEqual(access.uiSnapshot().addresses, []);
});

test('手机拿到实例名单，点开实例时由转发方接手，双方的信令原样转交并换掉隐藏名', async t => {
  const counts = [], {access, rows, calls, cast} = setup(t, {onViewers: n => counts.push(n)});
  await access.save({enabled: true});
  const {port, key} = access.settings;
  await assert.rejects(open(port, key, {cookie: ''}), error => error.status === 403);
  await assert.rejects(open(port, key, {origin: 'http://evil.example'}), error => error.status === 403);

  const phone = await open(port, key);
  assert.deepEqual((await phone.next('hello')).instances, [{id: 'a', name: '实例 1', status: 'running', node: '日本 01', title: 'YouTube'}, {id: 'b', name: '实例 2', status: 'stopped', node: '本机 IP 直连', title: ''}]);
  assert.equal(access.uiSnapshot().viewers, 1);
  assert.deepEqual(counts, [1]);
  rows[1].status = 'running';
  access.changed();
  access.changed();
  assert.equal((await phone.next('instances')).instances[1].status, 'running');

  phone.send({type: 'signal', data: {candidate: {candidate: 'x'}}});
  phone.send({type: 'watch', id: 'a'});
  await sleep(60);
  assert.deepEqual(calls, [['start', 'a', '127.0.0.1', '127.0.0.1']], 'signals before watching are dropped');
  const viewer = [...cast.viewers.values()][0];
  viewer.send({description: {type: 'offer', sdp: 'v=0'}});
  viewer.send({candidate: {candidate: 'candidate:1 1 udp 1 abc.local 5000 typ host', sdpMid: '0', sdpMLineIndex: 0}});
  assert.deepEqual((await phone.next('signal')).data, {description: {type: 'offer', sdp: 'v=0'}});
  assert.equal((await phone.next('signal')).data.candidate.candidate, 'candidate:1 1 udp 1 127.0.0.1 5000 typ host');
  phone.send({type: 'signal', data: {candidate: {candidate: 'candidate:2 1 udp 1 phone.local 6000 typ host', sdpMid: '0', sdpMLineIndex: 0}}});
  await sleep(60);
  assert.deepEqual(calls.at(-1), ['signal', {candidate: {candidate: 'candidate:2 1 udp 1 127.0.0.1 6000 typ host', sdpMid: '0', sdpMLineIndex: 0}}]);

  // Opening another instance leaves the first; one that cannot be shown is reported, and the phone stays connected.
  rows[1].status = 'stopped';
  phone.send({type: 'watch', id: 'b'});
  assert.equal((await phone.next('stopped')).reason, '实例没有在运行');
  assert.deepEqual(calls.slice(-2), [['stop'], ['start', 'b', '127.0.0.1', '127.0.0.1']]);
  phone.send({type: 'watch', id: 'a'});
  await sleep(60);
  phone.send({type: 'leave'});
  await sleep(60);
  assert.deepEqual(calls.at(-1), ['stop']);
  phone.send({type: 'watch', id: 'a'});
  await sleep(60);
  const before = calls.length;
  phone.socket.close();
  await sleep(80);
  assert.deepEqual(calls.slice(before), [['stop']], 'closing the page ends the cast');
  assert.equal(access.uiSnapshot().viewers, 0);
  assert.deepEqual(counts, [1, 0], 'the application is told when a phone connects and when it leaves');
});

test('同时连接的手机有上限；更换密钥后旧连接断开、旧密钥失效', async t => {
  const {access} = setup(t);
  await access.save({enabled: true});
  const {port, key} = access.settings;
  const phones = [];
  for (let i = 0; i < MAX_VIEWERS; i++) phones.push(await open(port, key));
  await assert.rejects(open(port, key), error => error.status === 503);
  const closed = new Promise(resolve => phones[0].socket.once('close', resolve));
  const next = await access.save({regenerateKey: true}), fresh = access.settings.key;
  assert.notEqual(fresh, key);
  assert.equal(next.running, true);
  // 界面拿到的状态里没有单独的密钥，密钥只在地址里。
  assert.equal('key' in next, false);
  assert.deepEqual(next.addresses.map(row => row.url), [`http://192.168.1.20:${port}/?k=${fresh}`]);
  assert.equal((await phones[0].next('ended')).reason, '密钥已更换，请重新扫码');
  await closed;
  assert.equal((await get(port, '/', {cookie: `${COOKIE}=${key}`})).status, 403);
  assert.equal((await get(port, '/', {cookie: `${COOKIE}=${fresh}`})).status, 200);
  await assert.rejects(open(port, key), error => error.status === 403);
});

test('手机上的操作只在看着实例时转交，太密的丢弃；地址不合规时手机收到说明并留在画面上；页面去向变了才告诉手机', async t => {
  const {access, calls, cast} = setup(t);
  await access.save({enabled: true});
  const {port, key} = access.settings;
  const phone = await open(port, key);
  await phone.next('hello');

  // Before an instance is opened there is nothing to operate.
  phone.send({type: 'input', kind: 'tap', x: 0.5, y: 0.5});
  phone.send({type: 'nav', action: 'back'});
  await sleep(60);
  assert.deepEqual(calls, []);

  cast.where = {url: 'https://example.com/', title: 'Example', back: false, forward: false, loading: false};
  phone.send({type: 'watch', id: 'a'});
  assert.deepEqual(await phone.next('page'), {type: 'page', ...cast.where});
  phone.send({type: 'input', kind: 'tap', x: 0.5, y: 0.5});
  phone.send({type: 'input', kind: 'text', text: '你好'});
  phone.send({type: 'nav', action: 'back'});
  phone.send({type: 'nav', action: 'go', url: 'example.org/a'});
  await sleep(80);
  assert.equal(calls[0][0], 'start');
  assert.deepEqual(calls.slice(1), [['input', 'tap'], ['input', 'text'], ['nav', 'back', ''], ['nav', 'go', 'example.org/a']], 'in the order they were sent');

  // An address that is not a web page: the phone is told why and keeps watching.
  phone.send({type: 'nav', action: 'go', url: 'file:///C:/Windows/win.ini'});
  assert.deepEqual(await phone.next('note'), {type: 'note', text: '仅允许不含用户名密码的 HTTP/HTTPS 网址'});
  phone.send({type: 'input', kind: 'tap', x: 0.1, y: 0.1});
  await sleep(60);
  assert.deepEqual(calls.at(-1), ['input', 'tap'], 'still watching after the refused address');

  // The same state is not sent twice; a new one is.
  access.changed();
  await sleep(400);
  cast.where = {...cast.where, url: 'https://example.com/next', back: true};
  access.changed();
  assert.equal((await phone.next('page')).url, 'https://example.com/next');
  await assert.rejects(phone.next('page', 500), /no page message/);

  // Far more requests in one second than a hand produces: the surplus is dropped.
  const before = calls.length;
  while (Math.floor(Date.now() / 1000) !== Math.floor((Date.now() + 700) / 1000)) await sleep(50);
  for (let i = 0; i < MAX_INPUTS_PER_SECOND + 150; i++) phone.send({type: 'input', kind: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 0.01});
  await sleep(300);
  assert.equal(calls.length - before, MAX_INPUTS_PER_SECOND);

  phone.send({type: 'leave'});
  await sleep(60);
  const after = calls.length;
  phone.send({type: 'input', kind: 'tap', x: 0.5, y: 0.5});
  await sleep(60);
  assert.equal(calls.length, after, 'nothing is operated after leaving');
});

test('手机首页：常用站点存在电脑上并发给每部手机；选实例后拿到它的标签页；开地址、开关标签页只认合规的请求；手机不能启动实例', async t => {
  const {access, file, calls, cast, rows} = setup(t);
  await access.save({enabled: true});
  const {port, key} = access.settings;
  assert.deepEqual(access.settings.sites, DEFAULT_SITES);
  const phone = await open(port, key), other = await open(port, key);
  const hello = await phone.next('hello');
  assert.deepEqual(hello.sites.map(site => site.name).slice(0, 2), ['YouTube', 'Google 新闻']);
  await other.next('hello');

  // Shortcuts: only complete web addresses are kept; every phone gets the new list; it survives a restart.
  phone.send({type: 'sites-save', sites: [{name: ' 新闻 ', url: 'news.google.com'}, {name: '本地文件', url: 'file:///C:/a.txt'}, {name: '', url: 'https://x.example'}, {name: '重复', url: 'https://news.google.com/'}, {name: 'x'.repeat(60), url: 'http://a.example/p?q=1'}]});
  const saved = [{name: '新闻', url: 'https://news.google.com/'}, {name: 'x'.repeat(24), url: 'http://a.example/p?q=1'}];
  assert.deepEqual((await phone.next('sites')).sites, saved);
  assert.deepEqual((await other.next('sites')).sites, saved);
  assert.deepEqual(loadSettings(file).sites, saved);
  assert.equal(loadSettings(file).key, key, 'the rest of the settings is untouched');
  phone.send({type: 'sites-save', sites: 'everything'});
  assert.deepEqual(await phone.next('note'), {type: 'note', text: '常用站点的内容不对'});

  // Nothing about tabs before an instance is chosen.
  phone.send({type: 'open', url: 'https://example.com/'});
  assert.match((await phone.next('note')).text, /先在「我的」里选一个实例/);
  phone.send({type: 'use', id: 'nope'});
  phone.send({type: 'use', id: 'a'});
  assert.deepEqual(await phone.next('tabs'), {type: 'tabs', id: 'a', ...cast.tabList});
  // Changed tabs are sent after the application reports a change, the same list is not sent twice.
  access.changed();
  await sleep(400);
  cast.tabList = {tabs: [...cast.tabList.tabs, {id: 't2', title: '', url: '', active: false, loading: true}], recent: [{url: 'https://www.youtube.com/', title: 'YouTube'}]};
  access.changed();
  assert.equal((await phone.next('tabs')).tabs.length, 2);
  await assert.rejects(phone.next('tabs', 500), /no tabs message/);

  phone.send({type: 'open', url: 'youtube.com/watch?v=1'});
  phone.send({type: 'open', url: 'javascript:alert(1)'});
  assert.match((await phone.next('note')).text, /HTTP\/HTTPS/);
  phone.send({type: 'tab', action: 'new'});
  phone.send({type: 'tab', action: 'new', url: 'file:///C:/a.txt'});
  assert.match((await phone.next('note')).text, /HTTP\/HTTPS/);
  phone.send({type: 'tab', action: 'activate', tabId: 't2'});
  phone.send({type: 'tab', action: 'close', tabId: 'last'});
  assert.deepEqual(await phone.next('note'), {type: 'note', text: '至少保留一个标签页'});
  phone.send({type: 'tab', action: 'destroy', tabId: 't2'});
  assert.match((await phone.next('note')).text, /不认识的操作/);
  // Starting or stopping an instance is not something a phone can ask for.
  for (const type of ['launch', 'start', 'stop']) phone.send({type, id: 'b'});
  phone.send({type: 'tab', action: 'new', url: 'https://example.com/a'});
  await sleep(300);
  assert.deepEqual(calls, [
    ['open', 'a', 'https://youtube.com/watch?v=1'],
    ['tab', 'a', 'new', '', ''],
    ['tab', 'a', 'activate', 't2', ''],
    ['tab', 'a', 'close', 'last', ''],
    ['tab', 'a', 'new', '', 'https://example.com/a']
  ]);
  assert.equal(rows.length, 2);

  // The phone opens a tab and asks for the picture in one go: the picture starts when the tab is there.
  calls.length = 0;
  cast.slow = 250;
  phone.send({type: 'tab', action: 'new', url: 'https://example.com/b'});
  phone.send({type: 'watch', id: 'a'});
  for (let i = 0; i < 60 && !calls.some(row => row[0] === 'start'); i++) await sleep(25);
  assert.deepEqual(calls.map(row => row[0]), ['tab', 'tab done', 'start']);
  phone.socket.close();
  other.socket.close();
});

test('手机在标签页准备期间离开或再次观看，不重放之前的取画面请求', async t => {
  const {access, cast, calls} = setup(t);
  await access.save({enabled: true});
  const phone = await open(access.settings.port, access.settings.key);
  t.after(() => phone.socket.close());
  await phone.next('hello');
  const viewer = [...access.viewers.values()][0];
  // Delay the tab switch until the channel has processed both requests.
  let release;
  viewer.pending = new Promise(resolve => { release = resolve; });
  phone.send({type: 'watch', id: 'a'});
  phone.send({type: 'leave'});
  phone.send({type: 'watch', id: 'a'});
  phone.send({type: 'input', kind: 'tap'});
  for (let i=0;i<100&&!calls.some(row=>row[0]==='input');i++) await sleep(10);
  assert.equal(calls.at(-1)?.[0], 'input');
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(row=>row[0]==='start').length, 1);
  assert.equal(cast.viewers.size, 1);
  viewer.pending = null;
  let fail;
  const start = cast.start;
  cast.start = async function () {
    cast.start = start;
    return new Promise((_, reject) => { fail=reject; });
  };
  phone.send({type: 'watch', id: 'a'});
  for (let i=0;i<100&&!fail;i++) await sleep(10);
  assert(fail, 'the earlier picture is being prepared');
  phone.send({type: 'watch', id: 'a'});
  for (let i=0;i<100&&(!fail||!cast.viewers.size);i++) await sleep(10);
  assert(fail && cast.viewers.size);
  fail(Error('旧画面已关闭'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(viewer.watching, 'a', 'a late failure cannot close a newer picture of the same instance');
});

test('地址和常用站点的检查', () => {
  assert.equal(webURL('youtube.com'), 'https://youtube.com/');
  assert.equal(webURL(' http://a.example/x?y=1 '), 'http://a.example/x?y=1');
  for (const bad of ['', '   ', 'file:///C:/x', 'javascript:alert(1)', 'chrome://settings', 'https://user:pw@a.example/', 'data:text/html,x', 'x'.repeat(3000), null, undefined]) assert.equal(webURL(bad), '', String(bad).slice(0, 30));
  assert.equal(cleanSites('x'), null);
  assert.deepEqual(cleanSites([]), [], 'an empty list is a list: the user removed every shortcut');
  assert.equal(cleanSites(Array.from({length: 60}, (_, i) => ({name: 's' + i, url: 'https://s' + i + '.example/'}))).length, 40);
  assert.deepEqual(normalizeSettings({sites: []}).sites, []);
  assert.deepEqual(normalizeSettings({}).sites, DEFAULT_SITES);
  assert.notEqual(normalizeSettings({}).sites[0], DEFAULT_SITES[0], 'defaults are copied, not shared');
});
