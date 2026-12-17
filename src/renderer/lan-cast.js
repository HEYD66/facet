'use strict';
// 手机访问的画面转发页面（不显示）。每部手机一路：取得主进程指定的实例画面和声音，用 WebRTC 发给手机。
// 主进程调用 castStart / castSignal / castStop；要发给手机的信令通过 facetCast.signal 交回主进程。
const casts = new Map();
// 每次开始取画面编一个号，随提议和候选地址一起发给手机；手机发回应答和候选地址时带上同一个号。
// 画面在很短时间里连着重开时（换排版、换标签页），手机对上一次画面的应答可能在新画面开始之后才到：
// 号对不上的直接丢掉。否则旧应答会被当成新提议的应答，两边再也连不上。
// 不带号的照旧接受：正在运行的旧版本手机页面不知道有号这回事。
let serial = 0;

function castStop(id) {
  const cast = casts.get(id);
  if (!cast) return;
  casts.delete(id);
  if (cast.connection) {
    cast.connection.onicecandidate = cast.connection.onconnectionstatechange = null;
    try { cast.connection.close(); } catch {}
  }
  for (const track of cast.stream?.getTracks() || []) track.stop();
}
// width、height：实例页面在这台电脑上的实际像素大小。画面只按这个大小要，不多要：
// 要得比页面大，浏览器会把被取画面的页面的像素比调高（最多到两倍）来凑清晰度，页面自己看得见这个变化
// （实测：系统缩放大于 100% 时，页面的 devicePixelRatio 会被调高）。实例不能因为有手机在看就变个样子。
async function castStart(id, width, height, n = ++serial) {
  castStop(id);
  const video = {frameRate: {ideal: 30, max: 30}};
  if (width > 0 && height > 0) { video.width = {max: width}; video.height = {max: height}; }
  // 主进程在这次请求里交出它指定的实例页面；这里选不了别的。
  // Mark this request before waiting for the capture source. A stop can
  // arrive while another phone keeps this shared page open.
  const cast = {n, described: false, queued: []};
  casts.set(id, cast);
  try {
    const stream = cast.stream = await navigator.mediaDevices.getDisplayMedia({video, audio: true});
    if (casts.get(id) !== cast) {
      for (const track of stream.getTracks()) track.stop();
      return false;
    }
    const connection = cast.connection = new RTCPeerConnection();
    const lost = () => { if (casts.get(id) === cast) { castStop(id); window.facetCast.ended(id, n); } };
    connection.onicecandidate = event => { if (event.candidate && casts.get(id) === cast) window.facetCast.signal(id, {candidate: event.candidate.toJSON(), n}); };
    connection.onconnectionstatechange = () => { if (connection.connectionState === 'failed') lost(); };
    for (const track of stream.getTracks()) {
      connection.addTrack(track, stream);
      track.addEventListener('ended', lost);
    }
    const offer = await connection.createOffer();
    if (casts.get(id) !== cast) return false;
    await connection.setLocalDescription(offer);
    if (casts.get(id) !== cast) return false;
    window.facetCast.signal(id, {description: {type: offer.type, sdp: offer.sdp}, n});
    return true;
  } catch (error) {
    if (casts.get(id) !== cast) return false;
    castStop(id);
    throw error;
  }
}
async function castSignal(id, data) {
  const cast = casts.get(id);
  if (!cast?.connection || !data) return;
  if (data.n !== undefined && data.n !== cast.n) return;
  if (data.description) {
    await cast.connection.setRemoteDescription(data.description);
    cast.described = true;
    for (const candidate of cast.queued.splice(0)) await cast.connection.addIceCandidate(candidate).catch(() => {});
  } else if (data.candidate) {
    // 手机的候选地址可能比它的应答先到。
    if (cast.described) await cast.connection.addIceCandidate(data.candidate).catch(() => {});
    else cast.queued.push(data.candidate);
  }
}
