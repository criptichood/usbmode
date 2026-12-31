import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Camera,
  Check,
  FolderOpen,
  Globe,
  Loader2,
  Network,
  Power,
  RotateCcw,
  Shield,
  Smartphone,
  Wifi,
} from 'lucide-react';
import {
  connectTunnel,
  disconnectTunnel,
  elevateDaemon,
  ensureDaemonRunning,
  fetchLogs,
  fetchStatus,
  getErrorCode,
  isTauriRuntime,
  refreshDevices,
  resetDaemon,
  setAutoReconnect,
  setTrayStatus,
  subscribeDaemonEvents,
} from './api';
import { CameraPanel } from './components/CameraPanel';
import { DataUsagePanel } from './components/DataUsagePanel';
import { DeviceCard } from './components/DeviceCard';
import { ErrorAlert } from './components/ErrorAlert';
import { FileTransferPanel } from './components/FileTransferPanel';
import { LogDrawer, type LogTab } from './components/LogDrawer';
import { MirrorPanel } from './components/MirrorPanel';
import { PanelErrorBoundary } from './components/PanelErrorBoundary';
import { SpeedChart } from './components/SpeedChart';
import { formatBytes, formatRate, formatUptime } from './format';
import type { LogEntry, StatusSnapshot, TunnelMode } from './types';

export default function App() {
  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  const [daemonLogs, setDaemonLogs] = useState<LogEntry[]>([]);
  const [clientErrors, setClientErrors] = useState<LogEntry[]>([]);
  const [daemonOffline, setDaemonOffline] = useState(false);
  const [selectedMode, setSelectedMode] = useState<TunnelMode>('tun');
  const [selectedSerial, setSelectedSerial] = useState('');
  const [filesSerial, setFilesSerial] = useState('');
  const [mirrorSerial, setMirrorSerial] = useState('');
  const [cameraSerial, setCameraSerial] = useState('');
  const [busy, setBusy] = useState(false);
  const [resettingDaemon, setResettingDaemon] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState<{ message: string; code?: string } | null>(null);
  const [dismissedStatusError, setDismissedStatusError] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logTab, setLogTab] = useState<LogTab>('connection');
  const [activeView, setActiveView] = useState<'tether' | 'files' | 'mirror' | 'camera' | 'usage'>('tether');

  const stopEventsRef = useRef<(() => void) | null>(null);
  const nextClientErrId = useRef(1_000_000);

  const recordClientError = useCallback((message: string, code?: string) => {
    setActionError(code ? { message, code } : { message });
    nextClientErrId.current += 1;
    setClientErrors((prev) => [
      ...prev.slice(-99),
      {
        id: nextClientErrId.current,
        timestamp: Date.now(),
        level: 'error',
        message,
        ...(code ? { code } : {}),
      },
    ]);
  }, []);

  const loadLogs = useCallback(async () => {
    try {
      const items = await fetchLogs();
      setDaemonLogs(items);
    } catch {
      // Ignore while daemon restarts
    }
  }, []);

  const subscribeToDaemon = useCallback(() => {
    if (stopEventsRef.current) {
      stopEventsRef.current();
      stopEventsRef.current = null;
    }

    stopEventsRef.current = subscribeDaemonEvents(
      (snap) => {
        setStatus(snap);
        setDaemonOffline(false);
        if (snap.state === 'connected') {
          void setTrayStatus(`↓ ${formatRate(snap.metrics?.rx_bytes_per_sec ?? 0)}`);
        } else {
          void setTrayStatus('');
        }
      },
      () => {
        setDaemonOffline(true);
      }
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await ensureDaemonRunning();
        const initial = await fetchStatus();
        if (!cancelled) {
          setStatus(initial);
          setDaemonOffline(false);
          if (initial.state === 'connected') {
            setSelectedMode(initial.mode);
          }
          await loadLogs();
          subscribeToDaemon();
        }
      } catch {
        if (!cancelled) {
          setDaemonOffline(true);
          subscribeToDaemon();
        }
      }
    })();

    return () => {
      cancelled = true;
      stopEventsRef.current?.();
      stopEventsRef.current = null;
    };
  }, [loadLogs, subscribeToDaemon]);

  useEffect(() => {
    if (logsOpen || status?.state) {
      void loadLogs();
    }
  }, [logsOpen, status?.state, loadLogs]);

  const isConnected = status?.state === 'connected';
  const isTransitioning =
    busy || status?.state === 'connecting' || status?.state === 'disconnecting';

  const devices = Array.isArray(status?.devices) ? status.devices : [];
  const history = Array.isArray(status?.history) ? status.history : [];

  const readyDevicesKey = devices
    .filter((d) => d.state === 'device')
    .map((d) => `${d.serial}:${d.model}:${d.vpn_active}`)
    .join('|');
  const pickReadyDevice = (serial: string) =>
    devices.find((d) => d.serial === serial && d.state === 'device') ||
    devices.find((d) => d.state === 'device');

  // Stabilize device identity across 1 Hz SSE ticks so panels don't churn effects.
  const readyDevice = useMemo(
    () => pickReadyDevice(selectedSerial),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedSerial, readyDevicesKey]
  );
  const filesDevice = useMemo(
    () => pickReadyDevice(filesSerial),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filesSerial, readyDevicesKey]
  );
  const mirrorDevice = useMemo(
    () => pickReadyDevice(mirrorSerial),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mirrorSerial, readyDevicesKey]
  );
  const cameraDevice = useMemo(
    () => pickReadyDevice(cameraSerial),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cameraSerial, readyDevicesKey]
  );

  const handleToggleConnection = async () => {
    setActionError(null);
    setBusy(true);
    try {
      if (isConnected) {
        const snap = await disconnectTunnel();
        setStatus(snap);
        await setTrayStatus('');
      } else {
        // In Virtual NIC (TUN) mode, go straight to elevateDaemon when not elevated or daemon is offline
        // so any stale root daemon on :47192 is replaced cleanly inside the single OS admin prompt.
        if (selectedMode === 'tun' && (!status?.elevated || daemonOffline)) {
          await elevateDaemon();
          subscribeToDaemon();
        } else if (daemonOffline) {
          await ensureDaemonRunning();
          subscribeToDaemon();
        }

        const snap = await connectTunnel(selectedMode, readyDevice?.serial || selectedSerial);
        setStatus(snap);
        setDaemonOffline(false);
        setDismissedStatusError(null);
        if (snap.state === 'connected') {
          void setTrayStatus(`↓ ${formatRate(snap.metrics?.rx_bytes_per_sec ?? 0)}`);
        }
      }
      await loadLogs();
    } catch (err) {
      recordClientError(err instanceof Error ? err.message : String(err), getErrorCode(err));
      await loadLogs();
    } finally {
      setBusy(false);
    }
  };

  const handleResetDaemon = async () => {
    setResettingDaemon(true);
    setStatusNotice(null);
    try {
      await resetDaemon();
      subscribeToDaemon();
      const snap = await fetchStatus();
      setStatus(snap);
      setDaemonOffline(false);
      setActionError(null);
      setDismissedStatusError(null);
      setStatusNotice('Background services restarted and connected.');
      setTimeout(() => setStatusNotice(null), 4000);
      await loadLogs();
    } catch (err) {
      const msg =
        typeof err === 'string'
          ? err
          : err instanceof Error
            ? err.message
            : 'Failed to restart background services';
      recordClientError(`Restart Background Service failed: ${msg}`, getErrorCode(err));
    } finally {
      setResettingDaemon(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      if (daemonOffline) {
        await ensureDaemonRunning();
        subscribeToDaemon();
      }
      await refreshDevices();
      const snap = await fetchStatus();
      setStatus(snap);
      setDaemonOffline(false);
    } catch (err) {
      recordClientError(
        typeof err === 'string'
          ? err
          : err instanceof Error
            ? err.message
            : 'Unable to reach usbmode-daemon',
        getErrorCode(err)
      );
    } finally {
      setRefreshing(false);
    }
  };

  const connectionLogs = useMemo(
    () => daemonLogs.filter((l) => l.level !== 'error'),
    [daemonLogs]
  );

  const errorLogs = useMemo(() => {
    const combined = [
      ...daemonLogs.filter((l) => l.level === 'error' || l.level === 'warn'),
      ...clientErrors,
    ];
    combined.sort((a, b) => a.timestamp - b.timestamp);
    return combined;
  }, [daemonLogs, clientErrors]);

  const statusError = status?.last_error || null;
  const statusErrorCode = status?.last_error_code || undefined;
  const statusErrorKey = statusError ? `${statusError}|${statusErrorCode ?? ''}` : null;
  const showStatusError = Boolean(
    statusError && statusErrorKey && statusErrorKey !== dismissedStatusError
  );
  const activeErrorText = actionError?.message || (showStatusError ? statusError : null);
  const activeErrorCode = actionError?.code ?? (showStatusError ? statusErrorCode : undefined);

  const handleDismissError = () => {
    if (actionError) {
      setActionError(null);
      return;
    }
    if (statusErrorKey) {
      setDismissedStatusError(statusErrorKey);
    }
  };

  const handleToggleAutoReconnect = async () => {
    const next = !(status?.auto_reconnect ?? true);
    try {
      const updated = await setAutoReconnect(next);
      setStatus(updated);
    } catch (err) {
      recordClientError(
        err instanceof Error ? err.message : 'Failed to update auto-reconnect',
        getErrorCode(err)
      );
    }
  };

  const rxBps = status?.metrics?.rx_bytes_per_sec ?? 0;
  const txBps = status?.metrics?.tx_bytes_per_sec ?? 0;
  const rxTotal = status?.metrics?.bytes_rx_total ?? 0;
  const txTotal = status?.metrics?.bytes_tx_total ?? 0;
  const activeStreams = status?.metrics?.active_streams ?? 0;

  return (
    <div className="relative mx-auto flex min-h-full w-full max-w-md flex-col gap-3.5 p-4 md:max-w-4xl md:gap-4 md:p-5">
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 -z-10 h-64 bg-[radial-gradient(ellipse_at_top,rgba(16,185,129,0.10),transparent_65%)]"
      />
      {/* Header */}
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div
            className={`flex h-9 w-9 items-center justify-center rounded-xl border transition-colors ${
              isConnected
                ? 'border-emerald-500/30 bg-emerald-500/20 text-emerald-400'
                : 'subtle-surface border-current/10 text-muted'
            }`}
          >
            <Network className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-base font-bold leading-tight tracking-tight">USBMode</h1>
            <p className="text-muted text-[11px]">USB VPN Tethering</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {status?.elevated && (
            <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-400">
              <Shield className="h-3 w-3" aria-hidden="true" />
              TUN Ready
            </span>
          )}
          {daemonOffline && isTauriRuntime() ? (
            <button
              type="button"
              disabled={resettingDaemon}
              onClick={() => void handleResetDaemon()}
              title="Stop any stale USBMode daemon occupying port 47192 and start a fresh one"
              className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/15 px-2.5 py-1 text-xs font-semibold text-rose-500 transition-colors hover:bg-rose-500/25 disabled:opacity-50"
            >
              {resettingDaemon ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
              )}
              {resettingDaemon ? 'Restarting...' : 'Restart Daemon'}
            </button>
          ) : (
            <span
              role="status"
              aria-live="polite"
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
                daemonOffline
                  ? 'bg-rose-500/15 text-rose-500'
                  : isConnected
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'subtle-surface text-muted'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  daemonOffline
                    ? 'bg-rose-500'
                    : isConnected
                      ? 'bg-emerald-500 animate-pulse'
                      : 'bg-slate-400'
                }`}
                aria-hidden="true"
              />
              {daemonOffline ? 'Daemon Off' : isConnected ? 'Connected' : 'Disconnected'}
            </span>
          )}
        </div>
      </header>

      {/* Primary View Switcher: Tether | Files | Data Usage */}
      <nav
        className="subtle-surface grid grid-cols-5 gap-1 rounded-xl p-1"
        aria-label="Primary workspace"
      >
        <button
          type="button"
          aria-pressed={activeView === 'tether'}
          onClick={() => setActiveView('tether')}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs font-semibold transition-all ${
            activeView === 'tether'
              ? 'card-surface text-emerald-500 shadow-xs'
              : 'text-muted hover:text-current'
          }`}
        >
          <Network className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Tether
        </button>
        <button
          type="button"
          aria-pressed={activeView === 'files'}
          onClick={() => setActiveView('files')}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs font-semibold transition-all ${
            activeView === 'files'
              ? 'card-surface text-emerald-500 shadow-xs'
              : 'text-muted hover:text-current'
          }`}
        >
          <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Files
        </button>
        <button
          type="button"
          aria-pressed={activeView === 'mirror'}
          onClick={() => setActiveView('mirror')}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs font-semibold transition-all ${
            activeView === 'mirror'
              ? 'card-surface text-emerald-500 shadow-xs'
              : 'text-muted hover:text-current'
          }`}
        >
          <Smartphone className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Mirror
        </button>
        <button
          type="button"
          aria-pressed={activeView === 'camera'}
          onClick={() => setActiveView('camera')}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs font-semibold transition-all ${
            activeView === 'camera'
              ? 'card-surface text-emerald-500 shadow-xs'
              : 'text-muted hover:text-current'
          }`}
        >
          <Camera className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Camera
        </button>
        <button
          type="button"
          aria-pressed={activeView === 'usage'}
          onClick={() => setActiveView('usage')}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs font-semibold transition-all ${
            activeView === 'usage'
              ? 'card-surface text-emerald-500 shadow-xs'
              : 'text-muted hover:text-current'
          }`}
        >
          <BarChart3 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Usage
        </button>
      </nav>

      {/* Main Content */}
      <main className="flex flex-1 flex-col gap-3.5">
        {statusNotice && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs font-medium text-emerald-400"
          >
            <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{statusNotice}</span>
          </div>
        )}

        {/* Friendly copyable Error Alert (visible in both Tether & File Transfer views) */}
        {activeErrorText && (
          <ErrorAlert
            rawError={activeErrorText}
            code={activeErrorCode}
            onDismiss={handleDismissError}
            canRestartDaemon={isTauriRuntime()}
            daemonOffline={daemonOffline}
            restarting={resettingDaemon}
            onRestartDaemon={() => void handleResetDaemon()}
            onOpenDiagnostics={() => {
              setLogTab('errors');
              setLogsOpen(true);
            }}
          />
        )}

        {activeView === 'usage' ? (
          <PanelErrorBoundary name="Data Usage">
            <DataUsagePanel onError={recordClientError} />
          </PanelErrorBoundary>
        ) : activeView === 'camera' ? (
          <PanelErrorBoundary name="Phone Camera">
            <CameraPanel
              device={cameraDevice}
              devices={devices}
              onSelectDevice={setCameraSerial}
              onError={recordClientError}
            />
          </PanelErrorBoundary>
        ) : activeView === 'mirror' ? (
          <PanelErrorBoundary name="Screen Mirror">
            <MirrorPanel
              device={mirrorDevice}
              devices={devices}
              onSelectDevice={setMirrorSerial}
              onError={recordClientError}
            />
          </PanelErrorBoundary>
        ) : activeView === 'files' ? (
          <PanelErrorBoundary name="File Transfer">
            <FileTransferPanel
              device={filesDevice}
              devices={devices}
              onSelectDevice={setFilesSerial}
              onError={recordClientError}
              onActivity={loadLogs}
            />
          </PanelErrorBoundary>
        ) : (
          <div className="grid gap-3.5 md:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] md:items-start">
            <div className="flex flex-col gap-3.5">
              {/* Connection Hero Card */}
              <section
                className={`card-surface rounded-2xl p-4 transition-shadow ${
                  isConnected
                    ? 'shadow-[0_0_30px_-12px_rgba(16,185,129,0.45)] ring-1 ring-emerald-500/30'
                    : ''
                }`}
              >
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          isConnected
                            ? 'animate-pulse bg-emerald-500'
                            : isTransitioning
                              ? 'bg-amber-400'
                              : 'bg-slate-500'
                        }`}
                        aria-hidden="true"
                      />
                      <p className="truncate text-sm font-semibold">
                        {isConnected
                          ? status.mode === 'tun'
                            ? `Virtual NIC (${status.tun_interface || 'utun'})`
                            : `Local Proxy (${status.listen_addr || '127.0.0.1:1080'})`
                          : isTransitioning
                            ? 'Starting tunnel...'
                            : 'Ready to Tether'}
                      </p>
                    </div>
                    <p className="text-muted mt-1 text-xs" aria-live="polite">
                      {isConnected
                        ? `Uptime ${formatUptime(status.uptime_sec)} • ${activeStreams} active streams`
                        : readyDevice
                          ? `${readyDevice.model || readyDevice.serial} ready over USB`
                          : 'Connect an Android phone via USB to begin'}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleToggleConnection}
                    disabled={isTransitioning || (!isConnected && !readyDevice && !daemonOffline)}
                    aria-pressed={isConnected}
                    className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold shadow-sm ring-1 transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 ${
                      isConnected
                        ? 'bg-rose-500 text-white ring-rose-400/50 hover:bg-rose-600'
                        : 'bg-emerald-500 text-slate-950 ring-emerald-400/50 hover:bg-emerald-400'
                    }`}
                  >
                    {isTransitioning ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Power className="h-4 w-4" aria-hidden="true" />
                    )}
                    {isTransitioning
                      ? isConnected
                        ? 'Stopping...'
                        : 'Starting...'
                      : isConnected
                        ? 'Disconnect'
                        : 'Connect'}
                  </button>
                </div>

                {/* Mode Selector */}
                <div
                  className="subtle-surface mt-3.5 grid grid-cols-2 gap-1 rounded-xl p-1"
                  role="group"
                  aria-label="Routing mode"
                >
                  <button
                    type="button"
                    disabled={isConnected || isTransitioning}
                    aria-pressed={selectedMode === 'tun'}
                    onClick={() => setSelectedMode('tun')}
                    title="Route all system traffic through a dedicated virtual network card (requires admin permission)"
                    className={`flex flex-col items-center justify-center gap-0.5 rounded-lg px-2 py-1.5 transition-all disabled:opacity-70 ${
                      selectedMode === 'tun'
                        ? 'card-surface text-emerald-500 shadow-xs'
                        : 'text-muted hover:text-current'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                      <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                      Virtual NIC
                    </span>
                    <span
                      className={`text-[10px] ${
                        selectedMode === 'tun' ? 'text-emerald-500/80' : 'text-muted'
                      }`}
                    >
                      All apps
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={isConnected || isTransitioning}
                    aria-pressed={selectedMode === 'proxy'}
                    onClick={() => setSelectedMode('proxy')}
                    title="Expose a local SOCKS5 + HTTP proxy on 127.0.0.1:1080 without administrator rights"
                    className={`flex flex-col items-center justify-center gap-0.5 rounded-lg px-2 py-1.5 transition-all disabled:opacity-70 ${
                      selectedMode === 'proxy'
                        ? 'card-surface text-emerald-500 shadow-xs'
                        : 'text-muted hover:text-current'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                      <Wifi className="h-3.5 w-3.5" aria-hidden="true" />
                      Proxy only
                    </span>
                    <span
                      className={`text-[10px] ${
                        selectedMode === 'proxy' ? 'text-emerald-500/80' : 'text-muted'
                      }`}
                    >
                      No admin needed
                    </span>
                  </button>
                </div>

                {selectedMode === 'tun' && !status?.elevated && !isConnected && (
                  <p className="text-muted mt-2.5 flex items-start gap-1.5 text-[11px] leading-relaxed">
                    <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-500" aria-hidden="true" />
                    One-time administrator approval is needed to create the virtual network adapter.
                  </p>
                )}

                {/* Auto-Reconnect Switch */}
                <div className="mt-3 flex items-center justify-between border-t border-current/10 pt-2.5">
                  <span id="auto-reconnect-label" className="text-muted text-xs">
                    Auto-reconnect if USB replugs
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={status?.auto_reconnect ?? true}
                    aria-labelledby="auto-reconnect-label"
                    disabled={daemonOffline}
                    onClick={handleToggleAutoReconnect}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-40 ${
                      (status?.auto_reconnect ?? true) ? 'bg-emerald-500' : 'bg-slate-600'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                        (status?.auto_reconnect ?? true) ? 'translate-x-4.5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              </section>

              {/* Live Speed Cards */}
              <div className="grid grid-cols-2 gap-3">
                <div className="card-surface rounded-2xl p-3.5">
                  <div className="flex items-center justify-between">
                    <div className="text-muted flex items-center gap-1.5 text-xs font-medium">
                      <ArrowDown className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
                      Download
                    </div>
                    {isConnected && (
                      <span className="text-[10px] font-semibold text-emerald-500">Live</span>
                    )}
                  </div>
                  <p className="tabular-nums mt-1.5 text-2xl font-bold tracking-tight">
                    {formatRate(rxBps)}
                  </p>
                  <p className="text-muted tabular-nums mt-0.5 text-[11px]">
                    Session {formatBytes(rxTotal)}
                  </p>
                </div>

                <div className="card-surface rounded-2xl p-3.5">
                  <div className="flex items-center justify-between">
                    <div className="text-muted flex items-center gap-1.5 text-xs font-medium">
                      <ArrowUp className="h-3.5 w-3.5 text-sky-500" aria-hidden="true" />
                      Upload
                    </div>
                    {isConnected && (
                      <span className="text-[10px] font-semibold text-sky-400">Live</span>
                    )}
                  </div>
                  <p className="tabular-nums mt-1.5 text-2xl font-bold tracking-tight">
                    {formatRate(txBps)}
                  </p>
                  <p className="text-muted tabular-nums mt-0.5 text-[11px]">
                    Session {formatBytes(txTotal)}
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-3.5">
              {/* Live 60s Throughput Graph */}
              <SpeedChart history={history} connected={isConnected} />

              {/* Device Card */}
              <DeviceCard
                devices={devices}
                adbError={status?.adb_error}
                selectedSerial={selectedSerial}
                onSelectSerial={setSelectedSerial}
                onRefresh={handleRefresh}
                refreshing={refreshing}
                disabled={isConnected || isTransitioning}
              />
            </div>
          </div>
        )}

        {/* Diagnostics Drawer (Connection Log + Error Log) */}
        <LogDrawer
          connectionLogs={connectionLogs}
          errorLogs={errorLogs}
          open={logsOpen}
          activeTab={logTab}
          onSelectTab={setLogTab}
          onToggle={() => setLogsOpen((o) => !o)}
        />
      </main>

      {/* Footer */}
      <footer className="text-muted flex items-center justify-between pt-1 text-[11px]">
        <span className="inline-flex items-center gap-1.5">
          <Activity className="h-3 w-3 text-emerald-500" aria-hidden="true" />
          {status ? `Daemon v${status.version} (${status.os}/${status.arch})` : 'Waiting for daemon...'}
        </span>
        {isConnected && status?.listen_addr && (
          <span className="tabular-nums font-mono">{status.listen_addr}</span>
        )}
      </footer>
    </div>
  );
}
