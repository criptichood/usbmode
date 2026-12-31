import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  CheckSquare,
  ChevronRight,
  Download,
  FolderPlus,
  HardDrive,
  History,
  Loader2,
  RefreshCw,
  Search,
  Settings2,
  Smartphone,
  Square,
  Trash2,
  Upload,
  Usb,
  X,
} from 'lucide-react';
import {
  createDeviceFolder,
  deleteDevicePath,
  deleteDevicePaths,
  downloadDeviceFile,
  downloadDeviceFilesBulk,
  getErrorCode,
  isTauriRuntime,
  listDeviceFiles,
  pickLocalFolder,
  pickLocalSaveFile,
  pushLocalPaths,
  uploadDeviceFiles,
} from '../api';
import {
  loadDownloadSettings,
  resolveDestinationDir,
  saveDownloadSettings,
  type DownloadSettings,
} from '../downloadSettings';
import { formatBytes } from '../format';
import {
  createHistoryEntry,
  loadTransferHistory,
  saveTransferHistory,
  type TransferHistoryEntry,
} from '../transferHistory';
import type { AndroidDevice, BulkDownloadItem, FileEntry, StorageVolume, TransferResult } from '../types';
import { DownloadSettingsPanel } from './DownloadSettingsPanel';
import { WorkspaceDeviceSelect } from './WorkspaceDeviceSelect';
import { FileTypeIcon } from './FileTypeIcon';
import { TransferHistoryPanel } from './TransferHistoryPanel';

interface FileTransferPanelProps {
  device?: AndroidDevice;
  devices?: AndroidDevice[];
  onSelectDevice?: (serial: string) => void;
  onError: (message: string, code?: string) => void;
  onActivity: () => void;
}

const DEFAULT_PHONE_ROOT = '/storage/emulated/0';

export function FileTransferPanel({ device, devices = [], onSelectDevice, onError, onActivity }: FileTransferPanelProps) {
  const [volumes, setVolumes] = useState<StorageVolume[]>([]);
  const [currentPath, setCurrentPath] = useState(DEFAULT_PHONE_ROOT);
  const [defaultDownloadsDir, setDefaultDownloadsDir] = useState('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [transferring, setTransferring] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settings, setSettings] = useState<DownloadSettings>(() => loadDownloadSettings());
  const [historyItems, setHistoryItems] = useState<TransferHistoryEntry[]>(() =>
    loadTransferHistory()
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Refs so native Tauri drag-drop listener always sees fresh state without re-subscribing
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const deviceRef = useRef(device);
  deviceRef.current = device;
  const transferringRef = useRef(transferring);
  transferringRef.current = transferring;

  const showEphemeralToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const appendHistory = useCallback((newEntries: TransferHistoryEntry[]) => {
    setHistoryItems((prev) => {
      const next = [...newEntries, ...prev].slice(0, 200);
      saveTransferHistory(next);
      return next;
    });
  }, []);

  const handleDeleteHistoryItem = useCallback((id: string) => {
    setHistoryItems((prev) => {
      const next = prev.filter((item) => item.id !== id);
      saveTransferHistory(next);
      return next;
    });
  }, []);

  const handleClearHistory = useCallback(() => {
    setHistoryItems([]);
    saveTransferHistory([]);
  }, []);

  const updateSettings = useCallback((next: DownloadSettings) => {
    setSettings(next);
    saveDownloadSettings(next);
  }, []);

  const collapsePanels = useCallback(() => {
    setSettingsOpen(false);
    setHistoryOpen(false);
  }, []);

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const lastDeviceSerialRef = useRef<string | undefined>(device?.serial);

  const loadDirectory = useCallback(
    async (targetPath: string) => {
      loadAbortRef.current?.abort();
      if (!device || device.state !== 'device') {
        setEntries([]);
        setVolumes([]);
        return;
      }
      const seq = ++loadSeqRef.current;
      const controller = new AbortController();
      loadAbortRef.current = controller;

      collapsePanels();
      setLoading(true);
      setSelectedPaths(new Set());
      setConfirmDeletePath(null);
      setConfirmBulkDelete(false);
      try {
        const res = await listDeviceFiles(targetPath, device.serial, controller.signal);
        if (seq !== loadSeqRef.current) return;
        setCurrentPath(res.path);
        setEntries(res.entries);
        if (res.volumes.length > 0) setVolumes(res.volumes);
        if (res.downloads_dir) setDefaultDownloadsDir(res.downloads_dir);
      } catch (err) {
        if (controller.signal.aborted || seq !== loadSeqRef.current) return;
        onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [device, onError, collapsePanels]
  );

  useEffect(() => {
    const nextSerial = device?.serial;
    const switchedDevice = nextSerial !== lastDeviceSerialRef.current;
    lastDeviceSerialRef.current = nextSerial;
    const target = switchedDevice ? DEFAULT_PHONE_ROOT : currentPathRef.current;
    if (switchedDevice) {
      setCurrentPath(DEFAULT_PHONE_ROOT);
      setSearchQuery('');
    }
    void loadDirectory(target);
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [device?.serial, device?.state, loadDirectory]);

  const activeVolume = useMemo<StorageVolume>(() => {
    const match = volumes.find(
      (v) => currentPath === v.path || currentPath.startsWith(v.path + '/')
    );
    if (match) return match;
    return (
      volumes[0] ?? {
        id: 'internal',
        label: 'Phone Memory',
        path: DEFAULT_PHONE_ROOT,
        kind: 'internal',
        total_bytes: 0,
        free_bytes: 0,
      }
    );
  }, [volumes, currentPath]);

  const isAtRoot = currentPath === activeVolume.path;

  const breadcrumbs = useMemo(() => {
    const root = activeVolume.path;
    const crumbs: { label: string; path: string }[] = [{ label: activeVolume.label, path: root }];
    if (currentPath !== root && currentPath.startsWith(root + '/')) {
      const rel = currentPath.slice(root.length + 1).split('/').filter(Boolean);
      let acc = root;
      for (const seg of rel) {
        acc = `${acc}/${seg}`;
        crumbs.push({ label: seg, path: acc });
      }
    }
    return crumbs;
  }, [activeVolume, currentPath]);

  const humanCurrentLocation = useMemo(
    () => breadcrumbs.map((c) => c.label).join(' › '),
    [breadcrumbs]
  );

  const quickFolders = useMemo(() => {
    const root = activeVolume.path;
    if (activeVolume.kind === 'internal') {
      return [
        { label: 'Download', path: `${root}/Download` },
        { label: 'Camera', path: `${root}/DCIM/Camera` },
        { label: 'Documents', path: `${root}/Documents` },
        { label: 'Pictures', path: `${root}/Pictures` },
      ];
    }
    return [];
  }, [activeVolume]);

  const formatRemoteDisplay = useCallback(
    (remotePath: string) => {
      for (const vol of volumes) {
        if (remotePath === vol.path) return vol.label;
        if (remotePath.startsWith(vol.path + '/')) {
          return `${vol.label}/${remotePath.slice(vol.path.length + 1)}`;
        }
      }
      if (remotePath.startsWith(DEFAULT_PHONE_ROOT + '/')) {
        return `Phone Memory/${remotePath.slice(DEFAULT_PHONE_ROOT.length + 1)}`;
      }
      return remotePath;
    },
    [volumes]
  );

  const recordUploadResults = useCallback(
    (results: TransferResult[], targetLabel: string) => {
      const totalSize = results.reduce((sum, r) => sum + r.size_bytes, 0);
      appendHistory(
        results.map((r) =>
          createHistoryEntry({
            direction: 'upload',
            name: r.name,
            fromPath: r.local_path || 'Computer',
            toPath: formatRemoteDisplay(r.remote_path),
            sizeBytes: r.size_bytes,
            bytesPerSec: r.bytes_per_sec,
          })
        )
      );
      showEphemeralToast(
        `Uploaded ${results.length} ${results.length === 1 ? 'item' : 'items'} (${formatBytes(totalSize)}) → ${targetLabel}`
      );
    },
    [appendHistory, formatRemoteDisplay, showEphemeralToast]
  );

  const handleNativeDropPaths = useCallback(
    async (paths: string[]) => {
      const dev = deviceRef.current;
      const targetDir = currentPathRef.current;
      if (!dev || dev.state !== 'device' || paths.length === 0 || transferringRef.current) return;

      collapsePanels();
      setTransferring(
        `Uploading ${paths.length} ${paths.length === 1 ? 'item' : 'items'} → ${humanCurrentLocation}...`
      );
      try {
        const { uploaded, failed } = await pushLocalPaths(paths, targetDir, dev.serial);
        if (uploaded.length > 0) {
          recordUploadResults(uploaded, humanCurrentLocation);
          onActivity();
          if (currentPathRef.current === targetDir && deviceRef.current?.serial === dev.serial) {
            await loadDirectory(targetDir);
          }
        }
        if (failed.length > 0) {
          const total = uploaded.length + failed.length;
          onError(
            uploaded.length > 0
              ? `Uploaded ${uploaded.length} of ${total} items (${failed.length} failed: ${failed[0].error})`
              : failed[0].error,
            failed[0].code
          );
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
      } finally {
        setTransferring(null);
      }
    },
    [collapsePanels, humanCurrentLocation, loadDirectory, onActivity, onError, recordUploadResults]
  );

  const nativeDropHandlerRef = useRef(handleNativeDropPaths);
  nativeDropHandlerRef.current = handleNativeDropPaths;

  // Native Tauri v2 Finder / Explorer drag-and-drop listener (subscribed once on mount so SSE ticks never churn it).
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
            if (deviceRef.current?.state === 'device' && !transferringRef.current) {
              setDragActive(true);
            }
          } else if (payload.type === 'leave') {
            setDragActive(false);
          } else if (payload.type === 'drop') {
            setDragActive(false);
            if (Array.isArray(payload.paths) && payload.paths.length > 0) {
              void nativeDropHandlerRef.current(payload.paths);
            }
          }
        });
        if (mounted) {
          unlisten = stop;
        } else {
          stop();
        }
      } catch {
        // Fallback to HTML5 drag-drop if native event unavailable
      }
    })();

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  const deferredSearch = useDeferredValue(searchQuery);

  const filteredEntries = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, deferredSearch]);

  const allVisibleSelected =
    filteredEntries.length > 0 && filteredEntries.every((e) => selectedPaths.has(e.path));

  const toggleSelect = (p: string) => {
    collapsePanels();
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const toggleSelectAll = () => {
    collapsePanels();
    if (allVisibleSelected) {
      setSelectedPaths(new Set());
    } else {
      setSelectedPaths(new Set(filteredEntries.map((e) => e.path)));
    }
  };

  const handleGoUp = () => {
    if (isAtRoot) return;
    const parent = currentPath.replace(/\/[^/]+$/, '') || activeVolume.path;
    setSearchQuery('');
    void loadDirectory(parent);
  };

  const effectiveBaseDir = settings.designatedFolder || defaultDownloadsDir;

  const handleUploadFiles = async (files: File[]) => {
    if (!device || files.length === 0 || transferring) return;
    collapsePanels();
    setTransferring(
      `Uploading ${files.length} ${files.length === 1 ? 'file' : 'files'} → ${humanCurrentLocation}...`
    );
    const targetDir = currentPath;
    const targetSerial = device.serial;
    try {
      const { uploaded, failed } = await uploadDeviceFiles(files, targetDir, targetSerial);
      if (uploaded.length > 0) {
        recordUploadResults(uploaded, humanCurrentLocation);
        onActivity();
        if (currentPathRef.current === targetDir && deviceRef.current?.serial === targetSerial) {
          await loadDirectory(targetDir);
        }
      }
      if (failed.length > 0) {
        const total = uploaded.length + failed.length;
        onError(
          uploaded.length > 0
            ? `Uploaded ${uploaded.length} of ${total} files (${failed.length} failed: ${failed[0].error})`
            : failed[0].error,
          failed[0].code
        );
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
    } finally {
      setTransferring(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDownloadSingle = async (entry: FileEntry) => {
    if (!device || transferring) return;
    collapsePanels();

    try {
      let localPath: string | undefined;
      let localDir: string | undefined;

      if (settings.saveMode === 'ask' && isTauriRuntime()) {
        setTransferring(`Choose where to save ${entry.name}...`);
        if (entry.is_dir) {
          const pickedFolder = await pickLocalFolder(
            `Choose folder to save "${entry.name}"`,
            effectiveBaseDir
          );
          if (!pickedFolder) return;
          localDir = pickedFolder;
        } else {
          const pickedFile = await pickLocalSaveFile(entry.name, effectiveBaseDir);
          if (!pickedFile) return;
          localPath = pickedFile;
        }
      } else {
        localDir = resolveDestinationDir(entry.name, entry.is_dir, effectiveBaseDir, settings);
      }

      setTransferring(`Downloading ${entry.name}...`);
      const res = await downloadDeviceFile(entry.path, device.serial, { localDir, localPath });
      appendHistory([
        createHistoryEntry({
          direction: 'download',
          name: res.name,
          fromPath: formatRemoteDisplay(res.remote_path),
          toPath: res.local_path || localDir || effectiveBaseDir,
          sizeBytes: res.size_bytes,
          bytesPerSec: res.bytes_per_sec,
        }),
      ]);
      showEphemeralToast(`Saved ${res.name} (${formatBytes(res.size_bytes)})`);
      onActivity();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
    } finally {
      setTransferring(null);
    }
  };

  const handleBulkDownload = async () => {
    if (!device || selectedPaths.size === 0 || transferring) return;
    collapsePanels();
    const chosenEntries = entries.filter((e) => selectedPaths.has(e.path));
    if (chosenEntries.length === 0) return;

    try {
      let baseDir = effectiveBaseDir;
      if (settings.saveMode === 'ask' && isTauriRuntime()) {
        setTransferring(`Choose folder for ${chosenEntries.length} selected items...`);
        const picked = await pickLocalFolder(
          `Choose destination folder for ${chosenEntries.length} selected items`,
          effectiveBaseDir
        );
        if (!picked) return;
        baseDir = picked;
      }

      const items: BulkDownloadItem[] = chosenEntries.map((entry) => ({
        remote_path: entry.path,
        local_dir: resolveDestinationDir(entry.name, entry.is_dir, baseDir, settings),
      }));

      setTransferring(`Downloading ${items.length} selected items...`);
      const { downloaded: results, failed } = await downloadDeviceFilesBulk(items, device.serial);
      const totalSize = results.reduce((sum, r) => sum + r.size_bytes, 0);

      appendHistory(
        results.map((r) =>
          createHistoryEntry({
            direction: 'download',
            name: r.name,
            fromPath: formatRemoteDisplay(r.remote_path),
            toPath: r.local_path || baseDir,
            sizeBytes: r.size_bytes,
            bytesPerSec: r.bytes_per_sec,
          })
        )
      );
      if (failed.length > 0) {
        showEphemeralToast(`Saved ${results.length} of ${items.length} items (${formatBytes(totalSize)})`);
        const failedSummary = failed
          .slice(0, 3)
          .map((f) => `${f.path.split('/').pop() || f.path}: ${f.error}`)
          .join('; ');
        onError(
          `Downloaded ${results.length} of ${items.length} items (${formatBytes(totalSize)}). ${failed.length} failed: ${failedSummary}${failed.length > 3 ? '…' : ''}`,
          'BATCH_PARTIAL'
        );
      } else {
        showEphemeralToast(`Saved ${results.length} items (${formatBytes(totalSize)})`);
      }
      setSelectedPaths(new Set());
      onActivity();
    } catch (err) {
      onError(
        err instanceof Error ? err.message : String(err),
        getErrorCode(err)
      );
    } finally {
      setTransferring(null);
    }
  };

  const handleBulkDelete = async () => {
    if (!device || transferring || selectedPaths.size === 0) return;
    const targets = entries.filter((e) => selectedPaths.has(e.path));
    if (targets.length === 0) return;
    setConfirmBulkDelete(false);
    setTransferring(`Deleting ${targets.length} items...`);
    try {
      const { deleted, failed } = await deleteDevicePaths(
        targets.map((e) => e.path),
        device.serial
      );
      if (failed.length > 0) {
        showEphemeralToast(`Deleted ${deleted.length} of ${targets.length} items`);
        const failedSummary = failed
          .slice(0, 3)
          .map((f) => `${f.path.split('/').pop() || f.path}: ${f.error}`)
          .join('; ');
        onError(
          `Deleted ${deleted.length} of ${targets.length} items. ${failed.length} failed: ${failedSummary}${failed.length > 3 ? '…' : ''}`,
          'BATCH_PARTIAL'
        );
      } else {
        showEphemeralToast(`Deleted ${deleted.length} items`);
      }
      setSelectedPaths(new Set());
      onActivity();
    } catch (err) {
      onError(
        err instanceof Error ? err.message : String(err),
        getErrorCode(err)
      );
    } finally {
      setTransferring(null);
      if (targets.length > 0) {
        await loadDirectory(currentPath);
      }
    }
  };

  const handleCreateFolder = async () => {
    const trimmed = newFolderName.trim().replaceAll('/', '');
    if (!device || transferring || !trimmed) return;
    setTransferring(`Creating ${trimmed}...`);
    try {
      await createDeviceFolder(`${currentPath}/${trimmed}`, device.serial);
      setNewFolderName('');
      setCreatingFolder(false);
      showEphemeralToast(`Created folder "${trimmed}"`);
      onActivity();
      await loadDirectory(currentPath);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
    } finally {
      setTransferring(null);
    }
  };

  const handleDeleteSingle = async (entry: FileEntry) => {
    if (!device || transferring) return;
    setConfirmDeletePath(null);
    setTransferring(`Deleting ${entry.name}...`);
    try {
      await deleteDevicePath(entry.path, device.serial);
      showEphemeralToast(`Deleted "${entry.name}"`);
      onActivity();
      await loadDirectory(currentPath);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err), getErrorCode(err));
    } finally {
      setTransferring(null);
    }
  };

  // HTML5 drag fallback for non-Tauri browser preview
  const handleHtmlDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (isTauriRuntime()) return;
    e.preventDefault();
    if (device && !transferring) setDragActive(true);
  };
  const handleHtmlDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (isTauriRuntime()) return;
    e.preventDefault();
    setDragActive(false);
  };
  const handleHtmlDrop = (e: DragEvent<HTMLDivElement>) => {
    if (isTauriRuntime()) return;
    e.preventDefault();
    setDragActive(false);
    if (!device || transferring) return;
    const dropped = Array.from(e.dataTransfer.files || []);
    if (dropped.length > 0) void handleUploadFiles(dropped);
  };

  if (!device || device.state !== 'device') {
    return (
      <section className="card-surface rounded-2xl p-4">
        <div className="subtle-surface flex items-start gap-3.5 rounded-xl p-4 ring-1 ring-amber-500/15">
          <div className="mt-0.5 rounded-xl bg-amber-500/15 p-2.5 text-amber-400">
            <Usb className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="text-xs leading-relaxed">
            <p className="text-sm font-semibold">Connect an Android device to transfer files</p>
            <p className="text-muted mt-1">
              Browse Phone Memory and SD cards directly over USB — no MTP app needed.
            </p>
            <ol className="text-muted mt-2.5 space-y-1">
              <li className="flex gap-2">
                <span className="font-semibold text-amber-400">1.</span>
                Plug in your phone with USB Debugging enabled.
              </li>
              <li className="flex gap-2">
                <span className="font-semibold text-amber-400">2.</span>
                Approve the USB debugging prompt on the phone.
              </li>
              <li className="flex gap-2">
                <span className="font-semibold text-amber-400">3.</span>
                Your files will appear here automatically.
              </li>
            </ol>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      onDragOver={handleHtmlDragOver}
      onDragLeave={handleHtmlDragLeave}
      onDrop={handleHtmlDrop}
      className={`card-surface relative flex flex-col gap-2.5 rounded-2xl p-3.5 transition-all ${
        dragActive ? 'ring-2 ring-emerald-500' : ''
      }`}
      aria-labelledby="files-heading"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.target.files || []);
          if (picked.length > 0) void handleUploadFiles(picked);
        }}
      />

      {/* Native Drag-and-Drop Full Overlay with Exact Destination Folder */}
      {dragActive && (
        <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-emerald-500 bg-slate-950/85 p-6 text-center backdrop-blur-xs">
          <div className="rounded-2xl bg-emerald-500/20 p-3 text-emerald-400">
            <Upload className="h-6 w-6" aria-hidden="true" />
          </div>
          <p className="mt-3 text-sm font-semibold text-emerald-400">
            Drop files or folders to upload
          </p>
          <p className="mt-1 rounded-lg bg-emerald-500/15 px-2.5 py-1 font-mono text-[11px] text-emerald-300">
            Target: {humanCurrentLocation}
          </p>
        </div>
      )}

      {devices.length > 1 && onSelectDevice && (
        <WorkspaceDeviceSelect
          devices={devices}
          value={device.serial}
          onChange={onSelectDevice}
          disabled={Boolean(transferring)}
          label="Files device"
        />
      )}

      {/* Sticky Top Compact Toolbar */}
      <div
        className="sticky top-0 z-20 -mx-3.5 -mt-3.5 mb-0.5 flex items-center justify-between gap-2 rounded-t-2xl border-b border-current/10 px-3.5 py-2.5"
        style={{ backgroundColor: 'var(--surface-card)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          {!isAtRoot && (
            <button
              type="button"
              onClick={handleGoUp}
              className="subtle-surface hover:text-emerald-500 shrink-0 rounded-lg p-1.5 transition-colors"
              aria-label="Back to parent folder"
              title="Back"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          <div className="min-w-0">
            <h2 id="files-heading" className="truncate text-sm font-semibold">
              {isAtRoot
                ? device.model || 'Android Storage'
                : breadcrumbs[breadcrumbs.length - 1]?.label}
            </h2>
            <p className="text-muted truncate text-[10px]">
              {isAtRoot
                ? settings.saveMode === 'ask'
                  ? 'Save: Ask each time'
                  : `Auto-save${settings.organizeByType ? ' (by type)' : ''}`
                : humanCurrentLocation}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setSettingsOpen(false);
              setHistoryOpen((v) => !v);
            }}
            aria-expanded={historyOpen}
            className={`relative rounded-lg p-2 transition-colors ${
              historyOpen
                ? 'bg-emerald-500/20 text-emerald-500'
                : 'subtle-surface hover:text-emerald-500'
            }`}
            aria-label="Transfer history"
            title="Transfer history"
          >
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            {historyItems.length > 0 && (
              <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-emerald-500 px-1 text-[9px] font-bold text-slate-950 tabular-nums">
                {historyItems.length > 99 ? '99+' : historyItems.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setHistoryOpen(false);
              setSettingsOpen((v) => !v);
            }}
            aria-expanded={settingsOpen}
            className={`rounded-lg p-2 transition-colors ${
              settingsOpen
                ? 'bg-emerald-500/20 text-emerald-500'
                : 'subtle-surface hover:text-emerald-500'
            }`}
            aria-label="Download and auto-sort settings"
            title="Download settings"
          >
            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={Boolean(transferring)}
            onClick={() => {
              collapsePanels();
              setCreatingFolder((v) => !v);
            }}
            className="subtle-surface hover:text-emerald-500 rounded-lg p-2 transition-colors disabled:opacity-40"
            aria-label="Create new folder"
            title="New folder"
          >
            <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={loading || Boolean(transferring)}
            onClick={() => void loadDirectory(currentPath)}
            className="subtle-surface hover:text-emerald-500 rounded-lg p-2 transition-colors disabled:opacity-40"
            aria-label="Refresh folder"
            title="Refresh"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={Boolean(transferring)}
            onClick={() => {
              collapsePanels();
              fileInputRef.current?.click();
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-emerald-400 disabled:opacity-50"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            Send
          </button>
        </div>
      </div>

      {/* Collapsible Settings Drawer (auto-closes on explorer interaction) */}
      {settingsOpen && (
        <DownloadSettingsPanel
          settings={settings}
          defaultDownloadsDir={defaultDownloadsDir}
          onChange={updateSettings}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {/* Collapsible Transfer History View */}
      {historyOpen && (
        <TransferHistoryPanel
          items={historyItems}
          onDeleteItem={handleDeleteHistoryItem}
          onClearAll={handleClearHistory}
          onClose={() => setHistoryOpen(false)}
        />
      )}

      {/* Book "Table of Contents" Root View: Storage Cards + Quick Chips (auto-collapses inside folders!) */}
      {isAtRoot && (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(volumes.length > 0 ? volumes : [activeVolume]).map((vol) => {
              const isCurrent = vol.id === activeVolume.id;
              const usedPct =
                vol.total_bytes > 0
                  ? Math.min(100, Math.round(((vol.total_bytes - vol.free_bytes) / vol.total_bytes) * 100))
                  : 0;
              return (
                <button
                  key={vol.id}
                  type="button"
                  onClick={() => void loadDirectory(vol.path)}
                  aria-pressed={isCurrent}
                  className={`flex flex-col gap-1.5 rounded-xl border p-2.5 text-left transition-all ${
                    isCurrent
                      ? 'border-emerald-500/50 bg-emerald-500/10'
                      : 'subtle-surface border-transparent hover:border-current/15'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                      {vol.kind === 'internal' ? (
                        <Smartphone className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
                      ) : (
                        <HardDrive className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
                      )}
                      {vol.label}
                    </span>
                    {vol.total_bytes > 0 && (
                      <span className="text-muted tabular-nums text-[10px]">
                        {formatBytes(vol.free_bytes)} free
                      </span>
                    )}
                  </div>
                  {vol.total_bytes > 0 && (
                    <div className="h-1 w-full overflow-hidden rounded-full bg-current/10">
                      <div
                        className={`h-full rounded-full ${
                          usedPct > 90 ? 'bg-rose-500' : 'bg-emerald-500'
                        }`}
                        style={{ width: `${usedPct}%` }}
                      />
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {quickFolders.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {quickFolders.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => void loadDirectory(item.path)}
                  className="subtle-surface text-muted hover:text-emerald-400 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors"
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {/* Clickable Breadcrumb Trail (compact inside Chapter folder mode) */}
      {!isAtRoot && (
        <nav
          aria-label="Breadcrumb"
          className="subtle-surface flex items-center gap-1 overflow-x-auto whitespace-nowrap rounded-xl px-2.5 py-1.5 text-[11px]"
        >
          {breadcrumbs.map((crumb, idx) => (
            <span key={crumb.path} className="inline-flex items-center gap-1">
              {idx > 0 && <ChevronRight className="text-muted h-3 w-3 shrink-0" aria-hidden="true" />}
              <button
                type="button"
                aria-current={idx === breadcrumbs.length - 1 ? 'page' : undefined}
                onClick={() => {
                  setSearchQuery('');
                  void loadDirectory(crumb.path);
                }}
                className={`rounded px-1 py-0.5 transition-colors hover:text-emerald-500 ${
                  idx === breadcrumbs.length - 1 ? 'font-semibold' : 'text-muted'
                }`}
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </nav>
      )}

      {/* Search + Select All Toolbar */}
      <div className="flex items-center gap-2">
        <div className="subtle-surface relative flex flex-1 items-center rounded-xl px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-emerald-500">
          <Search className="text-muted mr-2 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <label htmlFor="file-filter-input" className="sr-only">
            Filter items in folder
          </label>
          <input
            id="file-filter-input"
            type="text"
            value={searchQuery}
            onFocus={collapsePanels}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={`Filter ${entries.length} items...`}
            className="w-full bg-transparent text-xs focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="text-muted hover:text-current p-0.5"
              aria-label="Clear search filter"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={toggleSelectAll}
          disabled={filteredEntries.length === 0}
          className="subtle-surface text-muted hover:text-current inline-flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-40"
        >
          {allVisibleSelected ? (
            <CheckSquare className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
          ) : (
            <Square className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          All
        </button>
      </div>

      {/* Inline New Folder Form */}
      {creatingFolder && (
        <div className="subtle-surface flex items-center gap-2 rounded-xl p-2">
          <label htmlFor="new-folder-input" className="sr-only">
            New folder name
          </label>
          <input
            id="new-folder-input"
            type="text"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreateFolder();
              if (e.key === 'Escape') setCreatingFolder(false);
            }}
            placeholder="New folder name..."
            autoFocus
            className="card-surface min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
          <button
            type="button"
            onClick={() => void handleCreateFolder()}
            disabled={!newFolderName.trim() || Boolean(transferring)}
            className="rounded-lg bg-emerald-500 px-2.5 py-1.5 text-xs font-semibold text-slate-950 disabled:opacity-40"
          >
            Create
          </button>
        </div>
      )}

      {/* Active Transfer Banner */}
      {transferring && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-col gap-1.5 rounded-xl bg-sky-500/15 px-3 py-2 text-xs font-medium text-sky-600 dark:text-sky-400"
        >
          <div className="flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span className="truncate">{transferring}</span>
          </div>
          <div
            className="progress-indeterminate h-0.5 w-full rounded-full bg-sky-500/20 text-sky-400"
            aria-hidden="true"
          />
        </div>
      )}

      {/* Auto-Dismissing Ephemeral Toast (3s) */}
      {toast && !transferring && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-2 rounded-xl bg-emerald-500/15 px-3 py-1.5 text-xs text-emerald-600 dark:text-emerald-400"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{toast}</span>
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-emerald-300/70 hover:text-emerald-200 p-0.5"
            aria-label="Dismiss notification"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Directory Listing (expands taller inside Chapter folder mode!) */}
      <div
        className={`subtle-surface overflow-y-auto rounded-xl divide-y divide-current/5 ${
          isAtRoot ? 'max-h-72' : 'max-h-[410px]'
        }`}
      >
        {loading && entries.length === 0 ? (
          <div className="text-muted flex items-center justify-center gap-2 py-10 text-xs">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Reading {activeVolume.label}...
          </div>
        ) : filteredEntries.length === 0 ? (
          <p className="text-muted py-10 text-center text-xs">
            {searchQuery
              ? `No items matching "${searchQuery}".`
              : 'Folder is empty — drop files from Finder here or click Send.'}
          </p>
        ) : (
          filteredEntries.map((entry) => {
            const isSelected = selectedPaths.has(entry.path);
            const isConfirming = confirmDeletePath === entry.path;
            return (
              <div
                key={entry.path}
                className={`flex items-center justify-between gap-2 px-2.5 py-2 text-xs transition-colors ${
                  isSelected ? 'bg-emerald-500/10' : 'hover:bg-emerald-500/5'
                }`}
              >
                <button
                  type="button"
                  onClick={() => toggleSelect(entry.path)}
                  className="text-muted hover:text-emerald-500 shrink-0 p-1"
                  aria-label={`${isSelected ? 'Deselect' : 'Select'} ${entry.name}`}
                  aria-pressed={isSelected}
                >
                  {isSelected ? (
                    <CheckSquare className="h-4 w-4 text-emerald-500" aria-hidden="true" />
                  ) : (
                    <Square className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    collapsePanels();
                    if (entry.is_dir) {
                      setSearchQuery('');
                      void loadDirectory(entry.path);
                    } else {
                      void handleDownloadSingle(entry);
                    }
                  }}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <FileTypeIcon name={entry.name} isDir={entry.is_dir} />
                  <div className="min-w-0">
                    <p className="truncate font-medium">{entry.name}</p>
                    <p className="text-muted tabular-nums text-[10px]">
                      {entry.is_dir ? 'Folder' : formatBytes(entry.size)}
                    </p>
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-1">
                  {isConfirming ? (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleDeleteSingle(entry)}
                        className="rounded-md bg-rose-500 px-2 py-1 text-[10px] font-semibold text-white"
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeletePath(null)}
                        className="text-muted rounded-md px-1.5 py-1 text-[10px]"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(transferring)}
                        onClick={() => void handleDownloadSingle(entry)}
                        className="text-muted hover:text-emerald-500 rounded-md p-1.5 transition-colors disabled:opacity-40"
                        aria-label={`Download ${entry.name}`}
                        title={
                          settings.saveMode === 'ask'
                            ? 'Save As...'
                            : `Auto-save${settings.organizeByType ? ' by type' : ''}`
                        }
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(transferring)}
                        onClick={() => {
                          collapsePanels();
                          setConfirmDeletePath(entry.path);
                        }}
                        className="text-muted hover:text-rose-500 rounded-md p-1.5 transition-colors disabled:opacity-40"
                        aria-label={`Delete ${entry.name}`}
                        title="Delete on phone"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Sticky Bottom Multi-Select Action Footer (always reachable while scrolling!) */}
      {selectedPaths.size > 0 && (
        <div className="sticky bottom-1.5 z-20 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-slate-900/95 px-3 py-2 text-xs shadow-lg backdrop-blur-md">
          <span className="font-semibold text-emerald-400 tabular-nums">
            {selectedPaths.size} selected
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={Boolean(transferring)}
              onClick={() => void handleBulkDownload()}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              <Download className="h-3 w-3" aria-hidden="true" />
              Download ({selectedPaths.size})
            </button>

            {confirmBulkDelete ? (
              <>
                <button
                  type="button"
                  disabled={Boolean(transferring)}
                  onClick={() => void handleBulkDelete()}
                  className="rounded-lg bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmBulkDelete(false)}
                  className="px-1.5 py-1 text-[11px] text-slate-300 hover:text-white"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={Boolean(transferring)}
                onClick={() => setConfirmBulkDelete(true)}
                className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-400 hover:bg-rose-500/20 disabled:opacity-50"
              >
                Delete
              </button>
            )}

            <button
              type="button"
              onClick={() => setSelectedPaths(new Set())}
              className="p-1 text-slate-300 hover:text-white"
              aria-label="Clear selection"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
