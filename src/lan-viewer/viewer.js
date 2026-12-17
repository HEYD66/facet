'use strict';
// 手机访问页面。和电脑上的千面保持一条 WebSocket：拿实例名单、交换建立连接用的信令、把手上的操作发过去；
// 画面和声音通过 WebRTC 从电脑直接送过来。
// 页面分两部分：
//   - 「千面手机版」：首页（搜索或输入网址、常用站点、最近打开）、标签页、AI、我的（选实例、排版）。
//     它们说的都是「当前实例」：电脑上正在运行的某一个实例，在「我的」里换。
//   - 画面页：当前实例正在显示的页面的实时画面，加一排操作按钮。在首页打开一个地址就进到这里。
// 排版：手机把自己屏幕的大小告诉电脑，实例的页面就按这个大小排版（像把浏览器窗口拉窄），所以字不会小得看不清。
// 操作：在画面上点一下就是在页面上点一下；按住滑动是滚动页面；键盘按钮打开一个输入框，里面的字随打随输入到页面里。
(() => {
  const $ = id => document.getElementById(id);
  const shell = $('shell'), stage = $('stage'), video = $('video'), list = $('instances');
  const VIEWS = ['home', 'tabs', 'ai', 'me'];
  let socket = null, peer = null, watching = null, instances = [], attempts = 0, described = false, queued = [], closedFor = '', connections = 0;
  let page = null, mirrored = '', gesture = null, glide = 0, swipe = null, noteTimer = 0, sentView = '', viewTimer = 0, round;
  let firstFrameTimer = 0, retriedPicture = false;
  // The instance the phone's own pages are about, the one the computer was last told, its tabs, the shortcuts.
  let current = '', told = '', tabsInfo = null, sites = [], editing = false, toastTimer = 0, shown = 'home', fresh = false;
  try { current = localStorage.getItem('facet-instance') || ''; } catch {}
  // How the page is laid out for this phone. The number is how many page pixels one point of the phone's screen
  // stands for: more of them means smaller but sharper text. 0 keeps the layout of the computer's window.
  const LAYOUTS = [[1.5, '手机排版'], [2, '手机排版 · 小字'], [1, '手机排版 · 大字'], [0, '电脑的排版']];
  let layout = 0;
  // Nothing saved yet means the first entry; only a saved choice can select the computer's layout.
  try { const saved = localStorage.getItem('facet-layout'); if (saved !== null) layout = Math.max(0, LAYOUTS.findIndex(row => String(row[0]) === saved)); } catch {}
  // How an address chosen here is opened. 'web': in this phone's own browser, as the site's phone version, with the
  // requests carried by the chosen instance (its login and its node); the computer answers with the address to go to.
  // 'cast': in the instance on the computer, and this phone watches its picture.
  const OPENS = [['web', '手机原生'], ['cast', '电脑画面']];
  // The picture comes over WebRTC. Some phone browsers have none (the MIUI browser, for one): there the picture can
  // never connect, so only the phone's own browser is offered and the computer is never asked for a picture.
  const RTC = typeof RTCPeerConnection === 'function';
  const NO_PICTURE = '这个浏览器不支持实时画面（没有 WebRTC），请用「手机原生」，或换用 Chrome、Edge、Safari';
  let opening = 'web', going = '';
  try { if (RTC && localStorage.getItem('facet-open') === 'cast') opening = 'cast'; } catch {}

  // The key this page was opened with, if it is still in the address. It is also sent when the channel to the
  // computer is opened, so the page works in a browser that keeps no cookies. When the browser did keep the cookie,
  // the key is taken out of the address bar; otherwise it stays there, so that reloading the page still works.
  const key = new URLSearchParams(location.search).get('k') || '';
  if (key) fetch('/check?k=' + encodeURIComponent(key), {credentials: 'same-origin', cache: 'no-store'})
    .then(response => response.json())
    .then(answer => { if (answer && answer.cookie) history.replaceState(null, '', '/'); })
    .catch(() => {});

  // Only said when there is something to say: while all is well the line stays empty.
  const status = text => { $('status').textContent = text === '已连接' ? '' : text; };
  const toast = text => {
    $('toast').textContent = text || '';
    $('toast').hidden = !text;
    clearTimeout(toastTimer);
    if (text) toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
  };
  const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
  const running = () => instances.filter(item => item.status === 'running');
  function show(name) {
    shown = name;
    for (const view of VIEWS) $(view).hidden = view !== name;
    for (const button of $('tabbar').querySelectorAll('button')) {
      if (button.dataset.view === name) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
    }
    scrollTo(0, 0);
  }
  // The current instance is one that is running: the one chosen before if it still runs, otherwise the first.
  // The computer is told whenever it changes, and again after the connection came back.
  function pick(wanted) {
    const live = running();
    const next = live.some(item => item.id === wanted) ? wanted : live.some(item => item.id === current) ? current : live[0] ? live[0].id : '';
    if (next !== current) { current = next; tabsInfo = null; try { localStorage.setItem('facet-instance', next); } catch {} }
    if (current && told !== current) { told = current; send({type: 'use', id: current}); }
  }
  const notice = text => { $('notice').textContent = text || ''; $('notice').hidden = !text; };
  const send = message => { if (socket && socket.readyState === 1) socket.send(JSON.stringify(message)); };

  function render() {
    const live = running(), connected = !!socket && socket.readyState === 1;
    // 我的：every instance, the running ones first. A running one can be chosen; the others are only listed,
    // since an instance is started on the computer.
    const ordered = [...live, ...instances.filter(item => item.status !== 'running')];
    list.replaceChildren(...ordered.map(item => {
      const row = el('li'), text = el('span', 'text'), isLive = item.status === 'running';
      text.append(el('b', '', item.name), el('small', '', (isLive ? (item.title || '已打开') : (item.status === 'starting' ? '正在启动…' : '没有运行')) + (item.node ? ' · ' + item.node : '')));
      const box = el(isLive ? 'button' : 'div', 'item' + (isLive ? ' running' : '') + (item.id === current ? ' current' : ''));
      if (isLive) { box.type = 'button'; box.dataset.id = item.id; }
      box.append(el('span', 'dot'), text);
      if (item.id === current) box.append(el('i', 'mark', '当前'));
      row.append(box);
      return row;
    }));
    $('noinstances').hidden = instances.length > 0 || !connected;
    $('empty').hidden = live.length > 0 || !connected;
    const chosen = instances.find(item => item.id === current);
    $('current').textContent = chosen ? chosen.name + (chosen.node ? ' · ' + chosen.node : '') : connected ? '没有正在运行的实例' : '未连接';
    $('current').classList.toggle('live', !!chosen);
    if (watching) {
      const watched = instances.find(item => item.id === watching);
      $('name').textContent = watched ? watched.name : '';
      if (!watched || watched.status !== 'running') leave('这个实例已经停止');
    }
  }
  // 常用站点：a coloured tile with the first character of the name; in editing mode each can be removed.
  function renderSites() {
    const tiles = sites.map((site, index) => {
      const row = el('li'), button = el('button', 'site');
      button.type = 'button';
      button.dataset.url = site.url;
      button.append(el('i', 'tile c' + index % 8, Array.from(site.name.trim())[0].toUpperCase()), el('span', 'label', site.name));
      row.append(button);
      if (editing) {
        const remove = el('button', 'remove', '✕');
        remove.type = 'button';
        remove.dataset.remove = String(index);
        remove.setAttribute('aria-label', '删除 ' + site.name);
        row.append(remove);
      }
      return row;
    });
    const add = el('li', 'add'), plus = el('button', 'site');
    plus.type = 'button';
    plus.dataset.add = '1';
    plus.append(el('i', 'tile', '+'), el('span', 'label', '添加'));
    add.append(plus);
    $('sites').replaceChildren(...tiles, add);
    $('edit').textContent = editing ? '完成' : '编辑';
    $('edit').setAttribute('aria-pressed', String(editing));
    if (!editing) $('adding').hidden = true;
  }
  // 标签页 and 最近打开 of the current instance, as the computer last reported them.
  function renderTabs() {
    const info = tabsInfo && tabsInfo.id === current ? tabsInfo : null, tabs = info ? info.tabs : [], recent = info ? info.recent : [];
    $('tablist').replaceChildren(...tabs.map(tab => {
      const row = el('li'), button = el('button', 'item' + (tab.active ? ' current' : '')), text = el('span', 'text');
      button.type = 'button';
      button.dataset.tab = tab.id;
      text.append(el('b', '', tab.title || (tab.loading ? '正在打开…' : '新标签页')), el('small', '', hostOf(tab.url) || '空白页'));
      button.append(text);
      if (tab.active) button.append(el('i', 'mark', '当前'));
      const close = el('button', 'side', '✕');
      close.type = 'button';
      close.dataset.close = tab.id;
      close.setAttribute('aria-label', '关闭这个标签页');
      row.append(button, close);
      return row;
    }));
    $('notabs').hidden = tabs.length > 0;
    $('notabs').textContent = current ? '这里列出当前实例打开的标签页。' : '没有正在运行的实例，所以没有标签页。';
    $('recent').replaceChildren(...recent.map(entry => {
      const row = el('li'), button = el('button', 'item'), text = el('span', 'text');
      button.type = 'button';
      button.dataset.url = entry.url;
      text.append(el('b', '', entry.title || hostOf(entry.url)), el('small', '', hostOf(entry.url)));
      button.append(text);
      row.append(button);
      return row;
    }));
    $('norecent').hidden = recent.length > 0;
    // 正在浏览: the page the current instance shows now; one tap goes back to its picture.
    const active = tabs.find(tab => tab.active);
    $('resume').hidden = !active || !current;
    if (active) { $('resumeTitle').textContent = active.title || (active.loading ? '正在打开…' : '新标签页'); $('resumeHost').textContent = hostOf(active.url) || '空白页'; }
    $('fresh').hidden = !fresh;
  }
  function renderLayouts() {
    $('layouts').replaceChildren(...LAYOUTS.map((row, index) => {
      const button = el('button', '', row[1]);
      button.type = 'button';
      button.dataset.layout = String(index);
      button.setAttribute('aria-pressed', String(index === layout));
      return button;
    }));
    $('opens').replaceChildren(...OPENS.map(([value, label]) => {
      const button = el('button', '', label);
      button.type = 'button';
      button.dataset.open = value;
      button.setAttribute('aria-pressed', String(value === opening));
      if (value === 'cast' && !RTC) { button.disabled = true; button.title = NO_PICTURE; }
      return button;
    }));
    $('nortc').hidden = RTC;
  }
  // What was typed into a search-or-address box: an address is opened as it is, anything else is searched for
  // (with Bing, the page the application itself opens in a new tab).
  // An address without "http://" gets https, as in a browser; this computer's own names and plain IP addresses get http.
  function target(text) {
    const value = String(text || '').trim();
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    const local = /^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i.test(value);
    // Another kind of address (file:, javascript:, ...) is passed on as it is and refused where addresses are checked.
    if (!local && /^[a-z][a-z\d+.-]*:/i.test(value) && !/^[^\s/:]+:\d+([/?#]|$)/.test(value)) return value;
    if (local) return 'http://' + value;
    if (!/\s/.test(value) && /^[^\s/?#]+\.[^\s/?#.:]{2,}(:\d+)?([/?#].*)?$/.test(value)) return 'https://' + value;
    return 'https://www.bing.com/search?q=' + encodeURIComponent(value);
  }
  // Opens an address with the current instance: in this browser (web) or in the instance, then its picture (cast).
  function openURL(url) {
    if (!url) return;
    // The computer checks every address again; this only saves a trip to the picture for one that cannot be opened.
    if (!/^https?:\/\//i.test(url)) { toast('只能打开 http 或 https 网页'); return; }
    if (!current) { toast('电脑上还没有正在运行的实例，请先在电脑上的千面里启动一个'); return; }
    if (opening === 'web') {
      // A new tab on the computer means nothing here: the page opens in this browser.
      fresh = false;
      $('fresh').hidden = true;
      going = url;
      toast('正在打开…');
      send({type: 'web', url});
      return;
    }
    if (fresh) send({type: 'tab', action: 'new', url}); else send({type: 'open', url});
    fresh = false;
    $('fresh').hidden = true;
    watch(current);
  }
  // Where the computer says the page lives for this phone. Only an address on this same computer is followed.
  function follow(url) {
    if (!going) return;
    going = '';
    let next;
    try { next = new URL(url); } catch { return; }
    if (next.protocol !== 'http:' || next.hostname !== location.hostname) return;
    location.assign(next.href);
  }

  function closePeer() {
    clearTimeout(firstFrameTimer);
    firstFrameTimer = 0;
    gesture = null;
    swipe = null;
    stopGlide();
    round = undefined;
    if (peer) { peer.ontrack = peer.onicecandidate = peer.onconnectionstatechange = null; try { peer.close(); } catch {} }
    peer = null;
    described = false;
    queued = [];
    video.srcObject = null;
  }
  function watch(id) {
    if (!RTC) { toast(NO_PICTURE); return; }
    retriedPicture = false;
    watching = id;
    pick(id);
    shell.hidden = true;
    stage.hidden = false;
    $('sound').hidden = true;
    showPage(null);
    panel('');
    fit();
    notice('正在接通画面…');
    render();
    const view = viewSize();
    sentView = JSON.stringify(view);
    send({type: 'watch', id, view});
  }
  function leave(message) {
    if (watching) send({type: 'leave'});
    watching = null;
    gesture = null;
    stopGlide();
    panel('');
    closePeer();
    stage.hidden = true;
    shell.hidden = false;
    show('home');
    notice('');
    render();
    if (message) { status(message); toast(message); }
  }
  // With sound when the browser allows it; otherwise silent with a button, since phones only start sound from a tap.
  async function play() {
    const stream = video.srcObject;
    if (!stream) return;
    video.muted = false;
    try { await video.play(); if (video.srcObject === stream) $('sound').hidden = true; }
    catch {
      if (video.srcObject !== stream) return;
      video.muted = true;
      $('sound').hidden = false;
      try { await video.play(); } catch {}
    }
  }
  // A live WebSocket does not mean the first WebRTC picture arrived.
  // A lost answer can leave both peers "connecting" for tens of seconds.
  function retryPicture(connection) {
    if (peer !== connection || !watching || socket?.readyState !== 1) return;
    if (retriedPicture) {
      leave('画面未接通，请重新打开实例');
      return;
    }
    retriedPicture = true;
    closePeer();
    notice('画面尚未接通，正在重连…');
    send({type: 'watch', id: watching, view: viewSize()});
  }
  function pictureReady() {
    if (!peer || !video.srcObject || !video.videoWidth || video.readyState < 2 || video.paused) return;
    clearTimeout(firstFrameTimer);
    firstFrameTimer = 0;
    retriedPicture = false;
  }
  video.addEventListener('playing', pictureReady);
  // The computer numbers every picture it starts (n). The answer and the candidates carry the same number, so that
  // the computer can tell what belongs to a picture it has replaced in the meantime; without that, an answer that
  // arrives late is taken for the answer to the newer picture and the two sides never connect.
  async function signal(data) {
    if (data.description) {
      closePeer();
      const connection = peer = new RTCPeerConnection(), n = round = data.n;
      connections++;
      firstFrameTimer = setTimeout(() => {
        if (peer !== connection) return;
        pictureReady();
        if (firstFrameTimer) retryPicture(connection);
      }, 5000);
      connection.ontrack = event => {
        if (peer !== connection) return;
        if (video.srcObject !== event.streams[0]) { video.srcObject = event.streams[0]; play(); }
      };
      connection.onicecandidate = event => { if (event.candidate && peer === connection) send({type: 'signal', data: {candidate: event.candidate.toJSON(), n}}); };
      connection.onconnectionstatechange = () => {
        if (peer !== connection) return;
        if (connection.connectionState === 'connected') notice('');
        // The picture is asked for again; the list stays reachable through the back button.
        if (connection.connectionState === 'failed') retryPicture(connection);
      };
      try {
        await connection.setRemoteDescription(data.description);
        if (peer !== connection) return;
        described = true;
        for (const candidate of queued.splice(0)) await connection.addIceCandidate(candidate).catch(() => {});
        if (peer !== connection) return;
        const answer = await connection.createAnswer();
        if (peer !== connection) return;
        await connection.setLocalDescription(answer);
        if (peer !== connection) return;
        send({type: 'signal', data: {description: {type: answer.type, sdp: answer.sdp}, n}});
      } catch (error) {
        // A picture that was replaced while it was being set up fails quietly; only the current one is reported.
        if (peer === connection) throw error;
      }
    } else if (data.candidate && peer) {
      // From a picture that has been replaced.
      if (data.n !== undefined && data.n !== round) return;
      // Candidates can arrive before the offer has been applied.
      if (described) await peer.addIceCandidate(data.candidate).catch(() => {});
      else queued.push(data.candidate);
    }
  }
  function receive(message) {
    if (message.type === 'hello' || message.type === 'instances') {
      instances = Array.isArray(message.instances) ? message.instances : [];
      if (Array.isArray(message.sites)) { sites = message.sites; renderSites(); }
      pick(current);
      render();
      renderTabs();
    }
    else if (message.type === 'sites' && Array.isArray(message.sites)) { sites = message.sites; renderSites(); }
    else if (message.type === 'tabs' && message.id === current) { tabsInfo = message; renderTabs(); }
    else if (message.type === 'goto' && !watching) follow(String(message.url || ''));
    else if (message.type === 'note' && !watching) { going = ''; toast(String(message.text || '')); }
    else if (message.type === 'signal' && watching && message.data) signal(message.data).catch(() => notice('画面接通失败，请返回后重试'));
    else if (message.type === 'page' && watching) showPage(message);
    else if (message.type === 'note' && watching) { notice(String(message.text || '')); clearTimeout(noteTimer); noteTimer = setTimeout(() => notice(''), 3500); }
    else if (message.type === 'stopped') leave(message.reason || '无法打开这个实例');
    else if (message.type === 'ended') { closedFor = message.reason || '电脑上已关闭手机访问'; leave(closedFor); }
  }
  function connect() {
    socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws' + (key ? '?k=' + encodeURIComponent(key) : ''));
    socket.onopen = () => { attempts = 0; closedFor = ''; told = ''; status('已连接'); render(); if (watching) send({type: 'watch', id: watching, view: viewSize()}); };
    socket.onmessage = event => { let message; try { message = JSON.parse(event.data); } catch { return; } receive(message); };
    socket.onclose = () => {
      closePeer();
      status(closedFor || '和电脑的连接断开，正在重连…');
      if (watching) notice('和电脑的连接断开，正在重连…');
      render();
      setTimeout(connect, Math.min(5000, 500 * 2 ** attempts++));
    };
  }

  // ---- Operating the page ----
  const input = message => {
    if (peer && video.srcObject) send({type: 'input', n: round, ...message});
  };
  // Where a point of the screen lies in the picture, as fractions of its width and height; null outside the picture.
  function locate(clientX, clientY) {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w || !h) return null;
    const box = video.getBoundingClientRect(), scale = Math.min(box.width / w, box.height / h);
    const width = w * scale, height = h * scale, left = box.left + (box.width - width) / 2, top = box.top + (box.height - height) / 2;
    const x = (clientX - left) / width, y = (clientY - top) / height;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? {x, y, width, height, left, top} : null;
  }
  // Movement of the page in screen pixels, gathered and sent at most about sixty times a second.
  function scroll(at, dx, dy) {
    if (!swipe) {
      const s = swipe = {x: at.x, y: at.y, dx: 0, dy: 0};
      setTimeout(() => {
        if (swipe !== s) return;
        swipe = null;
        if (watching && (s.dx || s.dy)) input({kind: 'scroll', x: s.x, y: s.y, dx: s.dx, dy: s.dy});
      }, 16);
    }
    swipe.dx += dx / at.width;
    swipe.dy += dy / at.height;
  }
  function stopGlide() { clearTimeout(glide); glide = 0; }
  // After a flick the page keeps moving for a moment and slows down, as a page on the phone itself would.
  function glideFrom(at, vx, vy) {
    let last = performance.now();
    const step = () => {
      const now = performance.now(), dt = Math.min(50, now - last);
      last = now;
      vx *= Math.pow(0.996, dt);
      vy *= Math.pow(0.996, dt);
      if (!watching || Math.hypot(vx, vy) < 0.05) { glide = 0; return; }
      scroll(at, vx * dt, vy * dt);
      glide = setTimeout(step, 16);
    };
    if (Math.hypot(vx, vy) > 0.3) glide = setTimeout(step, 16);
  }
  function tap(at, clientX, clientY) {
    input({kind: 'tap', x: at.x, y: at.y});
    // What was typed so far went to the field that had the caret; the tap may have moved the caret elsewhere.
    $('keys').value = '';
    mirrored = '';
    const mark = $('ripple'), box = $('screen').getBoundingClientRect();
    mark.hidden = true;
    mark.style.left = (clientX - box.left) + 'px';
    mark.style.top = (clientY - box.top) + 'px';
    void mark.offsetWidth;
    mark.hidden = false;
  }
  video.addEventListener('pointerdown', event => {
    if (!watching || gesture || event.button > 0) return;
    const at = locate(event.clientX, event.clientY);
    if (!at) return;
    stopGlide();
    try { video.setPointerCapture(event.pointerId); } catch {}
    gesture = {id: event.pointerId, at, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, time: performance.now(), moved: false, trail: []};
    event.preventDefault();
  });
  video.addEventListener('pointermove', event => {
    const g = gesture;
    if (!g || event.pointerId !== g.id) return;
    // A finger never rests perfectly still: the first few pixels still count as a tap.
    if (!g.moved && Math.hypot(event.clientX - g.x, event.clientY - g.y) < 10) return;
    g.moved = true;
    scroll(g.at, g.lastX - event.clientX, g.lastY - event.clientY);
    g.lastX = event.clientX;
    g.lastY = event.clientY;
    const now = performance.now();
    g.trail.push({x: event.clientX, y: event.clientY, t: now});
    while (g.trail.length > 1 && now - g.trail[0].t > 100) g.trail.shift();
  });
  function finish(event) {
    const g = gesture;
    if (!g || event.pointerId !== g.id) return;
    gesture = null;
    try { video.releasePointerCapture(event.pointerId); } catch {}
    if (event.type === 'pointercancel') return;
    if (!g.moved) { if (performance.now() - g.time < 700) tap(g.at, event.clientX, event.clientY); return; }
    const first = g.trail[0], last = g.trail[g.trail.length - 1];
    if (first && last && last.t > first.t && performance.now() - last.t < 60) glideFrom(g.at, (first.x - last.x) / (last.t - first.t), (first.y - last.y) / (last.t - first.t));
  }
  video.addEventListener('pointerup', finish);
  video.addEventListener('pointercancel', finish);
  video.addEventListener('contextmenu', event => event.preventDefault());

  // Typing. The box on the phone and the field on the page are kept the same: what disappeared from the box is
  // deleted on the page with Backspace, what was added is typed. This also works while an input method is still
  // composing a word, because only the text of the box is compared, not the keys that were pressed.
  const pieces = text => typeof Intl === 'object' && Intl.Segmenter ? Array.from(new Intl.Segmenter().segment(text), part => part.segment) : Array.from(text);
  function mirror() {
    const before = pieces(mirrored), after = pieces($('keys').value);
    let same = 0;
    while (same < before.length && same < after.length && before[same] === after[same]) same++;
    if (before.length > same) input({kind: 'key', key: 'Backspace', repeat: Math.min(200, before.length - same)});
    const added = after.slice(same).join('');
    if (added) input({kind: 'text', text: added});
    mirrored = $('keys').value;
  }
  $('keys').addEventListener('input', mirror);
  $('typing').addEventListener('submit', event => {
    event.preventDefault();
    mirror();
    input({kind: 'key', key: 'Enter'});
    $('keys').value = '';
    mirrored = '';
  });
  // The phone's own Backspace does nothing in an empty box; this button deletes on the page in that case too.
  $('erase').addEventListener('click', () => {
    const box = $('keys');
    if (box.value) { box.value = pieces(box.value).slice(0, -1).join(''); mirror(); }
    else input({kind: 'key', key: 'Backspace'});
    box.focus();
  });

  // Which of the two rows above the buttons is open: 'typing', 'going' or none.
  function panel(name) {
    $('typing').hidden = name !== 'typing';
    $('going').hidden = name !== 'going';
    $('keyboard').setAttribute('aria-pressed', String(name === 'typing'));
    if (name !== 'typing') { $('keys').value = ''; mirrored = ''; $('keys').blur(); }
    if (name !== 'going') $('url').blur();
  }
  function showPage(next) {
    page = next;
    let host = '';
    // Shown without a leading "www.": the button is narrow on a phone held upright.
    try { host = next && next.url ? new URL(next.url).host.replace(/^www\./, '') : ''; } catch {}
    $('host').textContent = host || (next && next.title) || '';
    $('prev').disabled = !(next && next.back);
    $('next').disabled = !(next && next.forward);
  }
  const go = action => send({type: 'nav', action});
  $('prev').addEventListener('click', () => go('back'));
  $('next').addEventListener('click', () => go('forward'));
  $('reload').addEventListener('click', () => go('reload'));
  $('keyboard').addEventListener('click', () => {
    const open = $('typing').hidden;
    panel(open ? 'typing' : '');
    if (open) $('keys').focus();
  });
  $('where').addEventListener('click', () => {
    const open = $('going').hidden;
    panel(open ? 'going' : '');
    if (open) { const box = $('url'); box.value = page && page.url || ''; box.focus(); box.select(); }
  });
  $('going').addEventListener('submit', event => {
    event.preventDefault();
    const url = target($('url').value);
    if (url) send({type: 'nav', action: 'go', url});
    panel('');
  });
  // The size the page should be laid out at: the part of this screen the picture can use, in page pixels.
  // It is taken from the page's own size, which stays the same while the on-screen keyboard is open, so opening
  // the keyboard does not make the page on the computer jump to another layout.
  function viewSize() {
    const scale = LAYOUTS[layout][0];
    if (!scale) return null;
    const width = document.documentElement.clientWidth, height = document.documentElement.clientHeight - $('bar').offsetHeight;
    return width > 0 && height > 0 ? {width: Math.round(width * scale), height: Math.round(height * scale)} : null;
  }
  function tellView() {
    if (!watching) return;
    const view = viewSize(), text = JSON.stringify(view);
    if (text === sentView) return;
    sentView = text;
    send({type: 'view', ...(view || {})});
  }
  // Turning the phone changes the size; a short wait lets the rotation finish first.
  addEventListener('resize', () => { clearTimeout(viewTimer); viewTimer = setTimeout(tellView, 250); });
  function setLayout(index) {
    layout = index;
    try { localStorage.setItem('facet-layout', String(LAYOUTS[layout][0])); } catch {}
    renderLayouts();
    tellView();
  }
  $('layout').addEventListener('click', () => {
    setLayout((layout + 1) % LAYOUTS.length);
    notice(LAYOUTS[layout][1]);
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => notice(''), 2000);
  });
  $('layouts').addEventListener('click', event => { const button = event.target.closest('button[data-layout]'); if (button) setLayout(Number(button.dataset.layout)); });
  // The on-screen keyboard covers the lower part of the page on some phones without making the page smaller;
  // the stage is kept to the part that is still visible, so the box being typed in stays in view.
  function fit() {
    const view = window.visualViewport;
    if (!view) return;
    stage.style.bottom = 'auto';
    stage.style.top = view.offsetTop + 'px';
    stage.style.height = view.height + 'px';
  }
  if (window.visualViewport) { window.visualViewport.addEventListener('resize', fit); window.visualViewport.addEventListener('scroll', fit); }

  // ---- 千面手机版 ----
  $('tabbar').addEventListener('click', event => { const button = event.target.closest('button[data-view]'); if (button) show(button.dataset.view); });
  $('current').addEventListener('click', () => show('me'));
  // Choosing an instance: in the picture mode it opens its picture at once; otherwise it only becomes the current one.
  list.addEventListener('click', event => {
    const button = event.target.closest('button[data-id]');
    if (!button) return;
    if (opening === 'cast') { watch(button.dataset.id); return; }
    pick(button.dataset.id);
    render();
    renderTabs();
    show('home');
  });
  // 正在浏览: the picture of the page, or that page opened here.
  $('resume').addEventListener('click', () => {
    if (!current) return;
    const info = tabsInfo && tabsInfo.id === current ? tabsInfo : null, active = info && info.tabs.find(tab => tab.active);
    if (opening === 'web' && active && /^https?:\/\//i.test(active.url || '')) openURL(active.url); else watch(current);
  });
  $('opens').addEventListener('click', event => {
    const button = event.target.closest('button[data-open]');
    if (!button || button.disabled) return;
    opening = button.dataset.open === 'cast' && RTC ? 'cast' : 'web';
    try { localStorage.setItem('facet-open', opening); } catch {}
    renderLayouts();
  });
  $('nofresh').addEventListener('click', () => { fresh = false; $('fresh').hidden = true; });
  $('find').addEventListener('submit', event => {
    event.preventDefault();
    const url = target($('query').value);
    $('query').value = '';
    $('query').blur();
    openURL(url);
  });
  $('edit').addEventListener('click', () => { editing = !editing; renderSites(); });
  $('sites').addEventListener('click', event => {
    const remove = event.target.closest('button[data-remove]'), add = event.target.closest('button[data-add]'), site = event.target.closest('button[data-url]');
    if (remove) send({type: 'sites-save', sites: sites.filter((_, index) => index !== Number(remove.dataset.remove))});
    else if (add) { $('adding').hidden = !$('adding').hidden; if (!$('adding').hidden) $('siteName').focus(); }
    else if (site && !editing) openURL(site.dataset.url);
  });
  $('adding').addEventListener('submit', event => {
    event.preventDefault();
    const name = $('siteName').value.trim(), url = target($('siteURL').value);
    if (!name || !url) { toast('请填写名称和网址'); return; }
    send({type: 'sites-save', sites: [...sites, {name, url}]});
    $('siteName').value = '';
    $('siteURL').value = '';
    $('adding').hidden = true;
  });
  $('recent').addEventListener('click', event => { const button = event.target.closest('button[data-url]'); if (button) openURL(button.dataset.url); });
  $('tablist').addEventListener('click', event => {
    const tab = event.target.closest('button[data-tab]'), close = event.target.closest('button[data-close]');
    if (close) send({type: 'tab', action: 'close', tabId: close.dataset.close});
    else if (tab && current && opening === 'web') {
      // A tab of the computer opened here: the same address in this browser.
      const info = tabsInfo && tabsInfo.id === current ? tabsInfo : null, row = info && info.tabs.find(item => item.id === tab.dataset.tab);
      if (row && /^https?:\/\//i.test(row.url || '')) openURL(row.url); else toast('这个标签页还没有打开网页');
    }
    else if (tab && current) { send({type: 'tab', action: 'activate', tabId: tab.dataset.tab}); watch(current); }
  });
  // A new tab is opened together with its address: the next address chosen on the home page goes into a new tab.
  $('newtab').addEventListener('click', () => {
    if (!current) { toast('电脑上还没有正在运行的实例，请先在电脑上的千面里启动一个'); return; }
    fresh = true;
    show('home');
    $('fresh').hidden = false;
    $('query').focus();
  });
  $('back').addEventListener('click', () => leave(''));
  $('sound').addEventListener('click', () => play());
  // For checks from the computer side: what the page currently has.
  window.facetLan = {
    state: () => ({connected: !!socket && socket.readyState === 1, watching, instances: instances.length, connections, round, peer: peer ? peer.connectionState : null, muted: video.muted, playing: !video.paused && video.readyState > 2, width: video.videoWidth, height: video.videoHeight, page, view: sentView ? JSON.parse(sentView) : null, layout: LAYOUTS[layout][0], opening, going, rtc: RTC, current, shown, fresh, sites: sites.length, tabs: tabsInfo && tabsInfo.id === current ? tabsInfo.tabs.length : null}),
    target,
    // Where a point of the picture (fractions of its width and height) is on this screen.
    point: (x, y) => { const at = locate(innerWidth / 2, video.getBoundingClientRect().top + video.getBoundingClientRect().height / 2); return at ? {x: at.left + x * at.width, y: at.top + y * at.height, width: at.width, height: at.height} : null; },
    stats: async () => {
      const out = {frames: 0, fps: 0, audioPackets: 0, codec: ''};
      if (!peer) return out;
      (await peer.getStats()).forEach(report => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') { out.frames = report.framesDecoded || 0; out.fps = report.framesPerSecond || 0; }
        if (report.type === 'inbound-rtp' && report.kind === 'audio') out.audioPackets = report.packetsReceived || 0;
      });
      return out;
    }
  };
  renderSites();
  renderTabs();
  renderLayouts();
  connect();
})();
