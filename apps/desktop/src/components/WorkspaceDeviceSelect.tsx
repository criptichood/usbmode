import { Smartphone } from 'lucide-react';
import type { AndroidDevice } from '../types';

interface WorkspaceDeviceSelectProps {
  devices: AndroidDevice[];
  value?: string;
  onChange: (serial: string) => void;
  disabled?: boolean;
  label?: string;
}

/** Per-workspace USB device selector for multi-device setups (Tether / Files / Mirror can use different phones). */
export function WorkspaceDeviceSelect({
  devices,
  value,
  onChange,
  disabled = false,
  label = 'Device',
}: WorkspaceDeviceSelectProps) {
  const ready = devices.filter((d) => d.state === 'device');
  if (ready.length <= 1) return null;
  const current = ready.find((d) => d.serial === value)?.serial || ready[0].serial;
  return (
    <label className="subtle-surface text-muted inline-flex items-center gap-1.5 self-start rounded-lg px-2 py-1 text-[10px] font-medium">
      <Smartphone className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{label}</span>
      <select
        value={current}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="text-current max-w-[190px] truncate bg-transparent text-[10px] font-semibold focus:outline-none disabled:opacity-60"
      >
        {ready.map((d) => (
          <option key={d.serial} value={d.serial}>
            {d.model || d.serial}
            {d.serial && d.model ? ` (${d.serial.slice(-6)})` : ''}
          </option>
        ))}
      </select>
    </label>
  );
}
