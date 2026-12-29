import type { UsageData, UsageSession } from './types';

export type UsageRangeId = 'today' | 'week' | 'month' | 'all' | 'custom';

export interface UsageRange {
  id: UsageRangeId;
  startMs: number | null;
  endMs: number | null;
  label: string;
}

export interface UsageTotals {
  rx: number;
  tx: number;
  total: number;
  sessions: number;
  durationSec: number;
}

export interface DeviceUsage {
  key: string;
  serial: string;
  model: string;
  rx: number;
  tx: number;
  total: number;
  sessions: number;
  lastUsedMs: number;
}

export interface UsageBucket {
  key: string;
  label: string;
  startMs: number;
  endMs: number;
  rx: number;
  tx: number;
}

export function allUsageSessions(data: UsageData | null): UsageSession[] {
  if (!data) return [];
  const list = [...data.sessions];
  if (data.active) list.push({ ...data.active, active: true });
  return list;
}

function startOfLocalDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function addDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

/** Parses a yyyy-mm-dd input value into local midnight; returns null for invalid input. */
export function parseDateInput(value: string, endOfDay = false): number | null {
  const parts = value.split('-').map((p) => Number(p));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const [year, month, day] = parts;
  const d = new Date(year, month - 1, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
  if (Number.isNaN(d.getTime())) return null;
  return d.getTime();
}

export function toDateInputValue(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildUsageRange(
  id: UsageRangeId,
  now: Date,
  customStart?: string,
  customEnd?: string
): UsageRange {
  const todayStart = startOfLocalDay(now).getTime();
  const endMs = now.getTime();

  switch (id) {
    case 'today':
      return { id, startMs: todayStart, endMs, label: 'Today' };
    case 'week':
      return { id, startMs: addDays(startOfLocalDay(now), -6).getTime(), endMs, label: 'Last 7 days' };
    case 'month':
      return { id, startMs: addDays(startOfLocalDay(now), -29).getTime(), endMs, label: 'Last 30 days' };
    case 'custom': {
      const start = customStart ? parseDateInput(customStart) : null;
      const end = customEnd ? parseDateInput(customEnd, true) : null;
      return {
        id,
        startMs: start,
        endMs: end ?? endMs,
        label: start !== null && end !== null ? `${customStart} → ${customEnd}` : 'Custom range',
      };
    }
    case 'all':
    default:
      return { id: 'all', startMs: null, endMs: null, label: 'All time' };
  }
}

export function filterUsageSessions(
  sessions: UsageSession[],
  startMs: number | null,
  endMs: number | null
): UsageSession[] {
  return sessions.filter((s) => {
    if (startMs !== null && s.started_at < startMs) return false;
    if (endMs !== null && s.started_at > endMs) return false;
    return true;
  });
}

export function summarizeUsage(sessions: UsageSession[]): UsageTotals {
  let rx = 0;
  let tx = 0;
  let durationSec = 0;
  for (const s of sessions) {
    rx += s.rx_bytes;
    tx += s.tx_bytes;
    durationSec += s.duration_sec;
  }
  return { rx, tx, total: rx + tx, sessions: sessions.length, durationSec };
}

export function aggregateUsageByDevice(sessions: UsageSession[]): DeviceUsage[] {
  const map = new Map<string, DeviceUsage>();
  for (const s of sessions) {
    const serial = s.device_serial || '';
    const key = serial || '__unknown__';
    const existing = map.get(key);
    if (existing) {
      existing.rx += s.rx_bytes;
      existing.tx += s.tx_bytes;
      existing.total += s.rx_bytes + s.tx_bytes;
      existing.sessions += 1;
      existing.lastUsedMs = Math.max(existing.lastUsedMs, s.started_at);
      if (!existing.model && s.device_model) existing.model = s.device_model;
    } else {
      map.set(key, {
        key,
        serial,
        model: s.device_model || serial || 'Unknown device',
        rx: s.rx_bytes,
        tx: s.tx_bytes,
        total: s.rx_bytes + s.tx_bytes,
        sessions: 1,
        lastUsedMs: s.started_at,
      });
    }
  }
  return [...map.values()].sort((a, b) => b.total - a.total || b.lastUsedMs - a.lastUsedMs);
}

function startOfLocalMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function addMonths(date: Date, months: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + months, 1);
}

function emptyBucket(key: string, label: string, startMs: number, endMs: number): UsageBucket {
  return { key, label, startMs, endMs, rx: 0, tx: 0 };
}

function addToBucket(buckets: UsageBucket[], index: number, s: UsageSession) {
  const b = buckets[index];
  if (!b) return;
  b.rx += s.rx_bytes;
  b.tx += s.tx_bytes;
}

export function buildUsageBuckets(
  sessions: UsageSession[],
  range: UsageRange,
  now: Date
): UsageBucket[] {
  const nowMs = now.getTime();

  if (range.id === 'today') {
    const dayStart = startOfLocalDay(now);
    const buckets: UsageBucket[] = [];
    for (let h = 0; h < 24; h++) {
      const start = new Date(dayStart);
      start.setHours(h, 0, 0, 0);
      const end = new Date(dayStart);
      end.setHours(h + 1, 0, 0, 0);
      const label = h % 3 === 0 ? `${String(h).padStart(2, '0')}:00` : '';
      buckets.push(emptyBucket(`h${h}`, label, start.getTime(), end.getTime()));
    }
    for (const s of sessions) {
      const hour = new Date(s.started_at).getHours();
      if (hour >= 0 && hour < 24) addToBucket(buckets, hour, s);
    }
    return buckets;
  }

  const earliest = sessions.reduce((min, s) => Math.min(min, s.started_at), Number.POSITIVE_INFINITY);
  const effectiveEnd = range.endMs ?? nowMs;
  let effectiveStart: number;
  if (range.startMs !== null) {
    effectiveStart = range.startMs;
  } else if (Number.isFinite(earliest)) {
    effectiveStart = startOfLocalDay(new Date(earliest)).getTime();
  } else {
    effectiveStart = addDays(startOfLocalDay(now), -29).getTime();
  }

  const dayCount = Math.max(1, Math.ceil((startOfLocalDay(new Date(effectiveEnd)).getTime() - startOfLocalDay(new Date(effectiveStart)).getTime()) / 86_400_000) + 1);

  if (dayCount <= 60) {
    const buckets: UsageBucket[] = [];
    const cursor = startOfLocalDay(new Date(effectiveStart));
    const endDay = startOfLocalDay(new Date(effectiveEnd));
    while (cursor.getTime() <= endDay.getTime() && buckets.length < 62) {
      const start = new Date(cursor);
      const end = addDays(start, 1);
      const label = start.toLocaleDateString([], { month: 'short', day: 'numeric' });
      buckets.push(emptyBucket(`d${start.getTime()}`, label, start.getTime(), end.getTime()));
      cursor.setDate(cursor.getDate() + 1);
    }
    for (const s of sessions) {
      const dayKey = startOfLocalDay(new Date(s.started_at)).getTime();
      const idx = buckets.findIndex((b) => b.startMs === dayKey);
      if (idx >= 0) addToBucket(buckets, idx, s);
    }
    return buckets;
  }

  // Long ranges (and all-time history) aggregate by calendar month.
  const buckets: UsageBucket[] = [];
  const cursor = startOfLocalMonth(new Date(effectiveStart));
  const endMonth = startOfLocalMonth(new Date(effectiveEnd));
  let guard = 0;
  while (cursor.getTime() <= endMonth.getTime() && guard < 240) {
    const start = new Date(cursor);
    const end = addMonths(start, 1);
    const label = start.toLocaleDateString([], { month: 'short', year: '2-digit' });
    buckets.push(emptyBucket(`m${start.getTime()}`, label, start.getTime(), end.getTime()));
    cursor.setMonth(cursor.getMonth() + 1);
    guard++;
  }
  for (const s of sessions) {
    const d = new Date(s.started_at);
    const monthKey = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const idx = buckets.findIndex((b) => b.startMs === monthKey);
    if (idx >= 0) addToBucket(buckets, idx, s);
  }
  return buckets;
}

export function formatUsageDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0s';
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = Math.floor(totalSeconds % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
