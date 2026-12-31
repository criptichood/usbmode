import { daemonHeaders, ensureMirrorHelperRunning } from './api';
export {
  extractH264CodecString,
  mapCanvasPointerToDevice,
  parseMirrorWSFrame,
  type MirrorWSFrameKind,
  type ParsedMirrorWSFrame,
} from './mirrorCodec';

export const MIRROR_URL = 'http://127.0.0.1:47193';
export const MIRROR_WS_URL = 'ws://127.0.0.1:47193/ws/mirror';

export interface MirrorStatus {
  running: boolean;
  serial?: string;
  device_name?: string;
  width?: number;
  height?: number;
  max_size?: number;
  max_fps?: number;
  bit_rate?: number;
  stay_awake?: boolean;
  show_touches?: boolean;
  audio?: boolean;
  clipboard_sync?: boolean;
  video_source?: string;
  camera_id?: string;
  camera_facing?: string;
  camera_size?: string;
  camera_fps?: number;
  recording?: boolean;
  recording_path?: string;
  recording_started_at?: number;
  last_recording?: MirrorRecordingResult;
  error?: string;
  warning?: string;
}

export interface MirrorRecordingResult {
  path: string;
  bytes: number;
  duration_ms: number;
  width?: number;
  height?: number;
  format: string;
  has_audio?: boolean;
  error?: string;
}

export interface MirrorStartOptions {
  serial?: string;
  max_size?: number;
  max_fps?: number;
  bit_rate?: number;
  stay_awake?: boolean;
  show_touches?: boolean;
  audio?: boolean;
  clipboard_sync?: boolean;
  video_source?: 'display' | 'camera';
  camera_id?: string;
  camera_facing?: string;
  camera_size?: string;
  camera_fps?: number;
  camera_ar?: string;
  camera_high_speed?: boolean;
  camera_torch?: boolean;
}

export interface MirrorAppInfo {
  package: string;
  name: string;
  system?: boolean;
}

export interface MirrorCameraInfo {
  id: string;
  facing: string;
  active?: string;
  fps?: string;
  zoom_min?: number;
  zoom_max?: number;
  sizes?: string[];
}

export interface ReversePortMapping {
  serial: string;
  port: number;
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

async function parseMirrorJson(res: Response, fallback: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    const parsed = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    if (!res.ok) throw new Error(text || `${fallback} (HTTP ${res.status})`);
  }
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `${fallback} (HTTP ${res.status})`);
  }
  return data;
}

async function mirrorFetch(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(`${MIRROR_URL}${path}`, init);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const method = (init.method || 'GET').toUpperCase();
    throw new Error(`Mirror service unreachable (${method} ${MIRROR_URL}${path}): ${raw}`);
  }
}

export async function ensureMirrorReady(): Promise<void> {
  await ensureMirrorHelperRunning();
}

export async function fetchMirrorStatus(): Promise<MirrorStatus> {
  const res = await mirrorFetch('/api/mirror/status', {
    headers: await daemonHeaders(),
    signal: timeoutSignal(6_000),
  });
  return (await parseMirrorJson(res, 'Mirror status error')) as unknown as MirrorStatus;
}

export async function startMirrorSession(opts: MirrorStartOptions): Promise<MirrorStatus> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/start', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(30_000),
    body: JSON.stringify(opts),
  });
  return (await parseMirrorJson(res, 'Failed to start screen mirror')) as unknown as MirrorStatus;
}

export async function stopMirrorSession(): Promise<MirrorStatus> {
  const res = await mirrorFetch('/api/mirror/stop', {
    method: 'POST',
    headers: await daemonHeaders(),
    signal: timeoutSignal(10_000),
  });
  return (await parseMirrorJson(res, 'Failed to stop screen mirror')) as unknown as MirrorStatus;
}

export async function mintMirrorWSTicket(): Promise<string> {
  const res = await mirrorFetch('/api/mirror/ticket', {
    method: 'POST',
    headers: await daemonHeaders(),
    signal: timeoutSignal(8_000),
  });
  const data = await parseMirrorJson(res, 'Failed to authorize mirror stream');
  if (typeof data.ticket !== 'string' || !data.ticket) {
    throw new Error('Mirror helper did not return a WebSocket ticket');
  }
  return data.ticket;
}

export async function captureMirrorScreenshot(serial?: string): Promise<Blob> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/screenshot', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(25_000),
    body: JSON.stringify({ serial: serial || '' }),
  });
  if (!res.ok) {
    const data = await parseMirrorJson(res, 'Screenshot failed');
    throw new Error(typeof data.error === 'string' ? data.error : 'Screenshot failed');
  }
  return res.blob();
}

export async function scanDeviceMediaFile(remotePath: string, serial?: string): Promise<void> {
  try {
    await ensureMirrorReady();
    await mirrorFetch('/api/mirror/scan', {
      method: 'POST',
      headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
      signal: timeoutSignal(10_000),
      body: JSON.stringify({ serial: serial || '', path: remotePath }),
    });
  } catch {
    // Best-effort MediaStore indexing
  }
}

export async function setMirrorDisplayPower(on: boolean): Promise<void> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/display-power', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(8_000),
    body: JSON.stringify({ on }),
  });
  await parseMirrorJson(res, 'Failed to toggle phone screen power');
}

export async function openUrlOnPhone(url: string, serial?: string): Promise<void> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/open-url', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(12_000),
    body: JSON.stringify({ serial: serial || '', url }),
  });
  await parseMirrorJson(res, 'Failed to open URL on phone');
}

export async function setPhoneKeyboardMode(showIme: boolean, serial?: string): Promise<void> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/keyboard-mode', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(10_000),
    body: JSON.stringify({ serial: serial || '', show_ime: showIme }),
  });
  await parseMirrorJson(res, 'Failed to update phone keyboard mode');
}

export async function listReversePorts(): Promise<ReversePortMapping[]> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/reverse', {
    headers: await daemonHeaders(),
    signal: timeoutSignal(8_000),
  });
  const data = await parseMirrorJson(res, 'Failed to list forwarded ports');
  return Array.isArray(data.ports) ? (data.ports as ReversePortMapping[]) : [];
}

export async function addReversePort(port: number, serial?: string): Promise<ReversePortMapping[]> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/reverse', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(10_000),
    body: JSON.stringify({ serial: serial || '', port }),
  });
  const data = await parseMirrorJson(res, 'Failed to forward localhost port');
  return Array.isArray(data.ports) ? (data.ports as ReversePortMapping[]) : [];
}

export async function removeReversePort(port: number, serial?: string): Promise<ReversePortMapping[]> {
  await ensureMirrorReady();
  const params = new URLSearchParams({ port: String(port) });
  if (serial) params.set('serial', serial);
  const res = await mirrorFetch(`/api/mirror/reverse?${params.toString()}`, {
    method: 'DELETE',
    headers: await daemonHeaders(),
    signal: timeoutSignal(10_000),
  });
  const data = await parseMirrorJson(res, 'Failed to remove forwarded port');
  return Array.isArray(data.ports) ? (data.ports as ReversePortMapping[]) : [];
}


export async function listMirrorApps(serial?: string): Promise<MirrorAppInfo[]> {
  await ensureMirrorReady();
  const params = new URLSearchParams();
  if (serial) params.set('serial', serial);
  const q = params.toString();
  const res = await mirrorFetch(`/api/mirror/apps${q ? `?${q}` : ''}`, {
    headers: await daemonHeaders(),
    signal: timeoutSignal(30_000),
  });
  const data = await parseMirrorJson(res, 'Failed to list phone apps');
  const raw = Array.isArray(data.apps) ? data.apps : [];
  return raw
    .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
    .map((a) => ({
      package: typeof a.package === 'string' ? a.package : '',
      name: typeof a.name === 'string' ? a.name : '',
      system: a.system === true,
    }))
    .filter((a) => a.package.length > 0);
}

export async function launchMirrorApp(pkg: string, serial?: string): Promise<void> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/apps/launch', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(10_000),
    body: JSON.stringify({ serial: serial || '', package: pkg }),
  });
  await parseMirrorJson(res, 'Failed to open app on phone');
}

export async function startMirrorRecording(path: string): Promise<MirrorStatus> {
  await ensureMirrorReady();
  const res = await mirrorFetch('/api/mirror/recording/start', {
    method: 'POST',
    headers: await daemonHeaders({ 'Content-Type': 'application/json' }),
    signal: timeoutSignal(10_000),
    body: JSON.stringify({ path }),
  });
  const data = await parseMirrorJson(res, 'Failed to start video recording');
  return (data.status ?? {}) as MirrorStatus;
}

export async function stopMirrorRecording(): Promise<MirrorRecordingResult> {
  const res = await mirrorFetch('/api/mirror/recording/stop', {
    method: 'POST',
    headers: await daemonHeaders(),
    signal: timeoutSignal(20_000),
  });
  const data = await parseMirrorJson(res, 'Failed to stop video recording');
  const raw = (data.result ?? {}) as Record<string, unknown>;
  return {
    path: typeof raw.path === 'string' ? raw.path : '',
    bytes: typeof raw.bytes === 'number' ? raw.bytes : 0,
    duration_ms: typeof raw.duration_ms === 'number' ? raw.duration_ms : 0,
    width: typeof raw.width === 'number' ? raw.width : undefined,
    height: typeof raw.height === 'number' ? raw.height : undefined,
    format: typeof raw.format === 'string' ? raw.format : 'mp4',
    has_audio: typeof raw.has_audio === 'boolean' ? raw.has_audio : undefined,
    error: typeof raw.error === 'string' ? raw.error : undefined,
  };
}

export async function listMirrorCameras(serial?: string): Promise<MirrorCameraInfo[]> {
  await ensureMirrorReady();
  const params = new URLSearchParams();
  if (serial) params.set('serial', serial);
  const q = params.toString();
  const res = await mirrorFetch(`/api/mirror/cameras${q ? `?${q}` : ''}`, {
    headers: await daemonHeaders(),
    signal: timeoutSignal(25_000),
  });
  const data = await parseMirrorJson(res, 'Failed to list phone cameras');
  const raw = Array.isArray(data.cameras) ? data.cameras : [];
  return raw
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object')
    .map((c) => ({
      id: typeof c.id === 'string' ? c.id : '',
      facing: typeof c.facing === 'string' ? c.facing : '',
      active: typeof c.active === 'string' ? c.active : undefined,
      fps: typeof c.fps === 'string' ? c.fps : undefined,
      zoom_min: typeof c.zoom_min === 'number' ? c.zoom_min : undefined,
      zoom_max: typeof c.zoom_max === 'number' ? c.zoom_max : undefined,
      sizes: Array.isArray(c.sizes) ? c.sizes.filter((s): s is string => typeof s === 'string') : [],
    }))
    .filter((c) => c.id.length > 0);
}
