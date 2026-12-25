import { ArrowDownLeft, ArrowUpRight, ExternalLink, History, Trash2, X } from 'lucide-react';
import { isTauriRuntime, revealInFinder } from '../api';
import { formatBytes, formatRate, formatTime } from '../format';
import type { TransferHistoryEntry } from '../transferHistory';

interface TransferHistoryPanelProps {
  items: TransferHistoryEntry[];
  onDeleteItem: (id: string) => void;
  onClearAll: () => void;
  onClose: () => void;
}

export function TransferHistoryPanel({
  items,
  onDeleteItem,
  onClearAll,
  onClose,
}: TransferHistoryPanelProps) {
  return (
    <div className="subtle-surface space-y-2.5 rounded-xl border border-current/10 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold">
          <History className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
          Transfer History
          <span className="text-muted tabular-nums font-normal">({items.length})</span>
        </div>

        <div className="flex items-center gap-1.5">
          {items.length > 0 && (
            <button
              type="button"
              onClick={onClearAll}
              className="text-muted hover:text-rose-400 rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
            >
              Clear All
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="text-muted hover:text-current rounded-md p-1"
            aria-label="Close transfer history"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {items.length === 0 ? (
        <p className="text-muted py-5 text-center text-[11px]">
          No file transfers recorded yet. Downloads and uploads will appear here with quick Reveal links.
        </p>
      ) : (
        <div className="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
          {items.map((item) => {
            const isDownload = item.direction === 'download';
            return (
              <div
                key={item.id}
                className="card-surface flex items-start justify-between gap-2 rounded-xl p-2.5"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <span
                    className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                      isDownload
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : 'bg-sky-500/15 text-sky-400'
                    }`}
                    aria-hidden="true"
                  >
                    {isDownload ? (
                      <ArrowDownLeft className="h-3.5 w-3.5" />
                    ) : (
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    )}
                  </span>

                  <div className="min-w-0 flex-1">
                    <p className="truncate font-semibold">{item.name}</p>
                    <p className="text-muted mt-0.5 truncate font-mono text-[10px]" title={`${item.fromPath} → ${item.toPath}`}>
                      {item.fromPath} → {item.toPath}
                    </p>
                    <p className="text-muted tabular-nums mt-0.5 text-[10px]">
                      {formatBytes(item.sizeBytes)} • {formatRate(item.bytesPerSec)} • {formatTime(item.timestamp)}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {isDownload && item.toPath && isTauriRuntime() && (
                    <button
                      type="button"
                      onClick={() => {
                        void revealInFinder(item.toPath).catch(() => {
                          // File may have been moved or deleted since transfer
                        });
                      }}
                      className="subtle-surface hover:text-emerald-400 inline-flex items-center gap-1 rounded-md px-2 py-1 text-[10px] font-semibold transition-colors"
                      title="Show file location"
                    >
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      Show
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onDeleteItem(item.id)}
                    className="text-muted hover:text-rose-400 rounded-md p-1 transition-colors"
                    aria-label={`Remove ${item.name} from history`}
                    title="Remove record"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
