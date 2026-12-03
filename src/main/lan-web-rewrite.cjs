'use strict';
// 手机原生网页（lan-web.cjs）：把网页里的真实网址换成手机能打开的地址。
// 服务器改写 HTML / CSS 和注入网页的脚本共用这一段，所以 factory 不能引用它外面的任何变量。
//
// 地址的样子：
//   每个实例的每个网页来源（https://www.bing.com）在电脑上占一个端口：http://<电脑IP>:<端口>/路径。网页的相对地址因此不用改。
//   网页里引用别的来源的资源，走当前端口上的网关：/__facet/x/https/cdn.example.com/a.js。
//   网关收到的如果是打开网页（Sec-Fetch-Dest 为 document / iframe），就跳到那个来源自己的端口。
function factory() {
  const GATEWAY = '/__facet/x/';
  // 真实网址 → 手机地址。page 是当前端口对应的真实来源，base 是解析相对地址用的真实网址。
  // 只改绝对地址、协议相对地址，rootRelative 为真时还改以 / 开头的地址（网关上的 CSS 里，/ 指的是 CSS 自己的来源）。
  // 其余相对地址留给浏览器按手机地址解析。已经是手机地址的（主机是 phoneHost）原样返回。
  // 地址里协议和主机以后的部分原样保留，HTML 实体（&amp;）不解码。
  function phoneURL(value, page, base, rootRelative, phoneHost) {
    const text = String(value);
    const lead = text.match(/^\s*/)[0];
    const trimmed = text.slice(lead.length);
    let absolute;
    if (/^https?:\/\//i.test(trimmed)) absolute = trimmed;
    else if (trimmed.startsWith('//')) absolute = new URL(base).protocol + trimmed;
    else if (rootRelative && trimmed.startsWith('/')) absolute = new URL(base).origin + trimmed;
    else return text;
    let url;
    try { url = new URL(absolute.trim()); } catch { return text; }
    if (phoneHost && url.hostname === phoneHost) return text;
    if (url.username || url.password) return text;
    const authority = absolute.match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i);
    let rest = authority ? absolute.slice(authority[0].length) : '';
    if (!rest || rest[0] === '?' || rest[0] === '#') rest = '/' + rest;
    if (url.origin === page) return lead + rest;
    return lead + GATEWAY + url.protocol.slice(0, -1) + '/' + url.host + rest;
  }
  // srcset：每项是「地址 描述」，用逗号分开；地址本身可以带逗号（按规范，地址是一段不含空白的字符）。
  function srcset(value, map) {
    const s = String(value);
    let out = '', i = 0;
    while (i < s.length) {
      const gap = s.slice(i).match(/^[\s,]*/)[0];
      out += gap; i += gap.length;
      if (i >= s.length) break;
      let j = i;
      while (j < s.length && !/\s/.test(s[j])) j++;
      let url = s.slice(i, j), tail = '';
      const trailing = url.match(/,+$/);
      if (trailing) { tail = trailing[0]; url = url.slice(0, -tail.length); }
      out += map(url) + tail; i = j;
      if (!tail) {
        let k = i, depth = 0;
        while (k < s.length && (s[k] !== ',' || depth)) { if (s[k] === '(') depth++; else if (s[k] === ')') depth--; k++; }
        out += s.slice(i, k); i = k;
      }
    }
    return out;
  }
  // style 属性里的引号常写成 HTML 实体（&quot;），也认。
  function css(text, map) {
    return String(text)
      .replace(/url\(\s*(&quot;|&#0*34;|&#0*39;|&apos;|['"]?)(.+?)\1\s*\)/gi, (all, q, u) => (/^(data|blob):/i.test(u.trim()) ? all : 'url(' + q + map(u) + q + ')'))
      .replace(/@import\s+(['"])([^'"]+)\1/gi, (all, q, u) => '@import ' + q + map(u) + q);
  }
  const URL_NAMES = new Set(['src', 'href', 'action', 'formaction', 'poster', 'data', 'background', 'ping', 'manifest', 'icon', 'xlink:href', 'srcset', 'imagesrcset', 'style']);
  // One attribute after another, each taken whole with its value, so that text inside a value (a title that mentions
  // "href=…", a ">" in an alt) is never read as an attribute of its own.
  const ATTRS = /(\s+)([^\s"'>\/=]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>"'`]+))?/g;
  function tag(text, map) {
    if (/^<meta\b/i.test(text)) {
      if (/http-equiv\s*=\s*["']?content-security-policy/i.test(text)) return '';
      if (/http-equiv\s*=\s*["']?refresh/i.test(text)) return text.replace(/(content\s*=\s*["']?\s*\d+\s*[;,]\s*url\s*=\s*['"]?)([^"'>\s]+)/i, (all, head, u) => head + map(u));
    }
    const name = text.match(/^<[a-zA-Z][^\s\/>]*/)[0];
    return name + text.slice(name.length).replace(ATTRS, (all, space, attribute, eq, value) => {
      const n = attribute.toLowerCase();
      if (n === 'integrity') return '';
      if (!eq || !URL_NAMES.has(n)) return all;
      const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
      const inner = quote ? value.slice(1, -1) : value;
      const next = n === 'srcset' || n === 'imagesrcset' ? srcset(inner, map)
        : n === 'style' ? css(inner, map)
        : n === 'ping' ? inner.split(/\s+/).map(map).join(' ')
        : map(inner);
      return space + attribute + eq + quote + next + quote;
    });
  }
  // A start tag runs to the first ">" that is not inside a quoted value.
  const tags = (text, map) => text.replace(/<[a-zA-Z][^\s\/>]*(?:"[^"]*"|'[^']*'|[^>"'])*>/g, t => tag(t, map));
  // importmap、speculationrules 是 JSON，里面的地址浏览器会直接去要，也要换掉。只换值，不换键：importmap 的键是
  // 网页脚本里写的模块名（真实网址），改了就对不上。
  const jsonURLs = (text, map) => String(text).replace(/"((?:https?:)?\/\/[^"\\]+)"(?!\s*:)/gi, (all, u) => '"' + map(u) + '"');
  // HTML：改每个开始标签里的地址属性和 <style> 里的 CSS；<script>、<textarea>、<title> 的内容不动（importmap 等 JSON 除外）。
  function html(text, map) {
    const out = [];
    let last = 0;
    for (const m of String(text).matchAll(/(<(script|style|textarea|title)\b[^>]*>)([\s\S]*?)(<\/\2\s*>)/gi)) {
      const name = m[2].toLowerCase();
      const body = name === 'style' ? css(m[3], map) : name === 'script' && /\stype\s*=\s*["']?(importmap|speculationrules)/i.test(m[1]) ? jsonURLs(m[3], map) : m[3];
      out.push(tags(text.slice(last, m.index), map), tags(m[1], map), body, m[4]);
      last = m.index + m[0].length;
    }
    out.push(tags(text.slice(last), map));
    return out.join('');
  }
  // 网关地址 → 真实网址；不是网关地址时返回空字符串。
  function gatewayTarget(pathAndQuery) {
    const m = String(pathAndQuery).match(/^\/__facet\/x\/(https?)\/([^/?#]+)(.*)$/i);
    if (!m) return '';
    let rest = m[3];
    if (!rest || rest[0] === '?' || rest[0] === '#') rest = '/' + rest;
    return m[1].toLowerCase() + '://' + m[2] + rest;
  }
  return {GATEWAY, phoneURL, srcset, css, html, jsonURLs, gatewayTarget};
}
module.exports = {factory, ...factory()};
