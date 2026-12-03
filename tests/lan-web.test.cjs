'use strict';
// 手机原生网页：地址改写（lan-web-rewrite.cjs）和 lan-web.cjs 导出的纯函数。不启动 Electron，不联网。
// 「疑似问题」开头的用例原先标了 todo，源码已经改好，现在是正式断言。
const test = require('node:test'), assert = require('node:assert/strict');
const R = require('../src/main/lan-web-rewrite.cjs');
const {forbiddenHost, parseSetCookie, cookieHeader, storeCookie, acceptLanguage, relation, inject} = require('../src/main/lan-web.cjs');

// 当前端口对应的真实来源、当前网页的网址、电脑在局域网里的地址。服务器调用 phoneURL 时 rootRelative 总是 true。
const PAGE = 'https://www.example.com', BASE = 'https://www.example.com/dir/page.html', PHONE = '192.168.1.5';
// 和服务器一样只收一个参数（ping 用 Array.map(map) 调它，多出来的参数不能被当成 base）。
const mapAt = (base, page = PAGE) => value => R.phoneURL(value, page, base, true, PHONE);
const map = mapAt(BASE);
const G = R.GATEWAY;

// 假的 Electron 会话：get 返回给定的 Cookie 并记下网址；set / remove 记下参数。
function fakeSession(list = [], {fail = false} = {}) {
  const calls = [];
  return {
    calls,
    cookies: {
      async get({url}) { calls.push(['get', url]); if (fail) throw Error('session gone'); return list; },
      async set(details) { calls.push(['set', details]); },
      async remove(url, name) { calls.push(['remove', url, name]); }
    }
  };
}
const cookie = (name, extra = {}) => ({name, value: name.toUpperCase(), path: '/', secure: false, sameSite: 'unspecified', ...extra});

// ---------------------------------------------------------------- 地址改写

test('改写模块导出的东西齐全；factory 不引用外面的变量，可以拿源码在别处重新造出来', () => {
  for (const name of ['factory', 'GATEWAY', 'phoneURL', 'srcset', 'css', 'html', 'jsonURLs', 'gatewayTarget']) assert.ok(name in R, name);
  assert.equal(G, '/__facet/x/');
  // 注入网页的脚本就是这样用它的：只拿函数源码，不带模块作用域。
  const copy = new Function('return (' + R.factory.toString() + ')()')();
  assert.equal(copy.phoneURL('https://cdn.x/a.js', PAGE, BASE, true, PHONE), map('https://cdn.x/a.js'));
  assert.equal(copy.gatewayTarget('/__facet/x/https/cdn.x/a.js?v=1'), 'https://cdn.x/a.js?v=1');
});

test('绝对地址：同来源换成当前端口上的路径，别的来源走网关', () => {
  assert.equal(map('https://www.example.com/a/b.js?x=1#h'), '/a/b.js?x=1#h');
  assert.equal(map('https://www.example.com'), '/');
  assert.equal(map('https://www.example.com?q=1'), '/?q=1');
  assert.equal(map('https://www.example.com#top'), '/#top');
  assert.equal(map('https://WWW.Example.COM/Path'), '/Path', '主机大小写不同也算同来源，路径大小写不动');
  assert.equal(map('https://www.example.com:443/a'), '/a', '写了默认端口也算同来源');
  assert.equal(map('https://cdn.x/a.js'), G + 'https/cdn.x/a.js');
  assert.equal(map('https://cdn.x'), G + 'https/cdn.x/');
  assert.equal(map('https://cdn.x?x=1'), G + 'https/cdn.x/?x=1');
  assert.equal(map('https://cdn.x:8443/a'), G + 'https/cdn.x:8443/a');
  assert.equal(map('HTTPS://CDN.X/A'), G + 'https/cdn.x/A');
  assert.equal(map('http://www.example.com/a'), G + 'http/www.example.com/a', '协议不同就是别的来源');
  assert.equal(map('https://sub.example.com/a'), G + 'https/sub.example.com/a', '同站不同主机也是别的来源');
  assert.equal(map('https://bücher.de/a'), G + 'https/xn--bcher-kva.de/a');
  assert.equal(map('https://[2606:4700::1]/a'), G + 'https/[2606:4700::1]/a');
  assert.equal(map('  https://cdn.x/a'), '  ' + G + 'https/cdn.x/a', '前导空白保留');
});

test('协议相对地址按当前网页的协议补全', () => {
  assert.equal(map('//cdn.x/a.js'), G + 'https/cdn.x/a.js');
  assert.equal(map('//www.example.com/a.js'), '/a.js');
  assert.equal(mapAt('http://plain.example/p', 'http://plain.example')('//cdn.x/a.js'), G + 'http/cdn.x/a.js');
});

test('相对地址不改；根相对地址只在网关上的资源里换成网关地址', () => {
  for (const value of ['a.png', './a.png', '../a.png', '?q=1', '#top', '', ' img/x.png']) assert.equal(map(value), value, JSON.stringify(value));
  assert.equal(R.phoneURL('/root.css', PAGE, BASE, false, PHONE), '/root.css', 'rootRelative 为假时不改');
  assert.equal(map('/root.css'), '/root.css', '当前来源的根相对地址就是当前端口上的路径');
  // 网关上的 CSS（真实地址 https://cdn.x/css/site.css）里，/ 指 cdn.x。
  const cdnCSS = 'https://cdn.x/css/site.css';
  assert.equal(mapAt(cdnCSS)('/font/a.woff2?v=2'), G + 'https/cdn.x/font/a.woff2?v=2');
  assert.equal(mapAt(cdnCSS)('font/a.woff2'), 'font/a.woff2', '相对地址由浏览器按网关地址解析，自然还在网关上');
  assert.equal(mapAt(cdnCSS)('//other.cdn/b.png'), G + 'https/other.cdn/b.png');
});

test('非 http(s) 地址、带用户名密码的地址、已经是手机地址的都不改', () => {
  for (const value of ['data:image/png;base64,AAAA', 'javascript:void(0)', 'blob:https://www.example.com/1234', 'mailto:a@b.c', 'tel:123', 'about:blank', 'ftp://cdn.x/a', 'ws://cdn.x/s', 'chrome://settings']) assert.equal(map(value), value, value);
  assert.equal(map('https://user:pass@cdn.x/a'), 'https://user:pass@cdn.x/a');
  assert.equal(map('http://192.168.1.5:20001/a'), 'http://192.168.1.5:20001/a');
  assert.equal(map('http://192.168.1.5:20001/__facet/x/https/cdn.x/a'), 'http://192.168.1.5:20001/__facet/x/https/cdn.x/a');
  assert.equal(map('https://[bad/'), 'https://[bad/', '解析不了的原样返回');
});

test('HTML 实体 &amp; 不解码，原样留在改写后的地址里', () => {
  assert.equal(map('https://cdn.x/a?x=1&amp;y=2'), G + 'https/cdn.x/a?x=1&amp;y=2');
  const out = R.html('<a href="https://cdn.x/s?a=1&amp;b=2">x</a><img src=\'https://www.example.com/i?a=1&amp;b=2\'>', map);
  assert.equal(out, '<a href="/__facet/x/https/cdn.x/s?a=1&amp;b=2">x</a><img src=\'/i?a=1&amp;b=2\'>');
});

test('gatewayTarget 把网关路径还原成真实网址，查询串原样带上；不是网关地址时返回空', () => {
  assert.equal(R.gatewayTarget('/__facet/x/https/cdn.x/a.js?v=1&b=%20c'), 'https://cdn.x/a.js?v=1&b=%20c');
  assert.equal(R.gatewayTarget('/__facet/x/https/cdn.x'), 'https://cdn.x/');
  assert.equal(R.gatewayTarget('/__facet/x/https/cdn.x?x=1'), 'https://cdn.x/?x=1');
  assert.equal(R.gatewayTarget('/__facet/x/http/cdn.x:8080/a/b/'), 'http://cdn.x:8080/a/b/');
  assert.equal(R.gatewayTarget('/__facet/x/HTTPS/cdn.x/a'), 'https://cdn.x/a');
  assert.equal(R.gatewayTarget('/__facet/x/https/[2606:4700::1]/a'), 'https://[2606:4700::1]/a');
  for (const value of ['/__facet/x/ftp/cdn.x/a', '/__facet/x/https/', '/__facet/x/', '/a/__facet/x/https/cdn.x/', '/__facet/shim.js', '', '/']) assert.equal(R.gatewayTarget(value), '', value);
  // 来回一趟不变。
  for (const real of ['https://cdn.x/a.js?v=1&w=2', 'http://cdn.x:81/', 'https://cdn.x/p/q?', 'https://[2606:4700::1]:8443/x?y', 'https://cdn.x/a%20b/c?q=%E4%B8%AD']) {
    assert.equal(R.gatewayTarget(map(real)), real, real);
  }
});

test('srcset：每项的地址换掉，描述和逗号原样；地址里的逗号、data: 地址不拆开', () => {
  const m = map;
  assert.equal(R.srcset('https://cdn.x/a.png 1x, https://cdn.x/b.png 2x', m), G + 'https/cdn.x/a.png 1x, ' + G + 'https/cdn.x/b.png 2x');
  assert.equal(R.srcset('https://cdn.x/a.png 480w,https://www.example.com/b.png 800w', m), G + 'https/cdn.x/a.png 480w,/b.png 800w');
  assert.equal(R.srcset('https://cdn.x/a,b.png 1x', m), G + 'https/cdn.x/a,b.png 1x');
  assert.equal(R.srcset('https://cdn.x/a.png,https://cdn.x/b.png 2x', m), G + 'https/cdn.x/a.png,https://cdn.x/b.png 2x', '没有空白时整段是一个地址（按规范）');
  assert.equal(R.srcset('data:image/png;base64,AA,BB 1x, //cdn.x/c.png 2x', m), 'data:image/png;base64,AA,BB 1x, ' + G + 'https/cdn.x/c.png 2x');
  assert.equal(R.srcset('small.png 1x, /big.png 2x', m), 'small.png 1x, /big.png 2x');
  assert.equal(R.srcset('https://cdn.x/a.png', m), G + 'https/cdn.x/a.png');
  assert.equal(R.srcset('', m), '');
  assert.equal(R.html('<img srcset="https://cdn.x/a.png 1x, https://cdn.x/b.png 2x"><source imagesrcset=\'//cdn.x/c.png 3x\'>', map), `<img srcset="${G}https/cdn.x/a.png 1x, ${G}https/cdn.x/b.png 2x"><source imagesrcset='${G}https/cdn.x/c.png 3x'>`);
});

test('CSS：url() 各种引号、@import，data: / blob: 不改，相对地址不改', () => {
  const css = [
    '.a{background:url(https://cdn.x/a.png)}',
    '.b{background:url("https://cdn.x/b.png") , url( \'//cdn.x/c.png\' )}',
    '.c{background:url(img/c.png)}',
    '.d{background:url(data:image/png;base64,AAAA)}',
    '.e{background:url("blob:https://www.example.com/1")}',
    '@import "https://cdn.x/i.css";',
    "@import 'https://www.example.com/j.css' screen;",
    '@import url(https://cdn.x/k.css);',
    '@font-face{src:url(/f.woff2) format("woff2")}'
  ].join('\n');
  assert.equal(R.css(css, map), [
    `.a{background:url(${G}https/cdn.x/a.png)}`,
    `.b{background:url("${G}https/cdn.x/b.png") , url('${G}https/cdn.x/c.png')}`,
    '.c{background:url(img/c.png)}',
    '.d{background:url(data:image/png;base64,AAAA)}',
    '.e{background:url("blob:https://www.example.com/1")}',
    `@import "${G}https/cdn.x/i.css";`,
    "@import '/j.css' screen;",
    `@import url(${G}https/cdn.x/k.css);`,
    '@font-face{src:url(/f.woff2) format("woff2")}'
  ].join('\n'));
  // 网关上的 CSS 里，根相对地址指 CSS 自己的来源。
  const cdn = mapAt('https://cdn.x/css/site.css');
  assert.equal(R.css('@font-face{src:url(/f.woff2)} @import "/more.css"; .x{background:url(../i.png)}', cdn), `@font-face{src:url(${G}https/cdn.x/f.woff2)} @import "${G}https/cdn.x/more.css"; .x{background:url(../i.png)}`);
});

test('style 属性和 <style> 里的 url() 也换，包括写成 &quot; 的引号', () => {
  const out = R.html('<div style="background:url(&quot;https://cdn.x/a.png&quot;)"></div><p style=\'background:url("//cdn.x/b.png")\'></p><style>.x{background:url(https://cdn.x/c.png)}</style>', map);
  assert.equal(out, `<div style="background:url(&quot;${G}https/cdn.x/a.png&quot;)"></div><p style='background:url("${G}https/cdn.x/b.png")'></p><style>.x{background:url(${G}https/cdn.x/c.png)}</style>`);
  assert.equal(R.css('url(&#39;https://cdn.x/a&#39;) url(&#039;https://cdn.x/b&#039;) url(&apos;https://cdn.x/c&apos;)', map), `url(&#39;${G}https/cdn.x/a&#39;) url(&#039;${G}https/cdn.x/b&#039;) url(&apos;${G}https/cdn.x/c&apos;)`);
});

test('HTML：各种地址属性都换；integrity 去掉；CSP meta 去掉；refresh 跳转换掉', () => {
  const input = [
    '<!doctype html><html manifest="https://cdn.x/m.appcache"><head>',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'">',
    '<meta http-equiv="refresh" content="5; url=https://cdn.x/next">',
    '<link rel=stylesheet href=https://cdn.x/a.css integrity="sha384-abc" crossorigin>',
    '<script src="https://cdn.x/a.js" integrity=\'sha256-x\'></script>',
    '</head><body background="//cdn.x/bg.png">',
    '<a href="https://www.example.com/next?p=2" ping="https://cdn.x/p1 https://www.example.com/p2">n</a>',
    '<form action="https://cdn.x/post"><button formaction="https://cdn.x/alt">b</button></form>',
    '<video poster="https://cdn.x/p.jpg"><track src="https://cdn.x/t.vtt"></video>',
    '<object data="https://cdn.x/o.swf"></object><svg><image xlink:href="https://cdn.x/s.png"/></svg>',
    '<IMG SRC="https://cdn.x/u.png" data-src="https://cdn.x/lazy.png" alt="x">',
    '<a href="relative/page">r</a><a href="/root">root</a><a href="javascript:go()">j</a>',
    '</body></html>'
  ].join('');
  const out = R.html(input, map);
  assert.equal(out, [
    `<!doctype html><html manifest="${G}https/cdn.x/m.appcache"><head>`,
    '',
    `<meta http-equiv="refresh" content="5; url=${G}https/cdn.x/next">`,
    `<link rel=stylesheet href=${G}https/cdn.x/a.css crossorigin>`,
    `<script src="${G}https/cdn.x/a.js"></script>`,
    `</head><body background="${G}https/cdn.x/bg.png">`,
    `<a href="/next?p=2" ping="${G}https/cdn.x/p1 /p2">n</a>`,
    `<form action="${G}https/cdn.x/post"><button formaction="${G}https/cdn.x/alt">b</button></form>`,
    `<video poster="${G}https/cdn.x/p.jpg"><track src="${G}https/cdn.x/t.vtt"></video>`,
    `<object data="${G}https/cdn.x/o.swf"></object><svg><image xlink:href="${G}https/cdn.x/s.png"/></svg>`,
    `<IMG SRC="${G}https/cdn.x/u.png" data-src="https://cdn.x/lazy.png" alt="x">`,
    '<a href="relative/page">r</a><a href="/root">root</a><a href="javascript:go()">j</a>',
    '</body></html>'
  ].join(''));
});

test('HTML：<script>、<textarea>、<title> 的内容不动；importmap / speculationrules 里的地址换掉', () => {
  const body = '<title>see <img src="https://cdn.x/t.png"></title><textarea><a href="https://cdn.x/x">x</a></textarea>'
    + '<script>var u = "https://cdn.x/api"; document.write(\'<img src="https://cdn.x/w.png">\')</script>'
    + '<SCRIPT type="text/javascript">x("https://cdn.x/y")</script>'
    + '<script type="importmap">{"imports":{"lib":"https://cdn.x/lib.js","p":"//cdn.x/p.js","r":"./r.js","s":"/s.js"}}</script>'
    + '<script type=speculationrules>{"prefetch":[{"urls":["https://www.example.com/next"]}]}</script>';
  assert.equal(R.html(body, map), '<title>see <img src="https://cdn.x/t.png"></title><textarea><a href="https://cdn.x/x">x</a></textarea>'
    + '<script>var u = "https://cdn.x/api"; document.write(\'<img src="https://cdn.x/w.png">\')</script>'
    + '<SCRIPT type="text/javascript">x("https://cdn.x/y")</script>'
    + `<script type="importmap">{"imports":{"lib":"${G}https/cdn.x/lib.js","p":"${G}https/cdn.x/p.js","r":"./r.js","s":"/s.js"}}</script>`
    + '<script type=speculationrules>{"prefetch":[{"urls":["/next"]}]}</script>');
});

// 疑似问题：开始标签按「第一个 >」截断，属性值里合法出现的 > 会让后面的地址属性漏改（资源直接从真实网站拿，不经电脑）。
test('疑似问题：属性值里有 > 时，后面的 src 也应该换', () => {
  assert.equal(R.html('<img alt="a > b" src="https://cdn.x/a.png">', map), `<img alt="a > b" src="${G}https/cdn.x/a.png">`);
});
// 疑似问题：别的属性值里出现「 src=」之类的文字也会被当成属性改掉（改了网页上显示的文字）。
test('疑似问题：title / alt 等属性值里的文字「 href=…」不应该被改', () => {
  assert.equal(R.html('<a title="copy href=https://cdn.x/a" href="/b">x</a>', map), '<a title="copy href=https://cdn.x/a" href="/b">x</a>');
});
// 疑似问题：importmap 的键是模块说明符，改了键以后，网页脚本里 import "https://cdn.x/lib.js" 对不上映射，模块直接从真实网站加载。
test('疑似问题：importmap 只该改值，不该改键', () => {
  const out = R.html('<script type="importmap">{"imports":{"https://cdn.x/lib.js":"https://cdn.x/lib-v2.js"}}</script>', map);
  assert.equal(out, `<script type="importmap">{"imports":{"https://cdn.x/lib.js":"${G}https/cdn.x/lib-v2.js"}}</script>`);
});

// ---------------------------------------------------------------- 禁止转发的主机

test('forbiddenHost：本机、局域网、保留地址、单段主机名、内部后缀一律禁止', () => {
  const host = value => new URL('http://' + value + '/').hostname; // 调用方传的都是 URL 解析后的 hostname
  const banned = [
    'localhost', 'LOCALHOST', 'a.localhost', 'printer.local', 'nas.lan', 'db.internal', 'router.home.arpa',
    'intranet', 'wpad', '',
    '127.0.0.1', '127.1.2.3', '10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '0.0.0.0', '0.1.2.3', '100.64.0.1', '100.127.255.255', '198.18.0.1', '198.19.255.255', '224.0.0.1', '239.1.1.1', '255.255.255.255',
    '[::1]', '[::]', '[fe80::1]', '[fd12::5]', '[fc00::1]', '[::ffff:127.0.0.1]', '[::ffff:192.168.1.1]', '[::ffff:8.8.8.8]',
    '[64:ff9b::808:808]', '[2001:2::1]', '[2001:0002:0000::5]'
  ];
  for (const value of banned) assert.equal(forbiddenHost(value === '' ? '' : host(value)), true, value);
  // URL 会把这些写法规范成 127.0.0.1，调用方拿到的已经是规范形式。
  for (const value of ['2130706433', '0x7f.1', '0177.0.0.1', '127.1']) assert.equal(forbiddenHost(host(value)), true, value);
  // 直接传方括号形式也认。
  assert.equal(forbiddenHost('[::1]'), true);
});

test('forbiddenHost：正常的公网域名和地址放行；边界外的网段不误伤', () => {
  for (const value of ['www.bing.com', 'example.com', 'a.b.c.example.co.uk', 'xn--bcher-kva.de', '8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.1',
    '172.15.0.1', '172.32.0.1', '198.17.255.255', '198.20.0.1', '223.255.255.255', '192.169.0.1', '2606:4700::1111', '[2001:4860:4860::8888]', '2001:20::1', 'local.example.com', 'localhost.example.com'])
    assert.equal(forbiddenHost(value), false, value);
});

test('forbiddenHost：allowLoopback 只放开 127.0.0.1、localhost 和 ::1（localhost 可能解析到 ::1），局域网照样禁止', () => {
  assert.equal(forbiddenHost('127.0.0.1', true), false);
  assert.equal(forbiddenHost('localhost', true), false);
  assert.equal(forbiddenHost('::1', true), false);
  assert.equal(forbiddenHost('[::1]', true), false);
  assert.equal(forbiddenHost('LocalHost', true), false, '先统一成小写再比较');
  for (const value of ['192.168.1.1', '10.0.0.1', 'intranet', 'printer.local', '127.0.0.2', '::2']) assert.equal(forbiddenHost(value, true), true, value);
  assert.equal(forbiddenHost('::1', false), true, '不是测试时 ::1 照样禁止');
  assert.equal(forbiddenHost('example.com', true), false);
});
test('forbiddenHost：文档用的测试网段和 IPv4 兼容写法也禁止', () => {
  for (const value of ['192.0.2.1', '198.51.100.7', '203.0.113.9', '192.0.0.8', '::7f00:1', '2001:db8::1']) assert.equal(forbiddenHost(value), true, value);
  for (const value of ['192.0.3.1', '198.51.101.1', '203.0.114.1']) assert.equal(forbiddenHost(value), false, value);
});

// 疑似问题：结尾带点的主机名。new URL('http://localhost./').hostname 是 'localhost.'，Chromium 也把它解析到本机。
test('疑似问题：结尾带点的本机名 / 内部名 / 单段名也要禁止', () => {
  for (const value of ['localhost.', 'a.localhost.', 'printer.local.', 'intranet.', 'nas.lan.']) {
    const hostname = new URL('http://' + value + '/').hostname;
    assert.equal(forbiddenHost(hostname), true, hostname);
  }
});

// ---------------------------------------------------------------- Set-Cookie

test('parseSetCookie：普通 Cookie 的默认值，Path 默认是请求路径的目录', () => {
  assert.deepEqual(parseSetCookie('sid=abc', 'https://www.example.com/a/b/c?x=1'), {url: 'https://www.example.com/', name: 'sid', value: 'abc', path: '/a/b', secure: false, httpOnly: false, sameSite: 'unspecified'});
  assert.equal(parseSetCookie('a=1', 'https://www.example.com/').path, '/');
  assert.equal(parseSetCookie('a=1', 'https://www.example.com/page').path, '/');
  assert.equal(parseSetCookie('a=1', 'https://www.example.com/dir/').path, '/dir');
  assert.equal(parseSetCookie('a=1; Path=/x', 'https://www.example.com/dir/p').path, '/x');
  assert.equal(parseSetCookie('a=1; Path=relative', 'https://www.example.com/dir/p').path, '/dir', '不以 / 开头的 Path 用默认目录');
  assert.equal(parseSetCookie('a=1; Path=', 'https://www.example.com/dir/p').path, '/dir');
  assert.equal(parseSetCookie(' a = x=y ', 'https://www.example.com/').value, 'x=y', '值里可以有等号');
  assert.equal(parseSetCookie('a=', 'https://www.example.com/').value, '');
});

test('parseSetCookie：HttpOnly、Secure、SameSite、Domain 的解析', () => {
  const c = parseSetCookie('t=1; Domain=.Example.com; Path=/; Secure; HttpOnly; SameSite=Strict', 'https://www.example.com/');
  assert.equal(c.domain, 'example.com');
  assert.equal(c.secure, true);
  assert.equal(c.httpOnly, true);
  assert.equal(c.sameSite, 'strict');
  assert.equal(parseSetCookie('t=1; SameSite=Lax', 'https://www.example.com/').sameSite, 'lax');
  assert.equal(parseSetCookie('t=1; SameSite=None; Secure', 'https://www.example.com/').sameSite, 'no_restriction');
  assert.equal(parseSetCookie('t=1; samesite=NONE; secure', 'https://www.example.com/').sameSite, 'no_restriction');
  assert.equal(parseSetCookie('t=1; Domain=www.example.com', 'https://www.example.com/').domain, 'www.example.com');
  assert.equal(parseSetCookie('t=1; Domain=', 'https://www.example.com/').domain, undefined, '空 Domain 当作没写');
});

test('parseSetCookie：Domain 不匹配、顶级域、Secure 在 http 下、SameSite=None 无 Secure、名称非法都拒绝', () => {
  const at = 'https://www.example.com/';
  for (const text of [
    't=1; Domain=other.com', 't=1; Domain=ample.com', 't=1; Domain=sub.www.example.com', 't=1; Domain=com', 't=1; Domain=.com',
    't=1; SameSite=None', 't=1; SameSite=none; HttpOnly',
    '=1', 'noequals', '', ' =1', 'a b=1', 'a,b=1', 'a\tb=1'
  ]) assert.equal(parseSetCookie(text, at), null, text);
  assert.equal(parseSetCookie('t=1; Secure', 'http://www.example.com/'), null);
  assert.equal(parseSetCookie('t=1; SameSite=None; Secure', 'http://www.example.com/'), null);
  assert.notEqual(parseSetCookie('t=1', 'http://www.example.com/'), null);
});

test('parseSetCookie：Max-Age=0、负数、过期的 Expires 返回 remove；Max-Age 优先于 Expires', () => {
  const now = Date.parse('2026-01-01T00:00:00Z'), at = 'https://www.example.com/a/b';
  for (const text of ['t=; Max-Age=0', 't=1; Max-Age=-5', 't=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 't=1; Expires=Wed, 31 Dec 2025 23:59:59 GMT']) {
    const c = parseSetCookie(text, at, now);
    assert.equal(c.remove, true, text);
    assert.equal(c.path, '/a', text);
    assert.equal(c.expirationDate, undefined, text);
  }
  assert.equal(parseSetCookie('t=1; Max-Age=60', at, now).expirationDate, now / 1000 + 60);
  assert.equal(parseSetCookie('t=1; Expires=Fri, 02 Jan 2026 00:00:00 GMT', at, now).expirationDate, now / 1000 + 86400);
  assert.equal(parseSetCookie('t=1; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT', at, now).remove, undefined, 'Max-Age 优先');
  assert.equal(parseSetCookie('t=1; Expires=Fri, 02 Jan 2026 00:00:00 GMT; Max-Age=0', at, now).remove, true, 'Max-Age 优先');
  const session = parseSetCookie('t=1; Max-Age=abc; Expires=not a date', at, now);
  assert.equal(session.remove, undefined, '写错的 Max-Age / Expires 忽略，成为会话 Cookie');
  assert.equal(session.expirationDate, undefined);
});

test('storeCookie：写进会话时 url 用 Domain + Path；删除时调用 remove；脚本写不了 HttpOnly', async () => {
  const s = fakeSession();
  await storeCookie(s, 'https://www.example.com/a/b', 'sid=1; Domain=example.com; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600');
  const [kind, details] = s.calls[0];
  assert.equal(kind, 'set');
  assert.equal(details.url, 'https://example.com/');
  assert.equal(details.remove, undefined);
  assert.deepEqual({name: details.name, value: details.value, domain: details.domain, path: details.path, secure: details.secure, httpOnly: details.httpOnly, sameSite: details.sameSite}, {name: 'sid', value: '1', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax'});
  assert.ok(details.expirationDate > Date.now() / 1000 + 3500);

  const host = fakeSession();
  await storeCookie(host, 'http://www.example.com/dir/p', 'h=2');
  assert.equal(host.calls[0][1].url, 'http://www.example.com/dir');
  assert.equal(host.calls[0][1].domain, undefined);

  const gone = fakeSession();
  await storeCookie(gone, 'https://www.example.com/a/b', 'sid=; Max-Age=0; Secure');
  await storeCookie(gone, 'http://www.example.com/a/b', 'x=; Domain=example.com; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  assert.deepEqual(gone.calls, [['remove', 'https://www.example.com/a', 'sid'], ['remove', 'http://example.com/', 'x']]);

  const script = fakeSession();
  await storeCookie(script, 'https://www.example.com/', 'a=1; HttpOnly', {fromScript: true});
  await storeCookie(script, 'https://www.example.com/', 'b=1; Domain=evil.com', {fromScript: true});
  await storeCookie(script, 'https://www.example.com/', 'c=1', {fromScript: true});
  assert.deepEqual(script.calls.map(([k, d]) => [k, d.name]), [['set', 'c']]);
});

// ---------------------------------------------------------------- 请求带的 Cookie

test('cookieHeader：同站全带；跨站只带 SameSite=None；顶层 GET 再加 Lax 和没写的；Strict 跨站不带', async () => {
  const list = [cookie('none', {sameSite: 'no_restriction', secure: true}), cookie('lax', {sameSite: 'lax'}), cookie('unspec'), cookie('strict', {sameSite: 'strict'})];
  const url = new URL('https://www.example.com/p');
  const names = async options => (await cookieHeader(fakeSession(list), url, options)).split('; ').map(p => p.split('=')[0]).filter(Boolean);
  assert.deepEqual(await names({site: 'same-origin', top: false}), ['none', 'lax', 'unspec', 'strict']);
  assert.deepEqual(await names({site: 'same-site', top: false}), ['none', 'lax', 'unspec', 'strict']);
  assert.deepEqual(await names({site: 'none', top: true}), ['none', 'lax', 'unspec', 'strict']);
  assert.deepEqual(await names({site: 'cross-site', top: false}), ['none']);
  assert.deepEqual(await names({site: 'cross-site', top: true}), ['none', 'lax', 'unspec']);
  const s = fakeSession(list);
  assert.equal(await cookieHeader(s, url, {site: 'same-origin', top: false}), 'none=NONE; lax=LAX; unspec=UNSPEC; strict=STRICT');
  assert.deepEqual(s.calls, [['get', 'https://www.example.com/p']]);
});

test('cookieHeader：secure 的只给 https；按 path 由长到短排；会话出错时返回空', async () => {
  const list = [cookie('root'), cookie('deep', {path: '/a/b'}), cookie('sec', {secure: true, path: '/a'}), cookie('nopath', {path: undefined}), cookie('mid', {path: '/a'})];
  assert.equal(await cookieHeader(fakeSession(list), new URL('https://www.example.com/a/b/c'), {site: 'same-origin', top: false}), 'deep=DEEP; sec=SEC; mid=MID; root=ROOT; nopath=NOPATH');
  assert.equal(await cookieHeader(fakeSession(list), new URL('http://www.example.com/a/b/c'), {site: 'same-origin', top: false}), 'deep=DEEP; mid=MID; root=ROOT; nopath=NOPATH');
  assert.equal(await cookieHeader(fakeSession([]), new URL('https://www.example.com/'), {site: 'same-origin', top: false}), '');
  assert.equal(await cookieHeader(fakeSession(list, {fail: true}), new URL('https://www.example.com/'), {site: 'same-origin', top: false}), '');
});

// ---------------------------------------------------------------- 语言、站点关系、注入

test('acceptLanguage：单个带地区的补上语言本身；多个依次降权；非法值丢掉', () => {
  assert.equal(acceptLanguage('ja-JP'), 'ja-JP,ja;q=0.9');
  assert.equal(acceptLanguage('ja-JP,ja'), 'ja-JP,ja;q=0.9');
  assert.equal(acceptLanguage(' en-US , en , zh-CN '), 'en-US,en;q=0.9,zh-CN;q=0.8');
  assert.equal(acceptLanguage('zh-Hans-CN'), 'zh-Hans-CN,zh;q=0.9');
  assert.equal(acceptLanguage('en'), 'en');
  assert.equal(acceptLanguage('a1,en,b2,fr'), 'en,fr;q=0.9', '非法的项丢掉，剩下的重新排权重');
  const many = acceptLanguage('en,fr,de,es,it,pt,nl,sv,da,fi,pl,cs').split(',');
  assert.deepEqual(many.slice(8), ['da;q=0.2', 'fi;q=0.1', 'pl;q=0.1', 'cs;q=0.1'], '权重最低 0.1');
  for (const value of [undefined, null, '', 'x', 'zh_CN', 'en-', '12', 'english', 'ja-JP\r\nX-Evil: 1', '*', 'en;q=0.5']) assert.equal(acceptLanguage(value), '', String(value));
});

test('relation：同来源 / 同站（最后两段相同）/ 跨站 / 没有发起方', () => {
  const u = s => new URL(s);
  assert.equal(relation(null, u('https://a.example.com/')), 'none');
  assert.equal(relation(undefined, u('https://a.example.com/')), 'none');
  assert.equal(relation(u('https://a.example.com/x'), u('https://a.example.com/y?z')), 'same-origin');
  assert.equal(relation(u('https://a.example.com/'), u('https://b.example.com/')), 'same-site');
  assert.equal(relation(u('https://example.com/'), u('https://www.example.com/')), 'same-site');
  assert.equal(relation(u('https://a.example.com/'), u('https://a.example.com:8443/')), 'same-site', '端口不同不是同来源');
  assert.equal(relation(u('http://a.example.com/'), u('https://a.example.com/')), 'same-site', '粗略版：不分协议');
  assert.equal(relation(u('https://example.com/'), u('https://example.org/')), 'cross-site');
  assert.equal(relation(u('https://a.co.uk/'), u('https://b.co.uk/')), 'same-site', '已知的粗略：不认公共后缀');
});

// 疑似问题：IP 地址也按「最后两段」算同站，1.2.3.4 和 9.9.3.4 被当成同站，跨站请求会带上 Strict / Lax Cookie。
test('疑似问题：两个不同的 IP 地址不是同站', () => {
  assert.equal(relation(new URL('https://1.2.3.4/'), new URL('https://9.9.3.4/')), 'cross-site');
});

test('inject：插在 <head> 后面；没有 head 插在 <html> 后；只有 doctype 插在它后面；都没有放最前', () => {
  const config = {origin: 'https://www.example.com', home: 'http://192.168.1.5:20000/'};
  const tag = '<script>window.__FACET__=' + JSON.stringify(config) + '</script><script src="/__facet/shim.js"></script>';
  assert.equal(inject('<!DOCTYPE html><html lang="en"><HEAD data-x="1"><meta charset="utf-8"></HEAD><body></body></html>', config), '<!DOCTYPE html><html lang="en"><HEAD data-x="1">' + tag + '<meta charset="utf-8"></HEAD><body></body></html>');
  assert.equal(inject('<html><body>x</body></html>', config), '<html>' + tag + '<body>x</body></html>');
  assert.equal(inject('<html lang=ja><header>h</header></html>', config), '<html lang=ja>' + tag + '<header>h</header></html>', '<header> 不是 <head>');
  assert.equal(inject('\n <!doctype html>\n<p>x</p>', config), '\n <!doctype html>' + tag + '\n<p>x</p>');
  assert.equal(inject('<p>x</p><!doctype html>', config), tag + '<p>x</p><!doctype html>', 'doctype 只认开头的');
  assert.equal(inject('<p>plain</p>', config), tag + '<p>plain</p>');
  assert.equal(inject('', config), tag);
});

test('inject：配置里的 </script> 和 <!-- 被转义，脚本不会提前结束', () => {
  const out = inject('<head></head>', {origin: 'https://x.example', title: '</script><script>alert(1)</script><!--'});
  const first = out.indexOf('</script>');
  assert.equal(out.slice(0, first), '<head><script>window.__FACET__={"origin":"https://x.example","title":"\\u003c/script>\\u003cscript>alert(1)\\u003c/script>\\u003c!--"}');
  assert.equal((out.match(/<\/script>/g) || []).length, 2, '只有注入的两段脚本自己的结束标签');
  const json = out.slice('<head><script>window.__FACET__='.length, first);
  assert.deepEqual(JSON.parse(json), {origin: 'https://x.example', title: '</script><script>alert(1)</script><!--'});
});

test('checkResolved：直连时解析到本机的名字被拒（localhost 结尾带点也一样）；解析不了的交给网络栈；IP 不查', async () => {
  const {LanWeb} = require('../src/main/lan-web.cjs');
  const web = new LanWeb({session: {}, net: {}});
  await assert.rejects(web.checkResolved('localhost'), /解析到本机或局域网地址/);
  await assert.rejects(web.checkResolved('localhost.'), /解析到本机或局域网地址/);
  await web.checkResolved('no-such-host.invalid');
  await web.checkResolved('93.184.215.14');
  const loop = new LanWeb({session: {}, net: {}, allowLoopback: true});
  await loop.checkResolved('localhost');
});
test('resign：按手机地址算出的 SAPISIDHASH 换成按真实来源算的；确认不了的原样留下', async () => {
  const {resign} = require('../src/main/lan-web.cjs');
  const crypto = require('node:crypto'), sha1 = text => crypto.createHash('sha1').update(text).digest('hex');
  const phone = 'http://192.168.1.5:30001', real = 'https://m.youtube.com', t = '1764800000';
  const session = {cookies: {get: async () => [{name: 'SAPISID', value: 'abc'}, {name: '__Secure-1PAPISID', value: 'one'}, {name: '__Secure-3PAPISID', value: 'three'}]}};
  const url = new URL('https://m.youtube.com/youtubei/v1/browse');
  const given = `SAPISIDHASH ${t}_${sha1(`${t} abc ${phone}`)} SAPISID1PHASH ${t}_${sha1(`${t} one ${phone}`)} SAPISID3PHASH ${t}_${sha1(`${t} three ${phone}`)}`;
  assert.equal(await resign(given, session, url, phone, real), `SAPISIDHASH ${t}_${sha1(`${t} abc ${real}`)} SAPISID1PHASH ${t}_${sha1(`${t} one ${real}`)} SAPISID3PHASH ${t}_${sha1(`${t} three ${real}`)}`);
  // 不是按手机地址算的（例如网页本来就用了真实来源）、带后缀的新写法、别的认证方式：都不动。
  const already = `SAPISIDHASH ${t}_${sha1(`${t} abc ${real}`)}`;
  assert.equal(await resign(already, session, url, phone, real), already);
  const suffixed = `SAPISIDHASH ${t}_${sha1(`${t} abc ${phone}`)}_u`;
  assert.equal(await resign(suffixed, session, url, phone, real), suffixed);
  assert.equal(await resign('Bearer xyz', session, url, phone, real), 'Bearer xyz');
  // 会话里没有这个 Cookie，或读不了会话：不动。
  assert.equal(await resign(given, {cookies: {get: async () => []}}, url, phone, real), given);
  assert.equal(await resign(given, {cookies: {get: async () => { throw Error('x'); }}}, url, phone, real), given);
});
test('inject：配置里的中文（实例名）写成 \\uXXXX，按 latin1 改写的网页里也不会乱', () => {
  const {inject} = require('../src/main/lan-web.cjs');
  const out = inject('<html><head></head></html>', {instance: '主工作区 é'});
  assert.ok(/^[\x00-\x7f]*$/.test(out), 'only ASCII is inserted');
  const json = out.match(/window\.__FACET__=(.*?)<\/script>/)[1];
  assert.equal(JSON.parse(json).instance, '主工作区 é');
  const roundTrip = Buffer.from(out, 'latin1').toString('latin1');
  assert.equal(JSON.parse(roundTrip.match(/window\.__FACET__=(.*?)<\/script>/)[1]).instance, '主工作区 é');
});