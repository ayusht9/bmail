import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauri } from './bridge.js';

export function startupHeader(logoUrl) {
  return `<header class="app-toolbar" data-tauri-drag-region><div class="app-name" data-tauri-drag-region><img class="app-logo" src="${logoUrl}" alt="" width="28" height="28"><strong>Bmail</strong></div><div class="toolbar-spacer" data-tauri-drag-region></div>${windowControls()}</header>`;
}

export function windowControls() {
  if (!isTauri) return '';
  const controls = [
    ['minimize', 'Minimize window', '<path d="M4 10h12"/>'],
    ['maximize', 'Maximize or restore window', '<rect x="4.5" y="4.5" width="11" height="11"/>'],
    ['close', 'Close window', '<path d="m5 5 10 10M15 5 5 15"/>'],
  ];
  return `<div class="window-controls" role="group" aria-label="Window controls">${controls.map(([action, label, icon]) => `<button type="button" class="window-${action}" data-action="window-${action}" aria-label="${label}" title="${label}"><svg viewBox="0 0 20 20" aria-hidden="true">${icon}</svg></button>`).join('')}</div>`;
}

export function controlWindow(action) {
  if (!isTauri) return;
  const win = getCurrentWindow();
  if (action === 'window-minimize') return win.minimize();
  if (action === 'window-maximize') return win.toggleMaximize();
  if (action === 'window-close') return win.close();
}
