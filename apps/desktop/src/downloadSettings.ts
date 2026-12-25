export type SaveMode = 'ask' | 'auto';

export interface CategoryRule {
  id: string;
  folder: string;
  extensions: string[]; // lowercase without leading dot, e.g. ["pdf", "docx"]
}

export interface DownloadSettings {
  saveMode: SaveMode;
  designatedFolder: string;
  organizeByType: boolean;
  rules: CategoryRule[];
}

const STORAGE_KEY = 'usbmode.downloadSettings.v1';

export const DEFAULT_CATEGORY_RULES: CategoryRule[] = [
  {
    id: 'documents',
    folder: 'Documents',
    extensions: ['pdf', 'doc', 'docx', 'txt', 'md', 'rtf', 'odt', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'epub'],
  },
  {
    id: 'images',
    folder: 'Images',
    extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg', 'bmp'],
  },
  {
    id: 'videos',
    folder: 'Videos',
    extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', '3gp'],
  },
  {
    id: 'music',
    folder: 'Music',
    extensions: ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus'],
  },
  {
    id: 'archives',
    folder: 'Archives',
    extensions: ['zip', 'rar', '7z', 'tar', 'gz', 'apk', 'xapk'],
  },
];

export const DEFAULT_DOWNLOAD_SETTINGS: DownloadSettings = {
  saveMode: 'ask',
  designatedFolder: '',
  organizeByType: true,
  rules: DEFAULT_CATEGORY_RULES,
};

function isValidCategoryRule(item: unknown): item is CategoryRule {
  if (!item || typeof item !== 'object') return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.trim().length > 0 &&
    typeof r.folder === 'string' &&
    Array.isArray(r.extensions) &&
    r.extensions.every((e) => typeof e === 'string')
  );
}

export function loadDownloadSettings(): DownloadSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_DOWNLOAD_SETTINGS;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_DOWNLOAD_SETTINGS;

    const rules = Array.isArray(parsed.rules)
      ? parsed.rules
          .filter(isValidCategoryRule)
          .map((r) => ({
            id: r.id,
            folder: sanitizeSubfolderName(r.folder),
            extensions: r.extensions
              .map((e) => e.trim().replace(/^\./, '').toLowerCase())
              .filter(Boolean),
          }))
      : DEFAULT_CATEGORY_RULES;

    return {
      saveMode: parsed.saveMode === 'auto' ? 'auto' : 'ask',
      designatedFolder: typeof parsed.designatedFolder === 'string' ? parsed.designatedFolder : '',
      organizeByType: typeof parsed.organizeByType === 'boolean' ? parsed.organizeByType : true,
      rules,
    };
  } catch {
    return DEFAULT_DOWNLOAD_SETTINGS;
  }
}

export function saveDownloadSettings(settings: DownloadSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota issues
  }
}

export function getFileExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx <= 0 || idx === filename.length - 1) return '';
  return filename.slice(idx + 1).toLowerCase();
}

export function sanitizeSubfolderName(raw: string): string {
  return raw
    .trim()
    .replace(/\.\./g, '')
    .replace(/[/\\]+/g, '')
    .trim();
}

export function joinLocalPath(baseDir: string, subFolder: string): string {
  const trimmed = baseDir.replace(/[\\/]+$/, '');
  const cleanSub = sanitizeSubfolderName(subFolder);
  if (!cleanSub) return trimmed;
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${sep}${cleanSub}`;
}

/**
 * Resolves the destination directory for a file inside `baseDir`.
 * When `organizeByType` is enabled, matched extensions go into `<baseDir>/<CategoryFolder>`.
 * Unmatched files (and folders) are saved directly inside `baseDir`.
 */
export function resolveDestinationDir(
  filename: string,
  isDir: boolean,
  baseDir: string,
  settings: DownloadSettings
): string {
  if (!settings.organizeByType || isDir) {
    return baseDir;
  }
  const ext = getFileExtension(filename);
  if (!ext) return baseDir;

  for (const rule of settings.rules) {
    if (!rule.folder.trim()) continue;
    if (rule.extensions.some((e) => e.trim().toLowerCase() === ext)) {
      return joinLocalPath(baseDir, rule.folder);
    }
  }
  return baseDir;
}
