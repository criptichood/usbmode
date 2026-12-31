import { Keyboard } from 'lucide-react';
import { CustomSelect } from './CustomSelect';
import { Switch } from './Switch';
import {
  QUALITY_PRESETS,
  SEND_DESTINATIONS,
  type MirrorPrefs,
} from '../mirrorSettings';

interface MirrorSettingsPanelProps {
  prefs: MirrorPrefs;
  running: boolean;
  onUpdatePrefs: (patch: Partial<MirrorPrefs>) => void;
  onSharpness: (value: number) => void;
  onToggleScreenOff: (off: boolean) => void;
  onToggleSoftwareKeyboard: (show: boolean) => void;
}

export function MirrorSettingsPanel({
  prefs,
  running,
  onUpdatePrefs,
  onSharpness,
  onToggleScreenOff,
  onToggleSoftwareKeyboard,
}: MirrorSettingsPanelProps) {
  return (
    <div className="subtle-surface mt-3 space-y-3 rounded-xl p-3 text-xs">
      <div className="grid gap-3 border-b border-current/10 pb-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <span className="font-medium">Stream quality (applies on start)</span>
          <CustomSelect
            value={prefs.qualityId}
            disabled={running}
            ariaLabel="Stream quality"
            onChange={(value) => onUpdatePrefs({ qualityId: value as MirrorPrefs['qualityId'] })}
            options={QUALITY_PRESETS.map((q) => ({
              value: q.id,
              label: q.label,
              hint: `${q.max_fps} fps · ${Math.round(q.bit_rate / 1_000_000)} Mbps · ${
                q.max_size === 0 ? 'native resolution' : `max ${q.max_size}px`
              }`,
            }))}
          />
        </div>
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <span className="font-medium">GPU Text Sharpness (CAS)</span>
            <span className="text-muted font-mono text-[11px]">
              {Math.round(prefs.sharpness * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={prefs.sharpness}
            onChange={(e) => onSharpness(Number(e.target.value))}
            className="accent-emerald-500"
          />
        </div>
      </div>

      <div className="grid gap-3 border-b border-current/10 pb-3 sm:grid-cols-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">Forward phone audio to PC</p>
            <p className="text-muted text-[10px]">
              Android 11+ · raw PCM · mutes phone speaker while active
            </p>
          </div>
          <Switch
            checked={prefs.audioEnabled}
            disabled={running}
            label="Forward phone audio to PC"
            onChange={(checked) => onUpdatePrefs({ audioEnabled: checked })}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">Clipboard sync (opt-in)</p>
            <p className="text-muted text-[10px]">
              Phone copy → PC · send PC clipboard from Mirror window or ⌘/Ctrl+Shift+V
            </p>
          </div>
          <Switch
            checked={prefs.clipboardSync}
            disabled={running}
            label="Clipboard sync"
            onChange={(checked) => onUpdatePrefs({ clipboardSync: checked })}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">Stay awake over USB</p>
            <p className="text-muted text-[10px]">Prevent phone auto-lock while mirroring</p>
          </div>
          <Switch
            checked={prefs.stayAwake}
            disabled={running}
            label="Stay awake over USB"
            onChange={(checked) => onUpdatePrefs({ stayAwake: checked })}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">Turn physical phone screen off</p>
            <p className="text-muted text-[10px]">Saves battery; mirror stays 100% live</p>
          </div>
          <Switch
            checked={prefs.screenOff}
            label="Turn physical phone screen off"
            onChange={onToggleScreenOff}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">Show touch points on phone</p>
            <p className="text-muted text-[10px]">
              Visual tap indicator for UI demos (applies on start)
            </p>
          </div>
          <Switch
            checked={prefs.showTouches}
            disabled={running}
            label="Show touch points on phone"
            onChange={(checked) => onUpdatePrefs({ showTouches: checked })}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="inline-flex items-center gap-1 font-medium">
              <Keyboard className="h-3 w-3" aria-hidden="true" />
              Show on-screen keyboard (IME)
            </p>
            <p className="text-muted text-[10px]">
              On: real mobile UI keyboard • Off: external keyboard mode
            </p>
          </div>
          <Switch
            checked={prefs.showSoftwareKeyboard}
            label="Show on-screen keyboard"
            onChange={onToggleSoftwareKeyboard}
          />
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <span className="font-medium">Scroll sensitivity</span>
            <span className="text-muted font-mono text-[11px]">
              {prefs.scrollSensitivity.toFixed(1)}×
            </span>
          </div>
          <input
            type="range"
            min={0.5}
            max={3.0}
            step={0.1}
            value={prefs.scrollSensitivity}
            onChange={(e) => onUpdatePrefs({ scrollSensitivity: Number(e.target.value) })}
            className="accent-emerald-500"
          />
        </div>
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">Invert scroll direction</span>
            <Switch
              checked={prefs.invertScroll}
              label="Invert scroll direction"
              onChange={(checked) => onUpdatePrefs({ invertScroll: checked })}
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="font-medium">Send Media folder</span>
            <CustomSelect
              value={prefs.sendDest}
              ariaLabel="Send Media folder"
              onChange={(value) => onUpdatePrefs({ sendDest: value })}
              options={SEND_DESTINATIONS.map((d) => ({
                value: d.path,
                label: d.label,
                hint: d.path,
              }))}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
