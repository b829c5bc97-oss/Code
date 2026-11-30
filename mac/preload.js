'use strict';
// Safe bridge between the LinkDesk window (host.html) and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const SEND = ['input', 'paste', 'clip', 'file:start', 'file:chunk', 'file:end', 'session', 'perms:fix', 'relaunch', 'open-controller', 'copy'];
const INVOKE = ['settings:get', 'settings:set', 'screen:size', 'perms'];
const ON = ['file:done', 'cmd'];

contextBridge.exposeInMainWorld('ld', {
  send: (ch, data) => { if (SEND.includes(ch)) ipcRenderer.send(ch, data); },
  invoke: (ch, data) => (INVOKE.includes(ch) ? ipcRenderer.invoke(ch, data) : Promise.reject(new Error('blocked'))),
  on: (ch, cb) => { if (ON.includes(ch)) ipcRenderer.on(ch, (_e, d) => cb(d)); }
});
