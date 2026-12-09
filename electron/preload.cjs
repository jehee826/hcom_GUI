'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hcomGui', {
  getConfig: () => ipcRenderer.invoke('hcomGui:getConfig'),
  pickFolder: () => ipcRenderer.invoke('hcomGui:pickFolder'),
  revealLocalFile: path => ipcRenderer.invoke('hcomGui:revealLocalFile', path),
});
