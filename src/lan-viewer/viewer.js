'use strict';
// 手机访问页面。和电脑上的千面保持一条 WebSocket：拿实例名单、交换建立连接用的信令、把手上的操作发过去；
// 画面和声音通过 WebRTC 从电脑直接送过来。
// 排版：手机把自己屏幕的大小告诉电脑，实例的页面就按这个大小排版（像把浏览器窗口拉窄），所以字不会小得看不清。
// 操作：在画面上点一下就是在页面上点一下；按住滑动是滚动页面；键盘按钮打开一个输入框，里面的字随打随输入到页面里。
(() => {
  const $ = id => document.getElementById(id);
  const home = $('home'), stage = $('stage'), video = $('video'), list = $('instances');
  let socket = null, peer = null, watching = null, instances = [], attempts = 0, described = false, queued = [], closedFor = '', connections = 0;
  let page = null, mirrored = '', gesture = null, glide = 0, swipe = null, noteTimer = 0, sentView = '', viewTimer = 0;
  // How the page is laid out for this phone. The number is how many page pixels one point of the phone's screen
  // stands for: more of them means smaller but sharper text. 0 keeps the layout of the computer's window.
  const LAYOUTS = [[1.5, '手机排版'], [2, '手机排版 · 小字'], [1, '手机排版 · 大字'], [0, '电脑的排版']];
  let layout = 0;
  // Nothing saved yet means the first entry; only a saved choice can select the computer's layout.
  try { const saved = localStorage.getItem('facet-layout'); if (saved !== null) layout = Math.max(0, LAYOUTS.findIndex(row => String(row[0]) === saved)); } catch {}

  // The key this page was opened with, if it is still in the address. It is also sent when the channel to the
  // computer is opened, so the page works in a browser that keeps no cookies. When the browser did keep the cookie,
  // the key is taken out of the address bar; otherwise it stays there, so that reloading the page still works.
  const key = new URLSearchParams(location.search).get('k') || '';
  if (key) fetch('/check?k=' + encodeURIComponent(key), {credentials: 'same-origin', cache: 'no-store'})
    .then(response => response.json())
    .then(answer => { if (answer && answer.cookie) history.replaceState(null, '', '/'); })
    .catch(() => {});

  const status = text => { $('status').textContent = text; };
  const notice = text => { $('notice').textContent = text || ''; $('notice').hidden = !text; };
  const send = message => { if (socket && socket.readyState === 1) socket.send(JSON.stringify(message)); };

  function render() {
    const running = instances.filter(item => item.status === 'running');
    list.replaceChildren(...running.map(item => {
      const row = document.createElement('li'), button = document.createElement('button');
      button.type = 'button';
      button.className = 'running';
      button.dataset.id = item.id;
      const dot = document.createElement('span'), text = document.createElement('span'), name = document.createElement('b'), title = document.createElement('small');
      dot.className = 'dot';
      text.className = 'text';
      name.textContent = item.name;
      title.textContent = item.title || '已打开';
      text.append(name, title);
      button.append(dot, text);
      row.append(button);
      return row;
    }));
    $('empty').hidden = running.length > 0 || !socket || socket.readyState !== 1;
    if (watching) {
      const current = instances.find(item => item.id === watching);
      $('name').textContent = current ? current.name : '';
      if (!current || current.status !== 'running') leave('这个实例已经停止');
    }
  }

  function closePeer() {
    if (peer) { peer.ontrack = peer.onicecandidate = peer.onconnectionstatechange = null; try { peer.close(); } catch {} }
    peer = null;
    described = false;
    queued = [];
    video.srcObject = null;
  }
  function watch(id) {
    watching = id;
    home.hidden = true;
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
    home.hidden = false;
    notice('');
    if (message) status(message);
  }
  // With sound when the browser allows it; otherwise silent with a button, since phones only start sound from a tap.
  async function play() {
    video.muted = false;
    try { await video.play(); $('sound').hidden = true; }
    catch {
      video.muted = true;
      $('sound').hidden = false;
      try { await video.play(); } catch {}
    }
  }
  async function signal(data) {
    if (data.description) {
      closePeer();
      const connection = peer = new RTCPeerConnection();
      connections++;
      connection.ontrack = event => {
        if (peer !== connection) return;
        if (video.srcObject !== event.streams[0]) { video.srcObject = event.streams[0]; play(); }
      };
      connection.onicecandidate = event => { if (event.candidate && peer === connection) send({type: 'signal', data: {candidate: event.candidate.toJSON()}}); };
      connection.onconnectionstatechange = () => {
        if (peer !== connection) return;
        if (connection.connectionState === 'connected') notice('');
        // The picture is asked for again; the list stays reachable through the back button.
        if (connection.connectionState === 'failed' && watching) { notice('画面断开，正在重新接通…'); send({type: 'watch', id: watching, view: viewSize()}); }
      };
      await connection.setRemoteDescription(data.description);
      if (peer !== connection) return;
      described = true;
      for (const candidate of queued.splice(0)) await connection.addIceCandidate(candidate).catch(() => {});
      const answer = await connection.createAnswer();
      await connection.setLocalDescription(answer);
      send({type: 'signal', data: {description: {type: answer.type, sdp: answer.sdp}}});
    } else if (data.candidate && peer) {
      // Candidates can arrive before the offer has been applied.
      if (described) await peer.addIceCandidate(data.candidate).catch(() => {});
      else queued.push(data.candidate);
    }
  }
  function receive(message) {
    if (message.type === 'hello' || message.type === 'instances') { instances = Array.isArray(message.instances) ? message.instances : []; render(); }
    else if (message.type === 'signal' && watching && message.data) signal(message.data).catch(() => notice('画面接通失败，请返回后重试'));
    else if (message.type === 'page' && watching) showPage(message);
    else if (message.type === 'note' && watching) { notice(String(message.text || '')); clearTimeout(noteTimer); noteTimer = setTimeout(() => notice(''), 3500); }
    else if (message.type === 'stopped') leave(message.reason || '无法打开这个实例');
    else if (message.type === 'ended') { closedFor = message.reason || '电脑上已关闭手机访问'; leave(closedFor); }
  }
  function connect() {
    socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws' + (key ? '?k=' + encodeURIComponent(key) : ''));
    socket.onopen = () => { attempts = 0; closedFor = ''; status('已连接'); render(); if (watching) send({type: 'watch', id: watching, view: viewSize()}); };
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
  const input = message => send({type: 'input', ...message});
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
      swipe = {x: at.x, y: at.y, dx: 0, dy: 0};
      setTimeout(() => { const s = swipe; swipe = null; if (watching && (s.dx || s.dy)) input({kind: 'scroll', x: s.x, y: s.y, dx: s.dx, dy: s.dy}); }, 16);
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
    try { host = next && next.url ? new URL(next.url).host : ''; } catch {}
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
    const url = $('url').value.trim();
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
  $('layout').addEventListener('click', () => {
    layout = (layout + 1) % LAYOUTS.length;
    try { localStorage.setItem('facet-layout', String(LAYOUTS[layout][0])); } catch {}
    notice(LAYOUTS[layout][1]);
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => notice(''), 2000);
    tellView();
  });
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

  list.addEventListener('click', event => { const button = event.target.closest('button[data-id]'); if (button) watch(button.dataset.id); });
  $('back').addEventListener('click', () => leave(''));
  $('sound').addEventListener('click', () => play());
  // For checks from the computer side: what the page currently has.
  window.facetLan = {
    state: () => ({connected: !!socket && socket.readyState === 1, watching, instances: instances.length, connections, peer: peer ? peer.connectionState : null, muted: video.muted, playing: !video.paused && video.readyState > 2, width: video.videoWidth, height: video.videoHeight, page, view: sentView ? JSON.parse(sentView) : null, layout: LAYOUTS[layout][0]}),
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
  connect();
})();
