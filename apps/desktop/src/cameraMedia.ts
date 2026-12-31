export interface CameraPrefs {
  cameraID: string;
  cameraSize: string;
  cameraFPS: number;
}

export const CAMERA_PREFS_KEY = 'usbmode.camera.settings.v1';
export const CAMERA_PHOTO_DIR_KEY = 'usbmode.camera.photoDir.v1';
export const CAMERA_VIDEO_DIR_KEY = 'usbmode.camera.videoDir.v1';
export const CAMERA_GALLERY_KEY = 'usbmode.camera.gallery.v1';
export const MAX_CAMERA_GALLERY = 30;

export const DEFAULT_CAMERA_PREFS: CameraPrefs = {
  cameraID: '',
  cameraSize: '1280x720',
  cameraFPS: 30,
};

export const RESOLUTION_OPTIONS = [
  { value: '1280x720', label: '720p HD', hint: '1280 × 720 · fastest / lowest bandwidth' },
  { value: '1920x1080', label: '1080p Full HD', hint: '1920 × 1080 · recommended' },
  { value: '3840x2160', label: '4K Ultra HD', hint: '3840 × 2160 · requires capable camera/encoder' },
];

export const FPS_OPTIONS = [
  { value: '30', label: '30 fps' },
  { value: '60', label: '60 fps' },
];

export interface CameraCapture {
  id: string;
  kind: 'photo' | 'video';
  name: string;
  path: string;
  createdAt: number;
  size?: number;
  durationMs?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  /** In-session preview URL (photos only; not persisted). */
  url?: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function captureStamp(date: Date): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}_${pad2(
    date.getHours()
  )}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

export function photoFilename(date: Date = new Date()): string {
  return `IMG_${captureStamp(date)}.jpg`;
}

export function videoFilename(date: Date = new Date()): string {
  return `VID_${captureStamp(date)}.mp4`;
}

export function uniqueFilename(name: string, existingNames: Iterable<string>): string {
  const taken = new Set(existingNames);
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 1000; i++) {
    const candidate = `${stem}_${i}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${stem}_${Date.now()}${ext}`;
}

export function joinLocalPath(dir: string, name: string): string {
  const cleanDir = dir.replace(/[\\/]+$/, '');
  if (!cleanDir) return name;
  const sep = cleanDir.includes('\\') && !cleanDir.includes('/') ? '\\' : '/';
  return `${cleanDir}${sep}${name}`;
}

export function formatMediaDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  return `${minutes}:${pad2(seconds)}`;
}

export function loadCameraPrefs(): CameraPrefs {
  try {
    const raw = localStorage.getItem(CAMERA_PREFS_KEY);
    if (!raw) return DEFAULT_CAMERA_PREFS;
    const p = JSON.parse(raw) as Partial<CameraPrefs>;
    return {
      cameraID: typeof p.cameraID === 'string' ? p.cameraID : '',
      cameraSize:
        typeof p.cameraSize === 'string' && /^\d+x\d+$/.test(p.cameraSize)
          ? p.cameraSize
          : DEFAULT_CAMERA_PREFS.cameraSize,
      cameraFPS: p.cameraFPS === 60 ? 60 : 30,
    };
  } catch {
    return DEFAULT_CAMERA_PREFS;
  }
}

export function saveCameraPrefs(prefs: CameraPrefs) {
  try {
    localStorage.setItem(CAMERA_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export interface CameraCaptureDirs {
  photos: string;
  videos: string;
}

export function loadCameraCaptureDirs(): CameraCaptureDirs {
  try {
    return {
      photos: localStorage.getItem(CAMERA_PHOTO_DIR_KEY) || '',
      videos: localStorage.getItem(CAMERA_VIDEO_DIR_KEY) || '',
    };
  } catch {
    return { photos: '', videos: '' };
  }
}

export function saveCameraCaptureDir(kind: 'photos' | 'videos', dir: string) {
  const key = kind === 'photos' ? CAMERA_PHOTO_DIR_KEY : CAMERA_VIDEO_DIR_KEY;
  try {
    if (dir) localStorage.setItem(key, dir);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota errors
  }
}

export function loadCameraGallery(): CameraCapture[] {
  try {
    const raw = localStorage.getItem(CAMERA_GALLERY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item): CameraCapture => ({
        id: typeof item.id === 'string' ? item.id : `${Date.now()}-${Math.random()}`,
        kind: item.kind === 'video' ? 'video' : 'photo',
        name: typeof item.name === 'string' ? item.name : '',
        path: typeof item.path === 'string' ? item.path : '',
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
        size: typeof item.size === 'number' ? item.size : undefined,
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined,
        width: typeof item.width === 'number' ? item.width : undefined,
        height: typeof item.height === 'number' ? item.height : undefined,
        hasAudio: typeof item.hasAudio === 'boolean' ? item.hasAudio : undefined,
      }))
      .filter((item) => item.name.length > 0)
      .slice(0, MAX_CAMERA_GALLERY);
  } catch {
    return [];
  }
}

export function saveCameraGallery(items: CameraCapture[]) {
  try {
    const persisted = items.slice(0, MAX_CAMERA_GALLERY).map(({ url: _url, ...rest }) => rest);
    localStorage.setItem(CAMERA_GALLERY_KEY, JSON.stringify(persisted));
  } catch {
    // Ignore storage quota errors
  }
}
