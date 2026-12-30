import { useState } from 'react';
import { FolderOpen, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { pickLocalFolder } from '../api';
import {
  DEFAULT_CATEGORY_RULES,
  sanitizeSubfolderName,
  type CategoryRule,
  type DownloadSettings,
} from '../downloadSettings';

interface DownloadSettingsPanelProps {
  settings: DownloadSettings;
  defaultDownloadsDir: string;
  onChange: (next: DownloadSettings) => void;
  onClose: () => void;
}

export function DownloadSettingsPanel({
  settings,
  defaultDownloadsDir,
  onChange,
  onClose,
}: DownloadSettingsPanelProps) {
  const [newFolder, setNewFolder] = useState('');
  const [newExts, setNewExts] = useState('');

  const effectiveFolder = settings.designatedFolder || defaultDownloadsDir || '~/Downloads';

  const handleChooseFolder = async () => {
    try {
      const picked = await pickLocalFolder('Choose default download folder', effectiveFolder);
      if (picked) {
        onChange({ ...settings, designatedFolder: picked });
      }
    } catch (err) {
      console.error('Folder picker error:', err);
    }
  };

  const handleUpdateRuleExts = (id: string, raw: string) => {
    const exts = raw
      .split(',')
      .map((s) => s.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean);
    onChange({
      ...settings,
      rules: settings.rules.map((r) => (r.id === id ? { ...r, extensions: exts } : r)),
    });
  };

  const handleUpdateRuleFolder = (id: string, folder: string) => {
    // Allow typing spaces mid-edit; strip only unsafe path characters here and trim on blur.
    const draft = folder.replace(/[/\\<>:"|?*\x00-\x1f]/g, '').replace(/\.\./g, '');
    onChange({
      ...settings,
      rules: settings.rules.map((r) => (r.id === id ? { ...r, folder: draft } : r)),
    });
  };

  const handleCommitRuleFolder = (id: string, folder: string) => {
    const safeFolder = sanitizeSubfolderName(folder);
    onChange({
      ...settings,
      rules: settings.rules.map((r) => (r.id === id ? { ...r, folder: safeFolder } : r)),
    });
  };

  const handleRemoveRule = (id: string) => {
    onChange({
      ...settings,
      rules: settings.rules.filter((r) => r.id !== id),
    });
  };

  const handleAddRule = () => {
    const folder = sanitizeSubfolderName(newFolder);
    const extensions = newExts
      .split(',')
      .map((s) => s.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean);
    if (!folder || extensions.length === 0) return;

    const rule: CategoryRule = {
      id: `custom-${Date.now()}`,
      folder,
      extensions,
    };
    onChange({
      ...settings,
      rules: [...settings.rules, rule],
    });
    setNewFolder('');
    setNewExts('');
  };

  return (
    <div className="subtle-surface space-y-3 rounded-xl border border-current/10 p-3 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Download &amp; Auto-Sort Settings</h3>
        <button
          type="button"
          onClick={onClose}
          className="text-muted hover:text-current rounded-md p-1"
          aria-label="Close download settings"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* Save Mode */}
      <div className="space-y-1.5">
        <p className="text-muted text-[11px] font-medium">Download destination behavior</p>
        <div className="card-surface grid grid-cols-2 gap-1 rounded-lg p-1" role="group" aria-label="Download save behavior">
          <button
            type="button"
            aria-pressed={settings.saveMode === 'ask'}
            onClick={() => onChange({ ...settings, saveMode: 'ask' })}
            className={`rounded-md px-2 py-1.5 text-[11px] font-semibold transition-colors ${
              settings.saveMode === 'ask'
                ? 'bg-emerald-500/20 text-emerald-500'
                : 'text-muted hover:text-current'
            }`}
          >
            Ask Each Time
          </button>
          <button
            type="button"
            aria-pressed={settings.saveMode === 'auto'}
            onClick={() => onChange({ ...settings, saveMode: 'auto' })}
            className={`rounded-md px-2 py-1.5 text-[11px] font-semibold transition-colors ${
              settings.saveMode === 'auto'
                ? 'bg-emerald-500/20 text-emerald-500'
                : 'text-muted hover:text-current'
            }`}
          >
            Auto-Save to Folder
          </button>
        </div>
        <p className="text-muted text-[10px]">
          {settings.saveMode === 'ask'
            ? 'Opens your native Save dialog every time you download (bulk downloads ask once for a folder).'
            : 'Saves directly into your chosen folder below without showing a Save dialog.'}
        </p>
      </div>

      {/* Designated Base Folder */}
      <div className="space-y-1">
        <p className="text-muted text-[11px] font-medium">
          {settings.saveMode === 'auto' ? 'Designated save folder' : 'Default starting folder'}
        </p>
        <div className="flex items-center gap-1.5">
          <div className="card-surface min-w-0 flex-1 truncate rounded-lg px-2.5 py-1.5 font-mono text-[11px]">
            {effectiveFolder}
          </div>
          <button
            type="button"
            onClick={() => void handleChooseFolder()}
            className="card-surface hover:border-emerald-500/50 inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition-colors"
          >
            <FolderOpen className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
            Choose...
          </button>
        </div>
      </div>

      {/* Organize by File Type Toggle */}
      <div className="flex items-center justify-between gap-2 border-t border-current/10 pt-2.5">
        <div>
          <p id="organize-label" className="font-medium">
            Organize by file type
          </p>
          <p className="text-muted text-[10px]">
            Auto-creates category subfolders inside your chosen folder; unmatched files stay in the base folder.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={settings.organizeByType}
          aria-labelledby="organize-label"
          onClick={() => onChange({ ...settings, organizeByType: !settings.organizeByType })}
          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
            settings.organizeByType ? 'bg-emerald-500' : 'bg-slate-600'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
              settings.organizeByType ? 'translate-x-4.5' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* Editable Category Rules */}
      {settings.organizeByType && (
        <div className="space-y-2 border-t border-current/10 pt-2.5">
          <div className="flex items-center justify-between">
            <span className="text-muted text-[11px] font-medium">Category Subfolders</span>
            <button
              type="button"
              onClick={() => onChange({ ...settings, rules: DEFAULT_CATEGORY_RULES })}
              className="text-muted hover:text-current inline-flex items-center gap-1 text-[10px]"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              Reset defaults
            </button>
          </div>

          <div className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
            {settings.rules.map((rule) => (
              <div key={rule.id} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={rule.folder}
                  aria-label="Category subfolder name"
                  onChange={(e) => handleUpdateRuleFolder(rule.id, e.target.value)}
                  onBlur={(e) => handleCommitRuleFolder(rule.id, e.target.value)}
                  className="card-surface w-24 shrink-0 rounded-md px-2 py-1 text-[11px] font-medium"
                />
                <input
                  key={`${rule.id}:${rule.extensions.join(',')}`}
                  type="text"
                  defaultValue={rule.extensions.join(', ')}
                  aria-label={`Extensions for ${rule.folder}`}
                  onBlur={(e) => handleUpdateRuleExts(rule.id, e.target.value)}
                  className="card-surface min-w-0 flex-1 rounded-md px-2 py-1 font-mono text-[10px]"
                />
                <button
                  type="button"
                  onClick={() => handleRemoveRule(rule.id)}
                  className="text-muted hover:text-rose-500 p-1"
                  aria-label={`Remove ${rule.folder} rule`}
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>

          {/* Add Custom Rule */}
          <div className="flex items-center gap-1.5 pt-1">
            <input
              type="text"
              value={newFolder}
              onChange={(e) => setNewFolder(e.target.value)}
              placeholder="Subfolder"
              aria-label="New category subfolder name"
              className="card-surface w-24 shrink-0 rounded-md px-2 py-1 text-[11px]"
            />
            <input
              type="text"
              value={newExts}
              onChange={(e) => setNewExts(e.target.value)}
              placeholder="ext1, ext2 (e.g. dmg, iso)"
              aria-label="New category file extensions"
              className="card-surface min-w-0 flex-1 rounded-md px-2 py-1 font-mono text-[10px]"
            />
            <button
              type="button"
              onClick={handleAddRule}
              disabled={!newFolder.trim() || !newExts.trim()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500 px-2 py-1 text-[11px] font-semibold text-slate-950 disabled:opacity-40"
              aria-label="Add category rule"
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
              Add
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
