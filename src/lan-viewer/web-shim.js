// 手机原生网页（src/main/lan-web.cjs）：注入到手机上每个网页最前面的脚本。
// 网页运行时拼出来的真实网址（fetch、XHR、WebSocket、改 src/href、innerHTML……）在这里换成手机地址，
// document.cookie 读写电脑上会话里的 Cookie，跳到真实网站的导航被拦回来。
// 前面由服务器拼上 lan-web-rewrite.cjs 的 factory 源码，名字是 FACET_FACTORY。
(function () {
  'use strict';
  if (window.__facetShim) return;
  window.__facetShim = true;
  const C = window.__FACET__ || {};
  const PAGE = C.origin;
  const HOST = location.hostname;
  const R = FACET_FACTORY();
  const realBase = () => PAGE + location.pathname + location.search;
  const map = value => {
    if (value === null || value === undefined) return value;
    const text = value instanceof URL ? value.href : String(value);
    try { return R.phoneURL(text, PAGE, realBase(), false, HOST); } catch { return text; }
  };
  const srcsetMap = value => R.srcset(String(value), map);
  const cssMap = value => R.css(String(value), map);
  const htmlMap = value => R.html(String(value), map);
  const wrapSetter = (proto, prop, fn) => {
    const d = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set) return;
    Object.defineProperty(proto, prop, {...d, set(v) { d.set.call(this, fn.call(this, v)); }});
  };

  // 元素的地址属性
  for (const [name, prop] of [['HTMLScriptElement', 'src'], ['HTMLImageElement', 'src'], ['HTMLLinkElement', 'href'], ['HTMLAnchorElement', 'href'], ['HTMLAreaElement', 'href'], ['HTMLIFrameElement', 'src'], ['HTMLFrameElement', 'src'], ['HTMLFormElement', 'action'], ['HTMLMediaElement', 'src'], ['HTMLSourceElement', 'src'], ['HTMLTrackElement', 'src'], ['HTMLEmbedElement', 'src'], ['HTMLObjectElement', 'data'], ['HTMLVideoElement', 'poster'], ['HTMLInputElement', 'src'], ['HTMLButtonElement', 'formAction'], ['HTMLInputElement', 'formAction'], ['HTMLBaseElement', 'href']]) wrapSetter(window[name] && window[name].prototype, prop, map);
  for (const [name, prop] of [['HTMLImageElement', 'srcset'], ['HTMLSourceElement', 'srcset'], ['HTMLLinkElement', 'imageSrcset']]) wrapSetter(window[name] && window[name].prototype, prop, srcsetMap);
  const ATTRS = new Set(['src', 'href', 'action', 'formaction', 'poster', 'data', 'background', 'xlink:href']);
  const attrValue = (name, value) => {
    const n = String(name).toLowerCase();
    if (ATTRS.has(n)) return map(value);
    if (n === 'srcset' || n === 'imagesrcset') return srcsetMap(value);
    if (n === 'style') return cssMap(value);
    return value;
  };
  const setAttribute = Element.prototype.setAttribute, setAttributeNS = Element.prototype.setAttributeNS;
  Element.prototype.setAttribute = function (name, value) { return setAttribute.call(this, name, attrValue(name, value)); };
  Element.prototype.setAttributeNS = function (ns, name, value) { return setAttributeNS.call(this, ns, name, attrValue(String(name).replace(/^.*:/, '') === 'href' ? 'href' : name, value)); };
  // 内联样式里的 url(...)
  wrapSetter(CSSStyleDeclaration.prototype, 'cssText', cssMap);
  for (const prop of ['background', 'backgroundImage', 'borderImage', 'borderImageSource', 'listStyle', 'listStyleImage', 'content', 'cursor', 'mask', 'maskImage']) wrapSetter(CSSStyleDeclaration.prototype, prop, cssMap);
  const setProperty = CSSStyleDeclaration.prototype.setProperty;
  CSSStyleDeclaration.prototype.setProperty = function (name, value, priority) { return setProperty.call(this, name, typeof value === 'string' ? cssMap(value) : value, priority); };
  // 脚本生成的样式表：<style> 的文字、insertRule、replace / replaceSync。
  const textFor = function (v) { return this && this.nodeType === 1 && this.tagName === 'STYLE' ? cssMap(v) : this && this.nodeType === 1 && this.tagName === 'SCRIPT' && /^(importmap|speculationrules)$/i.test(this.type) ? R.jsonURLs(String(v), map) : v; };
  wrapSetter(Node.prototype, 'textContent', textFor);
  wrapSetter(HTMLElement.prototype, 'innerText', textFor);
  const insertRule = CSSStyleSheet.prototype.insertRule;
  CSSStyleSheet.prototype.insertRule = function (rule, index) { return insertRule.call(this, cssMap(rule), index); };
  for (const k of ['replace', 'replaceSync']) { const f = CSSStyleSheet.prototype[k]; if (f) CSSStyleSheet.prototype[k] = function (text) { return f.call(this, cssMap(text)); }; }
  const appendData = CharacterData.prototype.appendData;
  CharacterData.prototype.appendData = function (data) { return appendData.call(this, this.parentNode && this.parentNode.tagName === 'STYLE' ? cssMap(data) : data); };

  // HTML 字符串
  const htmlFor = function (v) { const t = this && this.tagName; return t === 'STYLE' ? cssMap(v) : t === 'SCRIPT' ? v : htmlMap(v); };
  wrapSetter(Element.prototype, 'innerHTML', htmlFor);
  wrapSetter(Element.prototype, 'outerHTML', htmlMap);
  if (window.ShadowRoot) wrapSetter(ShadowRoot.prototype, 'innerHTML', htmlMap);
  const insertAdjacentHTML = Element.prototype.insertAdjacentHTML;
  Element.prototype.insertAdjacentHTML = function (where, text) { return insertAdjacentHTML.call(this, where, htmlMap(text)); };
  const write = Document.prototype.write, writeln = Document.prototype.writeln;
  Document.prototype.write = function (...parts) { return write.call(this, htmlMap(parts.join(''))); };
  Document.prototype.writeln = function (...parts) { return writeln.call(this, htmlMap(parts.join(''))); };
  const fragment = Range.prototype.createContextualFragment;
  Range.prototype.createContextualFragment = function (text) { return fragment.call(this, htmlMap(text)); };

  // 网络请求
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    if (!(input instanceof Request)) return realFetch.call(this, map(input), init);
    const u = map(input.url);
    if (u === input.url) return realFetch.call(this, input, init);
    // 换地址要新建一个 Request。不能写 new Request(u, input)：旧内核（Chrome 89）的 Request 没有可读的 body，
    // 请求体会丢（YouTube 的视频请求就是 POST 一段二进制，丢了以后网站回「配置不对」）；新内核要求流式请求体
    // 写明 duplex，否则直接报错。所以先把请求体整段读出来，再带着它和原来的设置新建。
    const r = input, self = this;
    const copy = body => new Request(u, {method: r.method, headers: r.headers, body, mode: r.mode === 'navigate' ? 'same-origin' : r.mode, credentials: r.credentials, cache: r.cache, redirect: r.redirect, referrer: r.referrer, referrerPolicy: r.referrerPolicy, integrity: r.integrity, keepalive: r.keepalive, signal: r.signal});
    if (r.method === 'GET' || r.method === 'HEAD') return realFetch.call(self, copy(undefined), init);
    return r.clone().arrayBuffer().then(body => realFetch.call(self, copy(body), init));
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) { return open.call(this, method, map(url), ...rest); };
  if (navigator.sendBeacon) { const beacon = navigator.sendBeacon.bind(navigator); navigator.sendBeacon = (url, data) => beacon(map(url), data); }
  if (window.EventSource) { const E = window.EventSource; window.EventSource = class EventSource extends E { constructor(url, options) { super(map(url), options); } }; }
  for (const name of ['Worker', 'SharedWorker']) if (window[name]) { const W = window[name]; window[name] = class extends W { constructor(url, options) { super(map(url), options); } }; }
  // WebSocket：相对地址按真实网址解析，再换成当前端口上的 /__facet/ws/<协议>/<主机>/<路径>。
  const RealWebSocket = window.WebSocket;
  const wsURL = value => {
    const text = value instanceof URL ? value.href : String(value);
    let url;
    try { url = new URL(text, realBase()); } catch { return text; }
    if (url.hostname === HOST) return text;
    const scheme = url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss' : 'ws';
    return 'ws://' + location.host + '/__facet/ws/' + scheme + '/' + url.host + url.pathname + url.search;
  };
  window.WebSocket = class WebSocket extends RealWebSocket { constructor(url, protocols) { super(wsURL(url), protocols); } };

  // 导航
  // The instance search bar shows the page's real address; it is told when the page changes it without loading.
  let barChanged = () => {};
  const realOpen = window.open;
  window.open = function (url, ...rest) { return realOpen.call(this, url === undefined ? url : map(url), ...rest); };
  for (const k of ['pushState', 'replaceState']) { const f = History.prototype[k]; History.prototype[k] = function (state, title, url) { const out = f.call(this, state, title, url === undefined || url === null ? url : map(url)); barChanged(); return out; }; }
  addEventListener('popstate', () => barChanged());
  addEventListener('hashchange', () => barChanged());
  // 页面直接给 location 赋了真实网址时，导航会离开电脑去真实网站：拦下来换成手机地址。支持 Navigation API 的浏览器才拦得住。
  if (window.navigation) navigation.addEventListener('navigate', event => {
    let url;
    try { url = new URL(event.destination.url); } catch { return; }
    if (url.hostname === HOST || !/^https?:$/.test(url.protocol) || !event.cancelable || event.hashChange || event.downloadRequest) return;
    event.preventDefault();
    location.href = map(url.href);
  });
  document.addEventListener('submit', event => { const f = event.target; const a = f && f.getAttribute && f.getAttribute('action'); if (a) { const m = map(a); if (m !== a) setAttribute.call(f, 'action', m); } }, true);

  // postMessage 的来源：手机上是 http://<IP>:<端口>，网页比对的是真实来源。
  const origins = new Map();
  const realOrigin = phone => {
    if (!phone || !phone.startsWith('http://' + HOST + ':')) return phone;
    if (phone === location.origin) return PAGE;
    if (!origins.has(phone)) {
      const x = new XMLHttpRequest();
      open.call(x, 'GET', '/__facet/origin?o=' + encodeURIComponent(phone), false);
      x.setRequestHeader('X-Facet', '1');
      try { x.send(); origins.set(phone, x.status === 200 && x.responseText ? x.responseText : phone); } catch { origins.set(phone, phone); }
    }
    return origins.get(phone);
  };
  const originGetter = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'origin');
  if (originGetter && originGetter.get) Object.defineProperty(MessageEvent.prototype, 'origin', {...originGetter, get() { return realOrigin(originGetter.get.call(this)); }});
  const postMessage = window.postMessage;
  // 参数原样转交，个数也不变：(message, options) 和 (message, targetOrigin, transfer) 是两种写法，多补一个 undefined 就成了后一种。
  window.postMessage = function (message, target) {
    const args = Array.from(arguments);
    if (typeof target === 'string' && target === PAGE) args[1] = location.origin;
    else if (target && typeof target === 'object' && !Array.isArray(target) && target.targetOrigin === PAGE) args[1] = {...target, targetOrigin: location.origin};
    return postMessage.apply(this, args);
  };

  // WebRTC：网页让手机直接问 STUN 服务器、和别处建立 UDP 连接时，这些不经过电脑，会暴露手机自己的公网 IP 和网络
  // （实例的网页在电脑上有 disable_non_proxied_udp 挡着，手机上没有）。这里只允许经中继（relay）连接，又不给任何中继
  // 服务器：网页照样能创建连接对象，但收集不到任何候选地址，也不发出任何网络请求。视频通话这类功能因此用不了。
  // 网页从同来源的空白 iframe 里拿一个没改过的 RTCPeerConnection 也是常见做法，iframe 的 contentWindow 一并处理。
  const lockRTC = w => {
    try {
      if (!w || w.__facetRTC) return;
      w.__facetRTC = true;
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
        const Real = w[name];
        if (typeof Real !== 'function') continue;
        const lock = config => Object.assign({}, config || {}, {iceServers: [], iceTransportPolicy: 'relay'});
        const Locked = function RTCPeerConnection(config, ...rest) {
          if (!new.target) throw new TypeError("Failed to construct 'RTCPeerConnection': Please use the 'new' operator");
          return new Real(lock(config), ...rest);
        };
        Locked.prototype = Real.prototype;
        Object.setPrototypeOf(Locked, Real);
        const setConfiguration = Real.prototype.setConfiguration;
        if (typeof setConfiguration === 'function') Real.prototype.setConfiguration = function (config) { return setConfiguration.call(this, lock(config)); };
        Object.defineProperty(w, name, {value: Locked, writable: true, configurable: true, enumerable: false});
      }
    } catch {}
  };
  lockRTC(window);
  for (const [proto, prop] of [[window.HTMLIFrameElement && HTMLIFrameElement.prototype, 'contentWindow'], [window.HTMLFrameElement && HTMLFrameElement.prototype, 'contentWindow'], [window.HTMLObjectElement && HTMLObjectElement.prototype, 'contentWindow']]) {
    const d = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (d && d.get) Object.defineProperty(proto, prop, {...d, get() { const w = d.get.call(this); lockRTC(w); return w; }});
  }
  for (const proto of [window.HTMLIFrameElement && HTMLIFrameElement.prototype, window.HTMLFrameElement && HTMLFrameElement.prototype]) {
    const d = proto && Object.getOwnPropertyDescriptor(proto, 'contentDocument');
    if (d && d.get) Object.defineProperty(proto, 'contentDocument', {...d, get() { const doc = d.get.call(this); if (doc) lockRTC(doc.defaultView); return doc; }});
  }

  // 手机上的地址是 http，浏览器只在 https 下提供 crypto.randomUUID；用 getRandomValues 补一个（UUID v4）。
  if (window.crypto && typeof crypto.getRandomValues === 'function' && typeof crypto.randomUUID !== 'function') {
    crypto.randomUUID = function randomUUID() {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
      const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
      return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
    };
  }

  // document.cookie：读写电脑上会话里这个来源的 Cookie（HttpOnly 的不给）。
  let cookieCache = null, cookieAt = 0;
  const cookieDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  if (cookieDescriptor) Object.defineProperty(Document.prototype, 'cookie', {
    configurable: true, enumerable: cookieDescriptor.enumerable,
    get() {
      if (cookieCache !== null && Date.now() - cookieAt < 300) return cookieCache;
      const x = new XMLHttpRequest();
      open.call(x, 'GET', '/__facet/cookie?p=' + encodeURIComponent(location.pathname), false);
      x.setRequestHeader('X-Facet', '1');
      try { x.send(); cookieCache = x.status === 200 ? x.responseText : ''; } catch { cookieCache = ''; }
      cookieAt = Date.now();
      return cookieCache;
    },
    set(value) {
      const x = new XMLHttpRequest();
      open.call(x, 'POST', '/__facet/cookie?p=' + encodeURIComponent(location.pathname), false);
      x.setRequestHeader('X-Facet', '1');
      x.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
      try { x.send(String(value)); } catch {}
      cookieCache = null;
    }
  });

  // 兜底：漏改的地址属性（例如直接解析的 HTML），插进页面后再改一次。
  const fix = el => {
    if (!el.getAttribute) return;
    for (const a of ['src', 'href', 'action', 'poster']) {
      const v = el.getAttribute(a);
      if (v && /^\s*(https?:)?\/\//i.test(v)) { const m = map(v); if (m !== v) setAttribute.call(el, a, m); }
    }
  };
  // 用 appendChild 塞进 <style> 的文字节点，在下一次排版之前改掉。
  const fixStyle = el => {
    const t = el.textContent;
    if (t && /url\(|@import/i.test(t)) { const m = cssMap(t); if (m !== t) el.textContent = m; }
  };
  new MutationObserver(records => {
    for (const r of records) {
      if (r.type === 'attributes') { fix(r.target); continue; }
      if (r.target && r.target.tagName === 'STYLE') { fixStyle(r.target); continue; }
      for (const n of r.addedNodes) if (n.nodeType === 1) {
        fix(n);
        if (n.tagName === 'STYLE') fixStyle(n);
        if (n.firstElementChild) { n.querySelectorAll('[src],[href],[action],[poster]').forEach(fix); n.querySelectorAll('style').forEach(fixStyle); }
      }
    }
  }).observe(document.documentElement, {subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'href', 'action', 'poster']});

  // 统计：有哪些请求没经过电脑、直接去了真实网站（每个主机报一次）。
  const reported = new Set();
  const report = host => {
    if (reported.has(host)) return;
    reported.add(host);
    try { realFetch('/__facet/escape', {method: 'POST', headers: {'X-Facet': '1', 'Content-Type': 'text/plain'}, body: host + ' ' + PAGE, keepalive: true}); } catch {}
  };
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) { let u; try { u = new URL(e.name); } catch { continue; } if (/^https?:$/.test(u.protocol) && u.hostname !== HOST) report(u.hostname); }
    }).observe({type: 'resource', buffered: true});
  } catch {}

  // 实例搜索栏：网页顶部（手机浏览器自己的地址栏下面）一条。手机浏览器的地址栏直接上网，不经过电脑；
  // 在这条栏里输入的网址或搜索词，都用这个实例打开（登录状态和网络出口是实例的）。
  // 左边 ⌂ 回到手机访问首页，中间是实例名和网页的真实地址（点一下就能改），右边收起成右上角的小按钮。
  // 很多网站顶部有自己固定的标题栏：页面和这些固定在顶部的元素一起往下挪一条栏的高度，不被盖住。
  const BAR = 44;
  // 输入的文字 → 网址：网址原样打开，没写协议的补 https；别的用必应搜索（和手机访问首页一样）。
  const target = text => {
    const value = String(text || '').trim();
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[^\s/:]+:\d+([/?#]|$)/.test(value)) return value;
    if (!/\s/.test(value) && /^[^\s/?#]+\.[^\s/?#.:]{2,}(:\d+)?([/?#].*)?$/.test(value)) return 'https://' + value;
    return 'https://www.bing.com/search?q=' + encodeURIComponent(value);
  };
  const realHere = () => PAGE + location.pathname + location.search + location.hash;
  let folded = false;
  try { folded = localStorage.getItem('facet-bar') === 'folded'; } catch {}
  const shifted = new Map();
  let host = null, root = null, adjustTimer = 0;
  // 往下挪：页面本身用 <html> 的上外边距；顶部固定或粘住的元素（找画在栏下面那一条里的）把 top 加上栏高。
  // 占半屏以上的（全屏播放、弹窗遮罩）不动。
  const adjust = () => {
    const html = document.documentElement;
    if (folded || !host) {
      html.style.removeProperty('margin-top');
      for (const [el, old] of shifted) { if (old.value) el.style.setProperty('top', old.value, old.priority); else el.style.removeProperty('top'); }
      shifted.clear();
      return;
    }
    html.style.setProperty('margin-top', BAR + 'px', 'important');
    const w = innerWidth;
    for (const x of [8, w / 2, w - 8]) for (const y of [BAR / 2, BAR + 2, BAR + 12]) {
      for (const hit of document.elementsFromPoint(x, y)) {
        if (hit === host || hit === html || hit === document.body) continue;
        let el = hit;
        while (el && el !== document.body && el !== html) {
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed' || cs.position === 'sticky') break;
          el = el.parentElement;
        }
        if (!el || el === document.body || el === html || shifted.has(el)) continue;
        const cs = getComputedStyle(el), rect = el.getBoundingClientRect();
        if (cs.top === 'auto' || rect.height > innerHeight / 2) continue;
        const top = parseFloat(cs.top) || 0;
        // 粘住的元素只在贴着顶部时挪；固定的元素顶在栏的位置以内才挪。
        if (cs.position === 'fixed' ? top >= BAR : top !== 0) continue;
        shifted.set(el, {value: el.style.getPropertyValue('top'), priority: el.style.getPropertyPriority('top')});
        el.style.setProperty('top', (top + BAR) + 'px', 'important');
      }
    }
  };
  const show = () => {
    if (!root) return;
    root.querySelector('.bar').hidden = folded;
    root.querySelector('.tab').hidden = !folded;
    host.style.height = folded ? '0' : BAR + 'px';
    adjust();
  };
  const display = () => {
    if (!root) return;
    const input = root.querySelector('input');
    if (root.activeElement === input) return;
    input.value = realHere().replace(/^https?:\/\//, '').replace(/\/$/, '');
  };
  barChanged = () => display();
  const go = text => {
    const url = target(text);
    if (!url) return false;
    if (!/^https?:\/\//i.test(url)) { const input = root && root.querySelector('input'); if (input) { input.value = ''; input.placeholder = '只能打开 http 或 https 网页'; } return false; }
    // 同来源的换成这个端口的地址，别的来源走网关：打开网页时电脑把它跳到那个网站在这个实例下的端口。
    location.href = map(url);
    return true;
  };
  const bar = () => {
    if (!document.body || window.top !== window || host) return;
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;left:0;right:0;top:0;height:' + BAR + 'px;z-index:2147483647;';
    root = host.attachShadow({mode: 'closed'});
    root.innerHTML = '<style>'
      + '.bar{box-sizing:border-box;height:' + BAR + 'px;display:flex;align-items:center;gap:4px;padding:5px 6px;background:rgba(250,248,246,.97);border-bottom:1px solid rgba(0,0,0,.12);font:14px/1.2 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#222}'
      + '.bar[hidden],.tab[hidden]{display:none}'
      + 'a,button{flex:none;display:flex;align-items:center;justify-content:center;width:34px;height:34px;margin:0;padding:0;border:0;border-radius:17px;background:transparent;color:#555;font:18px/1 system-ui,sans-serif;text-decoration:none;-webkit-tap-highlight-color:transparent;cursor:pointer}'
      + 'form{flex:1;min-width:0;display:flex;align-items:center;height:34px;margin:0;padding:0 12px;border-radius:17px;background:#eceae6}'
      + 'b{flex:none;max-width:35%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-right:8px;color:#9b2f45;font:600 13px/1.2 system-ui,sans-serif}'
      + 'input{flex:1;min-width:0;height:32px;margin:0;padding:0;border:0;outline:0;background:transparent;color:#222;font:16px/1.2 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-appearance:none;appearance:none}'
      + 'input::-webkit-search-cancel-button{display:none}'
      + '.tab{position:fixed;top:6px;right:8px;width:auto;height:30px;padding:0 12px;border-radius:15px;background:rgba(20,22,28,.62);color:#fff;font:13px/1 system-ui,sans-serif}'
      + '</style>'
      + '<div class="bar"><a class="home" title="回到手机访问首页" aria-label="回到手机访问首页">⌂</a>'
      + '<form><b></b><input type="search" enterkeyhint="go" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="搜索或输入网址" aria-label="用这个实例搜索或打开网址"></form>'
      + '<button class="fold" type="button" title="收起" aria-label="收起实例搜索栏">▴</button></div>'
      + '<button class="tab" type="button" hidden aria-label="展开实例搜索栏"></button>';
    const name = String(C.instance || '实例');
    root.querySelector('.home').href = C.home || '/';
    root.querySelector('b').textContent = name;
    root.querySelector('.tab').textContent = '⌕ ' + name;
    const input = root.querySelector('input');
    input.addEventListener('focus', () => { input.value = realHere(); input.select(); });
    input.addEventListener('blur', () => { input.placeholder = '搜索或输入网址'; setTimeout(display, 0); });
    root.querySelector('form').addEventListener('submit', event => { event.preventDefault(); if (go(input.value)) input.blur(); });
    const fold = value => { folded = value; try { localStorage.setItem('facet-bar', value ? 'folded' : 'open'); } catch {} show(); };
    root.querySelector('.fold').addEventListener('click', () => fold(true));
    root.querySelector('.tab').addEventListener('click', () => fold(false));
    document.body.appendChild(host);
    show();
    display();
    // 网站的固定标题栏常常是后来才加进页面的，隔一会儿再找一次。
    adjustTimer = setInterval(() => { if (!folded) adjust(); }, 800);
    addEventListener('resize', () => adjust());
  };
  // 给检查用：栏里的状态，以及像在栏里输入后回车一样打开。
  window.__facetBar = {
    info: () => ({instance: String(C.instance || ''), folded, shown: !!host, value: root ? root.querySelector('input').value : '', shifted: shifted.size, target: target}),
    target: text => target(text),
    go: text => go(text),
    adjust: () => adjust(),
    fold: value => { folded = !!value; show(); }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bar, {once: true}); else bar();
})();
