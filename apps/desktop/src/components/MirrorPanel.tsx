import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronLeft,
  Circle,
  Download,
  ExternalLink,
  Globe,
  Keyboard,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  Power,
  RotateCw,
  Settings,
  Smartphone,
  Square,
  Trash2,
  Upload,
  Volume1,
  Volume2,
} from 'lucide-react';
import {
  closeMirrorWindow,
  copyPngToNativeClipboard,
  getErrorCode,
  isTauriRuntime,
  openMirrorWindow,
  pickLocalSaveFile,
  pushLocalPaths,
  savePngToNativePath,
  uploadDeviceFiles,
} from '../api';
import {
  MIRROR_WS_URL,
  addReversePort,
  captureMirrorScreenshot,
  extractH264CodecString,
  fetchMirrorStatus,
  listReversePorts,
  mapCanvasPointerToDevice,
  mintMirrorWSTicket,
  openUrlOnPhone,
  parseMirrorWSFrame,
  removeReversePort,
  scanDeviceMediaFile,
  setMirrorDisplayPower,
  setPhoneKeyboardMode,
  startMirrorSession,
  stopMirrorSession,
  type MirrorStatus,
  type ReversePortMapping,
} from '../mirrorApi';
import type { AndroidDevice } from '../types';

interface MirrorPanelProps {
  device: AndroidDevice | null | undefined;
  onError: (message: string, code?: string) => void;
}

const QUALITY_PRESETS = [
  { id: '480p', label: '480p', max_size: 640, max_fps: 30, bit_rate: 2_000_000 },
  { id: '720p', label: '720p', max_size: 720, max_fps: 30, bit_rate: 4_000_000 },
  { id: '1080p', label: '1080p', max_size: 1080, max_fps: 60, bit_rate: 8_000_000 },
] as const;

const SEND_DESTINATIONS = [
  { path: '/storage/emulated/0/DCIM/Camera', label: 'Camera (Gallery / TikTok)' },
  { path: '/storage/emulated/0/Download', label: 'Download' },
  { path: '/storage/emulated/0/Pictures', label: 'Pictures' },
  { path: '/storage/emulated/0/Movies', label: 'Movies' },
] as const;

const SETTINGS_STORAGE_KEY = 'usbmode.mirror.settings.v1';

interface MirrorPrefs {
  qualityId: (typeof QUALITY_PRESETS)[number]['id'];
  stayAwake: boolean;
  screenOff: boolean;
  showTouches: boolean;
  showSoftwareKeyboard: boolean;
  scrollSensitivity: number;
  invertScroll: boolean;
  sendDest: string;
}

const DEFAULT_PREFS: MirrorPrefs = {
  qualityId: '720p',
  stayAwake: true,
  screenOff: false,
  showTouches: false,
  showSoftwareKeyboard: true,
  scrollSensitivity: 1.0,
  invertScroll: false,
  sendDest: '/storage/emulated/0/DCIM/Camera',
};

function loadMirrorPrefs(): MirrorPrefs {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const p = JSON.parse(raw) as Partial<MirrorPrefs>;
    return {
      qualityId:
        p.qualityId === '480p' || p.qualityId === '720p' || p.qualityId === '1080p'
          ? p.qualityId
          : DEFAULT_PREFS.qualityId,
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
          ? p.sendDest
          : DEFAULT_PREFS.sendDest,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

const SPECIAL_KEYCODES: Record<string, number> = {
  Enter: 66,
  Backspace: 67,
  Delete: 112,
  Tab: 61,
  Escape: 4,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
};

export function MirrorPanel({ device, onError }: MirrorPanelProps) {
  const [status, setStatus] = useState<MirrorStatus>({ running: false });
  const [starting, setStarting] = useState(false);
  const [prefs, setPrefs] = useState<MirrorPrefs>(loadMirrorPrefs);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [theaterMode, setTheaterMode] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [toast, setToast] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const [urlInput, setUrlInput] = useState('http://127.0.0.1:3000');
  const [portInput, setPortInput] = useState('3000');
  const [reversePorts, setReversePorts] = useState<ReversePortMapping[]>([]);
  const [webCodecsSupported] = useState(
    () => typeof window !== 'undefined' && 'VideoDecoder' in window
  );

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configBytesRef = useRef<Uint8Array | null>(null);
  const decoderConfiguredRef = useRef(false);
  const awaitingKeyFrameRef = useRef(true);
  const hiddenPausedRef = useRef(false);
  const pointerDownRef = useRef(false);
  const dimsRef = useRef(dims);
  dimsRef.current = dims;
  const deviceRef = useRef(device);
  deviceRef.current = device;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const updatePrefs = useCallback((patch: Partial<MirrorPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  const teardownStream = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onmessage = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    if (decoderRef.current) {
      try {
        if (decoderRef.current.state !== 'closed') decoderRef.current.close();
      } catch {
        // Ignore close errors
      }
      decoderRef.current = null;
    }
    configBytesRef.current = null;
    decoderConfiguredRef.current = false;
    awaitingKeyFrameRef.current = true;
  }, []);

  const sendControl = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  // Pause decoding while window/tab is hidden to save CPU/battery, resume cleanly on next keyframe.
  useEffect(() => {
    const onVisibility = () => {
      hiddenPausedRef.current = document.hidden;
      if (!document.hidden) {
        awaitingKeyFrameRef.current = true;
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const attachStream = useCallback(async () => {
    teardownStream();
    if (!webCodecsSupported) return;

    const ticket = await mintMirrorWSTicket();
    const ws = new WebSocket(`${MIRROR_WS_URL}?ticket=${encodeURIComponent(ticket)}`);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    const decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        const canvas = canvasRef.current;
        if (canvas && !hiddenPausedRef.current) {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
            setDims({ w: frame.displayWidth, h: frame.displayHeight });
          }
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          }
        }
        frame.close();
      },
      error: (err: DOMException) => {
        awaitingKeyFrameRef.current = true;
        onError(`Video decoder error: ${err.message}`);
      },
    });
    decoderRef.current = decoder;

    ws.onopen = () => {
      if (prefsRef.current.screenOff) {
        ws.send(JSON.stringify({ type: 'display_power', on: false }));
      }
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const pkt = parseMirrorWSFrame(ev.data);
      if (!pkt) return;

      if (pkt.kind === 1 && pkt.width && pkt.height) {
        setDims({ w: pkt.width, h: pkt.height });
        return;
      }

      if (pkt.kind === 2 && pkt.data) {
        configBytesRef.current = new Uint8Array(pkt.data);
        const codec = extractH264CodecString(pkt.data);
        try {
          decoder.configure({ codec, optimizeForLatency: true });
          decoderConfiguredRef.current = true;
          awaitingKeyFrameRef.current = true;
        } catch (err) {
          onError(
            `Unsupported H.264 profile (${codec}): ${err instanceof Error ? err.message : String(err)}`
          );
        }
        return;
      }

      if ((pkt.kind === 3 || pkt.kind === 4) && pkt.data && decoderConfiguredRef.current) {
        if (hiddenPausedRef.current || decoder.state !== 'configured') return;
        const isKey = pkt.kind === 3;
        if (!isKey && (awaitingKeyFrameRef.current || decoder.decodeQueueSize > 3)) {
          return;
        }
        let chunkData = pkt.data;
        if (isKey && configBytesRef.current) {
          const merged = new Uint8Array(configBytesRef.current.length + pkt.data.length);
          merged.set(configBytesRef.current, 0);
          merged.set(pkt.data, configBytesRef.current.length);
          chunkData = merged;
          awaitingKeyFrameRef.current = false;
        }
        try {
          decoder.decode(
            new EncodedVideoChunk({
              type: isKey ? 'key' : 'delta',
              timestamp: pkt.ptsUs ?? 0,
              data: chunkData,
            })
          );
        } catch {
          awaitingKeyFrameRef.current = true;
        }
      }
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [onError, teardownStream, webCodecsSupported]);

  // Poll status lightly while running so OEM warnings surface promptly.
  useEffect(() => {
    if (!status.running) return;
    const timer = setInterval(() => {
      void fetchMirrorStatus()
        .then((st) => {
          setStatus(st);
          if (!st.running) teardownStream();
        })
        .catch(() => {
          // Ignore transient poll errors
        });
    }, 3000);
    return () => clearInterval(timer);
  }, [status.running, teardownStream]);

  // Load active reverse ports when Dev Tools panel opens.
  useEffect(() => {
    if (!devToolsOpen || !device) return;
    void listReversePorts()
      .then(setReversePorts)
      .catch(() => {
        // Ignore if mirror helper not started yet
      });
  }, [devToolsOpen, device]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      teardownStream();
    };
  }, [teardownStream]);

  const handleDropPaths = useCallback(
    async (paths: string[]) => {
      const dev = deviceRef.current;
      if (!dev || dev.state !== 'device' || paths.length === 0) return;
      const targetDir = prefsRef.current.sendDest;
      setBusyAction(`Sending ${paths.length} item(s) to phone...`);
      try {
        const { uploaded, failed } = await pushLocalPaths(paths, targetDir, dev.serial);
        for (const item of uploaded) {
          if (item.remote_path) {
            await scanDeviceMediaFile(item.remote_path, dev.serial);
          }
        }
        if (uploaded.length > 0) {
          showToast(
            `Sent ${uploaded.length} file${uploaded.length === 1 ? '' : 's'} & indexed in Gallery`
          );
        }
        if (failed.length > 0) {
          onError(failed[0].error, failed[0].code);
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
      } finally {
        setBusyAction(null);
      }
    },
    [onError, showToast]
  );

  const dropHandlerRef = useRef(handleDropPaths);
  dropHandlerRef.current = handleDropPaths;

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    let mounted = true;
    (async () => {
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        const stop = await getCurrentWebview().onDragDropEvent((event) => {
          if (!mounted) return;
          const payload = event.payload;
          if (payload.type === 'enter' || payload.type === 'over') {
            if (deviceRef.current?.state === 'device') setDropActive(true);
          } else if (payload.type === 'leave') {
            setDropActive(false);
          } else if (payload.type === 'drop') {
            setDropActive(false);
            if (payload.paths && payload.paths.length > 0) {
              void dropHandlerRef.current(payload.paths);
            }
          }
        });
        if (!mounted) stop();
        else unlisten = stop;
      } catch {
        // Non-Tauri browser fallback
      }
    })();
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  const handleToggleMirror = async () => {
    if (starting) return;
    if (status.running) {
      if (prefs.screenOff) {
        sendControl({ type: 'display_power', on: true });
      }
      teardownStream();
      try {
        const st = await stopMirrorSession();
        setStatus(st);
        await closeMirrorWindow();
      } catch (err) {
        setStatus({ running: false });
        onError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (!device || device.state !== 'device') {
      onError('Connect an authorized Android phone via USB to start mirroring.');
      return;
    }
    setStarting(true);
    try {
      const st = await startMirrorSession({
        serial: device.serial,
        max_size: 1280,
        max_fps: 45,
        bit_rate: 6_000_000,
        stay_awake: prefs.stayAwake,
        show_touches: prefs.showTouches,
      });
      setStatus(st);
      if (st.running) {
        if (isTauriRuntime()) {
          await openMirrorWindow(
            `USBMode Mirror — ${st.device_name || device.model || device.serial}`,
            device.serial
          );
          showToast('Opened dedicated Mirror window');
        } else {
          await attachStream();
        }
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const handleToggleScreenOff = async (nextOff: boolean) => {
    updatePrefs({ screenOff: nextOff });
    if (status.running) {
      try {
        await setMirrorDisplayPower(!nextOff);
        showToast(
          nextOff
            ? 'Phone physical screen turned off (mirror stays live)'
            : 'Phone physical screen turned on'
        );
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleToggleSoftwareKeyboard = async (showIme: boolean) => {
    updatePrefs({ showSoftwareKeyboard: showIme });
    if (!device) return;
    try {
      await setPhoneKeyboardMode(showIme, device.serial);
      showToast(
        showIme
          ? 'On-screen software keyboard enabled (UI testing mode)'
          : 'External keyboard mode enabled (software keyboard hidden)'
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenUrl = async () => {
    if (!device || !urlInput.trim() || busyAction) return;
    setBusyAction('Opening URL on phone...');
    try {
      await openUrlOnPhone(urlInput.trim(), device.serial);
      showToast(`Opened ${urlInput.trim()} on phone`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddReversePort = async (portNum?: number) => {
    if (!device || busyAction) return;
    const p = portNum ?? Number.parseInt(portInput, 10);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      onError('Enter a valid TCP port between 1 and 65535.');
      return;
    }
    setBusyAction(`Forwarding localhost:${p}...`);
    try {
      const ports = await addReversePort(p, device.serial);
      setReversePorts(ports);
      showToast(`Phone http://127.0.0.1:${p} → PC localhost:${p}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveReversePort = async (rp: ReversePortMapping) => {
    try {
      const ports = await removeReversePort(rp.port, rp.serial);
      setReversePorts(ports);
      showToast(`Stopped forwarding localhost:${rp.port}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const blobToBase64 = async (blob: Blob): Promise<string> => {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  };

  const handleCopyScreenshot = async () => {
    if (!device || busyAction) return;
    setBusyAction('Capturing screenshot...');
    try {
      let blob: Blob | null = null;
      const canvas = canvasRef.current;
      if (status.running && canvas && canvas.width > 0 && canvas.height > 0) {
        blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      }
      if (!blob) {
        blob = await captureMirrorScreenshot(device.serial);
      }
      if (isTauriRuntime()) {
        const b64 = await blobToBase64(blob);
        await copyPngToNativeClipboard(b64);
        showToast('Screenshot copied to clipboard');
      } else if (navigator.clipboard && 'ClipboardItem' in window) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showToast('Screenshot copied to clipboard');
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `usbmode-screenshot-${Date.now()}.png`;
        a.click();
        URL.revokeObjectURL(url);
        showToast('Screenshot downloaded as PNG');
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveFullResScreenshot = async () => {
    if (!device || busyAction) return;
    setBusyAction('Capturing full-res PNG...');
    try {
      const defaultName = `android-${device.model || device.serial}-${Date.now()}.png`;
      if (isTauriRuntime()) {
        const picked = await pickLocalSaveFile(defaultName);
        if (!picked) return;
        const blob = await captureMirrorScreenshot(device.serial);
        const b64 = await blobToBase64(blob);
        const savedPath = await savePngToNativePath(picked, b64);
        const shortName = savedPath.split(/[/\\]/).pop() || defaultName;
        showToast(`Saved ${shortName}`);
      } else {
        const blob = await captureMirrorScreenshot(device.serial);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = defaultName;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`Downloaded ${defaultName}`);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendFiles = async (files: File[]) => {
    if (!device || files.length === 0 || busyAction) return;
    setBusyAction(`Sending ${files.length} file(s) to phone...`);
    try {
      const { uploaded, failed } = await uploadDeviceFiles(files, prefs.sendDest, device.serial);
      for (const item of uploaded) {
        if (item.remote_path) {
          await scanDeviceMediaFile(item.remote_path, device.serial);
        }
      }
      if (uploaded.length > 0) {
        showToast(
          `Sent ${uploaded.length} file${uploaded.length === 1 ? '' : 's'} & indexed in Gallery`
        );
      }
      if (failed.length > 0) {
        onError(failed[0].error, failed[0].code);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
    } finally {
      setBusyAction(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const emitTouch = (action: number, e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !status.running) return;
    const { w, h } = dimsRef.current;
    const pt = mapCanvasPointerToDevice(e.clientX, e.clientY, canvas.getBoundingClientRect(), w, h);
    if (!pt) return;
    sendControl({
      type: 'touch',
      action,
      x: pt.x,
      y: pt.y,
      screen_width: w,
      screen_height: h,
      pressure: action === 1 ? 0 : 1,
    });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || !status.running) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    pointerDownRef.current = true;
    emitTouch(0, e);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointerDownRef.current || !status.running) return;
    emitTouch(2, e);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointerDownRef.current) return;
    pointerDownRef.current = false;
    emitTouch(1, e);
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !status.running) return;
    const { w, h } = dimsRef.current;
    const pt = mapCanvasPointerToDevice(e.clientX, e.clientY, canvas.getBoundingClientRect(), w, h);
    if (!pt) return;
    const dir = prefs.invertScroll ? 1 : -1;
    const scale = prefs.scrollSensitivity / 60;
    sendControl({
      type: 'scroll',
      x: pt.x,
      y: pt.y,
      screen_width: w,
      screen_height: h,
      hscroll: Math.max(-16, Math.min(16, dir * e.deltaX * scale)),
      vscroll: Math.max(-16, Math.min(16, dir * e.deltaY * scale)),
    });
  };

  const sendKeyTap = (keycode: number) => {
    sendControl({ type: 'key', action: 0, keycode, repeat: 0, meta_state: 0 });
    sendControl({ type: 'key', action: 1, keycode, repeat: 0, meta_state: 0 });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!status.running) return;
    if (e.metaKey || e.ctrlKey) return;
    const special = SPECIAL_KEYCODES[e.key];
    if (special !== undefined) {
      e.preventDefault();
      sendKeyTap(special);
      return;
    }
    if (e.key.length === 1) {
      e.preventDefault();
      sendControl({ type: 'text', text: e.key });
    }
  };

  return (
    <section
      className={`relative flex flex-col gap-3 ${dropActive ? 'rounded-2xl ring-2 ring-emerald-500' : ''}`}
      aria-labelledby="mirror-heading"
    >
      {dropActive && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-emerald-500/15 backdrop-blur-[2px]">
          <div className="card-surface rounded-xl px-4 py-3 text-center shadow-lg">
            <p className="text-xs font-semibold text-emerald-400">
              Drop files to send to {prefs.sendDest.replace('/storage/emulated/0/', '')}
            </p>
            <p className="text-muted mt-0.5 text-[11px]">
              Original quality + instant Android MediaStore scan
            </p>
          </div>
        </div>
      )}

      {/* Header & Controls Card */}
      <div className="card-surface rounded-2xl p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
              <Smartphone className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="mirror-heading" className="truncate text-sm font-semibold">
                Screen Mirror &amp; Control
              </h2>
              <p className="text-muted truncate text-[11px]">
                {status.running
                  ? `${status.device_name || device?.model || status.serial} • ${status.width || dims.w || '?'}×${status.height || dims.h || '?'}`
                  : device
                    ? `${device.model || device.serial} ready over USB`
                    : 'Connect an Android phone via USB'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setSettingsOpen((v) => !v);
                setDevToolsOpen(false);
              }}
              aria-pressed={settingsOpen}
              title="Mirror settings (screen-off, keyboard mode, scroll sensitivity, show touches)"
              className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-2 text-xs font-medium transition-colors ${
                settingsOpen
                  ? 'bg-emerald-500/20 text-emerald-400'
                  : 'subtle-surface text-muted hover:text-current'
              }`}
            >
              <Settings className="h-3.5 w-3.5" aria-hidden="true" />
              Settings
            </button>
            <button
              type="button"
              onClick={() => {
                setDevToolsOpen((v) => !v);
                setSettingsOpen(false);
              }}
              aria-pressed={devToolsOpen}
              title="Dev testing tools (localhost port forwarding & Open URL on phone)"
              className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-2 text-xs font-medium transition-colors ${
                devToolsOpen
                  ? 'bg-sky-500/20 text-sky-400'
                  : 'subtle-surface text-muted hover:text-current'
              }`}
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              Dev
            </button>
            <button
              type="button"
              onClick={() => void handleToggleMirror()}
              disabled={starting || (!status.running && !device)}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-all disabled:opacity-50 ${
                status.running
                  ? 'bg-rose-500 text-white hover:bg-rose-600'
                  : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
              }`}
            >
              {starting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Power className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {starting ? 'Starting...' : status.running ? 'Stop' : 'Start Mirror'}
            </button>
          </div>
        </div>

        {/* Quick Action Bar */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-current/10 pt-2.5">
          <div className="flex items-center gap-1.5">
            <span className="subtle-surface text-muted rounded-lg px-2 py-1 text-[10px] font-medium">
              Crisp HD • 45 fps
            </span>
            {status.running && (
              <button
                type="button"
                onClick={() => handleToggleScreenOff(!prefs.screenOff)}
                title="Turn physical phone display off while keeping mirrored screen live"
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                  prefs.screenOff
                    ? 'bg-indigo-500/20 text-indigo-300'
                    : 'subtle-surface text-muted hover:text-current'
                }`}
              >
                <Moon className="h-3 w-3" aria-hidden="true" />
                {prefs.screenOff ? 'Phone Dark' : 'Screen Off'}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!device || Boolean(busyAction)}
              onClick={() => void handleCopyScreenshot()}
              title="Copy device screenshot to desktop clipboard"
              className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:text-emerald-400 disabled:opacity-50"
            >
              <Camera className="h-3.5 w-3.5" aria-hidden="true" />
              Copy Shot
            </button>
            <button
              type="button"
              disabled={!device || Boolean(busyAction)}
              onClick={() => void handleSaveFullResScreenshot()}
              title="Save full-resolution PNG from phone via ADB"
              className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:text-emerald-400 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Save PNG
            </button>
            <button
              type="button"
              disabled={!device || Boolean(busyAction)}
              onClick={() => fileInputRef.current?.click()}
              title="Push video/photo to Phone & index for TikTok/Gallery"
              className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:text-emerald-400 disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              Send Media
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const list = e.target.files ? Array.from(e.target.files) : [];
                if (list.length > 0) void handleSendFiles(list);
              }}
            />
          </div>
        </div>

        {/* Collapsible Mirror Settings Panel */}
        {settingsOpen && (
          <div className="subtle-surface mt-3 space-y-2.5 rounded-xl p-3 text-xs">
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="flex cursor-pointer items-center justify-between gap-2">
                <div>
                  <p className="font-medium">Stay awake over USB</p>
                  <p className="text-muted text-[10px]">Prevent phone auto-lock while mirroring</p>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.stayAwake}
                  disabled={status.running}
                  onChange={(e) => updatePrefs({ stayAwake: e.target.checked })}
                  className="accent-emerald-500"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2">
                <div>
                  <p className="font-medium">Turn physical phone screen off</p>
                  <p className="text-muted text-[10px]">Saves battery; mirror stays 100% live</p>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.screenOff}
                  onChange={(e) => handleToggleScreenOff(e.target.checked)}
                  className="accent-emerald-500"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2">
                <div>
                  <p className="font-medium">Show touch points on phone</p>
                  <p className="text-muted text-[10px]">Visual tap indicator for UI demos (applies on start)</p>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.showTouches}
                  disabled={status.running}
                  onChange={(e) => updatePrefs({ showTouches: e.target.checked })}
                  className="accent-emerald-500"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2">
                <div>
                  <p className="inline-flex items-center gap-1 font-medium">
                    <Keyboard className="h-3 w-3" aria-hidden="true" />
                    Show on-screen keyboard (IME)
                  </p>
                  <p className="text-muted text-[10px]">
                    On: real mobile UI keyboard • Off: external keyboard mode
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.showSoftwareKeyboard}
                  onChange={(e) => void handleToggleSoftwareKeyboard(e.target.checked)}
                  className="accent-emerald-500"
                />
              </label>
            </div>

            <div className="grid gap-2.5 border-t border-current/10 pt-2.5 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium">Scroll sensitivity</span>
                  <span className="text-muted font-mono text-[11px]">
                    {prefs.scrollSensitivity.toFixed(1)}×
                  </span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={3.0}
                  step={0.1}
                  value={prefs.scrollSensitivity}
                  onChange={(e) => updatePrefs({ scrollSensitivity: Number(e.target.value) })}
                  className="accent-emerald-500"
                />
              </label>

              <div className="flex flex-col justify-between gap-1.5">
                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="font-medium">Invert scroll direction</span>
                  <input
                    type="checkbox"
                    checked={prefs.invertScroll}
                    onChange={(e) => updatePrefs({ invertScroll: e.target.checked })}
                    className="accent-emerald-500"
                  />
                </label>
                <label className="flex items-center justify-between gap-2">
                  <span className="font-medium">Send Media folder</span>
                  <select
                    value={prefs.sendDest}
                    onChange={(e) => updatePrefs({ sendDest: e.target.value })}
                    className="card-surface rounded-md px-2 py-1 text-[11px]"
                  >
                    {SEND_DESTINATIONS.map((d) => (
                      <option key={d.path} value={d.path}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>
          </div>
        )}

        {/* Collapsible Real-Device Dev Tools Panel */}
        {devToolsOpen && (
          <div className="subtle-surface mt-3 space-y-3 rounded-xl p-3 text-xs">
            {/* Open URL on Phone */}
            <div>
              <p className="font-semibold">Open URL on Phone Browser</p>
              <p className="text-muted mt-0.5 text-[10px]">
                Launch a staging deployment or forwarded localhost URL directly on the real device.
              </p>
              <div className="mt-1.5 flex gap-1.5">
                <input
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://your-dev-site.com or http://127.0.0.1:3000"
                  className="card-surface min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <button
                  type="button"
                  disabled={!device || Boolean(busyAction)}
                  onClick={() => void handleOpenUrl()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  Open
                </button>
              </div>
            </div>

            {/* Localhost Reverse Port Forwarding */}
            <div className="border-t border-current/10 pt-2.5">
              <p className="font-semibold">Local Dev Server Forwarding (adb reverse)</p>
              <p className="text-muted mt-0.5 text-[10px]">
                Expose a specific PC localhost port to the phone as{' '}
                <code>http://127.0.0.1:&lt;port&gt;</code>. Only forward ports you intend the phone to reach; all mappings clean up on app exit.
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={portInput}
                  onChange={(e) => setPortInput(e.target.value)}
                  className="card-surface w-24 rounded-lg px-2.5 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
                  aria-label="Localhost port number"
                />
                <button
                  type="button"
                  disabled={!device || Boolean(busyAction)}
                  onClick={() => void handleAddReversePort()}
                  className="rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-400 hover:bg-emerald-500/30 disabled:opacity-50"
                >
                  Forward Port
                </button>
                {[3000, 5173, 8080].map((presetPort) => (
                  <button
                    key={presetPort}
                    type="button"
                    disabled={!device || Boolean(busyAction)}
                    onClick={() => void handleAddReversePort(presetPort)}
                    className="card-surface text-muted rounded-lg px-2 py-1 text-[10px] font-medium hover:text-current disabled:opacity-50"
                  >
                    +{presetPort}
                  </button>
                ))}
              </div>

              {reversePorts.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {reversePorts.map((rp) => (
                    <span
                      key={`${rp.serial}:${rp.port}`}
                      className="card-surface inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px]"
                    >
                      <span className="font-mono text-emerald-400">127.0.0.1:{rp.port}</span>
                      <button
                        type="button"
                        onClick={() => void handleRemoveReversePort(rp)}
                        className="text-muted hover:text-rose-400"
                        aria-label={`Remove port ${rp.port}`}
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {(toast || busyAction) && (
          <div className="mt-2.5 flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-2.5 py-1.5 text-[11px] font-medium text-emerald-400">
            {busyAction ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{busyAction || toast}</span>
          </div>
        )}

        {status.warning && (
          <div className="mt-2.5 flex items-start gap-2 rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{status.warning}</span>
          </div>
        )}

        {!webCodecsSupported && (
          <div className="mt-2.5 flex items-start gap-2 rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              WebCodecs VideoDecoder is unavailable in this WebView. You can still use Copy Shot,
              Save PNG, Dev Tools, and Send Media above.
            </span>
          </div>
        )}
      </div>

      {/* Interactive Phone Screen Canvas (inline in browser dev; dedicated pop-out window in Tauri) */}
      <div
        className={`card-surface flex flex-col items-center justify-center rounded-2xl p-3 ${
          theaterMode ? 'fixed inset-3 z-40 shadow-2xl' : ''
        }`}
      >
        {status.running && isTauriRuntime() ? (
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-400">
              <Smartphone className="h-6 w-6" aria-hidden="true" />
            </div>
            <p className="text-sm font-semibold">
              Mirror Window Active — {status.device_name || device?.model || status.serial}
            </p>
            <p className="text-muted mt-1 max-w-xs text-xs leading-relaxed">
              Your phone is streaming in its own dedicated window so you can freely switch to{' '}
              <strong>Tether</strong>, <strong>Files</strong>, or <strong>Usage</strong> here.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void openMirrorWindow(
                    `USBMode Mirror — ${status.device_name || device?.model || status.serial}`,
                    status.serial || device?.serial
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
              >
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                Focus Mirror Window
              </button>
              <button
                type="button"
                onClick={() => void handleToggleMirror()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-500/15 px-3.5 py-2 text-xs font-semibold text-rose-400 hover:bg-rose-500/25"
              >
                <Power className="h-3.5 w-3.5" aria-hidden="true" />
                Stop Mirror
              </button>
            </div>
          </div>
        ) : status.running ? (
          <>
            <div
              className={`relative flex w-full items-center justify-center overflow-hidden rounded-xl bg-black/95 p-1.5 shadow-inner ${
                theaterMode ? 'flex-1' : 'max-h-[68vh]'
              }`}
            >
              <button
                type="button"
                onClick={() => setTheaterMode((v) => !v)}
                title={theaterMode ? 'Exit expanded view' : 'Expand mirror view'}
                className="absolute top-2 right-2 z-10 rounded-lg bg-black/60 p-1.5 text-slate-200 backdrop-blur-xs hover:bg-black/80 hover:text-emerald-400"
                aria-label={theaterMode ? 'Exit expanded view' : 'Expand mirror view'}
              >
                {theaterMode ? (
                  <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
              <canvas
                ref={canvasRef}
                tabIndex={0}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onWheel={handleWheel}
                onKeyDown={handleKeyDown}
                className={`max-w-full cursor-pointer rounded-lg object-contain focus:outline-none focus:ring-2 focus:ring-emerald-500/60 ${
                  theaterMode ? 'max-h-[82vh]' : 'max-h-[65vh]'
                }`}
                style={{ touchAction: 'none' }}
                aria-label="Live Android phone screen — click, drag, scroll, or type to control"
              />
            </div>

            {/* Android Navigation Bar */}
            <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  sendControl({ type: 'back', action: 0 });
                  sendControl({ type: 'back', action: 1 });
                }}
                title="Back / Wake screen"
                className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:text-emerald-400"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                Back
              </button>
              <button
                type="button"
                onClick={() => sendKeyTap(3)}
                title="Home"
                className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:text-emerald-400"
              >
                <Circle className="h-3 w-3" aria-hidden="true" />
                Home
              </button>
              <button
                type="button"
                onClick={() => sendKeyTap(187)}
                title="Recents"
                className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:text-emerald-400"
              >
                <Square className="h-3 w-3" aria-hidden="true" />
                Recents
              </button>
              <button
                type="button"
                onClick={() => sendControl({ type: 'rotate' })}
                title="Rotate Screen"
                className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:text-emerald-400"
              >
                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                Rotate
              </button>
              <button
                type="button"
                onClick={() => sendKeyTap(25)}
                title="Volume Down"
                className="subtle-surface rounded-lg p-1.5 hover:text-emerald-400"
                aria-label="Volume Down"
              >
                <Volume1 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => sendKeyTap(24)}
                title="Volume Up"
                className="subtle-surface rounded-lg p-1.5 hover:text-emerald-400"
                aria-label="Volume Up"
              >
                <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => sendKeyTap(26)}
                title="Power / Wake"
                className="subtle-surface rounded-lg p-1.5 hover:text-emerald-400"
                aria-label="Power"
              >
                <Power className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
            <p className="text-muted mt-2 text-center text-[10px]">
              Click screen to focus keyboard • Drop media anywhere here to send &amp; scan •
              Banking/incognito screens may appear black (Android FLAG_SECURE)
            </p>
          </>
        ) : (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/10 text-emerald-400">
              <Smartphone className="h-6 w-6" aria-hidden="true" />
            </div>
            <p className="text-sm font-semibold">Live Android Screen over USB</p>
            <p className="text-muted mt-1 max-w-xs text-xs leading-relaxed">
              Click <strong>Start Mirror</strong> to operate your real phone right inside USBMode —
              test real mobile deployments, toggle physical screen-off or on-screen keyboard in{' '}
              <strong>Settings</strong>, forward localhost ports in <strong>Dev</strong>, copy
              screenshots, or drop videos for TikTok &amp; Gallery.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
