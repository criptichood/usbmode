import { Film, FolderOpen, Image as ImageIcon, Trash2 } from 'lucide-react';
import { formatBytes } from '../format';
import {
  formatMediaDuration,
  type CameraCapture,
} from '../cameraMedia';

interface CameraGalleryProps {
  captures: CameraCapture[];
  photoDir: string;
  videoDir: string;
  tauri: boolean;
  onReveal: (path: string) => void;
  onOpenPhotoDir: () => void;
  onOpenVideoDir: () => void;
  onClear: () => void;
}

function CaptureCard({
  item,
  label,
  tauri,
  onReveal,
}: {
  item: CameraCapture;
  label: string;
  tauri: boolean;
  onReveal: (path: string) => void;
}) {
  return (
    <div className="subtle-surface flex min-w-0 items-center gap-2.5 overflow-hidden rounded-xl p-2.5">
      <div className="relative flex h-12 w-20 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-current/15 bg-black/40">
        {item.kind === 'photo' && item.url ? (
          <img src={item.url} alt={item.name} className="h-full w-full object-cover" />
        ) : item.kind === 'video' ? (
          <>
            <Film className="h-5 w-5 text-sky-400" aria-hidden="true" />
            {item.durationMs !== undefined && (
              <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 py-0.5 font-mono text-[9px] tabular-nums text-white">
                {formatMediaDuration(item.durationMs)}
              </span>
            )}
          </>
        ) : (
          <ImageIcon className="h-5 w-5 text-slate-400" aria-hidden="true" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-muted text-[9px] font-semibold uppercase tracking-wide">{label}</p>
        <p className="truncate text-[11px] font-medium" title={item.path || item.name}>
          {item.name}
        </p>
        <p className="text-muted truncate text-[10px]">
          {item.kind === 'video' ? 'Video' : 'Photo'}
          {item.kind === 'video' && item.hasAudio === true ? ' · With audio' : ''}
          {item.kind === 'video' && item.hasAudio === false ? ' · Silent' : ''}
          {item.durationMs !== undefined ? ` · ${formatMediaDuration(item.durationMs)}` : ''}
          {item.size ? ` · ${formatBytes(item.size)}` : ''}
          {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
        </p>
      </div>
      {tauri && item.path && (
        <button
          type="button"
          onClick={() => onReveal(item.path)}
          className="shrink-0 rounded-lg px-2 py-1 text-[10px] font-medium text-emerald-500 hover:bg-emerald-500/10"
        >
          Reveal
        </button>
      )}
    </div>
  );
}

export function CameraGallery({
  captures,
  photoDir,
  videoDir,
  tauri,
  onReveal,
  onOpenPhotoDir,
  onOpenVideoDir,
  onClear,
}: CameraGalleryProps) {
  const latestPhoto = captures.find((c) => c.kind === 'photo');
  const latestVideo = captures.find((c) => c.kind === 'video');
  const recent = [latestPhoto, latestVideo]
    .filter((item): item is CameraCapture => Boolean(item))
    .sort((a, b) => b.createdAt - a.createdAt);
  const olderCount = captures.length - recent.length;

  return (
    <div className="card-surface min-w-0 rounded-2xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">Recent captures</h3>
          <p className="text-muted mt-0.5 text-[11px]">
            Latest photo and video. Older captures stay in your Photos and Videos folders.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {tauri && (
            <>
              <button
                type="button"
                onClick={onOpenPhotoDir}
                disabled={!photoDir}
                className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:text-emerald-400 disabled:opacity-40"
              >
                <FolderOpen className="h-3 w-3" aria-hidden="true" />
                Photos folder
              </button>
              <button
                type="button"
                onClick={onOpenVideoDir}
                disabled={!videoDir}
                className="subtle-surface inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:text-emerald-400 disabled:opacity-40"
              >
                <FolderOpen className="h-3 w-3" aria-hidden="true" />
                Videos folder
              </button>
            </>
          )}
          {captures.length > 0 && (
            <button
              type="button"
              onClick={onClear}
              title="Clear capture history (files stay on disk)"
              className="subtle-surface inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:text-rose-400"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              Clear history
            </button>
          )}
        </div>
      </div>

      {recent.length === 0 ? (
        <div className="subtle-surface mt-3 rounded-xl p-4 text-center text-[11px] text-muted">
          Captured photos (JPEG) and recorded videos (MP4) will appear here. Older captures remain
          in their folders even if you clear the history.
        </div>
      ) : (
        <div className="mt-3 grid min-w-0 gap-2.5 sm:grid-cols-2">
          {recent.map((item) => (
            <CaptureCard
              key={item.id}
              item={item}
              label={item.kind === 'photo' ? 'Latest photo' : 'Latest video'}
              tauri={tauri}
              onReveal={onReveal}
            />
          ))}
        </div>
      )}
      {olderCount > 0 && (
        <p className="text-muted mt-2 text-[10px]">
          {olderCount} older capture{olderCount === 1 ? '' : 's'} saved in your folders — open
          the Photos or Videos folder to browse them.
        </p>
      )}
    </div>
  );
}
