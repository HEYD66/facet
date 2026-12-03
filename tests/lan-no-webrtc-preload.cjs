'use strict';
// 给 lan-home-electron.cjs 的「没有 WebRTC 的手机浏览器」用：在网页自己的脚本之前去掉 RTCPeerConnection，
// 模拟小米浏览器（MIUI）这种完全没有 WebRTC 的浏览器。窗口要用 contextIsolation:false，这里才作用在网页里。
for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
  try { delete window[name]; } catch {}
}
