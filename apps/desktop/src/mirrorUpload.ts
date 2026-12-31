/** Default folder on the phone where Mirror drag/drop and "Send Media" put files. */
export const MIRROR_DROP_DIR = '/storage/emulated/0/USBMode';

/** Previous default destination; migrate old persisted settings to the dedicated folder. */
const LEGACY_DEFAULT_DEST = '/storage/emulated/0/DCIM/Camera';

export function normalizeMirrorSendDest(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/storage/emulated/0/')) {
    return MIRROR_DROP_DIR;
  }
  if (value === LEGACY_DEFAULT_DEST) return MIRROR_DROP_DIR;
  return value;
}

/** Human-friendly label for a shared-storage destination path. */
export function mirrorDestLabel(path: string): string {
  const trimmed = path.replace(/^\/storage\/emulated\/0\/?/, '');
  return trimmed || 'Phone storage';
}
