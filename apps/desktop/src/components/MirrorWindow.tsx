import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Circle,
  Download,
  Loader2,
  Moon,
  Pin,
  Power,
  RotateCw,
  Square,
  Volume1,
  Volume2,
  X,
} from 'lucide-react';
import {
  closeMirrorWindow,
  copyPngToNativeClipboard,
  isTauriRuntime,
  pickLocalSaveFile,
  pushLocalPaths,
  resizeMirrorWindow,
  savePngToNativePath,
  setMirrorWindowAlwaysOnTop,
} from '../api';
import {
  MIRROR_WS_URL,
  captureMirrorScreenshot,
  extractH264CodecString,
  fetchMirrorStatus,
  mintMirrorWSTicket,
  parseMirrorWSFrame,
  scanDeviceMediaFile,
  setMirrorDisplayPower,
  stopMirrorSession,
  type MirrorStatus,
} from '../mirrorApi';

const SETTINGS_STORAGE_KEY = 'usbmode.mirror.settings.v1';

interface StoredMirrorPrefs {
  screenOff: boolean;
  scrollSensitivity: number;
  invertScroll: boolean;
  sendDest: string;
}

function readMirrorPrefs(): StoredMirrorPrefs {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return {
        screenOff: false,
        scrollSensitivity: 1.0,
        invertScroll: false,
        sendDest: '/storage/emulated/0/DCIM/Camera',
      };
    }
    const p = JSON.parse(raw) as Partial<StoredMirrorPrefs>;
    return {
      screenOff: p.screenOff === true,
      scrollSensitivity:
        typeof p.scrollSensitivity === 'number' && p.scrollSensitivity >= 0.5 && p.scrollSensitivity <= 3.0
          ? p.scrollSensitivity
          : 1.0,
      invertScroll: p.invertScroll === true,
      sendDest:
        typeof p.sendDest === 'string' && p.sendDest.startsWith('/storage/emulated/0/')
          ? p.sendDest
          : '/storage/emulated/0/DCIM/Camera',
    };
  } catch {
    return {
      screenOff: false,
      scrollSensitivity: 1.0,
      invertScroll: false,
      sendDest: '/storage/emulated/0/DCIM/Camera',
    };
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

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configBytesRef = useRef<Uint8Array | null>(null);
  const decoderConfiguredRef = useRef(false);
  const awaitingKeyFrameRef = useRef(true);
  const hiddenPausedRef = useRef(false);
  const pointerDownRef = useRef(false);
  const serialRef = useRef<string>(
    new URLSearchParams(window.location.search).get('serial') || ''
  );
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Enable true transparent window background for curved phone bezel + detached floating side pill.
  useEffect(() => {
    document.documentElement.classList.add('mirror-transparent');
    return () => document.documentElement.classList.remove('mirror-transparent');
  }, []);

  // Automatically snap window width to match the phone's exact aspect ratio (portrait or landscape)
  // whenever dimensions or sidebar state change — eliminates side black bars completely.
  useEffect(() => {
    if (dims.w <= 0 || dims.h <= 0 || !isTauriRuntime()) return;
    const isLandscape = dims.w > dims.h;
    const targetScreenH = isLandscape ? 380 : Math.min(720, Math.max(540, window.innerHeight - OUTER_PAD - BEZEL_CHROME_Y));
    const targetScreenW = Math.round((targetScreenH * dims.w) / dims.h);
    const sideW = sidebarOpen ? SIDEBAR_OPEN_W : SIDEBAR_CLOSED_W;
    const totalW = targetScreenW + BEZEL_PAD_X + sideW + OUTER_PAD;
    const totalH = targetScreenH + BEZEL_CHROME_Y + OUTER_PAD;
    void resizeMirrorWindow(totalW, totalH);
  }, [dims.w, dims.h, sidebarOpen]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2400);
  }, []);

  const sendControl = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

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
  }, [sendControl]);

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
              if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                canvas.width = frame.displayWidth;
                canvas.height = frame.displayHeight;
                setDims({ w: frame.displayWidth, h: frame.displayHeight });
              }
              const ctx = canvas.getContext('2d');
              if (ctx) ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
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
          if (readMirrorPrefs().screenOff) {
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
  }, [teardown]);

  // Native drag-and-drop onto the pop-out Mirror window -> push to phone & MediaStore scan.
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
            setDropActive(true);
          } else if (payload.type === 'leave') {
            setDropActive(false);
          } else if (payload.type === 'drop') {
            setDropActive(false);
            if (payload.paths && payload.paths.length > 0) {
              const targetDir = readMirrorPrefs().sendDest;
              const serial = serialRef.current;
              void pushLocalPaths(payload.paths, targetDir, serial)
                .then(async ({ uploaded, failed }) => {
                  for (const item of uploaded) {
                    if (item.remote_path) await scanDeviceMediaFile(item.remote_path, serial);
                  }
                  if (uploaded.length > 0) {
                    showToast(`Sent ${uploaded.length} file(s)`);
                  }
                  if (failed.length > 0) setErrorText(failed[0].error);
                })
                .catch((err) => setErrorText(err instanceof Error ? err.message : String(err)));
            }
          }
        });
        if (!mounted) stop();
        else unlisten = stop;
      } catch {}
    })();
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [showToast]);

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
      const canvas = canvasRef.current;
      if (canvas && canvas.width > 0 && canvas.height > 0) {
        blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      }
      if (!blob) blob = await captureMirrorScreenshot(serialRef.current);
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

  const emitTouch = (action: number, e: React.PointerEvent<HTMLCanvasElement>) => {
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
    });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    pointerDownRef.current = true;
    emitTouch(0, e);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointerDownRef.current) return;
    emitTouch(2, e);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointerDownRef.current) return;
    pointerDownRef.current = false;
    emitTouch(1, e);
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

  return (
    <div className="relative flex h-screen w-screen items-start gap-2 overflow-hidden bg-transparent p-2 text-slate-100 select-none">
      {/* Curved Floating Phone Bezel (ApowerMirror style — truly rounded, no device name) */}
      <div className="relative flex h-full min-w-0 flex-1 flex-col rounded-[32px] bg-[#0e1118] px-2 pt-2 pb-1.5 shadow-[0_14px_36px_rgba(0,0,0,0.65)] ring-1 ring-white/15">
        {dropActive && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-[32px] bg-emerald-500/20 backdrop-blur-[2px]">
            <div className="rounded-xl bg-slate-900/95 px-4 py-3 text-center shadow-lg ring-1 ring-emerald-500/40">
              <p className="text-xs font-semibold text-emerald-400">Drop to send to phone</p>
              <p className="mt-0.5 text-[10px] text-slate-400">Original quality + MediaStore scan</p>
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

        {/* Edge-to-Edge Live Phone Display (fills 100% of curved screen area) */}
        <main className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-[22px] bg-black ring-1 ring-white/10">
          {connecting && dims.w === 0 && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-emerald-400" />
              <span>Connecting...</span>
            </div>
          )}
          <canvas
            ref={canvasRef}
            tabIndex={0}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onKeyDown={handleKeyDown}
            className="h-full w-full cursor-pointer focus:outline-none"
            style={{ touchAction: 'none' }}
            aria-label="Live Android screen — click, drag, scroll, or type to control"
          />
        </main>

        {/* Bottom Phone Navigation Chin */}
        <footer className="mt-1 flex h-8 shrink-0 items-center justify-around px-6">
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
        </footer>
      </div>

      {/* Detached Floating Side Control Pill (ApowerMirror style — collapsible) */}
      <aside className="mt-8 flex shrink-0 items-center">
        {sidebarOpen ? (
          <div className="flex flex-col items-center gap-1 rounded-2xl bg-[#141926]/95 p-1.5 shadow-[0_10px_28px_rgba(0,0,0,0.55)] ring-1 ring-white/15 backdrop-blur-md">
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
    </div>
  );
}
