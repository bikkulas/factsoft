// Preload script: the only bridge between the pages and the main process.
// Runs sandboxed in an isolated world. The launcher page gets a small,
// fixed API; the dashboard (shared with the browser mode, served over HTTP)
// gets no API at all, only a button back to the launcher.

import { contextBridge, ipcRenderer } from 'electron';

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('foundryDesktop', {
    getState: () => ipcRenderer.invoke('launcher:state'),
    startDemo: () => ipcRenderer.invoke('launcher:start-demo'),
    chooseRepo: () => ipcRenderer.invoke('launcher:choose-repo'),
    inspect: (path: unknown) => ipcRenderer.invoke('launcher:inspect', path),
    open: (path: unknown, options: unknown) => ipcRenderer.invoke('launcher:open', path, options),
    removeRecent: (path: unknown) => ipcRenderer.invoke('launcher:remove-recent', path),
    openLink: (name: unknown) => ipcRenderer.invoke('launcher:open-link', name),
    /** The main process has something new for the launcher (a folder chosen from the menu). */
    onRefresh: (callback: () => void) => {
      ipcRenderer.on('launcher:refresh', () => { callback(); });
    },
  });
} else if (location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  const addBackButton = (): void => {
    const actions = document.querySelector('.topbar-actions');
    if (!actions || document.getElementById('desktop-back-btn')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'desktop-back-btn';
    button.className = 'btn';
    button.textContent = 'All factories';
    button.title = 'Close this factory and go back to the start screen';
    button.addEventListener('click', () => {
      button.disabled = true;
      ipcRenderer.invoke('factory:close').finally(() => { button.disabled = false; });
    });
    actions.insertBefore(button, actions.firstChild);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addBackButton);
  else addBackButton();
}
