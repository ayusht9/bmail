import { invoke as nativeInvoke } from '@tauri-apps/api/core';

export const isTauri = Boolean(typeof window !== 'undefined' && window.__TAURI_INTERNALS__);

async function downloadExport(args = {}) {
  const params = new URLSearchParams();
  if (args.folder) params.set('folder', args.folder);
  if (args.file) params.set('file', args.file);
  const response = await fetch(`/api/export?${params.toString()}`);
  if (!response.ok) {
    let message = 'Could not export the emails.';
    try {
      const payload = await response.json();
      if (payload?.error) message = payload.error;
    } catch { /* Ignore non-JSON error responses. */ }
    throw new Error(message);
  }
  const blob = await response.blob();
  const disposition = response.headers.get('content-disposition') || '';
  const match = /filename="([^"]+)"/.exec(disposition);
  const filename = match?.[1] || (args.folder ? `${args.folder}.zip` : 'email.eml');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'Download saved.';
}

export async function invokeBridge(command, args = {}) {
  if (isTauri) return nativeInvoke(command, args);
  if (command === 'export_mail') return downloadExport(args);
  if (command === 'open_icloud_help') {
    window.open('https://support.apple.com/en-us/102654', '_blank', 'noopener,noreferrer');
    return null;
  }
  if (command === 'open_google_help') {
    window.open('https://support.google.com/accounts/answer/185833', '_blank', 'noopener,noreferrer');
    return null;
  }
  const response = await fetch('/api/invoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command, args }),
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`Server error (${response.status})`);
  }
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error || `Command failed (${response.status})`);
  }
  return payload.result;
}
