'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fsApi', {
  info: () => ipcRenderer.invoke('app:info'),
  listSources: () => ipcRenderer.invoke('sources:list'),
  selectSource: (id) => ipcRenderer.invoke('capture:select', id),

  startCursor: () => ipcRenderer.invoke('cursor:start'),
  stopCursor: () => ipcRenderer.invoke('cursor:stop'),
  onCursorSamples: (cb) => {
    const handler = (_e, batch) => cb(batch);
    ipcRenderer.on('cursor:samples', handler);
    return () => ipcRenderer.removeListener('cursor:samples', handler);
  },

  writeFile: (payload) => ipcRenderer.invoke('file:write', payload),
  writeLog: (line) => ipcRenderer.invoke('app:writeLog', line),
  readFile: (p) => ipcRenderer.invoke('file:read', p),
  deleteFile: (p) => ipcRenderer.invoke('file:delete', p),
  listProjects: () => ipcRenderer.invoke('project:list'),
  readProject: (p) => ipcRenderer.invoke('project:read', p),
  saveExport: (payload) => ipcRenderer.invoke('dialog:saveExport', payload),
  chooseFolder: () => ipcRenderer.invoke('dialog:chooseFolder'),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),

  win: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    hide: () => ipcRenderer.invoke('win:hide'),
    show: () => ipcRenderer.invoke('win:show')
  },

  // 录制框选浮层
  sourceSnapshot: (payload) => ipcRenderer.invoke('source:snapshot', payload),
  openOverlay: (payload) => ipcRenderer.invoke('overlay:open', payload),
  onOverlayInit: (cb) => ipcRenderer.on('overlay:init', (_e, data) => cb(data)),
  overlayDone: (result) => ipcRenderer.send('overlay:done', result),

  // 悬浮控制条
  showHud: (payload) => ipcRenderer.invoke('hud:show', payload),
  hideHud: () => ipcRenderer.invoke('hud:hide'),
  onHudStart: (cb) => ipcRenderer.on('hud:start', (_e, data) => cb(data)),
  hudAction: (action) => ipcRenderer.send('hud:action', action),
  onRecAction: (cb) => ipcRenderer.on('rec:action', (_e, action) => cb(action)),

  // 全局快捷键
  onHotkey: (cb) => ipcRenderer.on('hotkey', (_e, type) => cb(type)),

  // 安卓手机投屏录屏
  phone: {
    info: () => ipcRenderer.invoke('phone:info'),
    list: () => ipcRenderer.invoke('phone:list'),
    mirror: (payload) => ipcRenderer.invoke('phone:mirror', payload),
    stop: () => ipcRenderer.invoke('phone:stop'),
    onMirrorEnded: (cb) => {
      const handler = (_e, data) => cb(data);
      ipcRenderer.on('phone:mirror-ended', handler);
      return () => ipcRenderer.removeListener('phone:mirror-ended', handler);
    }
  }
});
