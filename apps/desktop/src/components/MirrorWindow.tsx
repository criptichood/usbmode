import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AudioLines,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clipboard,
  Download,
  Hand,
  Keyboard,
  LayoutGrid,
  Loader2,
  Moon,
  Pin,
  Power,
  RefreshCw,
  Ratio,
  RotateCcw,
  SlidersHorizontal,
  RotateCw,
  Search,
  Square,
  Upload,
  Volume1,
  VolumeX,
  Volume2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  closeMirrorWindow,
  copyPngToNativeClipboard,
  createDeviceFolder,
  isTauriRuntime,
  pickLocalSaveFile,
  pushLocalPaths,
  readDesktopClipboardText,
  resizeMirrorWindow,
  savePngToNativePath,
  setMirrorWindowAlwaysOnTop,
  uploadDeviceFiles,
  writeDesktopClipboardText,
} from '../api';
import {
  MIRROR_WS_URL,
  captureMirrorScreenshot,
  extractH264CodecString,
  fetchMirrorStatus,
  launchMirrorApp,
  listMirrorApps,
  mintMirrorWSTicket,
  parseMirrorWSFrame,
  scanDeviceMediaFile,
  setMirrorDisplayPower,
  stopMirrorSession,
  type MirrorAppInfo,
  type MirrorStatus,
} from '../mirrorApi';
import { MirrorAudioPlayer } from '../mirrorAudio';
import { createMirrorRenderer, type MirrorRenderer } from '../mirrorRenderer';
import {
  clampMirrorPan,
  computeFitSize,
  oneToOneMirrorZoom,
  zoomMirrorAtPoint,
} from '../mirrorView';
import {
  MIRROR_DROP_DIR,
  mirrorDestLabel,
  normalizeMirrorSendDest,
} from '../mirrorUpload';

const SETTINGS_STORAGE_KEY = 'usbmode.mirror.settings.v1';

interface StoredMirrorPrefs {
  screenOff: boolean;
  sharpness: number;
  scrollSensitivity: number;
  invertScroll: boolean;
  sendDest: string;
  clipboardSync: boolean;
}

function readMirrorPrefs(): StoredMirrorPrefs {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return {
        screenOff: false,
        sharpness: 0.35,
        scrollSensitivity: 1.0,
        invertScroll: false,
        sendDest: MIRROR_DROP_DIR,
        clipboardSync: false,
      };
    }
    const p = JSON.parse(raw) as Partial<StoredMirrorPrefs>;
    return {
      screenOff: p.screenOff === true,
      sharpness:
        typeof p.sharpness === 'number' && p.sharpness >= 0 && p.sharpness <= 1
          ? p.sharpness
          : 0.35,
      scrollSensitivity:
        typeof p.scrollSensitivity === 'number' && p.scrollSensitivity >= 0.5 && p.scrollSensitivity <= 3.0
          ? p.scrollSensitivity
          : 1.0,
      invertScroll: p.invertScroll === true,
      sendDest:
        typeof p.sendDest === 'string' && p.sendDest.startsWith('/storage/emulated/0/')
          ? normalizeMirrorSendDest(p.sendDest)
          : MIRROR_DROP_DIR,
      clipboardSync: p.clipboardSync === true,
    };
  } catch {
    return {
      screenOff: false,
      sharpness: 0.35,
      scrollSensitivity: 1.0,
      invertScroll: false,
      sendDest: MIRROR_DROP_DIR,
      clipboardSync: false,
    };
  }
}

function defaultPortraitScreenHeight(): number {
  const avail = typeof window !== 'undefined' ? window.screen?.availHeight || 960 : 960;
  // Use nearly the full available height so 1080x2400 phone text is not shrunk into a tiny strip.
  return Math.round(Math.min(1180, Math.max(560, Math.min(avail - 100, avail * 0.9))));
}

function defaultLandscapeScreenHeight(): number {
  const avail = typeof window !== 'undefined' ? window.screen?.availHeight || 960 : 960;
  return Math.round(Math.min(640, Math.max(340, Math.min(avail - 100, avail * 0.52))));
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

// Layout chrome constants used to keep the frameless window aspect-locked to the phone (zero black bars).
const OUTER_PAD = 16; // 8px each side
const BEZEL_PAD_X = 16; // 8px each side inside phone bezel
const BEZEL_CHROME_Y = 74; // top speaker drag pill + bottom nav chin + bezel padding
const SIDEBAR_OPEN_W = 54; // 8px gap + 46px floating pill
const SIDEBAR_CLOSED_W = 24; // 6px gap + 18px chevron tab

export function MirrorWindow() {
  const [status, setStatus] = useState<MirrorStatus>({ running: false });
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [screenOff, setScreenOff] = useState(() => readMirrorPrefs().screenOff);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const [connecting, setConnecting] = useState(true);
  const [viewport, setViewport] = useState({ w: 0, h: 0 });
  const [viewZoom, setViewZoom] = useState(1);
  const [viewPan, setViewPan] = useState({ x: 0, y: 0 });
  const [panMode, setPanMode] = useState(false);
  const [sharpness, setSharpness] = useState(() => readMirrorPrefs().sharpness);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [sendingFiles, setSendingFiles] = useState<string | null>(null);
  const [audioMuted, setAudioMuted] = useState(() => {
    try {
      return localStorage.getItem('usbmode.mirror.audioMuted') === 'true';
    } catch {
      return false;
    }
  });
  const [helpOpen, setHelpOpen] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [apps, setApps] = useState<MirrorAppInfo[]>([]);
  const [appsLoading, setAppsLoading] = useState(false);
  const [appSearch, setAppSearch] = useState('');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioPlayerRef = useRef<MirrorAudioPlayer | null>(null);
  const audioMutedRef = useRef(audioMuted);
  audioMutedRef.current = audioMuted;
  const activePointersRef = useRef<Map<number, number>>(new Map());
  const nextPointerIdRef = useRef(-2);
  const pinchRef = useRef<{
    centerNx: number;
    centerNy: number;
    sep: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const clipboardLastRef = useRef('');
  const clipboardPendingRef = useRef(false);
  const sendingFilesRef = useRef(false);
  const sharpnessRef = useRef(sharpness);
  sharpnessRef.current = sharpness;
  const viewportElRef = useRef<HTMLElement | null>(null);
  const rendererRef = useRef<MirrorRenderer | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configBytesRef = useRef<Uint8Array | null>(null);
  const decoderConfiguredRef = useRef(false);
  const awaitingKeyFrameRef = useRef(true);
  const hiddenPausedRef = useRef(false);
  const dimsRef = useRef(dims);
  dimsRef.current = dims;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const viewZoomRef = useRef(viewZoom);
  viewZoomRef.current = viewZoom;
  const viewPanRef = useRef(viewPan);
  viewPanRef.current = viewPan;
  const panModeRef = useRef(panMode);
  panModeRef.current = panMode;
  const panDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPan: { x: number; y: number };
  } | null>(null);
  const prevOrientationRef = useRef<boolean | null>(null);
  const portraitScreenHRef = useRef<number>(defaultPortraitScreenHeight());
  const landscapeScreenHRef = useRef<number>(defaultLandscapeScreenHeight());
  const programmaticResizeUntilRef = useRef<number>(0);
  const gripDragRef = useRef<{
    startX: number;
    startY: number;
    startH: number;
  } | null>(null);
  const serialRef = useRef<string>(
    new URLSearchParams(window.location.search).get('serial') || ''
  );
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Enable true transparent window background for curved phone bezel + detached floating side pill.
  useEffect(() => {
    document.documentElement.classList.add('mirror-transparent');
    return () => document.documentElement.classList.remove('mirror-transparent');
  }, []);

  // Resume audio playback after any user gesture (browser autoplay policy).
  useEffect(() => {
    const resume = () => audioPlayerRef.current?.resume();
    window.addEventListener('pointerdown', resume, { capture: true, passive: true });
    window.addEventListener('keydown', resume, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', resume, { capture: true });
      window.removeEventListener('keydown', resume, { capture: true });
    };
  }, []);

  // Live-sync GPU CAS sharpness when changed in the main window's Settings drawer.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === SETTINGS_STORAGE_KEY) {
        const next = readMirrorPrefs().sharpness;
        sharpnessRef.current = next;
        setSharpness(next);
        rendererRef.current?.setSharpness(next);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const applyAspectLockedSize = useCallback(
    (screenH: number, w = dimsRef.current.w, h = dimsRef.current.h, sideOpen = sidebarOpen) => {
      if (w <= 0 || h <= 0 || !isTauriRuntime()) return;
      const isLandscape = w > h;
      const minH = isLandscape ? 280 : 440;
      const availH = window.screen?.availHeight || 1080;
      const maxH = isLandscape ? Math.min(780, availH - 100) : Math.min(1180, availH - 100);
      const clampedH = Math.round(Math.max(minH, Math.min(maxH, screenH)));
      if (isLandscape) {
        landscapeScreenHRef.current = clampedH;
      } else {
        portraitScreenHRef.current = clampedH;
      }
      const targetScreenW = Math.round((clampedH * w) / h);
      const sideW = sideOpen ? SIDEBAR_OPEN_W : SIDEBAR_CLOSED_W;
      const totalW = targetScreenW + BEZEL_PAD_X + sideW + OUTER_PAD;
      const totalH = clampedH + BEZEL_CHROME_Y + OUTER_PAD;
      programmaticResizeUntilRef.current = Date.now() + 260;
      void resizeMirrorWindow(totalW, totalH);
    },
    [sidebarOpen]
  );

  // Snap window proportionally whenever orientation/dimensions or sidebar toggle changes,
  // restoring the remembered portrait or landscape height separately so rotation never shrinks the view.
  useEffect(() => {
    if (dims.w <= 0 || dims.h <= 0 || !isTauriRuntime()) return;
    const isLandscape = dims.w > dims.h;
    const rememberedH = isLandscape ? landscapeScreenHRef.current : portraitScreenHRef.current;
    applyAspectLockedSize(rememberedH, dims.w, dims.h, sidebarOpen);
  }, [dims.w, dims.h, sidebarOpen, applyAspectLockedSize]);

  // If the user drags an OS window border manually, snap width to match exact phone aspect ratio
  // after drag settles so the bezel stays tight with zero stretching or side bars.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      if (Date.now() < programmaticResizeUntilRef.current || gripDragRef.current) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const { w, h } = dimsRef.current;
        if (w <= 0 || h <= 0) return;
        const nextScreenH = window.innerHeight - OUTER_PAD - BEZEL_CHROME_Y;
        applyAspectLockedSize(nextScreenH, w, h, sidebarOpen);
      }, 150);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (timer) clearTimeout(timer);
    };
  }, [sidebarOpen, applyAspectLockedSize]);

  // Measure the clipped phone viewport so in-window zoom/pan can layout the canvas crisply.
  useEffect(() => {
    const el = viewportElRef.current;
    if (!el) return;
    const update = () => setViewport({ w: el.clientWidth, h: el.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fitSize = useMemo(
    () => computeFitSize(viewport, { w: dims.w, h: dims.h }),
    [viewport.w, viewport.h, dims.w, dims.h]
  );
  const canvasWidth = fitSize.w * viewZoom;
  const canvasHeight = fitSize.h * viewZoom;
  const clampedPan = clampMirrorPan(
    viewPan,
    { w: canvasWidth, h: canvasHeight },
    viewport
  );
  const canvasLeft = (viewport.w - canvasWidth) / 2 + clampedPan.x;
  const canvasTop = (viewport.h - canvasHeight) / 2 + clampedPan.y;

  // Reset zoom/pan when the phone rotates so each orientation starts fitted.
  useEffect(() => {
    if (dims.w <= 0 || dims.h <= 0) return;
    const landscape = dims.w > dims.h;
    if (prevOrientationRef.current !== null && prevOrientationRef.current !== landscape) {
      setViewZoom(1);
      setViewPan({ x: 0, y: 0 });
      setPanMode(false);
    }
    prevOrientationRef.current = landscape;
  }, [dims.w, dims.h]);

  // Keep pan clamped when the viewport, orientation or zoom changes.
  useEffect(() => {
    if (viewZoom <= 1) {
      if (viewPanRef.current.x !== 0 || viewPanRef.current.y !== 0) {
        setViewPan({ x: 0, y: 0 });
      }
      return;
    }
    const fit = computeFitSize(viewport, { w: dims.w, h: dims.h });
    const next = clampMirrorPan(
      viewPanRef.current,
      { w: fit.w * viewZoom, h: fit.h * viewZoom },
      viewport
    );
    if (next.x !== viewPanRef.current.x || next.y !== viewPanRef.current.y) {
      setViewPan(next);
    }
  }, [viewport.w, viewport.h, dims.w, dims.h, viewZoom]);

  // Redraw the last uploaded frame whenever layout/zoom changes (static screens emit no new frames).
  useEffect(() => {
    const raf = requestAnimationFrame(() => rendererRef.current?.redraw());
    return () => cancelAnimationFrame(raf);
  }, [viewport.w, viewport.h, canvasWidth, canvasHeight, dims.w, dims.h, sidebarOpen]);

  const applyZoomFactor = useCallback((factor: number) => {
    const vp = viewportRef.current;
    if (vp.w <= 0 || vp.h <= 0) return;
    const next = zoomMirrorAtPoint({
      zoom: viewZoomRef.current,
      pan: viewPanRef.current,
      factor,
      point: { x: vp.w / 2, y: vp.h / 2 },
      viewport: vp,
      source: dimsRef.current,
    });
    setViewZoom(next.zoom);
    setViewPan(next.pan);
  }, []);

  const handleFitView = useCallback(() => {
    setViewZoom(1);
    setViewPan({ x: 0, y: 0 });
    setPanMode(false);
  }, []);

  const handleOneToOneView = useCallback(() => {
    const vp = viewportRef.current;
    const source = dimsRef.current;
    const zoom = oneToOneMirrorZoom(vp, source, window.devicePixelRatio || 1);
    const fit = computeFitSize(vp, source);
    setViewZoom(zoom);
    setViewPan(clampMirrorPan({ x: 0, y: 0 }, { w: fit.w * zoom, h: fit.h * zoom }, vp));
  }, []);

  // Keyboard zoom shortcuts: Cmd/Ctrl + +, -, 0 (fit), 1 (1:1 pixel-perfect).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        applyZoomFactor(1.25);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        applyZoomFactor(0.8);
      } else if (e.key === '0') {
        e.preventDefault();
        handleFitView();
      } else if (e.key === '1') {
        e.preventDefault();
        handleOneToOneView();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applyZoomFactor, handleFitView, handleOneToOneView]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2400);
  }, []);

  const updateSharpness = useCallback((value: number) => {
    const clamped = Math.max(0, Math.min(1, value));
    sharpnessRef.current = clamped;
    setSharpness(clamped);
    rendererRef.current?.setSharpness(clamped);
    try {
      const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
      const current = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      localStorage.setItem(
        SETTINGS_STORAGE_KEY,
        JSON.stringify({ ...current, sharpness: clamped })
      );
    } catch {
      // Ignore storage quota/unavailable errors
    }
  }, []);

  const finishSend = useCallback((count: number, failedCount: number, destLabel: string, firstError?: string) => {
    if (count > 0) {
      showToast(
        `Added ${count} file${count === 1 ? '' : 's'} to ${destLabel} — choose it in Files / Gallery / TikTok`
      );
    }
    if (failedCount > 0) {
      setErrorText(
        firstError ||
          `${failedCount} file${failedCount === 1 ? '' : 's'} could not be added to the phone.`
      );
    }
  }, [showToast]);

  const uploadLocalPaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0 || sendingFilesRef.current) return;
      sendingFilesRef.current = true;
      const targetDir = normalizeMirrorSendDest(readMirrorPrefs().sendDest);
      const destLabel = mirrorDestLabel(targetDir);
      const serial = serialRef.current;
      setSendingFiles(`Adding ${paths.length} file${paths.length === 1 ? '' : 's'} to ${destLabel}...`);
      setErrorText(null);
      try {
        await createDeviceFolder(targetDir, serial).catch(() => {});
        const { uploaded, failed } = await pushLocalPaths(paths, targetDir, serial);
        for (const item of uploaded) {
          if (item.remote_path) await scanDeviceMediaFile(item.remote_path, serial);
        }
        finishSend(uploaded.length, failed.length, destLabel, failed[0]?.error);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        sendingFilesRef.current = false;
        setSendingFiles(null);
      }
    },
    [finishSend]
  );

  const uploadLocalFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0 || sendingFilesRef.current) return;
      sendingFilesRef.current = true;
      const targetDir = normalizeMirrorSendDest(readMirrorPrefs().sendDest);
      const destLabel = mirrorDestLabel(targetDir);
      const serial = serialRef.current;
      setSendingFiles(`Adding ${files.length} file${files.length === 1 ? '' : 's'} to ${destLabel}...`);
      setErrorText(null);
      try {
        await createDeviceFolder(targetDir, serial).catch(() => {});
        const { uploaded, failed } = await uploadDeviceFiles(files, targetDir, serial);
        for (const item of uploaded) {
          if (item.remote_path) await scanDeviceMediaFile(item.remote_path, serial);
        }
        finishSend(uploaded.length, failed.length, destLabel, failed[0]?.error);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        sendingFilesRef.current = false;
        setSendingFiles(null);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    },
    [finishSend]
  );

  const uploadPathsRef = useRef(uploadLocalPaths);
  uploadPathsRef.current = uploadLocalPaths;

  const sendControl = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  const sendTouchNorm = useCallback(
    (action: number, nx: number, ny: number, pointerId: number, pressure = 1) => {
      sendControl({
        type: 'touch',
        action,
        has_norm: true,
        nx: Math.max(0, Math.min(1, nx)),
        ny: Math.max(0, Math.min(1, ny)),
        pressure: action === 1 ? 0 : pressure,
        pointer_id: pointerId,
      });
    },
    [sendControl]
  );

  const finishPinch = useCallback(() => {
    const p = pinchRef.current;
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    sendTouchNorm(1, p.centerNx - p.sep, p.centerNy, -101);
    sendTouchNorm(1, p.centerNx + p.sep, p.centerNy, -102);
    pinchRef.current = null;
  }, [sendTouchNorm]);

  const pinchAt = useCallback(
    (nx: number, ny: number, deltaSep: number) => {
      let p = pinchRef.current;
      if (!p) {
        p = { centerNx: nx, centerNy: ny, sep: 0.05, timer: null };
        pinchRef.current = p;
        sendTouchNorm(0, nx - p.sep, ny, -101);
        sendTouchNorm(0, nx + p.sep, ny, -102);
      }
      if (p.timer) clearTimeout(p.timer);
      p.centerNx = nx;
      p.centerNy = ny;
      p.sep = Math.max(0.015, Math.min(0.32, p.sep + deltaSep));
      sendTouchNorm(2, p.centerNx - p.sep, p.centerNy, -101);
      sendTouchNorm(2, p.centerNx + p.sep, p.centerNy, -102);
      p.timer = setTimeout(() => finishPinch(), 140);
    },
    [finishPinch, sendTouchNorm]
  );

  const sendDesktopClipboardToPhone = useCallback(async () => {
    try {
      const text = await readDesktopClipboardText();
      if (!text) {
        showToast('Desktop clipboard is empty');
        return;
      }
      clipboardLastRef.current = text;
      sendControl({ type: 'clipboard_set', text, paste: false });
      showToast('PC clipboard sent to phone');
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  }, [sendControl, showToast]);

  const loadApps = useCallback(async () => {
    setAppsLoading(true);
    setErrorText(null);
    try {
      const list = await listMirrorApps(serialRef.current);
      setApps(list);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setAppsLoading(false);
    }
  }, []);

  // Send PC clipboard to phone with Cmd/Ctrl+Shift+V.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'V' || e.key === 'v')) {
        e.preventDefault();
        void sendDesktopClipboardToPhone();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sendDesktopClipboardToPhone]);

  // Opt-in desktop→phone clipboard sync when the mirror window regains focus.
  useEffect(() => {
    const syncFromDesktop = () => {
      if (!readMirrorPrefs().clipboardSync) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      void readDesktopClipboardText()
        .then((text) => {
          if (!text || text === clipboardLastRef.current) return;
          clipboardLastRef.current = text;
          sendControl({ type: 'clipboard_set', text, paste: false });
        })
        .catch(() => {});
    };
    window.addEventListener('focus', syncFromDesktop);
    return () => window.removeEventListener('focus', syncFromDesktop);
  }, [sendControl]);

  const toggleAudioMute = useCallback(() => {
    setAudioMuted((prev) => {
      const next = !prev;
      audioMutedRef.current = next;
      audioPlayerRef.current?.setMuted(next);
      try {
        localStorage.setItem('usbmode.mirror.audioMuted', String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const launchApp = useCallback(
    async (pkg: string, name: string) => {
      try {
        await launchMirrorApp(pkg, serialRef.current);
        showToast(`Opened ${name}`);
        setAppsOpen(false);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    },
    [showToast]
  );

  const teardown = useCallback(() => {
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
        // Ignore close error
      }
      decoderRef.current = null;
    }
    if (rendererRef.current) {
      rendererRef.current.dispose();
      rendererRef.current = null;
    }
    if (pinchRef.current?.timer) clearTimeout(pinchRef.current.timer);
    pinchRef.current = null;
    activePointersRef.current.clear();
    if (audioPlayerRef.current) {
      audioPlayerRef.current.dispose();
      audioPlayerRef.current = null;
    }
    configBytesRef.current = null;
    decoderConfiguredRef.current = false;
    awaitingKeyFrameRef.current = true;
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      hiddenPausedRef.current = document.hidden;
      if (!document.hidden) awaitingKeyFrameRef.current = true;
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Non-passive wheel listener so mouse-wheel / trackpad scrolls the Android screen smoothly.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // Alt/Option + wheel sends a two-finger pinch gesture to the phone around the cursor.
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const deltaSep = Math.max(-0.06, Math.min(0.06, -e.deltaY * 0.0014));
        pinchAt(nx, ny, deltaSep);
        return;
      }
      // Ctrl/Cmd + wheel (and macOS trackpad pinch) zooms the desktop view, not the phone.
      if (e.ctrlKey || e.metaKey) {
        const vpEl = viewportElRef.current;
        if (!vpEl) return;
        const vpRect = vpEl.getBoundingClientRect();
        const vp = { w: vpRect.width, h: vpRect.height };
        if (vp.w <= 0 || vp.h <= 0) return;
        const factor = Math.min(1.25, Math.max(0.8, Math.exp(-e.deltaY * 0.0022)));
        const next = zoomMirrorAtPoint({
          zoom: viewZoomRef.current,
          pan: viewPanRef.current,
          factor,
          point: { x: e.clientX - vpRect.left, y: e.clientY - vpRect.top },
          viewport: vp,
          source: dimsRef.current,
        });
        setViewZoom(next.zoom);
        setViewPan(next.pan);
        return;
      }
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      const p = readMirrorPrefs();
      const dir = p.invertScroll ? 1 : -1;
      const scale = p.scrollSensitivity / 30;
      sendControl({
        type: 'scroll',
        has_norm: true,
        nx,
        ny,
        hscroll: Math.max(-16, Math.min(16, dir * e.deltaX * scale)),
        vscroll: Math.max(-16, Math.min(16, dir * e.deltaY * scale)),
      });
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [sendControl, pinchAt]);

  // Attach to the running mirror WebSocket immediately on mount.
  useEffect(() => {
    let cancelled = false;

    const connect = async () => {
      try {
        const st = await fetchMirrorStatus();
        if (cancelled) return;
        setStatus(st);
        if (st.serial) serialRef.current = st.serial;
        if (!st.running) {
          setConnecting(false);
          setErrorText('Mirror session is not running. Start Mirror from USBMode.');
          return;
        }
        if (!('VideoDecoder' in window)) {
          setConnecting(false);
          setErrorText('WebCodecs VideoDecoder is unavailable in this WebView.');
          return;
        }

        const ticket = await mintMirrorWSTicket();
        if (cancelled) return;
        const ws = new WebSocket(`${MIRROR_WS_URL}?ticket=${encodeURIComponent(ticket)}`);
        ws.binaryType = 'arraybuffer';
        wsRef.current = ws;

        const decoder = new VideoDecoder({
          output: (frame: VideoFrame) => {
            const canvas = canvasRef.current;
            if (canvas && !hiddenPausedRef.current) {
              if (dimsRef.current.w !== frame.displayWidth || dimsRef.current.h !== frame.displayHeight) {
                setDims({ w: frame.displayWidth, h: frame.displayHeight });
              }
              if (!rendererRef.current) {
                rendererRef.current = createMirrorRenderer(canvas, sharpnessRef.current);
              }
              rendererRef.current.render(frame);
            }
            frame.close();
          },
          error: (err: DOMException) => {
            awaitingKeyFrameRef.current = true;
            setErrorText(`Video decoder error: ${err.message}`);
          },
        });
        decoderRef.current = decoder;

        ws.onopen = () => {
          setConnecting(false);
          setErrorText(null);
          if (!audioPlayerRef.current) {
            audioPlayerRef.current = new MirrorAudioPlayer();
            audioPlayerRef.current.setMuted(audioMutedRef.current);
          }
          audioPlayerRef.current.resume();
          const prefs = readMirrorPrefs();
          if (prefs.screenOff) {
            ws.send(JSON.stringify({ type: 'display_power', on: false }));
          }
          if (prefs.clipboardSync) {
            clipboardPendingRef.current = true;
            ws.send(JSON.stringify({ type: 'clipboard_get', copy_key: 0 }));
          }
        };

        ws.onmessage = (ev: MessageEvent) => {
          if (!(ev.data instanceof ArrayBuffer)) return;
          const pkt = parseMirrorWSFrame(ev.data);
          if (!pkt) return;
          if (pkt.kind === 5 && pkt.data) {
            if (!audioPlayerRef.current) {
              audioPlayerRef.current = new MirrorAudioPlayer();
              audioPlayerRef.current.setMuted(audioMutedRef.current);
            }
            audioPlayerRef.current.pushPcm(pkt.data);
            return;
          }
          if (pkt.kind === 6 && pkt.data) {
            const text = new TextDecoder().decode(pkt.data);
            const prefs = readMirrorPrefs();
            if ((prefs.clipboardSync || clipboardPendingRef.current) && text) {
              clipboardPendingRef.current = false;
              clipboardLastRef.current = text;
              void writeDesktopClipboardText(text)
                .then(() => {
                  if (prefs.clipboardSync) showToast('Phone clipboard copied to desktop');
                })
                .catch(() => {});
            }
            return;
          }
          if (pkt.kind === 1 && pkt.width && pkt.height) {
            setDims({ w: pkt.width, h: pkt.height });
            return;
          }
          if (pkt.kind === 2 && pkt.data) {
            configBytesRef.current = new Uint8Array(pkt.data);
            const codec = extractH264CodecString(pkt.data);
            try {
              decoder.configure({
                codec,
                hardwareAcceleration: 'prefer-hardware',
                optimizeForLatency: true,
              });
              decoderConfiguredRef.current = true;
              awaitingKeyFrameRef.current = true;
            } catch (err) {
              setErrorText(
                `Unsupported H.264 profile (${codec}): ${err instanceof Error ? err.message : String(err)}`
              );
            }
            return;
          }
          if ((pkt.kind === 3 || pkt.kind === 4) && pkt.data && decoderConfiguredRef.current) {
            if (hiddenPausedRef.current || decoder.state !== 'configured') return;
            const isKey = pkt.kind === 3;
            // Only skip until the next 1-second IDR keyframe if decode backlog grows large;
            // never drop an isolated delta and feed subsequent corrupted deltas.
            if (!isKey && decoder.decodeQueueSize > 10) {
              awaitingKeyFrameRef.current = true;
              return;
            }
            if (!isKey && awaitingKeyFrameRef.current) return;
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
          if (!cancelled) {
            setConnecting(false);
          }
        };
      } catch (err) {
        if (!cancelled) {
          setConnecting(false);
          setErrorText(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void connect();

    const poll = setInterval(() => {
      void fetchMirrorStatus()
        .then((st) => {
          if (cancelled) return;
          setStatus(st);
          if (!st.running) {
            teardown();
            void closeMirrorWindow();
          }
        })
        .catch(() => {});
    }, 2500);

    return () => {
      cancelled = true;
      clearInterval(poll);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      teardown();
    };
  }, [showToast, teardown]);

  // Native drag-and-drop onto the pop-out Mirror window -> push to phone storage & MediaStore scan.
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
            if (!sendingFilesRef.current) setDropActive(true);
          } else if (payload.type === 'leave') {
            setDropActive(false);
          } else if (payload.type === 'drop') {
            setDropActive(false);
            if (payload.paths && payload.paths.length > 0) {
              void uploadPathsRef.current(payload.paths);
            }
          }
        });
        if (!mounted) stop();
        else unlisten = stop;
      } catch {
        // Browser preview uses the HTML5 drag-and-drop handlers below.
      }
    })();
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  const handleToggleScreenOff = async () => {
    const next = !screenOff;
    setScreenOff(next);
    try {
      await setMirrorDisplayPower(!next);
      showToast(next ? 'Phone screen dark' : 'Phone screen on');
    } catch {
      sendControl({ type: 'display_power', on: !next });
    }
  };

  const handleGripPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || dimsRef.current.w <= 0 || dimsRef.current.h <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const isLandscape = dimsRef.current.w > dimsRef.current.h;
    gripDragRef.current = {
      startX: e.screenX,
      startY: e.screenY,
      startH: isLandscape ? landscapeScreenHRef.current : portraitScreenHRef.current,
    };
  };

  const handleGripPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = gripDragRef.current;
    if (!drag || dimsRef.current.w <= 0 || dimsRef.current.h <= 0) return;
    const dy = e.screenY - drag.startY;
    const dx = e.screenX - drag.startX;
    const aspect = dimsRef.current.w / dimsRef.current.h;
    const deltaH = Math.abs(dy) >= Math.abs(dx / aspect) ? dy : dx / aspect;
    applyAspectLockedSize(drag.startH + deltaH);
  };

  const handleGripPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!gripDragRef.current) return;
    gripDragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
  };

  const handleTogglePin = async () => {
    const next = !alwaysOnTop;
    setAlwaysOnTop(next);
    try {
      await setMirrorWindowAlwaysOnTop(next);
      showToast(next ? 'Pinned on top' : 'Unpinned');
    } catch {}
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

  const handleCopyShot = async () => {
    try {
      let blob: Blob | null = null;
      // Prefer full-resolution device pixels (no zoom, CAS or downscale baked in).
      try {
        blob = await captureMirrorScreenshot(serialRef.current);
      } catch {
        blob = null;
      }
      if (!blob) {
        const canvas = canvasRef.current;
        if (canvas && canvas.width > 0 && canvas.height > 0) {
          blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
        }
      }
      if (!blob) throw new Error('Could not capture a screenshot from the phone.');
      if (isTauriRuntime()) {
        const b64 = await blobToBase64(blob);
        await copyPngToNativeClipboard(b64);
        showToast('Screenshot copied to clipboard');
      } else if (navigator.clipboard && 'ClipboardItem' in window) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showToast('Screenshot copied to clipboard');
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSavePng = async () => {
    try {
      const defaultName = `usbmode-screen-${Date.now()}.png`;
      if (isTauriRuntime()) {
        const picked = await pickLocalSaveFile(defaultName);
        if (!picked) return;
        const blob = await captureMirrorScreenshot(serialRef.current);
        const b64 = await blobToBase64(blob);
        const savedPath = await savePngToNativePath(picked, b64);
        const shortName = savedPath.split(/[/\\]/).pop() || defaultName;
        showToast(`Saved ${shortName}`);
      } else {
        const blob = await captureMirrorScreenshot(serialRef.current);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = defaultName;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`Downloaded ${defaultName}`);
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopAndClose = async () => {
    if (screenOff) {
      try {
        await setMirrorDisplayPower(true);
      } catch {}
    }
    teardown();
    try {
      await stopMirrorSession();
    } catch {}
    await closeMirrorWindow();
  };

  const emitTouch = (
    action: number,
    e: React.PointerEvent<HTMLCanvasElement>,
    pointerId: number
  ) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    sendControl({
      type: 'touch',
      action,
      has_norm: true,
      nx,
      ny,
      pressure: action === 1 ? 0 : 1,
      pointer_id: pointerId,
    });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const canvas = e.currentTarget;
    canvas.focus();
    audioPlayerRef.current?.resume();
    // Hand tool (or Alt/Option + drag) pans the zoomed desktop view instead of touching the phone.
    if (panModeRef.current || e.altKey) {
      if (viewZoomRef.current <= 1) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      panDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startPan: viewPanRef.current,
      };
      return;
    }
    if (activePointersRef.current.has(e.pointerId)) return;
    canvas.setPointerCapture(e.pointerId);
    const pointerId = nextPointerIdRef.current;
    nextPointerIdRef.current -= 1;
    if (nextPointerIdRef.current < -90) nextPointerIdRef.current = -2;
    activePointersRef.current.set(e.pointerId, pointerId);
    emitTouch(0, e, pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = panDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      const fit = computeFitSize(viewportRef.current, dimsRef.current);
      const next = clampMirrorPan(
        {
          x: drag.startPan.x + (e.clientX - drag.startX),
          y: drag.startPan.y + (e.clientY - drag.startY),
        },
        { w: fit.w * viewZoomRef.current, h: fit.h * viewZoomRef.current },
        viewportRef.current
      );
      setViewPan(next);
      return;
    }
    const pointerId = activePointersRef.current.get(e.pointerId);
    if (pointerId === undefined) return;
    emitTouch(2, e, pointerId);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = panDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      panDragRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {}
      return;
    }
    const pointerId = activePointersRef.current.get(e.pointerId);
    if (pointerId === undefined) return;
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size === 0) nextPointerIdRef.current = -2;
    emitTouch(1, e, pointerId);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
  };

  const sendKeyTap = (keycode: number) => {
    sendControl({ type: 'key', action: 0, keycode, repeat: 0, meta_state: 0 });
    sendControl({ type: 'key', action: 1, keycode, repeat: 0, meta_state: 0 });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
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

  const filteredApps = apps.filter((a) => {
    const q = appSearch.trim().toLowerCase();
    if (!q) return true;
    return a.name.toLowerCase().includes(q) || a.package.toLowerCase().includes(q);
  });

  return (
    <div
      className="relative flex h-screen w-screen items-start gap-2 overflow-hidden bg-transparent p-2 text-slate-100 select-none"
      onDragOver={(e) => {
        if (isTauriRuntime()) return;
        e.preventDefault();
        if (!sendingFilesRef.current) setDropActive(true);
      }}
      onDragLeave={(e) => {
        if (isTauriRuntime()) return;
        e.preventDefault();
        setDropActive(false);
      }}
      onDrop={(e) => {
        if (isTauriRuntime()) return;
        e.preventDefault();
        setDropActive(false);
        const files = Array.from(e.dataTransfer.files || []);
        if (files.length > 0) void uploadLocalFiles(files);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length > 0) void uploadLocalFiles(files);
        }}
      />
      {/* Curved Floating Phone Bezel (ApowerMirror style — truly rounded, no device name) */}
      <div className="relative flex h-full min-w-0 flex-1 flex-col rounded-[32px] bg-[#0e1118] px-2 pt-2 pb-1.5 shadow-[0_14px_36px_rgba(0,0,0,0.65)] ring-1 ring-white/15">
        {dropActive && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-[32px] bg-emerald-500/20 backdrop-blur-[2px]">
            <div className="rounded-xl bg-slate-900/95 px-4 py-3 text-center shadow-lg ring-1 ring-emerald-500/40">
              <p className="text-xs font-semibold text-emerald-400">Drop files to add to phone</p>
              <p className="mt-0.5 text-[10px] text-slate-300">
                {mirrorDestLabel(readMirrorPrefs().sendDest)}
              </p>
              <p className="mt-0.5 text-[10px] text-slate-400">
                Original quality → appears in Files, Gallery &amp; TikTok picker
              </p>
            </div>
          </div>
        )}

        {/* Top Phone Speaker Bezel — Drag Handle */}
        <div
          data-tauri-drag-region
          className="flex h-5 shrink-0 cursor-grab items-center justify-center active:cursor-grabbing"
          title="Drag to move phone window"
        >
          <div data-tauri-drag-region className="h-1 w-14 rounded-full bg-white/15" />
        </div>

        {/* Transient Toast / Warning */}
        {toast && (
          <div className="mb-1 flex shrink-0 items-center justify-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-1 text-[10px] font-medium text-emerald-300">
            <Check className="h-3 w-3" />
            <span>{toast}</span>
          </div>
        )}
        {(errorText || status.warning) && (
          <div className="mb-1 flex shrink-0 items-start gap-1.5 rounded-lg bg-amber-500/15 px-2 py-1 text-[10px] text-amber-200">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />
            <span className="min-w-0 flex-1 break-words">{errorText || status.warning}</span>
            <button
              type="button"
              onClick={() => {
                setErrorText(null);
                setStatus((prev) => ({ ...prev, warning: undefined }));
              }}
              className="shrink-0 rounded p-0.5 text-amber-300/80 hover:bg-amber-500/20 hover:text-amber-100"
              aria-label="Dismiss message"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {sendingFiles && (
          <div className="mb-1 flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-sky-500/15 px-2 py-1 text-[10px] font-medium text-sky-300">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
            <span className="truncate">{sendingFiles}</span>
          </div>
        )}

        {/* Edge-to-Edge Live Phone Display (fills 100% of curved screen area) */}
        <main
          ref={viewportElRef}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-[22px] bg-black ring-1 ring-white/10"
        >
          {connecting && dims.w === 0 && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-emerald-400" />
              <span>Connecting...</span>
            </div>
          )}
          {viewZoom > 1.01 && (
            <button
              type="button"
              onClick={handleFitView}
              className="absolute top-2 left-2 z-10 rounded-lg bg-black/65 px-2 py-1 text-[10px] font-medium text-slate-200 backdrop-blur-xs hover:bg-black/85 hover:text-emerald-400"
              title="Reset zoom to fit (⌘/Ctrl+0)"
            >
              {Math.round(viewZoom * 100)}% · Fit
            </button>
          )}
          <canvas
            ref={canvasRef}
            tabIndex={0}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onKeyDown={handleKeyDown}
            className="focus:outline-none"
            style={{
              touchAction: 'none',
              position: 'absolute',
              width: canvasWidth > 0 ? `${canvasWidth}px` : '100%',
              height: canvasHeight > 0 ? `${canvasHeight}px` : '100%',
              left: canvasWidth > 0 ? `${canvasLeft}px` : 0,
              top: canvasHeight > 0 ? `${canvasTop}px` : 0,
              cursor: panMode && viewZoom > 1 ? 'grab' : 'pointer',
            }}
            aria-label="Live Android screen — click, drag, scroll, or type to control"
          />
        </main>

        {/* Bottom Phone Navigation Chin */}
        <footer className="relative mt-1 flex h-8 shrink-0 items-center justify-around px-6">
          <button
            type="button"
            onClick={() => {
              sendControl({ type: 'back', action: 0 });
              sendControl({ type: 'back', action: 1 });
            }}
            title="Back / Wake"
            className="rounded-lg px-3 py-1 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
            aria-label="Back"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => sendKeyTap(3)}
            title="Home"
            className="rounded-lg px-3 py-1 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
            aria-label="Home"
          >
            <Circle className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => sendKeyTap(187)}
            title="Recents"
            className="rounded-lg px-3 py-1 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
            aria-label="Recents"
          >
            <Square className="h-3.5 w-3.5" />
          </button>

          {/* Proportional Bottom-Right Resize Grip */}
          <div
            onPointerDown={handleGripPointerDown}
            onPointerMove={handleGripPointerMove}
            onPointerUp={handleGripPointerUp}
            onPointerCancel={handleGripPointerUp}
            title="Drag to resize proportionally"
            className="absolute right-1.5 bottom-1 flex h-4 w-4 cursor-nwse-resize items-end justify-end rounded-br-xl text-white/30 transition-colors hover:text-emerald-400"
            aria-label="Resize mirror window proportionally"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path d="M9 1L1 9M9 5L5 9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </div>
        </footer>
      </div>

      {/* Detached Floating Side Control Pill (ApowerMirror style — collapsible) */}
      <aside className="mt-4 flex shrink-0 items-center">
        {sidebarOpen ? (
          <div className="flex max-h-[calc(100vh-2rem)] flex-col items-center gap-1 overflow-y-auto rounded-2xl bg-[#141926]/95 p-1.5 shadow-[0_10px_28px_rgba(0,0,0,0.55)] ring-1 ring-white/15 backdrop-blur-md">
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              title="Collapse side controls"
              className="rounded-lg p-1 text-slate-400 transition-colors hover:bg-white/10 hover:text-white"
              aria-label="Collapse side controls"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <div className="h-px w-5 bg-white/10" />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={sendingFiles !== null}
              title="Send files to phone storage (or drag & drop anywhere on this window)"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-emerald-400 disabled:opacity-40"
              aria-label="Send files to phone"
            >
              <Upload className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void sendDesktopClipboardToPhone()}
              title="Send PC clipboard to phone (⌘/Ctrl+Shift+V)"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-emerald-400"
              aria-label="Send PC clipboard to phone"
            >
              <Clipboard className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={toggleAudioMute}
              title={audioMuted ? 'Unmute phone audio playback on PC' : 'Mute phone audio playback on PC'}
              className={`rounded-lg p-1.5 transition-colors ${
                audioMuted
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'text-slate-300 hover:bg-white/10 hover:text-emerald-400'
              }`}
              aria-label={audioMuted ? 'Unmute phone audio' : 'Mute phone audio'}
              aria-pressed={audioMuted}
            >
              {audioMuted ? <VolumeX className="h-3.5 w-3.5" /> : <AudioLines className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => {
                setAppsOpen((v) => {
                  const next = !v;
                  if (next) {
                    setHelpOpen(false);
                    setAdjustOpen(false);
                    if (apps.length === 0) void loadApps();
                  }
                  return next;
                });
              }}
              title="Open app on phone"
              className={`rounded-lg p-1.5 transition-colors ${
                appsOpen
                  ? 'bg-emerald-500/25 text-emerald-400'
                  : 'text-slate-300 hover:bg-white/10 hover:text-emerald-400'
              }`}
              aria-label="Quick app launcher"
              aria-pressed={appsOpen}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setHelpOpen((v) => {
                  const next = !v;
                  if (next) {
                    setAppsOpen(false);
                    setAdjustOpen(false);
                  }
                  return next;
                });
              }}
              title="Keyboard shortcuts & gestures help"
              className={`rounded-lg p-1.5 transition-colors ${
                helpOpen
                  ? 'bg-emerald-500/25 text-emerald-400'
                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
              aria-label="Keyboard shortcuts help"
              aria-pressed={helpOpen}
            >
              <Keyboard className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setAdjustOpen((v) => { const next = !v; if (next) { setAppsOpen(false); setHelpOpen(false); } return next; })}
              title="Text sharpness"
              className={`rounded-lg p-1.5 transition-colors ${
                adjustOpen
                  ? 'bg-emerald-500/25 text-emerald-400'
                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
              aria-label="Text sharpness"
              aria-pressed={adjustOpen}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void handleTogglePin()}
              title={alwaysOnTop ? 'Unpin window' : 'Pin above other windows'}
              className={`rounded-lg p-1.5 transition-colors ${
                alwaysOnTop
                  ? 'bg-emerald-500/25 text-emerald-400'
                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
              aria-label="Pin always on top"
            >
              <Pin className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void handleCopyShot()}
              title="Copy screenshot to clipboard"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-emerald-400"
              aria-label="Copy screenshot"
            >
              <Camera className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void handleSavePng()}
              title="Save full-resolution PNG"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-emerald-400"
              aria-label="Save PNG screenshot"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void handleToggleScreenOff()}
              title="Turn physical phone screen off (mirror stays live)"
              className={`rounded-lg p-1.5 transition-colors ${
                screenOff
                  ? 'bg-indigo-500/25 text-indigo-300'
                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
              aria-label="Toggle phone screen off"
            >
              <Moon className="h-3.5 w-3.5" />
            </button>
            <div className="h-px w-5 bg-white/10" />
            <button
              type="button"
              onClick={() => setPanMode((v) => !v)}
              disabled={viewZoom <= 1}
              title={
                viewZoom <= 1
                  ? 'Zoom in first to pan the view'
                  : panMode
                    ? 'Hand tool ON — drag to pan view (or hold Alt/Option and drag)'
                    : 'Hand tool — drag to pan view (or hold Alt/Option and drag)'
              }
              className={`rounded-lg p-1.5 transition-colors disabled:opacity-35 ${
                panMode && viewZoom > 1
                  ? 'bg-emerald-500/25 text-emerald-400'
                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
              aria-label="Hand tool to pan zoomed view"
              aria-pressed={panMode}
            >
              <Hand className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => applyZoomFactor(0.8)}
              disabled={viewZoom <= 1}
              title={`Zoom view out (${Math.round(viewZoom * 100)}%) — ⌘/Ctrl + −`}
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-emerald-400 disabled:opacity-35"
              aria-label="Zoom view out"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => applyZoomFactor(1.25)}
              title={`Zoom view in (${Math.round(viewZoom * 100)}%) — ⌘/Ctrl + + or ⌘/Ctrl + scroll`}
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-emerald-400"
              aria-label="Zoom view in"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleOneToOneView}
              title="1:1 native pixel view — ⌘/Ctrl + 1"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-emerald-400"
              aria-label="Native pixel 1:1 view"
            >
              <Ratio className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleFitView}
              title="Fit phone to window — ⌘/Ctrl + 0"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
              aria-label="Fit view to window"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
            <div className="h-px w-5 bg-white/10" />
            <button
              type="button"
              onClick={() => sendControl({ type: 'rotate' })}
              title="Rotate screen"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
              aria-label="Rotate screen"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => sendKeyTap(24)}
              title="Volume Up"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
              aria-label="Volume Up"
            >
              <Volume2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => sendKeyTap(25)}
              title="Volume Down"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
              aria-label="Volume Down"
            >
              <Volume1 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => sendKeyTap(26)}
              title="Power / Wake"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
              aria-label="Power"
            >
              <Power className="h-3.5 w-3.5" />
            </button>
            <div className="h-px w-5 bg-white/10" />
            <button
              type="button"
              onClick={() => void handleStopAndClose()}
              title="Stop mirror & close window"
              className="rounded-lg p-1.5 text-rose-400 transition-colors hover:bg-rose-500/20"
              aria-label="Stop mirror and close"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            title="Show side controls"
            className="flex h-12 w-4 items-center justify-center rounded-xl bg-[#141926]/90 text-slate-300 shadow-md ring-1 ring-white/15 hover:text-white"
            aria-label="Show side controls"
          >
            <ChevronLeft className="h-3 w-3" />
          </button>
        )}
      </aside>

      {helpOpen && (
        <div className="absolute top-12 right-14 z-30 w-72 rounded-2xl border border-white/10 bg-[#141926]/95 p-3 text-xs text-slate-100 shadow-2xl backdrop-blur-md">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">Shortcuts &amp; gestures</span>
            <button
              type="button"
              onClick={() => setHelpOpen(false)}
              className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
              aria-label="Close shortcut help"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <div className="mt-2 space-y-1.5 text-[11px] leading-relaxed text-slate-300">
            <p><b className="text-slate-100">Click / drag</b> — tap, swipe, drag on phone</p>
            <p><b className="text-slate-100">Wheel</b> — scroll phone</p>
            <p><b className="text-slate-100">Alt/Option + wheel</b> — pinch phone (two-finger zoom)</p>
            <p><b className="text-slate-100">⌘/Ctrl + wheel</b> — zoom desktop view</p>
            <p><b className="text-slate-100">⌘/Ctrl + + / −</b> — zoom view in/out</p>
            <p><b className="text-slate-100">⌘/Ctrl + 0</b> — fit phone to window</p>
            <p><b className="text-slate-100">⌘/Ctrl + 1</b> — 1:1 native pixel view</p>
            <p><b className="text-slate-100">Alt/Option + drag</b> (or Hand tool) — pan zoomed view</p>
            <p><b className="text-slate-100">⌘/Ctrl + Shift + V</b> — send PC clipboard to phone</p>
            <p><b className="text-slate-100">Typing / Enter / Esc / arrows</b> — send keys &amp; text to phone</p>
            <p><b className="text-slate-100">Drop files</b> — add files to phone storage</p>
          </div>
        </div>
      )}

      {appsOpen && (
        <div className="absolute top-12 right-14 z-30 flex max-h-[70vh] w-64 flex-col rounded-2xl border border-white/10 bg-[#141926]/95 p-3 text-xs text-slate-100 shadow-2xl backdrop-blur-md">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">Open app on phone</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void loadApps()}
                disabled={appsLoading}
                className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white disabled:opacity-40"
                title="Refresh app list"
                aria-label="Refresh app list"
              >
                <RefreshCw className={`h-3 w-3 ${appsLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => setAppsOpen(false)}
                className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                aria-label="Close app launcher"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
          <div className="subtle-surface mt-2 flex items-center gap-1.5 rounded-lg px-2 py-1">
            <Search className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
            <input
              type="text"
              value={appSearch}
              onChange={(e) => setAppSearch(e.target.value)}
              placeholder="Search apps..."
              className="w-full bg-transparent text-[11px] text-slate-100 focus:outline-none"
            />
          </div>
          <div className="mt-2 min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {appsLoading && apps.length === 0 ? (
              <div className="flex items-center justify-center gap-1.5 py-4 text-[11px] text-slate-400">
                <Loader2 className="h-3 w-3 animate-spin" /> Loading phone apps...
              </div>
            ) : filteredApps.length === 0 ? (
              <p className="py-4 text-center text-[11px] text-slate-400">No matching apps.</p>
            ) : (
              filteredApps.map((app) => (
                <button
                  key={app.package}
                  type="button"
                  onClick={() => void launchApp(app.package, app.name)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-white/10"
                  title={app.package}
                >
                  <span className="truncate text-[11px] font-medium">{app.name}</span>
                  <span className="shrink-0 text-[9px] text-slate-500">Open</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {adjustOpen && (
        <div className="absolute top-12 right-14 z-30 w-52 rounded-2xl border border-white/10 bg-[#141926]/95 p-3 text-xs text-slate-100 shadow-2xl backdrop-blur-md">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">Text sharpness</span>
            <button
              type="button"
              onClick={() => setAdjustOpen(false)}
              className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
              aria-label="Close sharpness panel"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={sharpness}
              onChange={(e) => updateSharpness(Number(e.target.value))}
              className="w-full accent-emerald-500"
              aria-label="Text sharpness"
            />
            <span className="w-9 shrink-0 text-right font-mono text-[11px] text-slate-400 tabular-nums">
              {Math.round(sharpness * 100)}%
            </span>
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-slate-400">
            <span>Natural</span>
            <button
              type="button"
              onClick={() => updateSharpness(0.35)}
              className="hover:text-emerald-400"
            >
              Reset 35%
            </button>
            <span>Sharp</span>
          </div>
          <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
            Applies live to text edges. Also available in the main Mirror Settings.
          </p>
        </div>
      )}
    </div>
  );
}
