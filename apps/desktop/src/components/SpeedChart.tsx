import { useMemo } from 'react';
import { formatRate } from '../format';
import type { SpeedPoint } from '../types';

interface SpeedChartProps {
  history: SpeedPoint[];
  connected: boolean;
}

const WIDTH = 380;
const HEIGHT = 112;
const PAD_X = 4;
const PAD_Y = 10;
const MAX_POINTS = 60;

export function SpeedChart({ history, connected }: SpeedChartProps) {
  const { rxLine, rxArea, txLine, peakBps } = useMemo(() => {
    const padded: SpeedPoint[] =
      history.length >= MAX_POINTS
        ? history.slice(-MAX_POINTS)
        : [
            ...Array.from({ length: MAX_POINTS - history.length }, () => ({
              timestamp: 0,
              rx_bytes_per_sec: 0,
              tx_bytes_per_sec: 0,
              active_streams: 0,
            })),
            ...history,
          ];

    let maxVal = 64 * 1024; // 64 KB/s baseline floor so tiny spikes stay proportional
    for (const pt of padded) {
      if (pt.rx_bytes_per_sec > maxVal) maxVal = pt.rx_bytes_per_sec;
      if (pt.tx_bytes_per_sec > maxVal) maxVal = pt.tx_bytes_per_sec;
    }
    const scaleMax = maxVal * 1.15;

    const plotW = WIDTH - PAD_X * 2;
    const plotH = HEIGHT - PAD_Y * 2;
    const stepX = plotW / Math.max(1, padded.length - 1);

    const toY = (val: number) => {
      const ratio = Math.min(1, Math.max(0, val / scaleMax));
      return PAD_Y + plotH * (1 - ratio);
    };

    const rxCoords = padded.map((pt, i) => `${(PAD_X + i * stepX).toFixed(1)},${toY(pt.rx_bytes_per_sec).toFixed(1)}`);
    const txCoords = padded.map((pt, i) => `${(PAD_X + i * stepX).toFixed(1)},${toY(pt.tx_bytes_per_sec).toFixed(1)}`);

    const baselineY = (PAD_Y + plotH).toFixed(1);
    const rxPath = `M ${rxCoords.join(' L ')}`;
    const rxFill = `${rxPath} L ${(PAD_X + plotW).toFixed(1)},${baselineY} L ${PAD_X.toFixed(1)},${baselineY} Z`;
    const txPath = `M ${txCoords.join(' L ')}`;

    return { rxLine: rxPath, rxArea: rxFill, txLine: txPath, peakBps: scaleMax };
  }, [history]);

  return (
    <div className="card-surface rounded-2xl p-3.5">
      <div className="mb-2 flex items-center justify-between text-xs">
        <div className="flex items-center gap-3 font-medium">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
            Download
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-sky-500" aria-hidden="true" />
            Upload
          </span>
        </div>
        <span className="text-muted tabular-nums text-[11px]">
          Scale: {formatRate(peakBps)}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="h-28 w-full overflow-visible"
        role="img"
        aria-label="Live download and upload throughput chart over the last 60 seconds"
      >
        <defs>
          <linearGradient id="rxFillGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#10b981" stopOpacity={connected ? 0.34 : 0.08} />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Subtle horizontal reference grid */}
        {[0.25, 0.5, 0.75, 1].map((frac) => {
          const y = PAD_Y + (HEIGHT - PAD_Y * 2) * frac;
          return (
            <line
              key={frac}
              x1={PAD_X}
              x2={WIDTH - PAD_X}
              y1={y}
              y2={y}
              stroke="currentColor"
              strokeOpacity="0.08"
              strokeDasharray="3 4"
            />
          );
        })}

        <path d={rxArea} fill="url(#rxFillGrad)" />
        <path
          d={txLine}
          fill="none"
          stroke="#0ea5e9"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={connected ? 0.9 : 0.35}
        />
        <path
          d={rxLine}
          fill="none"
          stroke="#10b981"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={connected ? 1 : 0.35}
        />
      </svg>
    </div>
  );
}
