'use strict';
// Safe bridge between the LinkDesk window (host.html) and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const SEND = ['input', 'paste', 'clip', 'file:start', 'file:chunk', 'file:end', 'session', 'perms:fix', 'relaunch', 'open-controller', 'copy',
  'open-phone', 'phone:forget', 'phone:hide', 'phone:ontop', 'phone:aspect', 'phone:status', 'phone:notify', 'phone:call', 'clip:set', 'lock:now'];
const INVOKE = ['settings:get', 'settings:set', 'screen:size', 'perms', 'pair:get', 'pair:save', 'pair:forget', 'phone:status:get', 'lock:get', 'lock:unlock', 'lock:setup', 'ppin:get', 'ppin:set', 'ppin:has'];
const ON = ['file:done', 'cmd', 'phone-status', 'phone:visible', 'phone:notif-reply', 'phone:notif-open', 'phone:call-action', 'phone:clip', 'phone:cmd', 'lock:state', 'ppin:changed', 'settings:changed'];

contextBridge.exposeInMainWorld('ld', {
  send: (ch, data) => { if (SEND.includes(ch)) ipcRenderer.send(ch, data); },
  invoke: (ch, data) => (INVOKE.includes(ch) ? ipcRenderer.invoke(ch, data) : Promise.reject(new Error('blocked'))),
  on: (ch, cb) => { if (ON.includes(ch)) ipcRenderer.on(ch, (_e, d) => cb(d)); }
});
