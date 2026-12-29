import { RefreshCw, ShieldCheck, Smartphone, Usb } from 'lucide-react';
import type { AndroidDevice } from '../types';

interface DeviceCardProps {
  devices: AndroidDevice[];
  adbError?: string;
  selectedSerial: string;
  onSelectSerial: (serial: string) => void;
  onRefresh: () => void;
  refreshing: boolean;
  disabled: boolean;
}

export function DeviceCard({
  devices,
  adbError,
  selectedSerial,
  onSelectSerial,
  onRefresh,
  refreshing,
  disabled,
}: DeviceCardProps) {
  const active =
    devices.find((d) => d.serial === selectedSerial) ||
    devices.find((d) => d.state === 'device') ||
    devices[0];

  return (
    <section className="card-surface rounded-2xl p-3.5" aria-labelledby="device-heading">
      <div className="mb-2.5 flex items-center justify-between">
        <h2 id="device-heading" className="text-muted text-xs font-semibold uppercase tracking-wider">
          USB Device
        </h2>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          className="text-muted hover:text-emerald-400 inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50"
          aria-label="Scan for USB Android devices"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Scan
        </button>
      </div>

      {!active ? (
        <div
          className={`subtle-surface flex items-start gap-3 rounded-xl p-3 ${
            adbError ? 'ring-1 ring-amber-500/30' : ''
          }`}
        >
          <div className="mt-0.5 rounded-lg bg-amber-500/15 p-2 text-amber-500">
            <Usb className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 text-xs leading-relaxed">
            <p className="font-semibold">{adbError ? 'ADB unavailable' : 'No Android device detected'}</p>
            {adbError ? (
              <>
                <p className="text-muted mt-0.5">
                  USBMode cannot talk to Android devices right now. Make sure Android platform tools
                  (ADB) are installed and on your PATH, then restart the background service.
                </p>
                <p className="text-muted mt-2 font-mono text-[10px] break-words select-text">
                  {adbError}
                </p>
              </>
            ) : (
              <ol className="text-muted mt-1.5 space-y-1">
                <li className="flex gap-1.5">
                  <span className="text-emerald-500">1.</span>
                  Plug in your phone with a data-capable USB cable.
                </li>
                <li className="flex gap-1.5">
                  <span className="text-emerald-500">2.</span>
                  Enable <strong className="text-current">USB Debugging</strong> in Developer options.
                </li>
                <li className="flex gap-1.5">
                  <span className="text-emerald-500">3.</span>
                  Approve the USB debugging prompt on your phone.
                </li>
              </ol>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {devices.length > 1 && (
            <div>
              <label htmlFor="device-select" className="sr-only">
                Select Android Device
              </label>
              <select
                id="device-select"
                value={active.serial}
                disabled={disabled}
                onChange={(e) => onSelectSerial(e.target.value)}
                className="subtle-surface w-full rounded-xl px-3 py-2 text-xs font-medium"
              >
                {devices.map((d) => (
                  <option key={d.serial} value={d.serial}>
                    {d.model || d.serial} ({d.state})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="subtle-surface flex items-center justify-between gap-3 rounded-xl p-3 ring-1 ring-emerald-500/15">
            <div className="flex min-w-0 items-center gap-3">
              <div className="rounded-xl bg-emerald-500/15 p-2.5 text-emerald-400">
                <Smartphone className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">
                  {active.model || 'Android Device'}
                </p>
                <p className="text-muted truncate text-[11px] tabular-nums">
                  {active.serial} {active.abi ? `• ${active.abi}` : ''}
                </p>
              </div>
            </div>

            {active.state !== 'device' ? (
              <span className="shrink-0 rounded-full bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-500">
                {active.state}
              </span>
            ) : active.vpn_active ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-500">
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                VPN Active
              </span>
            ) : (
              <span className="text-muted shrink-0 rounded-full border border-current/20 px-2.5 py-1 text-[11px] font-medium">
                Direct Data
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
