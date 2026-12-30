import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  Clock,
  Loader2,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import { fetchUsage, getErrorCode } from '../api';
import { formatBytes } from '../format';
import type { UsageData } from '../types';
import {
  aggregateUsageByDevice,
  allUsageSessions,
  buildUsageBuckets,
  buildUsageRange,
  filterUsageSessions,
  formatUsageDuration,
  summarizeUsage,
  toDateInputValue,
  type UsageBucket,
  type UsageRangeId,
} from '../usage';

interface DataUsagePanelProps {
  onError: (message: string, code?: string) => void;
}

const RANGE_OPTIONS: { id: UsageRangeId; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'week', label: '7 days' },
  { id: 'month', label: '30 days' },
  { id: 'all', label: 'All time' },
  { id: 'custom', label: 'Custom' },
];

function formatSessionTime(ms: number): string {
  return new Date(ms).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function UsageBars({ buckets }: { buckets: UsageBucket[] }) {
  if (buckets.length === 0) {
    return <p className="text-muted py-8 text-center text-xs">No activity to chart.</p>;
  }
  const maxTotal = Math.max(1, ...buckets.map((b) => b.rx + b.tx));
  const firstLabel = buckets[0]?.label || '';
  const midLabel = buckets[Math.floor(buckets.length / 2)]?.label || '';
  const lastLabel = buckets[buckets.length - 1]?.label || '';

  return (
    <div>
      <div className="flex h-28 items-end gap-[3px]" role="img" aria-label="Data usage activity chart">
        {buckets.map((b) => {
          const total = b.rx + b.tx;
          const heightPct = total > 0 ? Math.max(5, Math.round((total / maxTotal) * 100)) : 2;
          const rxShare = total > 0 ? (b.rx / total) * 100 : 0;
          const txShare = total > 0 ? 100 - rxShare : 0;
          return (
            <div
              key={b.key}
              title={`${b.label}: ↓ ${formatBytes(b.rx)} · ↑ ${formatBytes(b.tx)}`}
              className="flex h-full flex-1 items-end"
            >
              <div
                className={`flex w-full flex-col justify-end overflow-hidden rounded-t-[3px] ${
                  total > 0 ? '' : 'bg-current/10'
                }`}
                style={{ height: `${heightPct}%` }}
              >
                {b.tx > 0 && (
                  <div className="w-full bg-sky-500/80" style={{ height: `${txShare}%` }} />
                )}
                {b.rx > 0 && (
                  <div className="w-full bg-emerald-500/80" style={{ height: `${rxShare}%` }} />
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="text-muted mt-1.5 flex justify-between text-[10px]">
        <span>{firstLabel}</span>
        <span>{midLabel}</span>
        <span>{lastLabel}</span>
      </div>
    </div>
  );
}

export function DataUsagePanel({ onError }: DataUsagePanelProps) {
  const [data, setData] = useState<UsageData | null>(null);
  const [fetchedAt, setFetchedAt] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [rangeId, setRangeId] = useState<UsageRangeId>('all');
  const [customStart, setCustomStart] = useState(() =>
    toDateInputValue(Date.now() - 29 * 86_400_000)
  );
  const [customEnd, setCustomEnd] = useState(() => toDateInputValue(Date.now()));
  const lastErrorRef = useRef<string | null>(null);

  const loadUsage = useCallback(async (): Promise<boolean> => {
    try {
      const usage = await fetchUsage();
      setData(usage);
      setFetchedAt(Date.now());
      lastErrorRef.current = null;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (lastErrorRef.current !== msg) {
        lastErrorRef.current = msg;
        onError(msg, getErrorCode(err));
      }
      return false;
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delayMs = 10_000;

    const poll = async () => {
      const ok = await loadUsage();
      if (cancelled) return;
      delayMs = ok ? 10_000 : Math.min(delayMs * 2, 60_000);
      timer = setTimeout(() => {
        void poll();
      }, delayMs);
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [loadUsage]);

  const customRangeInvalid = rangeId === 'custom' && Boolean(customStart && customEnd && customStart > customEnd);
  const allSessions = useMemo(() => allUsageSessions(data), [data]);
  const range = useMemo(
    () => buildUsageRange(rangeId, new Date(fetchedAt), customStart, customEnd),
    [rangeId, fetchedAt, customStart, customEnd]
  );
  const filtered = useMemo(
    () => (customRangeInvalid ? [] : filterUsageSessions(allSessions, range.startMs, range.endMs)),
    [allSessions, range.startMs, range.endMs, customRangeInvalid]
  );
  const totals = useMemo(() => summarizeUsage(filtered), [filtered]);
  const devices = useMemo(() => aggregateUsageByDevice(filtered), [filtered]);
  const buckets = useMemo(
    () => buildUsageBuckets(filtered, range, new Date(fetchedAt)),
    [filtered, range, fetchedAt]
  );
  const recentSessions = useMemo(
    () => [...filtered].sort((a, b) => b.started_at - a.started_at).slice(0, 40),
    [filtered]
  );

  return (
    <section className="flex flex-col gap-3.5" aria-labelledby="usage-heading">
      <div className="card-surface rounded-2xl p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
              <BarChart3 className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="usage-heading" className="text-sm font-semibold">
                Data Usage
              </h2>
              <p className="text-muted truncate text-[11px]">
                Saved locally on this computer across sessions
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadUsage()}
            disabled={loading}
            className="text-muted hover:text-emerald-400 inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50"
            aria-label="Refresh data usage"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>

        {data === null && loading ? (
          <div className="text-muted flex items-center justify-center gap-2 py-10 text-xs">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading usage history...
          </div>
        ) : allSessions.length === 0 ? (
          <div className="subtle-surface mt-3.5 flex items-start gap-3 rounded-xl p-3.5 text-xs leading-relaxed">
            <div className="mt-0.5 rounded-lg bg-sky-500/15 p-2 text-sky-400">
              <BarChart3 className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <p className="font-semibold">No data usage recorded yet</p>
              <p className="text-muted mt-0.5">
                Connect your phone and start a tunnel. Each connection is recorded here with
                download/upload totals, duration, device, and mode — even after you disconnect.
              </p>
            </div>
          </div>
        ) : (
          <>
            {/* Range selector */}
            <div className="mt-3.5 flex flex-wrap gap-1.5" role="group" aria-label="Usage time range">
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={rangeId === opt.id}
                  onClick={() => setRangeId(opt.id)}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    rangeId === opt.id
                      ? 'bg-emerald-500 text-slate-950'
                      : 'subtle-surface text-muted hover:text-current'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {rangeId === 'custom' && (
              <div className="mt-2.5 grid grid-cols-2 gap-2">
                <label className="text-muted flex flex-col gap-1 text-[10px] font-medium">
                  From
                  <input
                    type="date"
                    value={customStart}
                    max={customEnd || undefined}
                    onChange={(e) => setCustomStart(e.target.value)}
                    className="subtle-surface rounded-lg px-2.5 py-1.5 text-xs text-[color:var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </label>
                <label className="text-muted flex flex-col gap-1 text-[10px] font-medium">
                  To
                  <input
                    type="date"
                    value={customEnd}
                    min={customStart || undefined}
                    onChange={(e) => setCustomEnd(e.target.value)}
                    className="subtle-surface rounded-lg px-2.5 py-1.5 text-xs text-[color:var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </label>
              </div>
            )}
            {customRangeInvalid && (
              <p className="mt-1.5 text-[11px] font-medium text-amber-400" role="alert">
                Start date must be on or before end date.
              </p>
            )}

            {/* Summary tiles */}
            <div className="mt-3.5 grid grid-cols-2 gap-2.5">
              <div className="subtle-surface rounded-xl p-3">
                <div className="text-muted flex items-center gap-1.5 text-[11px] font-medium">
                  <ArrowDown className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  Download
                </div>
                <p className="tabular-nums mt-1 text-lg font-bold tracking-tight">
                  {formatBytes(totals.rx)}
                </p>
              </div>
              <div className="subtle-surface rounded-xl p-3">
                <div className="text-muted flex items-center gap-1.5 text-[11px] font-medium">
                  <ArrowUp className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
                  Upload
                </div>
                <p className="tabular-nums mt-1 text-lg font-bold tracking-tight">
                  {formatBytes(totals.tx)}
                </p>
              </div>
              <div className="subtle-surface rounded-xl p-3">
                <div className="text-muted flex items-center gap-1.5 text-[11px] font-medium">
                  <BarChart3 className="h-3.5 w-3.5 text-violet-400" aria-hidden="true" />
                  Total data
                </div>
                <p className="tabular-nums mt-1 text-lg font-bold tracking-tight">
                  {formatBytes(totals.total)}
                </p>
              </div>
              <div className="subtle-surface rounded-xl p-3">
                <div className="text-muted flex items-center gap-1.5 text-[11px] font-medium">
                  <Clock className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                  {totals.sessions} {totals.sessions === 1 ? 'session' : 'sessions'}
                </div>
                <p className="tabular-nums mt-1 text-lg font-bold tracking-tight">
                  {formatUsageDuration(totals.durationSec)}
                </p>
              </div>
            </div>

            {/* Activity chart */}
            <div className="mt-3.5 border-t border-current/10 pt-3">
              <div className="mb-2 flex items-center justify-between">
                <p className="text-muted text-[11px] font-semibold uppercase tracking-wider">
                  Activity · {range.label}
                </p>
                <div className="text-muted flex items-center gap-2.5 text-[10px]">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-sky-500" aria-hidden="true" />
                    Upload
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
                    Download
                  </span>
                </div>
              </div>
              {filtered.length === 0 ? (
                <p className="text-muted py-8 text-center text-xs">No usage in this period.</p>
              ) : (
                <UsageBars buckets={buckets} />
              )}
            </div>
          </>
        )}
      </div>

      {allSessions.length > 0 && (
        <div className="grid gap-3.5 md:grid-cols-2 md:items-start">
          {/* Per-device breakdown */}
          <div className="card-surface rounded-2xl p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <h3 className="text-muted text-xs font-semibold uppercase tracking-wider">
                By device
              </h3>
              <span className="text-muted text-[10px]">{range.label}</span>
            </div>
            {devices.length === 0 ? (
              <p className="text-muted py-6 text-center text-xs">No device usage in this range.</p>
            ) : (
              <ul className="space-y-2">
                {devices.map((d) => {
                  const share = totals.total > 0 ? Math.round((d.total / totals.total) * 100) : 0;
                  return (
                    <li key={d.key} className="subtle-surface rounded-xl p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div className="rounded-lg bg-emerald-500/15 p-2 text-emerald-400">
                            <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-xs font-semibold">{d.model}</p>
                            <p className="text-muted truncate text-[10px] tabular-nums">
                              {d.serial || 'Unknown serial'}
                            </p>
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <p className="tabular-nums text-xs font-bold">{formatBytes(d.total)}</p>
                          <p className="text-muted tabular-nums text-[10px]">{share}%</p>
                        </div>
                      </div>
                      <div className="text-muted mt-2 flex items-center justify-between text-[10px] tabular-nums">
                        <span className="inline-flex items-center gap-2.5">
                          <span className="text-emerald-400">↓ {formatBytes(d.rx)}</span>
                          <span className="text-sky-400">↑ {formatBytes(d.tx)}</span>
                        </span>
                        <span>
                          {d.sessions} {d.sessions === 1 ? 'session' : 'sessions'}
                        </span>
                      </div>
                      <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-current/10">
                        <div
                          className="h-full rounded-full bg-emerald-500"
                          style={{ width: `${share}%` }}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Session history */}
          <div className="card-surface rounded-2xl p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <h3 className="text-muted text-xs font-semibold uppercase tracking-wider">
                Recent sessions
              </h3>
              <span className="text-muted text-[10px]">{range.label}</span>
            </div>
            {recentSessions.length === 0 ? (
              <p className="text-muted py-6 text-center text-xs">No sessions in this range.</p>
            ) : (
              <ul className="subtle-surface max-h-80 overflow-y-auto rounded-xl border border-current/5">
                {recentSessions.map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center justify-between gap-2 border-b border-current/5 px-2.5 py-2 text-xs last:border-b-0"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium">
                        {s.device_model || s.device_serial || 'Android device'}
                        {s.active && (
                          <span className="ml-1.5 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-400">
                            Live
                          </span>
                        )}
                      </p>
                      <p className="text-muted truncate text-[10px] tabular-nums">
                        {formatSessionTime(s.started_at)} ·{' '}
                        {s.mode === 'tun' ? 'Virtual NIC' : 'Proxy'} ·{' '}
                        {formatUsageDuration(s.duration_sec)}
                      </p>
                    </div>
                    <div className="shrink-0 text-right text-[10px] tabular-nums">
                      <p className="text-emerald-400">↓ {formatBytes(s.rx_bytes)}</p>
                      <p className="text-sky-400">↑ {formatBytes(s.tx_bytes)}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
