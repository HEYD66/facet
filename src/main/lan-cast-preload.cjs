'use strict';
// 画面转发页面和主进程之间只有两件事要说：要转交给手机的信令，以及某一路转发结束了。
const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('facetCast', Object.freeze({
  signal: (id, data) => ipcRenderer.send('lan-cast:signal', String(id), data),
  ended: (id, n) => ipcRenderer.send('lan-cast:ended', String(id), n)
}));
