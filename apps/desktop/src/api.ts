import type {
  BatchFailure,
  BulkDeleteResponse,
  BulkDownloadItem,
  BulkDownloadResponse,
  FileListResponse,
  LogEntry,
  StatusSnapshot,
  TransferResult,
  TunnelMode,
  UsageData,
  UsageSession,
} from './types';

const viteEnvUrl = (
  import.meta as unknown as { env?: Record<string, string | undefined> }
).env?.VITE_DAEMON_URL;
export const DAEMON_URL = viteEnvUrl?.replace(/\/$/, '') || 'http://127.0.0.1:47192';

export class ApiError extends Error {
  code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

export function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  return undefined;
}

function parseBatchFailures(raw: unknown): BatchFailure[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      path: typeof item.path === 'string' ? item.path : '',
      error: typeof item.error === 'string' ? item.error : 'Unknown error',
      code: typeof item.code === 'string' ? item.code : undefined,
    }));
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

let cachedDaemonToken: string | null = null;
let tokenPromise: Promise<string> | null = null;

async function getDaemonToken(): Promise<string> {
  if (cachedDaemonToken !== null) return cachedDaemonToken;
  if (!isTauriRuntime()) return '';
  if (!tokenPromise) {
    tokenPromise = tauriInvoke<string>('get_daemon_token')
      .then((tok) => {
        cachedDaemonToken = tok.trim();
        return cachedDaemonToken;
      })
      .catch(() => {
        tokenPromise = null;
        return '';
      });
  }
  return tokenPromise;
}

export async function daemonHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'X-USBMode-Client': 'desktop',
    ...extra,
  };
  const token = await getDaemonToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function parseJsonOrError(res: Response, fallbackMsg: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      const val = JSON.parse(text);
      if (val && typeof val === 'object') {
        parsed = val as Record<string, unknown>;
      }
    } catch {
      if (!res.ok) {
        throw new Error(text.trim() || `${fallbackMsg} (${res.status})`);
      }
      throw new Error(`Invalid JSON response from daemon (${res.status})`);
    }
  }
  if (!res.ok) {
    const errMsg =
      (typeof parsed.error === 'string' && parsed.error) ||
      (parsed.error && typeof parsed.error === 'object' && typeof (parsed.error as { message?: unknown }).message === 'string'
        ? (parsed.error as { message: string }).message
        : '') ||
      text.trim();
    const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : undefined;
    throw new ApiError(errMsg || `${fallbackMsg} (${res.status})`, code);
  }
  return parsed;
}

export async function ensureDaemonRunning(): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<string>('ensure_daemon');
}

export async function ensureMirrorHelperRunning(): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<string>('ensure_mirror_helper');
}

export async function openMirrorWindow(title?: string, serial?: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('open_mirror_window', { title: title || null, serial: serial || null });
}

export async function resizeMirrorWindow(width: number, height: number): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('resize_mirror_window', { width, height });
}

export async function setMirrorWindowAlwaysOnTop(onTop: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('set_mirror_window_always_on_top', { onTop });
}

export async function closeMirrorWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('close_mirror_window');
}

export async function copyPngToNativeClipboard(pngBase64: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('copy_png_to_clipboard', { pngBase64 });
}

export async function writeDesktopClipboardText(text: string): Promise<void> {
  if (isTauriRuntime()) {
    await tauriInvoke<void>('write_clipboard_text', { text });
    return;
  }
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error('Desktop clipboard is unavailable in this environment.');
}

export async function readDesktopClipboardText(): Promise<string> {
  if (isTauriRuntime()) {
    return tauriInvoke<string>('read_clipboard_text');
  }
  if (navigator.clipboard?.readText) {
    return navigator.clipboard.readText();
  }
  return '';
}

export async function savePngToNativePath(path: string, pngBase64: string): Promise<string> {
  if (!isTauriRuntime()) return path;
  return tauriInvoke<string>('save_png_bytes', { path, pngBase64 });
}

export interface CameraCaptureDirs {
  photos: string;
  videos: string;
}

export async function defaultCameraCaptureDirs(): Promise<CameraCaptureDirs> {
  if (!isTauriRuntime()) return { photos: '', videos: '' };
  try {
    return await tauriInvoke<CameraCaptureDirs>('default_camera_capture_dirs');
  } catch {
    return { photos: '', videos: '' };
  }
}

export async function saveCaptureFile(path: string, base64Data: string): Promise<string> {
  if (!isTauriRuntime()) return path;
  return tauriInvoke<string>('save_capture_file', { path, base64Data });
}

export async function resetDaemon(): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<string>('reset_daemon');
}

export async function elevateDaemon(): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error(
      'Run `sudo ./bin/usbmode-daemon --allow-unauthenticated` in terminal to enable Virtual NIC (TUN) mode in browser preview.'
    );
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

export async function openLocalFolder(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('open_local_folder', { path });
}

/**
 * Authenticated Server-Sent Events stream using fetch() + ReadableStream so the
 * per-session Bearer token stays in the Authorization header (never in URLs).
 */
export function subscribeDaemonEvents(
  onStatus: (snap: StatusSnapshot) => void,
  onOffline: () => void
): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 1000;
  const WATCHDOG_MS = 35_000; // Server sends : ping every 15s

  const clearWatchdog = () => {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const resetWatchdog = (ctrl: AbortController) => {
    clearWatchdog();
    watchdogTimer = setTimeout(() => {
      ctrl.abort();
    }, WATCHDOG_MS);
  };

  const scheduleReconnect = () => {
    clearWatchdog();
    if (stopped) return;
    onOffline();
    if (retryTimer) clearTimeout(retryTimer);
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 5000);
    retryTimer = setTimeout(() => {
      void connect();
    }, delay);
  };

  const connect = async () => {
    if (stopped) return;
    const ctrl = new AbortController();
    controller = ctrl;
    resetWatchdog(ctrl);
    try {
      const headers = await daemonHeaders({ Accept: 'text/event-stream' });
      const res = await fetch(`${DAEMON_URL}/api/events`, {
        headers,
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        scheduleReconnect();
        return;
      }
      backoffMs = 1000;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!stopped) {
        resetWatchdog(ctrl);
        const { done, value } = await reader.read();
        if (done) break;
        resetWatchdog(ctrl);
        buffer += decoder.decode(value, { stream: true });

        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of rawEvent.split('\n')) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (eventName === 'status' && dataLines.length > 0) {
            try {
              const snap = JSON.parse(dataLines.join('\n')) as StatusSnapshot;
              if (snap && typeof snap === 'object' && typeof snap.state === 'string') {
                onStatus(snap);
              }
            } catch {
              // Ignore malformed SSE frame
            }
          }
        }
      }
      if (!stopped) scheduleReconnect();
    } catch {
      if (!stopped) scheduleReconnect();
    }
  };

  void connect();

  return () => {
    stopped = true;
    clearWatchdog();
    if (retryTimer) clearTimeout(retryTimer);
    controller?.abort();
  };
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

export async function fetchStatus(): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/status`, {
    headers: await daemonHeaders(),
    signal: timeoutSignal(10_000),
  });
  return (await parseJsonOrError(res, 'Daemon status error')) as unknown as StatusSnapshot;
}

export async function fetchLogs(): Promise<LogEntry[]> {
  const res = await fetch(`${DAEMON_URL}/api/logs`, {
    headers: await daemonHeaders(),
    signal: timeoutSignal(10_000),
  });
  const data = await parseJsonOrError(res, 'Failed to fetch logs');
  return Array.isArray(data.logs) ? (data.logs as LogEntry[]) : [];
}

function normalizeUsageSession(raw: unknown): UsageSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== 'string') return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    id: s.id,
    device_serial: typeof s.device_serial === 'string' ? s.device_serial : undefined,
    device_model: typeof s.device_model === 'string' ? s.device_model : undefined,
    mode: typeof s.mode === 'string' ? s.mode : 'tun',
    started_at: num(s.started_at),
    ended_at: num(s.ended_at),
    duration_sec: num(s.duration_sec),
    rx_bytes: num(s.rx_bytes),
    tx_bytes: num(s.tx_bytes),
    active: s.active === true ? true : undefined,
  };
}

export async function fetchUsage(): Promise<UsageData> {
  const res = await fetch(`${DAEMON_URL}/api/usage`, {
    headers: await daemonHeaders(),
    signal: timeoutSignal(10_000),
  });
  const data = await parseJsonOrError(res, 'Failed to fetch data usage');
  const sessions = Array.isArray(data.sessions)
    ? data.sessions.map(normalizeUsageSession).filter((s): s is UsageSession => s !== null)
    : [];
  return {
    sessions,
    active: normalizeUsageSession(data.active) ?? undefined,
    total_rx_bytes: typeof data.total_rx_bytes === 'number' ? data.total_rx_bytes : undefined,
    total_tx_bytes: typeof data.total_tx_bytes === 'number' ? data.total_tx_bytes : undefined,
  };
}

export async function refreshDevices(): Promise<void> {
  const res = await fetch(`${DAEMON_URL}/api/devices?refresh=1`, {
    headers: await daemonHeaders(),
    signal: timeoutSignal(10_000),
  });
  await parseJsonOrError(res, 'Failed to refresh devices');
}

export async function connectTunnel(mode: TunnelMode, serial?: string): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/connect`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(30_000),
    body: JSON.stringify({
      mode,
      serial: serial || '',
    }),
  });
  return (await parseJsonOrError(res, 'Connect failed')) as unknown as StatusSnapshot;
}

export async function disconnectTunnel(): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/disconnect`, {
    method: 'POST',
    headers: await daemonHeaders(),
    signal: timeoutSignal(15_000),
  });
  return (await parseJsonOrError(res, 'Disconnect failed')) as unknown as StatusSnapshot;
}

export async function setAutoReconnect(enabled: boolean): Promise<StatusSnapshot> {
  const res = await fetch(`${DAEMON_URL}/api/settings`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(10_000),
    body: JSON.stringify({ auto_reconnect: enabled }),
  });
  return (await parseJsonOrError(res, 'Update settings failed')) as unknown as StatusSnapshot;
}

export async function listDeviceFiles(
  path: string,
  serial?: string,
  signal?: AbortSignal
): Promise<FileListResponse> {
  const params = new URLSearchParams({ path });
  if (serial) params.set('serial', serial);
  const res = await fetch(`${DAEMON_URL}/api/files?${params.toString()}`, {
    headers: await daemonHeaders(),
    signal: signal ?? timeoutSignal(25_000),
  });
  const data = await parseJsonOrError(res, 'Failed to list files');
  return {
    serial: typeof data.serial === 'string' ? data.serial : '',
    path: typeof data.path === 'string' ? data.path : '/storage/emulated/0',
    downloads_dir: typeof data.downloads_dir === 'string' ? data.downloads_dir : '',
    volumes: Array.isArray(data.volumes) ? data.volumes : [],
    entries: Array.isArray(data.entries) ? data.entries : [],
  };
}

export interface BatchUploadResult {
  uploaded: TransferResult[];
  failed: BatchFailure[];
}

export async function uploadDeviceFiles(
  files: File[],
  remoteDir: string,
  serial?: string
): Promise<BatchUploadResult> {
  const form = new FormData();
  if (serial) form.append('serial', serial);
  form.append('path', remoteDir);
  for (const file of files) {
    form.append('files', file, file.name);
  }
  const params = new URLSearchParams({ path: remoteDir });
  if (serial) params.set('serial', serial);
  const res = await fetch(`${DAEMON_URL}/api/files/upload?${params.toString()}`, {
    method: 'POST',
    headers: await daemonHeaders(),
    body: form,
  });
  const data = await parseJsonOrError(res, 'Upload failed');
  return {
    uploaded: Array.isArray(data.uploaded) ? (data.uploaded as TransferResult[]) : [],
    failed: Array.isArray(data.failed) ? (data.failed as BatchFailure[]) : [],
  };
}

export async function pushLocalPaths(
  localPaths: string[],
  remoteDir: string,
  serial?: string
): Promise<BatchUploadResult> {
  const res = await fetch(`${DAEMON_URL}/api/files/push-paths`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      serial: serial || '',
      remote_dir: remoteDir,
      local_paths: localPaths,
    }),
  });
  const data = await parseJsonOrError(res, 'USB push failed');
  return {
    uploaded: Array.isArray(data.uploaded) ? (data.uploaded as TransferResult[]) : [],
    failed: Array.isArray(data.failed) ? (data.failed as BatchFailure[]) : [],
  };
}

export async function downloadDeviceFile(
  remotePath: string,
  serial?: string,
  opts?: { localDir?: string; localPath?: string }
): Promise<TransferResult> {
  const res = await fetch(`${DAEMON_URL}/api/files/download`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      serial: serial || '',
      remote_path: remotePath,
      local_dir: opts?.localDir || '',
      local_path: opts?.localPath || '',
    }),
  });
  return (await parseJsonOrError(res, 'Download failed')) as unknown as TransferResult;
}

export async function downloadDeviceFilesBulk(
  items: BulkDownloadItem[],
  serial?: string
): Promise<BulkDownloadResponse> {
  const res = await fetch(`${DAEMON_URL}/api/files/download-bulk`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      serial: serial || '',
      items,
    }),
  });
  const data = await parseJsonOrError(res, 'Bulk download failed');
  return {
    downloaded: Array.isArray(data.downloaded) ? (data.downloaded as TransferResult[]) : [],
    failed: parseBatchFailures(data.failed),
  };
}

export async function createDeviceFolder(remotePath: string, serial?: string): Promise<void> {
  const res = await fetch(`${DAEMON_URL}/api/files/mkdir`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(30_000),
    body: JSON.stringify({ serial: serial || '', path: remotePath }),
  });
  await parseJsonOrError(res, 'Create folder failed');
}

export async function deleteDevicePath(remotePath: string, serial?: string): Promise<void> {
  const res = await fetch(`${DAEMON_URL}/api/files/delete`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(30_000),
    body: JSON.stringify({ serial: serial || '', path: remotePath }),
  });
  await parseJsonOrError(res, 'Delete failed');
}

export async function deleteDevicePaths(
  paths: string[],
  serial?: string
): Promise<BulkDeleteResponse> {
  const res = await fetch(`${DAEMON_URL}/api/files/delete-bulk`, {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(60_000),
    body: JSON.stringify({ serial: serial || '', paths }),
  });
  const data = await parseJsonOrError(res, 'Delete failed');
  return {
    deleted: Array.isArray(data.deleted)
      ? data.deleted.filter((p): p is string => typeof p === 'string')
      : [],
    failed: parseBatchFailures(data.failed),
  };
}
