import {
  BookOpen,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Package,
  Presentation,
} from 'lucide-react';
import { getFileExtension } from '../downloadSettings';

interface FileTypeIconProps {
  name: string;
  isDir: boolean;
}

interface IconSpec {
  badge: string;
  bgClass: string;
  textClass: string;
  Icon: typeof FileIcon;
}

function classifyFile(name: string): IconSpec {
  const ext = getFileExtension(name);

  if (ext === 'pdf') {
    return { badge: 'PDF', bgClass: 'bg-rose-500/15', textClass: 'text-rose-400', Icon: FileText };
  }
  if (['doc', 'docx', 'odt', 'rtf', 'txt', 'md'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-blue-500/15',
      textClass: 'text-blue-400',
      Icon: FileText,
    };
  }
  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-emerald-500/15',
      textClass: 'text-emerald-400',
      Icon: FileSpreadsheet,
    };
  }
  if (['ppt', 'pptx', 'key', 'odp'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-orange-500/15',
      textClass: 'text-orange-400',
      Icon: Presentation,
    };
  }
  if (['epub', 'mobi', 'azw3'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-amber-500/15',
      textClass: 'text-amber-400',
      Icon: BookOpen,
    };
  }
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg', 'bmp'].includes(ext)) {
    return {
      badge: ext === 'jpeg' ? 'JPG' : ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-violet-500/15',
      textClass: 'text-violet-400',
      Icon: FileImage,
    };
  }
  if (['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', '3gp'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-pink-500/15',
      textClass: 'text-pink-400',
      Icon: FileVideo,
    };
  }
  if (['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-cyan-500/15',
      textClass: 'text-cyan-400',
      Icon: FileAudio,
    };
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-yellow-500/15',
      textClass: 'text-yellow-400',
      Icon: FileArchive,
    };
  }
  if (['apk', 'xapk', 'aab'].includes(ext)) {
    return {
      badge: 'APK',
      bgClass: 'bg-lime-500/15',
      textClass: 'text-lime-400',
      Icon: Package,
    };
  }
  if (['js', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'json', 'html', 'css', 'sh', 'yaml', 'yml', 'xml'].includes(ext)) {
    return {
      badge: ext.toUpperCase().slice(0, 4),
      bgClass: 'bg-indigo-500/15',
      textClass: 'text-indigo-400',
      Icon: FileCode2,
    };
  }

  return {
    badge: ext ? ext.toUpperCase().slice(0, 4) : '',
    bgClass: 'bg-slate-500/15',
    textClass: 'text-muted',
    Icon: FileIcon,
  };
}

export function FileTypeIcon({ name, isDir }: FileTypeIconProps) {
  if (isDir) {
    return (
      <span
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400"
        aria-hidden="true"
      >
        <Folder className="h-4 w-4 fill-amber-400/20" />
      </span>
    );
  }

  const { badge, bgClass, textClass, Icon } = classifyFile(name);

  return (
    <span
      className={`relative flex h-8 w-8 shrink-0 flex-col items-center justify-center rounded-lg ${bgClass} ${textClass}`}
      aria-hidden="true"
    >
      <Icon className="h-3.5 w-3.5" />
      {badge && (
        <span className="mt-0.5 text-[7px] font-bold leading-none tracking-tight">
          {badge}
        </span>
      )}
    </span>
  );
}
