import type { LogEntry, StatusSnapshot, TunnelMode } from './types';

export const DAEMON_URL = 'http://127.0.0.1:47192';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

export async function ensureDaemonRunning(): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<string>('ensure_daemon');
}

export async function elevateDaemon(): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error('Run `sudo ./bin/usbmode-daemon` in terminal to enable Virtual NIC (TUN) mode in browser preview.');
  }
  await tauriInvoke<string>('elevate_daemon');
}

export async function setTrayStatus(title: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await tauriInvoke<void>('set_tray_title', { title });
  } catch {
    // Non-critical if tray unsupported on a given Linux DE
  }
}

export async function fetchStatus(): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/status`, {
    headers: { 'X-USBMode-Client': 'desktop' },
  });
  if (!res.ok) throw new Error(`Daemon status error (${res.status})`);
  return res.json();
}

export async function fetchLogs(): Promise<LogEntry[]> {
  const res = await fetch(`${DAEMON_URL}/api/logs`, {
    headers: { 'X-USBMode-Client': 'desktop' },
  });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data.logs) ? data.logs : [];
}

export async function refreshDevices(): Promise<void> {
  await fetch(`${DAEMON_URL}/api/devices?refresh=1`, {
    headers: { 'X-USBMode-Client': 'desktop' },
  });
}

export async function connectTunnel(mode: TunnelMode, serial?: string): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/connect`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-USBMode-Client': 'desktop',
    },
    body: JSON.stringify({
      mode,
      serial: serial || '',
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Connect failed (${res.status})`);
  }
  return data;
}

export async function disconnectTunnel(): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/disconnect`, {
    method: 'POST',
    headers: { 'X-USBMode-Client': 'desktop' },
  });
  if (!res.ok) throw new Error(`Disconnect failed (${res.status})`);
  return res.json();
}

export async function setAutoReconnect(enabled: boolean): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/settings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-USBMode-Client': 'desktop',
    },
    body: JSON.stringify({ auto_reconnect: enabled }),
  });
  if (!res.ok) throw new Error(`Update settings failed (${res.status})`);
  return res.json();
}
