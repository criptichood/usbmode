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

export function loadTransferHistory(): TransferHistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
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
