// Preload script: the only bridge between the pages and the main process.
// Runs sandboxed in an isolated world. The launcher page gets a small,
// fixed API; the dashboard (shared with the browser mode, served over HTTP)
// gets no API at all, only a button back to the launcher. Both get the
// update notice ("Foundry X.Y.Z is ready — Restart to update / Later"), drawn
// here so that web/ stays the same as in the browser mode.

import { contextBridge, ipcRenderer } from 'electron';

interface UpdateNotice { kind: 'ready' | 'available'; version: string; busy: string | null }

/** The notice in the bottom-right corner. Styled through the DOM (both pages' CSPs allow that). */
function setupUpdateNotice(): void {
  let refresher: ReturnType<typeof setInterval> | null = null;
  const button = (id: string, label: string, primary: boolean, channel: string): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = id;
    b.textContent = label;
    Object.assign(b.style, {
      font: 'inherit', fontWeight: '600', padding: '6px 12px', borderRadius: '6px', cursor: 'pointer',
      border: primary ? '1px solid #4f9d69' : '1px solid #5b6660',
      background: primary ? '#3d8a57' : 'transparent', color: '#f3f5f2',
    });
    // Only a real click or key press of the user: the page's own script shares this DOM and
    // could otherwise press "Restart to update" (or "Download") by calling .click().
    b.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      b.disabled = true;
      ipcRenderer.invoke(channel).catch(() => { /* the main process logs it */ }).finally(() => {
        b.disabled = false;
        void render();
      });
    });
    return b;
  };
  const draw = (notice: UpdateNotice | null): void => {
    let box = document.getElementById('foundry-update');
    if (!notice) {
      box?.remove();
      if (refresher) clearInterval(refresher);
      refresher = null;
      return;
    }
    if (!box) {
      box = document.createElement('div');
      box.id = 'foundry-update';
      box.setAttribute('role', 'status');
      Object.assign(box.style, {
        position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483000', maxWidth: '380px',
        padding: '14px 16px', borderRadius: '10px', background: '#1d2621', color: '#f3f5f2',
        border: '1px solid #36433b', boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
        font: '13px/1.45 "Segoe UI", system-ui, sans-serif',
      });
      document.body.appendChild(box);
    }
    box.replaceChildren();
    const title = document.createElement('div');
    title.id = 'foundry-update-title';
    title.style.fontWeight = '600';
    title.style.fontSize = '14px';
    title.textContent = notice.kind === 'ready' ? `Foundry ${notice.version} is ready` : `Foundry ${notice.version} is available`;
    const text = document.createElement('div');
    text.style.margin = '4px 0 10px';
    text.style.opacity = '0.85';
    text.textContent = notice.kind === 'ready'
      ? 'Restart to update now, or it installs the next time you quit Foundry.'
      : 'Download it now? It installs when you restart or quit Foundry.';
    box.append(title, text);
    if (notice.busy) {
      const busy = document.createElement('div');
      busy.id = 'foundry-update-busy';
      busy.style.margin = '-4px 0 10px';
      busy.style.color = '#f0c674';
      busy.textContent = notice.busy;
      box.append(busy);
    }
    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '8px';
    actions.style.justifyContent = 'flex-end';
    actions.append(
      button('foundry-update-later', 'Later', false, 'update:later'),
      notice.kind === 'ready'
        ? button('foundry-update-restart', 'Restart to update', true, 'update:restart')
        : button('foundry-update-download', 'Download', true, 'update:download'),
    );
    box.append(actions);
    // Whether orders are running changes while the notice is up.
    refresher ??= setInterval(() => { void render(); }, 15_000);
  };
  const render = async (): Promise<void> => {
    try {
      draw(await ipcRenderer.invoke('update:state') as UpdateNotice | null);
    } catch {
      draw(null);
    }
  };
  ipcRenderer.on('update:changed', () => { void render(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { void render(); });
  else void render();
}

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

if (location.protocol === 'file:' || (location.protocol === 'http:' && location.hostname === '127.0.0.1')) setupUpdateNotice();
