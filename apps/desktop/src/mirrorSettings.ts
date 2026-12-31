import { MIRROR_DROP_DIR, normalizeMirrorSendDest } from './mirrorUpload';

export const QUALITY_PRESETS = [
  { id: 'text', label: 'Sharp Text (native · 30 fps)', max_size: 0, max_fps: 30, bit_rate: 16_000_000 },
  { id: 'motion', label: 'Smooth Motion (native · 60 fps)', max_size: 0, max_fps: 60, bit_rate: 20_000_000 },
  { id: 'balanced', label: 'Balanced (1600p · 45 fps)', max_size: 1600, max_fps: 45, bit_rate: 10_000_000 },
  { id: 'eco', label: 'Low Bandwidth (1080p · 30 fps)', max_size: 1080, max_fps: 30, bit_rate: 4_000_000 },
] as const;

export const SEND_DESTINATIONS = [
  { path: MIRROR_DROP_DIR, label: 'USBMode folder (Internal storage)' },
  { path: '/storage/emulated/0/DCIM/Camera', label: 'Camera (Gallery / TikTok)' },
  { path: '/storage/emulated/0/Download', label: 'Download' },
  { path: '/storage/emulated/0/Pictures', label: 'Pictures' },
  { path: '/storage/emulated/0/Movies', label: 'Movies' },
] as const;

export const SETTINGS_STORAGE_KEY = 'usbmode.mirror.settings.v1';

export interface MirrorPrefs {
  qualityId: (typeof QUALITY_PRESETS)[number]['id'];
  sharpness: number;
  audioEnabled: boolean;
  clipboardSync: boolean;
  stayAwake: boolean;
  screenOff: boolean;
  showTouches: boolean;
  showSoftwareKeyboard: boolean;
  scrollSensitivity: number;
  invertScroll: boolean;
  sendDest: string;
}

const DEFAULT_PREFS: MirrorPrefs = {
  qualityId: 'text',
  sharpness: 0.35,
  audioEnabled: true,
  clipboardSync: false,
  stayAwake: true,
  screenOff: false,
  showTouches: false,
  showSoftwareKeyboard: true,
  scrollSensitivity: 1.0,
  invertScroll: false,
  sendDest: MIRROR_DROP_DIR,
};

export function loadMirrorPrefs(): MirrorPrefs {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const p = JSON.parse(raw) as Partial<Omit<MirrorPrefs, 'qualityId'>> & { qualityId?: string };
    const migratedQuality =
      p.qualityId === 'native' ? 'text' : p.qualityId;
    return {
      qualityId:
        migratedQuality === 'text' ||
        migratedQuality === 'motion' ||
        migratedQuality === 'balanced' ||
        migratedQuality === 'eco'
          ? migratedQuality
          : DEFAULT_PREFS.qualityId,
      sharpness:
        typeof p.sharpness === 'number' && p.sharpness >= 0 && p.sharpness <= 1
          ? p.sharpness
          : DEFAULT_PREFS.sharpness,
      audioEnabled:
        typeof p.audioEnabled === 'boolean' ? p.audioEnabled : DEFAULT_PREFS.audioEnabled,
      clipboardSync:
        typeof p.clipboardSync === 'boolean' ? p.clipboardSync : DEFAULT_PREFS.clipboardSync,
      stayAwake: typeof p.stayAwake === 'boolean' ? p.stayAwake : DEFAULT_PREFS.stayAwake,
      screenOff: typeof p.screenOff === 'boolean' ? p.screenOff : DEFAULT_PREFS.screenOff,
      showTouches: typeof p.showTouches === 'boolean' ? p.showTouches : DEFAULT_PREFS.showTouches,
      showSoftwareKeyboard:
        typeof p.showSoftwareKeyboard === 'boolean'
          ? p.showSoftwareKeyboard
          : DEFAULT_PREFS.showSoftwareKeyboard,
      scrollSensitivity:
        typeof p.scrollSensitivity === 'number' && p.scrollSensitivity >= 0.5 && p.scrollSensitivity <= 3.0
          ? p.scrollSensitivity
          : DEFAULT_PREFS.scrollSensitivity,
      invertScroll: typeof p.invertScroll === 'boolean' ? p.invertScroll : DEFAULT_PREFS.invertScroll,
      sendDest:
        typeof p.sendDest === 'string' && p.sendDest.startsWith('/storage/emulated/0/')
          ? normalizeMirrorSendDest(p.sendDest)
          : DEFAULT_PREFS.sendDest,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

