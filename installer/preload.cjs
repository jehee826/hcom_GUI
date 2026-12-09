const { contextBridge, ipcRenderer } = require('electron');
const invoke = async (channel, value) => {
  const result = await ipcRenderer.invoke(channel, value);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
contextBridge.exposeInMainWorld('installerBridge', {
  info: () => invoke('setup:info'),
  chooseFolder: () => invoke('setup:folder'),
  install: options => invoke('setup:install', options),
  finish: launch => invoke('setup:finish', launch),
  onProgress: listener => ipcRenderer.on('setup:progress', (_event, value) => listener(value)),
  onClose: listener => ipcRenderer.on('setup:close', () => listener()),
});
