export type TransferDirection = 'download' | 'upload';

export interface TransferHistoryEntry {
  id: string;
  direction: TransferDirection;
  name: string;
  fromPath: string;
  toPath: string;
  sizeBytes: number;
  bytesPerSec: number;
  timestamp: number;
}

const HISTORY_KEY = 'usbmode.transferHistory.v1';
const MAX_HISTORY_ITEMS = 200;

function isValidHistoryEntry(item: unknown): item is TransferHistoryEntry {
  if (!item || typeof item !== 'object') return false;
  const e = item as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    (e.direction === 'download' || e.direction === 'upload') &&
    typeof e.name === 'string' &&
    typeof e.fromPath === 'string' &&
    typeof e.toPath === 'string' &&
    typeof e.sizeBytes === 'number' &&
    Number.isFinite(e.sizeBytes) &&
    typeof e.bytesPerSec === 'number' &&
    Number.isFinite(e.bytesPerSec) &&
    typeof e.timestamp === 'number' &&
    Number.isFinite(e.timestamp)
  );
}

export function loadTransferHistory(): TransferHistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidHistoryEntry).slice(0, MAX_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

export function saveTransferHistory(items: TransferHistoryEntry[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)));
  } catch {
    // Ignore storage quota errors
  }
}

export function createHistoryEntry(
  partial: Omit<TransferHistoryEntry, 'id' | 'timestamp'>
): TransferHistoryEntry {
  return {
    ...partial,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
  };
}
