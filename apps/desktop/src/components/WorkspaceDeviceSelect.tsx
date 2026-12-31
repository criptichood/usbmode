import { Smartphone } from 'lucide-react';
import type { AndroidDevice } from '../types';
import { CustomSelect } from './CustomSelect';

interface WorkspaceDeviceSelectProps {
  devices: AndroidDevice[];
  value?: string;
  onChange: (serial: string) => void;
  disabled?: boolean;
  label?: string;
}

/** Per-workspace USB device selector for multi-device setups (Tether / Files / Mirror / Camera can use different phones). */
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
    <div className="subtle-surface flex flex-wrap items-center gap-2 self-start rounded-xl px-2.5 py-1.5 text-[10px] font-medium">
      <span className="text-muted inline-flex items-center gap-1.5">
        <Smartphone className="h-3 w-3 shrink-0" aria-hidden="true" />
        {label}
      </span>
      <CustomSelect
        value={current}
        disabled={disabled}
        ariaLabel={label}
        className="w-52"
        buttonClassName="px-2 py-1 text-[11px]"
        menuClassName="w-64"
        onChange={onChange}
        options={ready.map((d) => ({
          value: d.serial,
          label: `${d.model || d.serial}${d.serial && d.model ? ` (${d.serial.slice(-6)})` : ''}`,
          hint: d.serial,
        }))}
      />
    </div>
  );
}
