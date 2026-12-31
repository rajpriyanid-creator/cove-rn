import React, { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  Disc,
  FileArchive,
  FileText,
  Film,
  Heart,
  Image as ImageIcon,
  Mic,
  Music,
  Search,
  Upload,
} from 'lucide-react';
import { formatBytes, formatDuration } from '../core/media/thumbnails';
import type { MediaItem } from '../core/storage/types';
import { vaultDb } from '../core/storage/vaultDb';

type FilterChip =
  | 'all'
  | 'photo'
  | 'video'
  | 'audio'
  | 'voice'
  | 'recording'
  | 'saved'
  | 'favourite'
  | 'sent'
  | 'received'
  | 'import';

interface VaultViewProps {
  items: MediaItem[];
  onOpenViewer: (filteredItems: MediaItem[], index: number) => void;
  onOpenImport: () => void;
  onUploadToVault: (files: FileList) => void;
  onToggleFavourite: (id: string) => void;
  onToggleSaved: (id: string) => void;
}

const EncryptedThumb: React.FC<{ item: MediaItem }> = ({ item }) => {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!item.hasThumbnail) return;
    let revoked = false;
    let created: string | null = null;
    vaultDb.getDecryptedThumb(item.id).then((res) => {
      if (revoked || !res) return;
      created = URL.createObjectURL(new Blob([res.bytes], { type: res.mimeType }));
      setUrl(created);
    }).catch(() => undefined);
    return () => {
      revoked = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [item.id, item.hasThumbnail]);

  if (url) {
    return <img src={url} alt={item.filename} loading="lazy" className="h-full w-full object-cover" />;
  }

  const Icon =
    item.category === 'photo'
      ? ImageIcon
      : item.category === 'video'
        ? Film
        : item.category === 'voice'
          ? Mic
          : item.category === 'recording'
            ? Disc
            : item.category === 'audio'
              ? Music
              : FileText;

  return (
    <div className="h-full w-full flex flex-col items-center justify-center bg-neutral-900 dark:bg-[#111111] text-neutral-400 p-2 text-center">
      <Icon className="h-6 w-6" />
      <span className="mt-1.5 text-[10px] truncate max-w-full px-1">{item.filename}</span>
    </div>
  );
};

const FILTER_DEFS: Array<{ id: FilterChip; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'photo', label: 'Photos' },
  { id: 'video', label: 'Videos' },
  { id: 'audio', label: 'Audio' },
  { id: 'voice', label: 'Voice notes' },
  { id: 'recording', label: 'Recordings' },
  { id: 'saved', label: 'Saved' },
  { id: 'favourite', label: 'Favourites' },
  { id: 'sent', label: 'Sent by me' },
  { id: 'received', label: 'Received' },
  { id: 'import', label: 'Imported' },
];

export const VaultView: React.FC<VaultViewProps> = ({
  items,
  onOpenViewer,
  onOpenImport,
  onUploadToVault,
  onToggleFavourite,
  onToggleSaved,
}) => {
  const [activeFilters, setActiveFilters] = useState<Set<FilterChip>>(new Set(['all']));
  const [search, setSearch] = useState('');
  const [monthFilter, setMonthFilter] = useState('all');
  const [visibleCount, setVisibleCount] = useState(60);

  const toggleFilter = (chip: FilterChip) => {
    setActiveFilters((prev) => {
      if (chip === 'all') return new Set(['all']);
      const next = new Set(prev);
      next.delete('all');
      if (next.has(chip)) next.delete(chip);
      else next.add(chip);
      if (next.size === 0) next.add('all');
      return next;
    });
    setVisibleCount(60);
  };

  const months = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) {
      const d = new Date(it.originalTimestamp ?? it.createdAt);
      set.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    return Array.from(set).sort().reverse();
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (!activeFilters.has('all')) {
        for (const f of activeFilters) {
          if (f === 'photo' && item.category !== 'photo') return false;
          if (f === 'video' && item.category !== 'video') return false;
          if (f === 'audio' && item.category !== 'audio') return false;
          if (f === 'voice' && item.category !== 'voice') return false;
          if (f === 'recording' && item.category !== 'recording') return false;
          if (f === 'saved' && !item.saved) return false;
          if (f === 'favourite' && !item.favourite) return false;
          if (f === 'sent' && item.senderLabel !== 'Me') return false;
          if (f === 'received' && (item.senderLabel === 'Me' || item.origin === 'import')) return false;
          if (f === 'import' && item.origin !== 'import') return false;
        }
      }
      if (monthFilter !== 'all') {
        const d = new Date(item.originalTimestamp ?? item.createdAt);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        if (key !== monthFilter) return false;
      }
      if (q) {
        const hay = `${item.filename} ${item.senderLabel} ${item.importSourceLabel || ''} ${item.caption || ''} ${item.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, activeFilters, monthFilter, search]);

  const visibleItems = filtered.slice(0, visibleCount);
  const totalBytes = useMemo(() => filtered.reduce((s, i) => s + i.sizeBytes, 0), [filtered]);

  return (
    <div className="flex flex-col h-full bg-[#000000] dark:bg-[#000000]">
      {/* Header */}
      <div className="px-4 sm:px-6 pt-4 pb-3 border-b border-[#242424] bg-[#080808]/95 backdrop-blur-md space-y-3 shrink-0">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-lg font-semibold tracking-tight">Media Vault</h1>
            <p className="text-xs text-neutral-400 dark:text-[#8C8C8C] tabular-nums">
              {filtered.length} {filtered.length === 1 ? 'item' : 'items'} · {formatBytes(totalBytes)} encrypted locally
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenImport}
              className="min-h-[40px] px-3 rounded border border-[#242424] text-xs font-medium flex items-center gap-1.5 hover:bg-[#1A1A1A] whitespace-nowrap"
            >
              <FileArchive className="h-3.5 w-3.5" />
              <span>Import ZIP</span>
            </button>
            <label className="min-h-[40px] px-3 rounded bg-[#1E1E1E] hover:bg-[#262626] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
              <Upload className="h-3.5 w-3.5" />
              <span>Add</span>
              <input
                type="file"
                multiple
                accept="image/*,video/*,audio/*,.pdf,.txt,.json"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) onUploadToVault(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        </div>

        {/* Search + month picker */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-neutral-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search filename, sender, source, caption…"
              className="w-full min-h-[40px] rounded bg-neutral-900 dark:bg-[#000000] pl-9 pr-3 text-xs border border-transparent focus:border-[#FFFFFF] focus:outline-none"
            />
          </div>
          {months.length > 0 && (
            <select
              value={monthFilter}
              onChange={(e) => setMonthFilter(e.target.value)}
              aria-label="Filter by month"
              className="min-h-[40px] rounded bg-neutral-900 dark:bg-[#000000] px-2.5 text-xs border border-transparent focus:border-[#FFFFFF] focus:outline-none tabular-nums"
            >
              <option value="all">All dates</option>
              {months.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          )}
        </div>

        {/* Multi-combinable filter buttons */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
          {FILTER_DEFS.map((f) => {
            const active = activeFilters.has(f.id);
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => toggleFilter(f.id)}
                className={`min-h-[34px] px-3 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-[#1E1E1E] text-white'
                    : 'bg-neutral-900 dark:bg-[#000000] text-[#8C8C8C] hover:text-white dark:hover:text-white'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Grid body */}
      <div className="flex-1 overflow-y-auto p-3 sm:p-5">
        {visibleItems.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 max-w-sm mx-auto">
            <ImageIcon className="h-10 w-10 text-neutral-700 dark:text-neutral-700" />
            <h2 className="mt-3 text-sm font-semibold">No media matches these filters</h2>
            <p className="mt-1 text-xs text-neutral-400 dark:text-[#8C8C8C] leading-relaxed">
              Send photos, videos, or voice notes in chat, capture with the in-app camera, or import an official account export ZIP offline.
            </p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2 sm:gap-3">
              {visibleItems.map((item, idx) => (
                <div
                  key={item.id}
                  className="group relative aspect-square rounded-md overflow-hidden bg-neutral-800 dark:bg-[#111111] border border-neutral-800/70 dark:border-[#242424]"
                >
                  <button
                    type="button"
                    onClick={() => onOpenViewer(filtered, idx)}
                    className="h-full w-full block focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFFFFF]"
                    aria-label={`Open ${item.filename}`}
                  >
                    <EncryptedThumb item={item} />
                  </button>

                  {/* Quick hover/corner toggles */}
                  <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); onToggleFavourite(item.id); }}
                      aria-label={item.favourite ? 'Unfavourite' : 'Favourite'}
                      className={`h-7 w-7 rounded-full flex items-center justify-center backdrop-blur transition-opacity ${
                        item.favourite
                          ? 'bg-black/60 text-rose-400 opacity-100'
                          : 'bg-black/40 text-white opacity-0 group-hover:opacity-100'
                      }`}
                    >
                      <Heart className={`h-3.5 w-3.5 ${item.favourite ? 'fill-current' : ''}`} />
                    </button>
                    {item.saved && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); onToggleSaved(item.id); }}
                        aria-label="Saved in Vault"
                        className="h-7 w-7 rounded-full bg-black/60 text-[#FFFFFF] flex items-center justify-center"
                      >
                        <Bookmark className="h-3.5 w-3.5 fill-current" />
                      </button>
                    )}
                  </div>

                  {/* Duration / provenance scrim */}
                  {(item.durationSec || item.origin === 'import' || item.origin === 'call_recording') && (
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/30 to-transparent px-2 py-1.5 flex items-center justify-between text-[10px] text-white/95 tabular-nums">
                      <span className="truncate">
                        {item.origin === 'import' ? 'Import' : item.origin === 'call_recording' ? 'Call rec' : ''}
                      </span>
                      {item.durationSec ? <span>{formatDuration(item.durationSec)}</span> : null}
                    </div>
                  )}
                </div>
              ))}
            </div>

            {filtered.length > visibleCount && (
              <div className="mt-6 text-center">
                <button
                  type="button"
                  onClick={() => setVisibleCount((c) => c + 60)}
                  className="min-h-[42px] px-5 rounded bg-[#111111] border border-[#242424] text-xs font-medium hover:bg-[#1A1A1A]"
                >
                  Load more ({filtered.length - visibleCount} remaining)
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
