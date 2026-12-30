import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  RotateCcw,
  Terminal,
  X,
} from 'lucide-react';
import { describeError } from '../errorPresentation';

interface ErrorAlertProps {
  rawError: string;
  code?: string;
  /** Show the dismiss (X) button and call this when clicked. */
  onDismiss?: () => void;
  /** Offer a "Restart Background Service" recovery action when the error points to the daemon. */
  canRestartDaemon?: boolean;
  daemonOffline?: boolean;
  restarting?: boolean;
  onRestartDaemon?: () => void;
  onOpenDiagnostics?: () => void;
}

export function ErrorAlert({
  rawError,
  code,
  onDismiss,
  canRestartDaemon = false,
  daemonOffline = false,
  restarting = false,
  onRestartDaemon,
  onOpenDiagnostics,
}: ErrorAlertProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const presentation = useMemo(() => describeError(rawError, code), [rawError, code]);

  // Collapse technical details again whenever a brand-new error replaces the old one.
  useEffect(() => {
    setExpanded(false);
    setCopied(false);
  }, [rawError, code]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const showRestart =
    canRestartDaemon &&
    Boolean(onRestartDaemon) &&
    (daemonOffline || presentation.recovery === 'restart-daemon');

  const handleCopy = async () => {
    const lines = [
      `USBMode Error Report`,
      `Title: ${presentation.title}`,
      `Summary: ${presentation.summary}`,
      ...(code ? [`Code: ${code}`] : []),
      `Details: ${presentation.technical}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
    } catch {
      // Clipboard may be unavailable; ignore.
    }
  };

  return (
    <div
      role="alert"
      aria-live="assertive"
      className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-3 text-xs text-rose-700 dark:text-rose-200"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="text-[13px] font-semibold leading-snug text-rose-700 dark:text-rose-300">
              {presentation.title}
            </p>
            {onDismiss && (
              <button
                type="button"
                onClick={onDismiss}
                className="-mr-1 -mt-1 shrink-0 rounded-lg p-1 text-rose-500/80 transition-colors hover:bg-rose-500/20 hover:text-rose-600 dark:hover:text-rose-200"
                aria-label="Dismiss error"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          <p className="mt-1 leading-relaxed text-rose-800/90 dark:text-rose-100/90">
            {presentation.summary}
          </p>

          {presentation.steps.length > 0 && (
            <ul className="mt-2 space-y-1 pl-4 text-[11px] leading-relaxed text-rose-800/80 marker:text-rose-500/80 dark:text-rose-100/80">
              {presentation.steps.map((step) => (
                <li key={step} className="list-disc">
                  {step}
                </li>
              ))}
            </ul>
          )}

          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {showRestart && (
              <button
                type="button"
                disabled={restarting}
                onClick={onRestartDaemon}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-rose-400 disabled:opacity-50"
              >
                {restarting ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                )}
                {restarting ? 'Restarting...' : 'Restart Background Service'}
              </button>
            )}

            {onOpenDiagnostics && (
              <button
                type="button"
                onClick={onOpenDiagnostics}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/5 px-2 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/15 dark:text-rose-200"
              >
                <Terminal className="h-3 w-3" aria-hidden="true" />
                Error log
              </button>
            )}

            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/5 px-2 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/15 dark:text-rose-200"
            >
              {expanded ? (
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
              )}
              {expanded ? 'Hide technical details' : 'Technical details'}
            </button>

            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/5 px-2 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/15 dark:text-rose-200"
              aria-label="Copy technical error details"
            >
              {copied ? (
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
          </div>

          {expanded && (
            <pre className="subtle-surface mt-2 max-h-32 overflow-y-auto rounded-lg border border-rose-500/20 px-2.5 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-rose-900 select-text dark:text-rose-100">
              {presentation.technical}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
