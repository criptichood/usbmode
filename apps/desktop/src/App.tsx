import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  FolderOpen,
  Globe,
  Loader2,
  Network,
  Power,
  RotateCcw,
  Shield,
  Wifi,
  X,
} from 'lucide-react';
import {
  connectTunnel,
  disconnectTunnel,
  elevateDaemon,
  ensureDaemonRunning,
  fetchLogs,
  fetchStatus,
  isTauriRuntime,
  refreshDevices,
  resetDaemon,
  setAutoReconnect,
  setTrayStatus,
  subscribeDaemonEvents,
} from './api';
import { DeviceCard } from './components/DeviceCard';
import { FileTransferPanel } from './components/FileTransferPanel';
import { LogDrawer, type LogTab } from './components/LogDrawer';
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
  const [busy, setBusy] = useState(false);
  const [resettingDaemon, setResettingDaemon] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedError, setCopiedError] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logTab, setLogTab] = useState<LogTab>('connection');
  const [activeView, setActiveView] = useState<'tether' | 'files'>('tether');

  const stopEventsRef = useRef<(() => void) | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextClientErrId = useRef(1_000_000);

  const recordClientError = useCallback((message: string) => {
    setActionError(message);
    nextClientErrId.current += 1;
    setClientErrors((prev) => [
      ...prev.slice(-99),
      {
        id: nextClientErrId.current,
        timestamp: Date.now(),
        level: 'error',
        message,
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
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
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

  const matchedReadyDevice =
    devices.find((d) => d.serial === selectedSerial && d.state === 'device') ||
    devices.find((d) => d.state === 'device');

  // Stabilize device identity across 1 Hz SSE ticks so FileTransferPanel doesn't churn effects.
  const readyDevice = useMemo(
    () => matchedReadyDevice,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      matchedReadyDevice?.serial,
      matchedReadyDevice?.state,
      matchedReadyDevice?.model,
      matchedReadyDevice?.vpn_active,
    ]
  );

  const handleToggleConnection = async () => {
    setActionError(null);
    setBusy(true);
    try {
      if (isConnected) {
        await disconnectTunnel();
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

        await connectTunnel(selectedMode, readyDevice?.serial || selectedSerial);
      }
      await loadLogs();
    } catch (err) {
      recordClientError(err instanceof Error ? err.message : String(err));
      await loadLogs();
    } finally {
      setBusy(false);
    }
  };

  const handleResetDaemon = async () => {
    setResettingDaemon(true);
    setActionError(null);
    try {
      await resetDaemon();
      subscribeToDaemon();
      const snap = await fetchStatus();
      setStatus(snap);
      setDaemonOffline(false);
      await loadLogs();
    } catch (err) {
      recordClientError(
        typeof err === 'string' ? err : err instanceof Error ? err.message : 'Failed to restart daemon'
      );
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
            : 'Unable to reach usbmode-daemon'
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

  const activeErrorText = actionError || status?.last_error || null;

  const handleCopyError = async () => {
    if (!activeErrorText) return;
    try {
      await navigator.clipboard.writeText(activeErrorText);
      setCopiedError(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedError(false), 1600);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleToggleAutoReconnect = async () => {
    const next = !(status?.auto_reconnect ?? true);
    try {
      const updated = await setAutoReconnect(next);
      setStatus(updated);
    } catch (err) {
      recordClientError(err instanceof Error ? err.message : 'Failed to update auto-reconnect');
    }
  };

  const rxBps = status?.metrics?.rx_bytes_per_sec ?? 0;
  const txBps = status?.metrics?.tx_bytes_per_sec ?? 0;
  const rxTotal = status?.metrics?.bytes_rx_total ?? 0;
  const txTotal = status?.metrics?.bytes_tx_total ?? 0;
  const activeStreams = status?.metrics?.active_streams ?? 0;

  return (
    <div className="mx-auto flex min-h-full max-w-md flex-col gap-3.5 p-4">
      {/* Header */}
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div
            className={`flex h-9 w-9 items-center justify-center rounded-xl transition-colors ${
              isConnected
                ? 'bg-emerald-500/20 text-emerald-500'
                : 'subtle-surface text-muted'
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
            <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-500">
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
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
                daemonOffline
                  ? 'bg-rose-500/15 text-rose-500'
                  : isConnected
                    ? 'bg-emerald-500/15 text-emerald-500'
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

      {/* Primary View Switcher: Tether | Files */}
      <nav
        className="subtle-surface grid grid-cols-2 gap-1 rounded-xl p-1"
        aria-label="Primary workspace"
      >
        <button
          type="button"
          aria-pressed={activeView === 'tether'}
          onClick={() => setActiveView('tether')}
          className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-all ${
            activeView === 'tether'
              ? 'card-surface text-emerald-500 shadow-xs'
              : 'text-muted hover:text-current'
          }`}
        >
          <Network className="h-3.5 w-3.5" aria-hidden="true" />
          USB Tether
        </button>
        <button
          type="button"
          aria-pressed={activeView === 'files'}
          onClick={() => setActiveView('files')}
          className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-all ${
            activeView === 'files'
              ? 'card-surface text-emerald-500 shadow-xs'
              : 'text-muted hover:text-current'
          }`}
        >
          <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
          File Transfer
        </button>
      </nav>

      {/* Main Content */}
      <main className="flex flex-1 flex-col gap-3.5">
        {/* Copyable Error Alert (visible in both Tether & File Transfer views) */}
        {activeErrorText && (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-600 dark:text-rose-400"
          >
            <div className="flex items-start justify-between gap-2.5">
              <p className="select-text break-words font-mono leading-relaxed">{activeErrorText}</p>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={handleCopyError}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-600 transition-colors hover:bg-rose-500/20 dark:text-rose-300"
                  aria-label="Copy error message"
                >
                  {copiedError ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      Copy
                    </>
                  )}
                </button>
                {actionError && (
                  <button
                    type="button"
                    onClick={() => setActionError(null)}
                    className="rounded-lg p-1 text-rose-500/80 transition-colors hover:bg-rose-500/20 hover:text-rose-600 dark:hover:text-rose-300"
                    aria-label="Dismiss error"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            {isTauriRuntime() &&
              (daemonOffline ||
                activeErrorText.includes('47192') ||
                activeErrorText.toLowerCase().includes('occupied') ||
                activeErrorText.toLowerCase().includes('daemon')) && (
                <button
                  type="button"
                  disabled={resettingDaemon}
                  onClick={() => void handleResetDaemon()}
                  className="inline-flex w-fit items-center gap-1.5 rounded-lg bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-rose-400 disabled:opacity-50"
                >
                  {resettingDaemon ? (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  )}
                  {resettingDaemon ? 'Stopping stale daemon...' : 'Restart Daemon & Free Port'}
                </button>
              )}
          </div>
        )}

        {activeView === 'files' ? (
          <PanelErrorBoundary name="File Transfer">
            <FileTransferPanel
              device={readyDevice}
              onError={recordClientError}
              onActivity={loadLogs}
            />
          </PanelErrorBoundary>
        ) : (
          <>
        {/* Connection Hero Card */}
        <section className="card-surface rounded-2xl p-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-semibold">
                {isConnected
                  ? status.mode === 'tun'
                    ? `Virtual NIC (${status.tun_interface || 'utun'})`
                    : `Local Proxy (${status.listen_addr || '127.0.0.1:1080'})`
                  : 'Ready to Tether'}
              </p>
              <p className="text-muted mt-0.5 text-xs">
                {isConnected
                  ? `Uptime ${formatUptime(status.uptime_sec)} • ${activeStreams} active streams`
                  : readyDevice
                    ? `Connected to ${readyDevice.model || readyDevice.serial}`
                    : 'Connect an Android phone via USB'}
              </p>
            </div>

            <button
              type="button"
              onClick={handleToggleConnection}
              disabled={isTransitioning || (!isConnected && !readyDevice && !daemonOffline)}
              aria-pressed={isConnected}
              className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold shadow-sm transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                isConnected
                  ? 'bg-rose-500 text-white hover:bg-rose-600'
                  : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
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
          <div className="subtle-surface mt-3.5 grid grid-cols-2 gap-1 rounded-xl p-1" role="group" aria-label="Routing mode">
            <button
              type="button"
              disabled={isConnected || isTransitioning}
              aria-pressed={selectedMode === 'tun'}
              onClick={() => setSelectedMode('tun')}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-semibold transition-all disabled:opacity-70 ${
                selectedMode === 'tun'
                  ? 'card-surface shadow-xs text-emerald-500'
                  : 'text-muted hover:text-current'
              }`}
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              Virtual NIC (All Apps)
            </button>
            <button
              type="button"
              disabled={isConnected || isTransitioning}
              aria-pressed={selectedMode === 'proxy'}
              onClick={() => setSelectedMode('proxy')}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-semibold transition-all disabled:opacity-70 ${
                selectedMode === 'proxy'
                  ? 'card-surface shadow-xs text-emerald-500'
                  : 'text-muted hover:text-current'
              }`}
            >
              <Wifi className="h-3.5 w-3.5" aria-hidden="true" />
              Proxy Only (No Admin)
            </button>
          </div>

          {selectedMode === 'tun' && !status?.elevated && !isConnected && (
            <p className="text-muted mt-2.5 flex items-center gap-1.5 text-[11px]">
              <Shield className="h-3.5 w-3.5 shrink-0 text-sky-500" aria-hidden="true" />
              Clicking Connect will request administrator permission once to create your virtual network card.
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
            <div className="text-muted flex items-center gap-1.5 text-xs font-medium">
              <ArrowDown className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
              Download
            </div>
            <p className="tabular-nums mt-1 text-xl font-bold tracking-tight">
              {formatRate(rxBps)}
            </p>
            <p className="text-muted tabular-nums mt-0.5 text-[11px]">
              Session: {formatBytes(rxTotal)}
            </p>
          </div>

          <div className="card-surface rounded-2xl p-3.5">
            <div className="text-muted flex items-center gap-1.5 text-xs font-medium">
              <ArrowUp className="h-3.5 w-3.5 text-sky-500" aria-hidden="true" />
              Upload
            </div>
            <p className="tabular-nums mt-1 text-xl font-bold tracking-tight">
              {formatRate(txBps)}
            </p>
            <p className="text-muted tabular-nums mt-0.5 text-[11px]">
              Session: {formatBytes(txTotal)}
            </p>
          </div>
        </div>

        {/* Live 60s Throughput Graph */}
        <SpeedChart history={history} connected={isConnected} />

        {/* Device Card */}
        <DeviceCard
          devices={devices}
          selectedSerial={selectedSerial}
          onSelectSerial={setSelectedSerial}
          onRefresh={handleRefresh}
          refreshing={refreshing}
          disabled={isConnected || isTransitioning}
        />
          </>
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
