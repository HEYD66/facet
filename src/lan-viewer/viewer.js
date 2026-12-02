'use strict';
// 手机访问页面。和电脑上的千面保持一条 WebSocket：拿实例名单、交换建立连接用的信令；
// 画面和声音通过 WebRTC 从电脑直接送过来。
(() => {
  const $ = id => document.getElementById(id);
  const home = $('home'), stage = $('stage'), video = $('video'), list = $('instances');
  let socket = null, peer = null, watching = null, instances = [], attempts = 0, described = false, queued = [], closedFor = '', connections = 0;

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
    notice('正在接通画面…');
    render();
    send({type: 'watch', id});
  }
  function leave(message) {
    if (watching) send({type: 'leave'});
    watching = null;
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
        if (connection.connectionState === 'failed' && watching) { notice('画面断开，正在重新接通…'); send({type: 'watch', id: watching}); }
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
    else if (message.type === 'stopped') leave(message.reason || '无法打开这个实例');
    else if (message.type === 'ended') { closedFor = message.reason || '电脑上已关闭手机访问'; leave(closedFor); }
  }
  function connect() {
    socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws' + (key ? '?k=' + encodeURIComponent(key) : ''));
    socket.onopen = () => { attempts = 0; closedFor = ''; status('已连接'); render(); if (watching) send({type: 'watch', id: watching}); };
    socket.onmessage = event => { let message; try { message = JSON.parse(event.data); } catch { return; } receive(message); };
    socket.onclose = () => {
      closePeer();
      status(closedFor || '和电脑的连接断开，正在重连…');
      if (watching) notice('和电脑的连接断开，正在重连…');
      render();
      setTimeout(connect, Math.min(5000, 500 * 2 ** attempts++));
    };
  }

  list.addEventListener('click', event => { const button = event.target.closest('button[data-id]'); if (button) watch(button.dataset.id); });
  $('back').addEventListener('click', () => leave(''));
  $('sound').addEventListener('click', () => play());
  // For checks from the computer side: what the page currently has.
  window.facetLan = {
    state: () => ({connected: !!socket && socket.readyState === 1, watching, instances: instances.length, connections, peer: peer ? peer.connectionState : null, muted: video.muted, playing: !video.paused && video.readyState > 2, width: video.videoWidth, height: video.videoHeight}),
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
