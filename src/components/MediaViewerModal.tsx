import React, { useEffect, useRef, useState } from 'react';
import {
  Bookmark,
  BookmarkCheck,
  ChevronLeft,
  ChevronRight,
  Download,
  Heart,
  Info,
  Pause,
  Play,
  Trash2,
  X,
} from 'lucide-react';
import { formatBytes, formatDuration } from '../core/media/thumbnails';
import type { MediaItem } from '../core/storage/types';
import { vaultDb } from '../core/storage/vaultDb';

interface MediaViewerModalProps {
  items: MediaItem[];
  activeIndex: number | null;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
  onToggleFavourite: (id: string) => void;
  onToggleSaved: (id: string) => void;
  onDelete: (id: string) => void;
  onDownloadRemote?: (item: MediaItem) => Promise<void>;
}

export const MediaViewerModal: React.FC<MediaViewerModalProps> = ({
  items,
  activeIndex,
  onClose,
  onNavigate,
  onToggleFavourite,
  onToggleSaved,
  onDelete,
  onDownloadRemote,
}) => {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showInfo, setShowInfo] = useState(false);

  // Playback state for video/audio
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState(1);

  // Touch swipe navigation
  const touchStartX = useRef<number | null>(null);

  const item = activeIndex !== null ? items[activeIndex] ?? null : null;

  useEffect(() => {
    if (!item) return;
    let revoked = false;
    let createdUrl: string | null = null;
    setLoading(true);
    setError(null);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(item.durationSec ?? 0);

    (async () => {
      try {
        let dec = await vaultDb.getDecryptedMediaBlob(item.id);
        if (!dec && item.remoteRef && onDownloadRemote) {
          await onDownloadRemote(item);
          dec = await vaultDb.getDecryptedMediaBlob(item.id);
        }
        if (revoked) return;
        if (!dec) {
          setError('Media payload is not cached locally on this device.');
          setObjectUrl(null);
          return;
        }
        const blob = new Blob([dec.bytes], { type: dec.mimeType || item.mimeType });
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      } catch (err) {
        if (!revoked) {
          setError(err instanceof Error ? err.message : 'Could not decrypt media');
        }
      } finally {
        if (!revoked) setLoading(false);
      }
    })();

    return () => {
      revoked = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [item?.id]);

  useEffect(() => {
    if (activeIndex === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && activeIndex > 0) onNavigate(activeIndex - 1);
      else if (e.key === 'ArrowRight' && activeIndex < items.length - 1) onNavigate(activeIndex + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeIndex, items.length, onClose, onNavigate]);

  if (!item || activeIndex === null) return null;

  const isAudio = item.category === 'audio' || item.category === 'voice';
  const isVideo = item.category === 'video' || (item.category === 'recording' && item.mimeType.startsWith('video/'));
  const isPhoto = item.category === 'photo';

  const handleTogglePlay = () => {
    const el = mediaRef.current;
    if (!el) return;
    if (el.paused) {
      el.play().then(() => setPlaying(true)).catch(() => undefined);
    } else {
      el.pause();
      setPlaying(false);
    }
  };

  const handleSpeedCycle = () => {
    const speeds = [0.75, 1, 1.25, 1.5, 2];
    const next = speeds[(speeds.indexOf(speed) + 1) % speeds.length];
    setSpeed(next);
    if (mediaRef.current) mediaRef.current.playbackRate = next;
  };

  const handleExport = () => {
    if (!objectUrl) return;
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = item.filename || 'cove-media';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const onTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0]?.clientX ?? null;
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const dx = (e.changedTouches[0]?.clientX ?? 0) - touchStartX.current;
    touchStartX.current = null;
    if (dx > 64 && activeIndex > 0) onNavigate(activeIndex - 1);
    else if (dx < -64 && activeIndex < items.length - 1) onNavigate(activeIndex + 1);
  };

  const originLabel =
    item.origin === 'import'
      ? item.importSourceLabel || 'Imported archive'
      : item.origin === 'call_recording'
        ? 'Call recording (dual consent)'
        : item.origin === 'voice_note'
          ? 'Voice note'
          : item.origin === 'snap'
            ? 'Snap'
            : item.origin === 'camera'
              ? 'In-app camera'
              : 'Chat media';

  return (
    <div
      className="fixed inset-0 z-50 bg-black text-white flex flex-col"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 pt-safe bg-gradient-to-b from-black/80 to-transparent z-10">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close viewer"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 shrink-0"
          >
            <X className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <p className="text-sm font-medium truncate">{item.filename}</p>
            <p className="text-xs text-white/65 truncate tabular-nums">
              {item.senderLabel} · {formatBytes(item.sizeBytes)} · {activeIndex + 1} / {items.length}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => onToggleFavourite(item.id)}
            aria-label={item.favourite ? 'Remove favourite' : 'Add favourite'}
            className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full hover:bg-white/15 ${
              item.favourite ? 'text-rose-400' : 'text-white/80'
            }`}
          >
            <Heart className={`h-5 w-5 ${item.favourite ? 'fill-current' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => onToggleSaved(item.id)}
            aria-label={item.saved ? 'Remove from saved' : 'Save to Vault'}
            className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full hover:bg-white/15 ${
              item.saved ? 'text-[#FFFFFF]' : 'text-white/80'
            }`}
          >
            {item.saved ? <BookmarkCheck className="h-5 w-5" /> : <Bookmark className="h-5 w-5" />}
          </button>
          <button
            type="button"
            onClick={() => setShowInfo((s) => !s)}
            aria-label="Toggle metadata details"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full hover:bg-white/15 text-white/80"
          >
            <Info className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Main viewport */}
      <div className="relative flex-1 flex items-center justify-center overflow-hidden px-4">
        {activeIndex > 0 && (
          <button
            type="button"
            onClick={() => onNavigate(activeIndex - 1)}
            aria-label="Previous item"
            className="hidden sm:flex absolute left-4 z-10 h-11 w-11 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>
        )}
        {activeIndex < items.length - 1 && (
          <button
            type="button"
            onClick={() => onNavigate(activeIndex + 1)}
            aria-label="Next item"
            className="hidden sm:flex absolute right-4 z-10 h-11 w-11 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
          >
            <ChevronRight className="h-6 w-6" />
          </button>
        )}

        {loading ? (
          <div className="text-sm text-white/70">Decrypting from local Vault…</div>
        ) : error ? (
          <div className="rounded-md bg-white/10 p-6 text-center max-w-sm">
            <p className="text-sm text-rose-300">{error}</p>
          </div>
        ) : objectUrl ? (
          isPhoto ? (
            <img src={objectUrl} alt={item.filename} className="max-h-full max-w-full object-contain select-none" />
          ) : isVideo ? (
            <video
              ref={(el) => { mediaRef.current = el; }}
              src={objectUrl}
              playsInline
              onClick={handleTogglePlay}
              onTimeUpdate={(e) => setCurrentTime((e.target as HTMLVideoElement).currentTime)}
              onLoadedMetadata={(e) => setDuration((e.target as HTMLVideoElement).duration || 0)}
              onEnded={() => setPlaying(false)}
              className="max-h-full max-w-full object-contain"
            />
          ) : isAudio || (item.category === 'recording' && !item.mimeType.startsWith('video/')) ? (
            <div className="w-full max-w-md rounded-md bg-white/10 backdrop-blur border border-white/15 p-8 text-center">
              <audio
                ref={(el) => { mediaRef.current = el; }}
                src={objectUrl}
                onTimeUpdate={(e) => setCurrentTime((e.target as HTMLAudioElement).currentTime)}
                onLoadedMetadata={(e) => setDuration((e.target as HTMLAudioElement).duration || 0)}
                onEnded={() => setPlaying(false)}
              />
              <button
                type="button"
                onClick={handleTogglePlay}
                className="mx-auto h-18 w-18 rounded-full bg-[#1E1E1E] hover:bg-[#262626] flex items-center justify-center transition-colors"
                aria-label={playing ? 'Pause' : 'Play'}
              >
                {playing ? <Pause className="h-8 w-8" /> : <Play className="h-8 w-8 ml-1" />}
              </button>
              <p className="mt-5 text-base font-medium truncate">{item.filename}</p>
              <p className="mt-1 text-xs text-white/60">{originLabel}</p>
              <div className="mt-6 flex items-center gap-3">
                <span className="text-xs font-mono tabular-nums text-white/75">{formatDuration(currentTime)}</span>
                <input
                  type="range"
                  min={0}
                  max={Math.max(duration, 0.1)}
                  step={0.1}
                  value={currentTime}
                  onChange={(e) => {
                    const t = Number(e.target.value);
                    setCurrentTime(t);
                    if (mediaRef.current) mediaRef.current.currentTime = t;
                  }}
                  className="flex-1 accent-[#FFFFFF]"
                />
                <span className="text-xs font-mono tabular-nums text-white/75">{formatDuration(duration)}</span>
              </div>
              <button
                type="button"
                onClick={handleSpeedCycle}
                className="mt-4 min-h-[36px] px-3 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-mono tabular-nums"
              >
                {speed}x
              </button>
            </div>
          ) : (
            <div className="rounded-md bg-white/10 border border-white/15 p-8 text-center max-w-sm">
              <p className="text-base font-medium truncate">{item.filename}</p>
              <p className="mt-2 text-xs text-white/65">{item.mimeType} · {formatBytes(item.sizeBytes)}</p>
              <button
                type="button"
                onClick={handleExport}
                className="mt-5 inline-flex items-center gap-2 min-h-[44px] px-5 rounded bg-[#1E1E1E] hover:bg-[#262626] text-xs font-medium"
              >
                <Download className="h-4 w-4" />
                <span>Download copy</span>
              </button>
            </div>
          )
        ) : null}

        {/* Metadata inspector drawer */}
        {showInfo && (
          <div className="absolute right-4 top-4 bottom-4 w-72 rounded-md bg-[#080808]/92 border border-white/15 p-5 overflow-y-auto text-xs space-y-3 z-20 backdrop-blur">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Item details</h3>
              <button type="button" onClick={() => setShowInfo(false)} className="text-white/60 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>
            <dl className="space-y-2.5 text-white/80">
              <div><dt className="text-white/45">Source</dt><dd>{originLabel}</dd></div>
              <div><dt className="text-white/45">Sender</dt><dd>{item.senderLabel || 'Unknown'}</dd></div>
              {item.recipientLabel && <div><dt className="text-white/45">Recipient</dt><dd>{item.recipientLabel}</dd></div>}
              <div>
                <dt className="text-white/45">Original date</dt>
                <dd className="tabular-nums">
                  {item.originalTimestamp
                    ? new Date(item.originalTimestamp).toLocaleString()
                    : 'Unknown'}
                </dd>
              </div>
              <div>
                <dt className="text-white/45">Added to Vault</dt>
                <dd className="tabular-nums">{new Date(item.createdAt).toLocaleString()}</dd>
              </div>
              <div><dt className="text-white/45">MIME &amp; size</dt><dd className="tabular-nums">{item.mimeType} · {formatBytes(item.sizeBytes)}</dd></div>
              {(item.width && item.height) && (
                <div><dt className="text-white/45">Dimensions</dt><dd className="tabular-nums">{item.width} × {item.height}</dd></div>
              )}
              {item.archivePath && (
                <div><dt className="text-white/45">Archive path</dt><dd className="break-all font-mono text-[11px]">{item.archivePath}</dd></div>
              )}
              {item.caption && (
                <div><dt className="text-white/45">Caption / note</dt><dd>{item.caption}</dd></div>
              )}
              {item.recordingMeta && (
                <div>
                  <dt className="text-white/45">Recording consent</dt>
                  <dd>{item.recordingMeta.bothConsented ? 'Verified dual consent' : 'Unknown'}</dd>
                </div>
              )}
              <div>
                <dt className="text-white/45">SHA-256 hash</dt>
                <dd className="break-all font-mono text-[10px] text-white/65">{item.contentHash}</dd>
              </div>
            </dl>
          </div>
        )}
      </div>

      {/* Video transport controls */}
      {isVideo && objectUrl && (
        <div className="px-5 py-3 bg-black/75 flex items-center gap-3">
          <button
            type="button"
            onClick={handleTogglePlay}
            aria-label={playing ? 'Pause' : 'Play'}
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full bg-white/15 hover:bg-white/25"
          >
            {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </button>
          <span className="text-xs font-mono tabular-nums">{formatDuration(currentTime)}</span>
          <input
            type="range"
            min={0}
            max={Math.max(duration, 0.1)}
            step={0.1}
            value={currentTime}
            onChange={(e) => {
              const t = Number(e.target.value);
              setCurrentTime(t);
              if (mediaRef.current) mediaRef.current.currentTime = t;
            }}
            className="flex-1 accent-[#FFFFFF]"
          />
          <span className="text-xs font-mono tabular-nums">{formatDuration(duration)}</span>
          <button
            type="button"
            onClick={handleSpeedCycle}
            className="min-h-[36px] px-2.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-mono tabular-nums"
          >
            {speed}x
          </button>
        </div>
      )}

      {/* Footer actions */}
      <div className="px-5 py-3 pb-safe bg-gradient-to-t from-black/85 to-transparent flex items-center justify-between text-xs">
        <div className="text-white/65">
          {originLabel} · {item.saved ? 'Saved in Vault' : 'Temporary cache'}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExport}
            disabled={!objectUrl}
            className="min-h-[40px] px-3 rounded bg-white/10 hover:bg-white/20 disabled:opacity-40 flex items-center gap-1.5"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export copy</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onDelete(item.id);
              onClose();
            }}
            className="min-h-[40px] px-3 rounded text-rose-300 hover:bg-rose-500/20 flex items-center gap-1.5"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>Delete</span>
          </button>
        </div>
      </div>
    </div>
  );
};
