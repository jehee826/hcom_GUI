'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hcomGui', {
  getConfig: () => ipcRenderer.invoke('hcomGui:getConfig'),
  setWindowTheme: theme => ipcRenderer.invoke('hcomGui:setWindowTheme', theme),
  pickFolder: () => ipcRenderer.invoke('hcomGui:pickFolder'),
  revealLocalFile: path => ipcRenderer.invoke('hcomGui:revealLocalFile', path),
});
