import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Terminal } from 'lucide-react';
import { formatTime } from '../format';
import type { LogEntry } from '../types';

export type LogTab = 'connection' | 'errors';

interface LogDrawerProps {
  connectionLogs: LogEntry[];
  errorLogs: LogEntry[];
  open: boolean;
  activeTab: LogTab;
  onSelectTab: (tab: LogTab) => void;
  onToggle: () => void;
}

export function LogDrawer({
  connectionLogs,
  errorLogs,
  open,
  activeTab,
  onSelectTab,
  onToggle,
}: LogDrawerProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const visibleLogs = activeTab === 'errors' ? errorLogs : connectionLogs;

  const handleCopyLogs = async () => {
    const text = visibleLogs
      .map((entry) => `[${formatTime(entry.timestamp)}] [${entry.level.toUpperCase()}] ${entry.message}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text || '(empty)');
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard fallback ignored if blocked
    }
  };

  return (
    <section className="card-surface overflow-hidden rounded-2xl" aria-labelledby="logs-heading">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls="usbmode-logs-panel"
        className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-semibold transition-colors hover:bg-emerald-500/5"
      >
        <span id="logs-heading" className="inline-flex items-center gap-2">
          <Terminal className="text-muted h-3.5 w-3.5" aria-hidden="true" />
          Diagnostics
          <span className="text-muted tabular-nums font-normal">({connectionLogs.length})</span>
          {errorLogs.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-500 tabular-nums">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              {errorLogs.length} {errorLogs.length === 1 ? 'error' : 'errors'}
            </span>
          )}
        </span>
        {open ? (
          <ChevronDown className="text-muted h-4 w-4" aria-hidden="true" />
        ) : (
          <ChevronRight className="text-muted h-4 w-4" aria-hidden="true" />
        )}
      </button>

      {open && (
        <div id="usbmode-logs-panel" className="border-t border-current/10">
          {/* Tabs + Copy All */}
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="subtle-surface inline-flex rounded-lg p-0.5" role="tablist" aria-label="Log category">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'connection'}
                onClick={() => onSelectTab('connection')}
                className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  activeTab === 'connection'
                    ? 'card-surface text-emerald-500 shadow-xs'
                    : 'text-muted hover:text-current'
                }`}
              >
                Connection Log ({connectionLogs.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'errors'}
                onClick={() => onSelectTab('errors')}
                className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  activeTab === 'errors'
                    ? 'card-surface text-rose-500 shadow-xs'
                    : 'text-muted hover:text-current'
                }`}
              >
                Error Log ({errorLogs.length})
              </button>
            </div>

            <button
              type="button"
              onClick={handleCopyLogs}
              disabled={visibleLogs.length === 0}
              className="text-muted hover:text-current inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-40"
              aria-label={`Copy ${activeTab === 'errors' ? 'error' : 'connection'} logs`}
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  Copy
                </>
              )}
            </button>
          </div>

          <div className="subtle-surface max-h-44 overflow-y-auto border-t border-current/10 px-3 py-2 font-mono text-[11px] leading-relaxed select-text">
            {visibleLogs.length === 0 ? (
              <p className="text-muted py-1">
                {activeTab === 'errors' ? 'No errors recorded.' : 'No connection events logged yet.'}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {[...visibleLogs].reverse().map((entry) => (
                  <li key={`${entry.id}-${entry.timestamp}`} className="flex gap-2 break-words">
                    <span className="text-muted shrink-0 tabular-nums">
                      {formatTime(entry.timestamp)}
                    </span>
                    <span
                      className={
                        entry.level === 'error'
                          ? 'text-rose-400'
                          : entry.level === 'warn'
                            ? 'text-amber-400'
                            : ''
                      }
                    >
                      {entry.code && (
                        <span className="mr-1.5 inline-block rounded bg-current/10 px-1 py-0.5 align-middle font-sans text-[9px] font-semibold tracking-wide">
                          {entry.code}
                        </span>
                      )}
                      {entry.message}
                    </span>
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
