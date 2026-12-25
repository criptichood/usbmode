import type {
  BulkDownloadItem,
  FileListResponse,
  LogEntry,
  StatusSnapshot,
  TransferResult,
  TunnelMode,
} from './types';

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

export async function pickLocalFolder(
  prompt?: string,
  defaultDir?: string
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return tauriInvoke<string | null>('pick_folder', {
    prompt: prompt ?? null,
    defaultDir: defaultDir || null,
  });
}

export async function pickLocalSaveFile(
  defaultName: string,
  defaultDir?: string
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return tauriInvoke<string | null>('pick_save_file', {
    defaultName,
    defaultDir: defaultDir || null,
  });
}

export async function revealInFinder(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('reveal_in_finder', { path });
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

export async function listDeviceFiles(path: string, serial?: string): Promise<FileListResponse> {
  const params = new URLSearchParams({ path });
  if (serial) params.set('serial', serial);
  const res = await fetch(`${DAEMON_URL}/api/files?${params.toString()}`, {
    headers: { 'X-USBMode-Client': 'desktop' },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Failed to list files (${res.status})`);
  return {
    serial: data.serial || '',
    path: data.path || '/storage/emulated/0',
    downloads_dir: data.downloads_dir || '',
    volumes: Array.isArray(data.volumes) ? data.volumes : [],
    entries: Array.isArray(data.entries) ? data.entries : [],
  };
}

export async function uploadDeviceFiles(
  files: File[],
  remoteDir: string,
  serial?: string
): Promise<TransferResult[]> {
  const form = new FormData();
  if (serial) form.append('serial', serial);
  form.append('path', remoteDir);
  for (const file of files) {
    form.append('files', file, file.name);
  }
  const res = await fetch(`${DAEMON_URL}/api/files/upload`, {
    method: 'POST',
    headers: { 'X-USBMode-Client': 'desktop' },
    body: form,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
  return Array.isArray(data.uploaded) ? data.uploaded : [];
}

export async function pushLocalPaths(
  localPaths: string[],
  remoteDir: string,
  serial?: string
): Promise<TransferResult[]> {
  const res = await fetch(`${DAEMON_URL}/api/files/push-paths`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-USBMode-Client': 'desktop',
    },
    body: JSON.stringify({
      serial: serial || '',
      remote_dir: remoteDir,
      local_paths: localPaths,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `USB push failed (${res.status})`);
  return Array.isArray(data.uploaded) ? data.uploaded : [];
}

export async function downloadDeviceFile(
  remotePath: string,
  serial?: string,
  opts?: { localDir?: string; localPath?: string }
): Promise<TransferResult> {
  const res = await fetch(`${DAEMON_URL}/api/files/download`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-USBMode-Client': 'desktop',
    },
    body: JSON.stringify({
      serial: serial || '',
      remote_path: remotePath,
      local_dir: opts?.localDir || '',
      local_path: opts?.localPath || '',
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Download failed (${res.status})`);
  return data;
}

export async function downloadDeviceFilesBulk(
  items: BulkDownloadItem[],
  serial?: string
): Promise<TransferResult[]> {
  const res = await fetch(`${DAEMON_URL}/api/files/download-bulk`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-USBMode-Client': 'desktop',
    },
    body: JSON.stringify({
      serial: serial || '',
      items,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Bulk download failed (${res.status})`);
  return Array.isArray(data.downloaded) ? data.downloaded : [];
}

export async function createDeviceFolder(remotePath: string, serial?: string): Promise<void> {
  const res = await fetch(`${DAEMON_URL}/api/files/mkdir`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-USBMode-Client': 'desktop',
    },
    body: JSON.stringify({ serial: serial || '', path: remotePath }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Create folder failed (${res.status})`);
}

export async function deleteDevicePath(remotePath: string, serial?: string): Promise<void> {
  const res = await fetch(`${DAEMON_URL}/api/files/delete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-USBMode-Client': 'desktop',
    },
    body: JSON.stringify({ serial: serial || '', path: remotePath }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Delete failed (${res.status})`);
}
