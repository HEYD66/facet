'use strict';
// 手机访问的画面转发页面（不显示）。每部手机一路：取得主进程指定的实例画面和声音，用 WebRTC 发给手机。
// 主进程调用 castStart / castSignal / castStop；要发给手机的信令通过 facetCast.signal 交回主进程。
const casts = new Map();

function castStop(id) {
  const cast = casts.get(id);
  if (!cast) return;
  casts.delete(id);
  cast.connection.onicecandidate = cast.connection.onconnectionstatechange = null;
  try { cast.connection.close(); } catch {}
  for (const track of cast.stream.getTracks()) track.stop();
}
async function castStart(id) {
  castStop(id);
  // 主进程在这次请求里交出它指定的实例页面；这里选不了别的。
  const stream = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: {ideal: 30, max: 30}}, audio: true});
  const connection = new RTCPeerConnection();
  const cast = {connection, stream, described: false, queued: []};
  casts.set(id, cast);
  for (const track of stream.getTracks()) connection.addTrack(track, stream);
  const lost = () => { if (casts.get(id) === cast) { castStop(id); window.facetCast.ended(id); } };
  connection.onicecandidate = event => { if (event.candidate && casts.get(id) === cast) window.facetCast.signal(id, {candidate: event.candidate.toJSON()}); };
  connection.onconnectionstatechange = () => { if (connection.connectionState === 'failed') lost(); };
  for (const track of stream.getTracks()) track.addEventListener('ended', lost);
  const offer = await connection.createOffer();
  await connection.setLocalDescription(offer);
  if (casts.get(id) !== cast) return false;
  window.facetCast.signal(id, {description: {type: offer.type, sdp: offer.sdp}});
  return true;
}
async function castSignal(id, data) {
  const cast = casts.get(id);
  if (!cast || !data) return;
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
