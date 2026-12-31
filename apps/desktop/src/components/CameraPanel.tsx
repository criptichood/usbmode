import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Loader2,
  Play,
  RefreshCw,
  Smartphone,
  Square,
  Video,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  defaultCameraCaptureDirs,
  isTauriRuntime,
  openLocalFolder,
  pickLocalFolder,
  revealInFinder,
  saveCaptureFile,
} from '../api';
import {
  CAMERA_GALLERY_KEY,
  FPS_OPTIONS,
  MAX_CAMERA_GALLERY,
  RESOLUTION_OPTIONS,
  formatMediaDuration,
  joinLocalPath,
  loadCameraCaptureDirs,
  loadCameraGallery,
  loadCameraPrefs,
  photoFilename,
  saveCameraCaptureDir,
  saveCameraGallery,
  saveCameraPrefs,
  uniqueFilename,
  videoFilename,
  type CameraCapture,
  type CameraCaptureDirs,
  type CameraPrefs,
} from '../cameraMedia';
import {
  MIRROR_WS_URL,
  extractH264CodecString,
  fetchMirrorStatus,
  listMirrorCameras,
  mintMirrorWSTicket,
  parseMirrorWSFrame,
  startMirrorRecording,
  startMirrorSession,
  stopMirrorRecording,
  stopMirrorSession,
  type MirrorCameraInfo,
} from '../mirrorApi';
import { createMirrorRenderer, type MirrorRenderer } from '../mirrorRenderer';
import type { AndroidDevice } from '../types';
import { CameraGallery } from './CameraGallery';
import { CustomSelect } from './CustomSelect';

interface CameraPanelProps {
  device?: AndroidDevice;
  devices: AndroidDevice[];
  onSelectDevice: (serial: string) => void;
  onError: (message: string, code?: string) => void;
}

type PreviewState = 'idle' | 'starting' | 'connecting' | 'connected' | 'error';
type Notice = { tone: 'ok' | 'error'; text: string } | null;

function facingLabel(facing: string): string {
  const lower = facing.toLowerCase();
  if (lower.includes('front')) return 'Front';
  if (lower.includes('back')) return 'Rear';
  if (lower.includes('external')) return 'External';
  return facing ? facing.charAt(0).toUpperCase() + facing.slice(1) : 'Phone';
}

function blobToBase64(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function CameraPanel({ device, devices, onSelectDevice, onError }: CameraPanelProps) {
  const [prefs, setPrefs] = useState<CameraPrefs>(loadCameraPrefs);
  const [cameras, setCameras] = useState<MirrorCameraInfo[]>([]);
  const [camerasLoading, setCamerasLoading] = useState(false);
  const [captureDirs, setCaptureDirs] = useState<CameraCaptureDirs>(loadCameraCaptureDirs);
  const [gallery, setGallery] = useState<CameraCapture[]>(loadCameraGallery);
  const [cameraOn, setCameraOn] = useState(false);
  const [previewState, setPreviewState] = useState<PreviewState>('idle');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewDims, setPreviewDims] = useState({ w: 0, h: 0 });
  const [sessionKey, setSessionKey] = useState(0);
  const [activeLensLabel, setActiveLensLabel] = useState('Phone camera');
  const [streamOpen, setStreamOpen] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [cameraZoom, setCameraZoom] = useState(1);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingBusy, setRecordingBusy] = useState(false);
  const [recordingElapsed, setRecordingElapsed] = useState(0);

  const cameraZoomRef = useRef(1);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<MirrorRenderer | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configBytesRef = useRef<Uint8Array | null>(null);
  const decoderConfiguredRef = useRef(false);
  const awaitingKeyFrameRef = useRef(true);
  const connectedOnceRef = useRef(false);
  const sessionStartedRef = useRef(false);
  const startSeqRef = useRef(0);
  const previewDimsRef = useRef({ w: 0, h: 0 });
  const captureDirsRef = useRef(captureDirs);
  const galleryRef = useRef(gallery);
  const recordingRef = useRef(false);
  const recordingStartedAtRef = useRef(0);
  const recordingPathRef = useRef('');
  const finishRecordingRef = useRef<(() => Promise<void>) | null>(null);

  captureDirsRef.current = captureDirs;
  galleryRef.current = gallery;
  previewDimsRef.current = previewDims;

  const updatePrefs = useCallback((patch: Partial<CameraPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveCameraPrefs(next);
      return next;
    });
  }, []);

  const addGalleryItem = useCallback((item: CameraCapture) => {
    setGallery((prev) => {
      const next = [item, ...prev].slice(0, MAX_CAMERA_GALLERY);
      saveCameraGallery(next);
      return next;
    });
  }, []);

  const refreshCameras = useCallback(async () => {
    if (!device || device.state !== 'device') {
      setCameras([]);
      return;
    }
    setCamerasLoading(true);
    try {
      const list = await listMirrorCameras(device.serial);
      setCameras(list);
    } catch {
      // Best-effort lens list (Android < 12 / OEM restriction); camera start reports errors.
      setCameras([]);
    } finally {
      setCamerasLoading(false);
    }
  }, [device]);

  useEffect(() => {
    setCameras([]);
    void refreshCameras();
  }, [refreshCameras]);

  const ensureCaptureDirs = useCallback(async (): Promise<CameraCaptureDirs> => {
    let photos = captureDirsRef.current.photos;
    let videos = captureDirsRef.current.videos;
    if (!isTauriRuntime() || (photos && videos)) {
      return { photos, videos };
    }
    try {
      const defaults = await defaultCameraCaptureDirs();
      let changed = false;
      if (!photos && defaults.photos) {
        photos = defaults.photos;
        saveCameraCaptureDir('photos', photos);
        changed = true;
      }
      if (!videos && defaults.videos) {
        videos = defaults.videos;
        saveCameraCaptureDir('videos', videos);
        changed = true;
      }
      if (changed) {
        const next = { photos, videos };
        captureDirsRef.current = next;
        setCaptureDirs(next);
      }
    } catch {
      // Best-effort resolution; save actions surface a missing-folder error.
    }
    return { photos, videos };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    if (captureDirsRef.current.photos && captureDirsRef.current.videos) return;
    void ensureCaptureDirs();
  }, [ensureCaptureDirs]);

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
        // ignore
      }
      decoderRef.current = null;
    }
    if (rendererRef.current) {
      rendererRef.current.dispose();
      rendererRef.current = null;
    }
    configBytesRef.current = null;
    decoderConfiguredRef.current = false;
    awaitingKeyFrameRef.current = true;
    connectedOnceRef.current = false;
  }, []);

  const finishRecording = useCallback(async () => {
    if (!recordingRef.current) return;
    const startedAt = recordingStartedAtRef.current || Date.now();
    const plannedPath = recordingPathRef.current;
    recordingRef.current = false;
    recordingStartedAtRef.current = 0;
    recordingPathRef.current = '';
    setRecording(false);
    setRecordingElapsed(0);
    setRecordingBusy(true);
    try {
      const result = await stopMirrorRecording();
      const path = result.path || plannedPath;
      const name = path.split(/[/\\]/).pop() || videoFilename(new Date(startedAt));
      const durationMs = result.duration_ms || Math.max(0, Date.now() - startedAt);
      const hasAudio = result.has_audio === true;
      addGalleryItem({
        id: `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        kind: 'video',
        name,
        path,
        createdAt: startedAt,
        size: result.bytes || undefined,
        durationMs,
        width: result.width,
        height: result.height,
        hasAudio,
      });
      const audioLabel = hasAudio ? ' with phone audio' : ' (silent)';
      setNotice({ tone: 'ok', text: `Video saved${audioLabel} · ${path}` });
    } catch (err) {
      setNotice({ tone: 'error', text: `Could not save video: ${errorText(err)}` });
    } finally {
      setRecordingBusy(false);
    }
  }, [addGalleryItem]);

  useEffect(() => {
    finishRecordingRef.current = finishRecording;
  }, [finishRecording]);

  const stopCamera = useCallback(async () => {
    startSeqRef.current += 1;
    if (recordingRef.current) {
      await finishRecordingRef.current?.();
    }
    teardownStream();
    setStreamOpen(false);
    setTorchOn(false);
    cameraZoomRef.current = 1;
    setCameraZoom(1);
    setCameraOn(false);
    setPreviewState('idle');
    setPreviewError(null);
    setPreviewDims({ w: 0, h: 0 });
    if (sessionStartedRef.current) {
      sessionStartedRef.current = false;
      try {
        await stopMirrorSession();
      } catch {
        // Session may already have ended.
      }
    }
  }, [teardownStream]);

  // Stop the camera session if the Camera tab unmounts / app closes.
  useEffect(() => {
    return () => {
      startSeqRef.current += 1;
      teardownStream();
      for (const item of galleryRef.current) {
        if (item.url) URL.revokeObjectURL(item.url);
      }
      const hadRecording = recordingRef.current;
      const hadSession = sessionStartedRef.current;
      recordingRef.current = false;
      sessionStartedRef.current = false;
      if (hadRecording || hadSession) {
        void (async () => {
          if (hadRecording) {
            try {
              await stopMirrorRecording();
            } catch {
              // Best-effort finalize on unmount.
            }
          }
          if (hadSession) {
            void stopMirrorSession().catch(() => {});
          }
        })();
      }
    };
  }, [teardownStream]);

  const startCamera = useCallback(
    async (overridePrefs?: CameraPrefs, overrideDevice?: AndroidDevice) => {
      const usePrefs = overridePrefs ?? prefs;
      const targetDevice = overrideDevice ?? device;
      if (!targetDevice || targetDevice.state !== 'device') {
        onError('Connect an authorized Android phone via USB to use its camera.', 'NO_DEVICE');
        return;
      }
      if (recordingRef.current) {
        await finishRecordingRef.current?.();
      }
      const seq = ++startSeqRef.current;
      setCameraOn(true);
      setPreviewState('starting');
      setPreviewError(null);
      setPreviewDims({ w: 0, h: 0 });
      setStreamOpen(false);
      setTorchOn(false);
      setNotice(null);
      cameraZoomRef.current = 1;
      setCameraZoom(1);
      connectedOnceRef.current = false;
      const selectedCam = cameras.find((c) => c.id === usePrefs.cameraID);
      setActiveLensLabel(
        selectedCam
          ? `${facingLabel(selectedCam.facing)} camera (id ${selectedCam.id})`
          : usePrefs.cameraID
            ? `Camera ${usePrefs.cameraID}`
            : 'Default phone camera'
      );
      try {
        // Switching lens while already running: tear down the current session first.
        if (sessionStartedRef.current) {
          sessionStartedRef.current = false;
          teardownStream();
          await stopMirrorSession().catch(() => {});
          if (seq !== startSeqRef.current) return;
        }
        const current = await fetchMirrorStatus();
        if (seq !== startSeqRef.current) return;
        if (current.running) {
          if (current.video_source === 'camera') {
            sessionStartedRef.current = true;
            await stopMirrorSession();
            sessionStartedRef.current = false;
            if (seq !== startSeqRef.current) return;
          } else {
            throw new Error(
              'A screen mirror session is currently active. Stop it in the Mirror tab before using the camera.'
            );
          }
        }
        const st = await startMirrorSession({
          serial: targetDevice.serial,
          video_source: 'camera',
          camera_id: usePrefs.cameraID || undefined,
          camera_size: usePrefs.cameraSize,
          camera_fps: usePrefs.cameraFPS,
          max_size: 0,
          max_fps: usePrefs.cameraFPS,
          bit_rate: 8_000_000,
          audio: true,
          stay_awake: true,
        });
        if (!st.running) {
          throw new Error(st.error || 'Camera session did not start on the phone.');
        }
        if (seq !== startSeqRef.current) {
          void stopMirrorSession().catch(() => {});
          return;
        }
        sessionStartedRef.current = true;
        setPreviewState('connecting');
        setSessionKey((k) => k + 1);
      } catch (err) {
        if (seq !== startSeqRef.current) return;
        sessionStartedRef.current = false;
        setPreviewState('error');
        setPreviewError(errorText(err));
      }
    },
    [cameras, device, onError, prefs, teardownStream]
  );

  // Stop the camera if the selected phone disconnects.
  useEffect(() => {
    if (cameraOn && (!device || device.state !== 'device')) {
      void stopCamera();
    }
  }, [cameraOn, device, stopCamera]);

  // Attach the camera video stream to the studio canvas whenever a camera session starts.
  useEffect(() => {
    if (!cameraOn || sessionKey === 0) return;
    let cancelled = false;
    setStreamOpen(false);
    teardownStream();

    const connect = async () => {
      try {
        if (!('VideoDecoder' in window)) {
          throw new Error('WebCodecs VideoDecoder is unavailable in this WebView.');
        }
        const ticket = await mintMirrorWSTicket();
        if (cancelled) return;
        const ws = new WebSocket(`${MIRROR_WS_URL}?ticket=${encodeURIComponent(ticket)}`);
        ws.binaryType = 'arraybuffer';
        wsRef.current = ws;
        ws.onopen = () => {
          if (!cancelled) setStreamOpen(true);
        };

        const decoder = new VideoDecoder({
          output: (frame: VideoFrame) => {
            const canvas = canvasRef.current;
            if (canvas && !cancelled) {
              if (
                previewDimsRef.current.w !== frame.displayWidth ||
                previewDimsRef.current.h !== frame.displayHeight
              ) {
                const next = { w: frame.displayWidth, h: frame.displayHeight };
                previewDimsRef.current = next;
                setPreviewDims(next);
              }
              if (!rendererRef.current) {
                rendererRef.current = createMirrorRenderer(canvas, 0.15);
              }
              rendererRef.current.render(frame);
              if (!connectedOnceRef.current) {
                connectedOnceRef.current = true;
                setPreviewState('connected');
              }
            }
            frame.close();
          },
          error: (err: DOMException) => {
            awaitingKeyFrameRef.current = true;
            if (!cancelled) {
              setPreviewState('error');
              setPreviewError(`Video decoder error: ${err.message}`);
            }
          },
        });
        decoderRef.current = decoder;

        ws.onmessage = (ev: MessageEvent) => {
          if (!(ev.data instanceof ArrayBuffer)) return;
          const pkt = parseMirrorWSFrame(ev.data);
          if (!pkt) return;
          if (pkt.kind === 1 && pkt.width && pkt.height) {
            previewDimsRef.current = { w: pkt.width, h: pkt.height };
            setPreviewDims({ w: pkt.width, h: pkt.height });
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
              setPreviewState('error');
              setPreviewError(
                `Unsupported H.264 profile (${codec}): ${errorText(err)}`
              );
            }
            return;
          }
          if ((pkt.kind === 3 || pkt.kind === 4) && pkt.data && decoderConfiguredRef.current) {
            if (decoder.state !== 'configured') return;
            const isKey = pkt.kind === 3;
            if (!isKey && (awaitingKeyFrameRef.current || decoder.decodeQueueSize > 8)) return;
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

        ws.onerror = () => {
          if (!cancelled) {
            setStreamOpen(false);
            setPreviewState('error');
            setPreviewError('Camera stream connection failed.');
          }
        };
        ws.onclose = () => {
          if (!cancelled) {
            setStreamOpen(false);
            if (connectedOnceRef.current) {
              setPreviewState('error');
              setPreviewError('Camera stream closed unexpectedly.');
              if (recordingRef.current) void finishRecordingRef.current?.();
            }
          }
        };
      } catch (err) {
        if (!cancelled) {
          setPreviewState('error');
          setPreviewError(errorText(err));
        }
      }
    };

    void connect();
    return () => {
      cancelled = true;
      teardownStream();
    };
  }, [cameraOn, sessionKey, teardownStream]);

  // Redraw the camera frame after studio/canvas resize.
  useEffect(() => {
    if (!cameraOn) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => rendererRef.current?.redraw());
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [cameraOn, sessionKey]);

  // Recording timer.
  useEffect(() => {
    if (!recording) return;
    const id = window.setInterval(() => {
      setRecordingElapsed(Math.max(0, Date.now() - recordingStartedAtRef.current));
    }, 250);
    return () => window.clearInterval(id);
  }, [recording]);

  const cameraOptions = useMemo(
    () => [
      {
        value: '',
        label: 'Default — first available camera',
        hint: 'Lens stays fixed while zooming; pick a lens to switch',
      },
      ...cameras.map((c) => ({
        value: c.id,
        label: `${facingLabel(c.facing)} camera (id ${c.id})`,
        hint:
          [
            c.active,
            c.fps ? `fps ${c.fps}` : '',
            c.zoom_max ? `zoom ${c.zoom_min ?? 1}–${c.zoom_max}×` : '',
          ]
            .filter(Boolean)
            .join(' · ') || undefined,
      })),
    ],
    [cameras]
  );

  const selectedResolution =
    RESOLUTION_OPTIONS.find((o) => o.value === prefs.cameraSize)?.label || prefs.cameraSize;
  const selectedFPS = `${prefs.cameraFPS} fps`;
  const selectedCamera = cameras.find((c) => c.id === prefs.cameraID);
  const zoomMax =
    selectedCamera?.zoom_max && selectedCamera.zoom_max > 1 ? selectedCamera.zoom_max : 8;

  const switchCameraLens = useCallback(
    (cameraID: string) => {
      if (recordingRef.current) return;
      updatePrefs({ cameraID });
      void startCamera({ ...prefs, cameraID });
    },
    [prefs, startCamera, updatePrefs]
  );

  // scrcpy exposes discrete zoom-in/out steps (17/16 factor per step); map the slider
  // target to the nearest achievable step count on the selected lens.
  const applyCameraZoom = (target: number) => {
    const stepRatio = 17 / 16;
    const clamped = Math.max(1, Math.min(zoomMax, target));
    const steps = Math.round(Math.log(clamped / cameraZoomRef.current) / Math.log(stepRatio));
    if (steps > 0) {
      for (let i = 0; i < Math.min(steps, 80); i++) sendControl({ type: 'camera_zoom_in' });
    } else if (steps < 0) {
      for (let i = 0; i < Math.min(-steps, 80); i++) sendControl({ type: 'camera_zoom_out' });
    }
    const actual = Math.max(
      1,
      Math.min(zoomMax, cameraZoomRef.current * Math.pow(stepRatio, steps))
    );
    cameraZoomRef.current = actual;
    setCameraZoom(actual);
  };

  const isStarting = previewState === 'starting' || previewState === 'connecting';
  const controlsDisabled = !streamOpen || previewState !== 'connected';

  const sendControl = (payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };

  const toggleTorch = () => {
    const next = !torchOn;
    sendControl({ type: 'camera_torch', on: next });
    setTorchOn(next);
  };

  const changeCaptureDir = async (kind: 'photos' | 'videos') => {
    const current = captureDirsRef.current[kind];
    const picked = await pickLocalFolder(
      kind === 'photos' ? 'Choose photo capture folder' : 'Choose video recording folder',
      current || undefined
    );
    if (!picked) return;
    const next = { ...captureDirsRef.current, [kind]: picked };
    captureDirsRef.current = next;
    setCaptureDirs(next);
    saveCameraCaptureDir(kind, picked);
    setNotice({
      tone: 'ok',
      text: `${kind === 'photos' ? 'Photo' : 'Video'} folder set to ${picked}`,
    });
  };

  const openCaptureFolder = async (kind: 'photos' | 'videos') => {
    const dirs = await ensureCaptureDirs();
    const dir = dirs[kind];
    if (!dir) return;
    try {
      await openLocalFolder(dir);
    } catch (err) {
      setNotice({ tone: 'error', text: errorText(err) });
    }
  };

  const revealCapture = async (path: string) => {
    try {
      await revealInFinder(path);
    } catch (err) {
      setNotice({ tone: 'error', text: errorText(err) });
    }
  };

  const clearGallery = () => {
    for (const item of galleryRef.current) {
      if (item.url) URL.revokeObjectURL(item.url);
    }
    setGallery([]);
    try {
      localStorage.removeItem(CAMERA_GALLERY_KEY);
    } catch {
      // ignore
    }
  };

  const capturePhoto = async () => {
    const renderer = rendererRef.current;
    if (!renderer) {
      setNotice({ tone: 'error', text: 'No camera frame available yet.' });
      return;
    }
    setCaptureBusy(true);
    setNotice({ tone: 'ok', text: 'Capturing photo…' });
    try {
      const blob = await renderer.captureImage('image/jpeg', 0.92);
      if (!blob) throw new Error('Could not capture the current camera frame.');
      const now = new Date();
      const dims = previewDimsRef.current;
      const tauri = isTauriRuntime();
      if (tauri) {
        const { photos: dir } = await ensureCaptureDirs();
        if (!dir) throw new Error('No photo folder available. Choose a folder first.');
        const name = uniqueFilename(
          photoFilename(now),
          galleryRef.current.map((g) => g.name)
        );
        const b64 = await blobToBase64(blob);
        const savedPath = await saveCaptureFile(joinLocalPath(dir, name), b64);
        const previewUrl = URL.createObjectURL(blob);
        addGalleryItem({
          id: `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'photo',
          name: savedPath.split(/[/\\]/).pop() || name,
          path: savedPath,
          createdAt: now.getTime(),
          size: blob.size,
          width: dims.w || undefined,
          height: dims.h || undefined,
          url: previewUrl,
        });
        setNotice({ tone: 'ok', text: `Photo saved · ${savedPath}` });
      } else {
        const name = uniqueFilename(
          photoFilename(now),
          galleryRef.current.map((g) => g.name)
        );
        const previewUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = previewUrl;
        a.download = name;
        a.click();
        addGalleryItem({
          id: `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'photo',
          name,
          path: name,
          createdAt: now.getTime(),
          size: blob.size,
          width: dims.w || undefined,
          height: dims.h || undefined,
          url: previewUrl,
        });
        setNotice({ tone: 'ok', text: `Photo captured · ${name}` });
      }
    } catch (err) {
      setNotice({ tone: 'error', text: `Could not capture photo: ${errorText(err)}` });
    } finally {
      setCaptureBusy(false);
    }
  };

  const startRecording = async () => {
    if (controlsDisabled) return;
    if (!isTauriRuntime()) {
      setNotice({ tone: 'error', text: 'Video recording requires the USBMode desktop app.' });
      return;
    }
    setRecordingBusy(true);
    try {
      const { videos: dir } = await ensureCaptureDirs();
      if (!dir) throw new Error('No video folder available. Choose a folder first.');
      const now = new Date();
      const name = uniqueFilename(
        videoFilename(now),
        galleryRef.current.map((g) => g.name)
      );
      const target = joinLocalPath(dir, name);
      const st = await startMirrorRecording(target);
      if (!st.recording) throw new Error('The camera stream did not start recording.');
      recordingRef.current = true;
      recordingStartedAtRef.current = Date.now();
      recordingPathRef.current = st.recording_path || target;
      setRecording(true);
      setRecordingElapsed(0);
      setNotice({
        tone: 'ok',
        text: `Recording video with phone microphone · ${st.recording_path || target}`,
      });
    } catch (err) {
      setNotice({ tone: 'error', text: `Could not start recording: ${errorText(err)}` });
    } finally {
      setRecordingBusy(false);
    }
  };

  const toggleRecording = () => {
    if (recordingBusy) return;
    if (recordingRef.current) {
      setNotice({ tone: 'ok', text: 'Finishing video…' });
      void finishRecording();
    } else {
      void startRecording();
    }
  };

  const readyDevices = devices.filter((d) => d.state === 'device');
  const handleSelectDevice = (serial: string) => {
    if (!device || serial === device.serial) return;
    const nextDevice = devices.find((d) => d.serial === serial && d.state === 'device');
    if (!nextDevice) return;
    if (recordingRef.current) return;
    const wasOn = cameraOn;
    const nextPrefs = { ...prefs, cameraID: '' };
    onSelectDevice(serial);
    updatePrefs({ cameraID: '' });
    if (wasOn) {
      void (async () => {
        await stopCamera();
        await startCamera(nextPrefs, nextDevice);
      })();
    }
  };

  if (!device || device.state !== 'device') {
    return (
      <section className="card-surface rounded-2xl p-4" aria-labelledby="camera-heading">
        <div className="subtle-surface flex items-start gap-3.5 rounded-xl p-4 ring-1 ring-amber-500/15">
          <div className="mt-0.5 rounded-xl bg-amber-500/15 p-2.5 text-amber-400">
            <Camera className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="text-xs leading-relaxed">
            <p className="text-sm font-semibold">Connect an Android phone to use its camera</p>
            <p className="text-muted mt-1">
              Plug in your USB-connected phone and allow USB debugging to capture photos and videos
              on this PC. Phone camera capture requires Android 12 or newer.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const tauri = isTauriRuntime();

  return (
    <section className="flex flex-col gap-3.5" aria-labelledby="camera-heading">
      <div className="card-surface rounded-2xl p-4">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
            <Camera className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 id="camera-heading" className="text-sm font-semibold">
              Phone Camera
            </h2>
            <p className="text-muted mt-0.5 text-[11px] leading-relaxed">
              Capture photos as JPEG and record video as MP4 with phone audio straight to your
              local drive. Android 12+ required.
            </p>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-muted inline-flex shrink-0 items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide">
            <Smartphone className="h-3 w-3" aria-hidden="true" />
            Camera phone
          </span>
          {readyDevices.length > 1 ? (
            <>
              <CustomSelect
                value={device.serial}
                onChange={handleSelectDevice}
                disabled={recording || recordingBusy}
                ariaLabel="Camera phone"
                className="min-w-0 w-64 max-w-full"
                buttonClassName="py-1 text-[11px]"
                menuClassName="w-72"
                options={readyDevices.map((d) => ({
                  value: d.serial,
                  label: `${d.model || 'Android phone'} · ${d.serial.slice(-6)}`,
                  hint: `Serial ${d.serial}${d.vpn_active ? ' · VPN active' : ''}`,
                }))}
              />
              <span className="text-muted text-[10px]">
                Switching phone restarts the camera
              </span>
            </>
          ) : (
            <span className="subtle-surface inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-current/10 px-2 py-1 text-[11px] font-medium">
              <span className="truncate">{device.model || 'Android phone'}</span>
              <span className="text-muted truncate font-mono text-[10px]">{device.serial}</span>
            </span>
          )}
        </div>

        <div className="mt-3 grid gap-2 border-t border-current/10 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-muted">
              Save locations
            </span>
            <span className="text-muted text-[10px]">
              Photos and videos are kept in separate folders
            </span>
          </div>
          {(['photos', 'videos'] as const).map((kind) => (
            <div
              key={kind}
              className="subtle-surface flex min-w-0 items-center gap-2 rounded-lg border border-current/10 px-2.5 py-1.5"
            >
              <span className="w-11 shrink-0 text-[10px] font-semibold">
                {kind === 'photos' ? 'Photos' : 'Videos'}
              </span>
              <span
                className="text-muted min-w-0 flex-1 truncate font-mono text-[10px]"
                title={captureDirs[kind] || undefined}
              >
                {captureDirs[kind] ||
                  (tauri
                    ? kind === 'photos'
                      ? 'Pictures/USBMode Camera'
                      : 'Videos (Movies on macOS)/USBMode Camera'
                    : 'Browser downloads')}
              </span>
              {tauri && (
                <button
                  type="button"
                  onClick={() => void changeCaptureDir(kind)}
                  className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-emerald-500 hover:bg-emerald-500/10"
                >
                  Change
                </button>
              )}
            </div>
          ))}
        </div>


        {!cameraOn ? (
          <div className="subtle-surface mt-4 rounded-xl p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium">Camera lens</span>
                  <button
                    type="button"
                    onClick={() => void refreshCameras()}
                    disabled={camerasLoading}
                    className="text-muted hover:text-emerald-400 inline-flex items-center gap-1 text-[10px] disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${camerasLoading ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    Refresh lenses
                  </button>
                </div>
                <CustomSelect
                  value={prefs.cameraID}
                  options={cameraOptions}
                  onChange={(value) => updatePrefs({ cameraID: value })}
                  disabled={camerasLoading}
                  ariaLabel="Camera lens"
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[11px] font-medium">Resolution</span>
                <CustomSelect
                  value={prefs.cameraSize}
                  options={RESOLUTION_OPTIONS}
                  onChange={(value) => updatePrefs({ cameraSize: value })}
                  ariaLabel="Camera resolution"
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[11px] font-medium">Frame rate</span>
                <CustomSelect
                  value={String(prefs.cameraFPS)}
                  options={FPS_OPTIONS}
                  onChange={(value) => updatePrefs({ cameraFPS: Number(value) === 60 ? 60 : 30 })}
                  ariaLabel="Camera frame rate"
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[11px] font-medium">Video audio</span>
                <div className="subtle-surface flex items-center gap-2 rounded-lg border border-current/10 px-2.5 py-2 text-[10px]">
                  <span className="font-medium">Phone microphone</span>
                  <span className="text-muted">mic-camcorder, not device output</span>
                </div>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <p className="text-muted max-w-md text-[10px] leading-relaxed">
                Photos save as JPEG in your Photos folder; videos save as MP4 (H.264 + phone
                microphone audio) in your Videos folder. No OS virtual-camera driver is required.
              </p>
              <button
                type="button"
                onClick={() => void startCamera()}
                disabled={isStarting}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-emerald-400 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                Start Camera
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-4 overflow-hidden rounded-xl border border-current/10 bg-black/40">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-current/10 bg-black/30 px-3 py-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    previewState === 'connected'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : previewState === 'error'
                        ? 'bg-rose-500/15 text-rose-400'
                        : 'bg-sky-500/15 text-sky-400'
                  }`}
                >
                  {previewState === 'connected' ? (
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  ) : previewState === 'error' ? (
                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                  )}
                  {previewState === 'connected'
                    ? 'Live'
                    : previewState === 'error'
                      ? 'Failed'
                      : previewState === 'starting'
                        ? 'Starting…'
                        : 'Connecting…'}
                </span>
                <span className="text-muted truncate text-[10px]">
                  {activeLensLabel} · {selectedResolution} · {selectedFPS}
                </span>
                {previewDims.w > 0 && previewState === 'connected' && (
                  <span className="text-muted font-mono text-[10px]">
                    {previewDims.w}×{previewDims.h}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <CustomSelect
                  value={prefs.cameraID}
                  options={cameraOptions}
                  onChange={switchCameraLens}
                  disabled={isStarting || recording || recordingBusy}
                  ariaLabel="Switch camera lens"
                  className="w-52"
                  buttonClassName="py-1 text-[10px]"
                  menuClassName="w-72"
                />
                <button
                  type="button"
                  onClick={() => void stopCamera()}
                  disabled={recordingBusy}
                  className="text-slate-300 hover:text-white rounded-lg p-1.5 disabled:opacity-50"
                  aria-label="Close camera"
                  title="Close camera"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="relative flex min-h-[240px] items-center justify-center overflow-hidden bg-black">
              <canvas
                ref={canvasRef}
                className="block max-h-[68vh] w-full transition-opacity"
                style={{
                  aspectRatio:
                    previewDims.w > 0 && previewDims.h > 0
                      ? `${previewDims.w} / ${previewDims.h}`
                      : '16 / 9',
                  opacity: previewState === 'connected' ? 1 : 0,
                }}
                aria-label="Live phone camera preview"
              />
              {previewState !== 'connected' && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-slate-300">
                  {previewState === 'error' ? (
                    <>
                      <AlertTriangle className="h-6 w-6 text-rose-400" aria-hidden="true" />
                      <p className="font-semibold text-rose-300">Could not open the camera</p>
                      <p className="max-w-md break-words text-[11px] text-slate-400">
                        {previewError || 'Unknown camera error.'}
                      </p>
                      <button
                        type="button"
                        onClick={() => void startCamera()}
                        className="mt-2 rounded-lg bg-white/10 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-white/20"
                      >
                        Retry
                      </button>
                    </>
                  ) : (
                    <>
                      <Loader2 className="h-6 w-6 animate-spin text-sky-400" aria-hidden="true" />
                      <p className="font-medium">
                        {previewState === 'starting'
                          ? 'Starting camera on phone…'
                          : 'Waiting for camera stream…'}
                      </p>
                      <p className="text-[11px] text-slate-400">
                        Approve any camera prompt on the phone if shown.
                      </p>
                    </>
                  )}
                </div>
              )}
              {recording && (
                <div className="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-black/75 px-2.5 py-1 text-[10px] font-semibold text-white backdrop-blur">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" aria-hidden="true" />
                  REC {formatMediaDuration(recordingElapsed)}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-current/10 bg-black/30 px-4 py-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void capturePhoto()}
                  disabled={controlsDisabled || captureBusy}
                  title="Capture photo (saved as JPEG)"
                  aria-label="Capture photo"
                  className="inline-flex h-11 w-11 items-center justify-center rounded-full border-2 border-white bg-white text-slate-900 transition-transform hover:scale-105 disabled:opacity-40 disabled:hover:scale-100"
                >
                  {captureBusy ? (
                    <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Camera className="h-5 w-5" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={toggleRecording}
                  disabled={controlsDisabled || recordingBusy}
                  title={recording ? 'Stop video recording' : 'Start video recording (MP4)'}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[11px] font-semibold transition-colors disabled:opacity-40 ${
                    recording
                      ? 'bg-rose-500 text-white hover:bg-rose-400'
                      : 'bg-white/10 text-white hover:bg-white/20'
                  }`}
                >
                  {recordingBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : recording ? (
                    <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  ) : (
                    <Video className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {recording ? `Stop · ${formatMediaDuration(recordingElapsed)}` : 'Record video'}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleTorch}
                  disabled={controlsDisabled}
                  title="Toggle phone camera torch / flashlight"
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                    torchOn
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'bg-white/10 text-slate-200 hover:text-emerald-400'
                  }`}
                  aria-pressed={torchOn}
                >
                  <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                  Torch
                </button>
                <div className="flex items-center gap-1.5 rounded-lg bg-white/10 px-2 py-1">
                  <ZoomOut className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  <input
                    type="range"
                    min={1}
                    max={zoomMax}
                    step={0.05}
                    value={Math.min(zoomMax, cameraZoom)}
                    disabled={controlsDisabled}
                    onChange={(e) => applyCameraZoom(Number(e.target.value))}
                    className="w-28 accent-emerald-500 disabled:opacity-40"
                    aria-label="Camera zoom"
                  />
                  <ZoomIn className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  <span className="w-10 text-right font-mono text-[10px] tabular-nums text-slate-200">
                    {cameraZoom.toFixed(2)}×
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {notice && (
          <div
            role="status"
            className={`mt-3 flex items-start gap-2 rounded-xl px-3 py-2 text-[11px] ${
              notice.tone === 'error'
                ? 'bg-rose-500/10 text-rose-400'
                : 'bg-emerald-500/10 text-emerald-400'
            }`}
          >
            {notice.tone === 'error' ? (
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 break-words">{notice.text}</span>
          </div>
        )}
      </div>

      <CameraGallery
        captures={gallery}
        photoDir={captureDirs.photos}
        videoDir={captureDirs.videos}
        tauri={tauri}
        onReveal={(path) => void revealCapture(path)}
        onOpenPhotoDir={() => void openCaptureFolder('photos')}
        onOpenVideoDir={() => void openCaptureFolder('videos')}
        onClear={clearGallery}
      />
    </section>
  );
}
