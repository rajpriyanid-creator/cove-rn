// Lightweight thumbnail generator for encrypted Vault browsing
// Never loads full-resolution originals for every grid cell.

import type { MediaCategory } from '../storage/types';

export function inferCategoryFromMime(mimeType: string, filename = ''): MediaCategory {
  const m = mimeType.toLowerCase();
  const ext = filename.toLowerCase().split('.').pop() || '';
  if (m.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'avif'].includes(ext)) {
    return 'photo';
  }
  if (m.startsWith('video/') || ['mp4', 'mov', 'webm', 'm4v', 'mkv'].includes(ext)) {
    return 'video';
  }
  if (m.startsWith('audio/') || ['mp3', 'm4a', 'ogg', 'wav', 'aac', 'opus'].includes(ext)) {
    return 'audio';
  }
  return 'file';
}

export function inferMimeFromFilename(filename: string): string {
  const ext = filename.toLowerCase().split('.').pop() || '';
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    m4v: 'video/mp4',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    opus: 'audio/opus',
    wav: 'audio/wav',
    pdf: 'application/pdf',
    txt: 'text/plain',
    json: 'application/json',
    csv: 'text/csv',
    zip: 'application/zip',
  };
  return map[ext] || 'application/octet-stream';
}

export async function generateImageThumbnail(
  bytes: ArrayBuffer,
  mimeType: string,
  maxDim = 320
): Promise<{ thumbBytes: ArrayBuffer; thumbMime: string; width: number; height: number } | null> {
  return new Promise((resolve) => {
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || maxDim;
      const height = img.naturalHeight || maxDim;
      const scale = Math.min(1, maxDim / Math.max(width, height));
      const tw = Math.max(1, Math.round(width * scale));
      const th = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(url);
        resolve(null);
        return;
      }
      ctx.drawImage(img, 0, 0, tw, th);
      canvas.toBlob(
        async (out) => {
          URL.revokeObjectURL(url);
          if (!out) {
            resolve(null);
            return;
          }
          resolve({
            thumbBytes: await out.arrayBuffer(),
            thumbMime: 'image/jpeg',
            width,
            height,
          });
        },
        'image/jpeg',
        0.72
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

export async function generateVideoThumbnail(
  bytes: ArrayBuffer,
  mimeType: string,
  maxDim = 320
): Promise<{ thumbBytes: ArrayBuffer; thumbMime: string; width: number; height: number; durationSec: number } | null> {
  return new Promise((resolve) => {
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const cleanup = () => {
      URL.revokeObjectURL(url);
      video.src = '';
    };

    const timer = window.setTimeout(() => {
      cleanup();
      resolve(null);
    }, 5000);

    video.onloadedmetadata = () => {
      const target = Math.min(0.5, (video.duration || 1) / 3);
      video.currentTime = target;
    };

    video.onseeked = () => {
      window.clearTimeout(timer);
      const width = video.videoWidth || maxDim;
      const height = video.videoHeight || maxDim;
      const durationSec = Number.isFinite(video.duration) ? video.duration : 0;
      const scale = Math.min(1, maxDim / Math.max(width, height));
      const tw = Math.max(1, Math.round(width * scale));
      const th = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        cleanup();
        resolve(null);
        return;
      }
      ctx.drawImage(video, 0, 0, tw, th);
      canvas.toBlob(
        async (out) => {
          cleanup();
          if (!out) {
            resolve(null);
            return;
          }
          resolve({
            thumbBytes: await out.arrayBuffer(),
            thumbMime: 'image/jpeg',
            width,
            height,
            durationSec,
          });
        },
        'image/jpeg',
        0.72
      );
    };

    video.onerror = () => {
      window.clearTimeout(timer);
      cleanup();
      resolve(null);
    };
    video.src = url;
  });
}

export async function readAudioDuration(bytes: ArrayBuffer, mimeType: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    const timer = window.setTimeout(() => {
      URL.revokeObjectURL(url);
      resolve(undefined);
    }, 3000);
    audio.onloadedmetadata = () => {
      window.clearTimeout(timer);
      const d = Number.isFinite(audio.duration) ? audio.duration : undefined;
      URL.revokeObjectURL(url);
      resolve(d);
    };
    audio.onerror = () => {
      window.clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(undefined);
    };
    audio.src = url;
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatTimeShort(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatDateSeparator(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (target === today) return 'Today';
  if (target === today - 86400000) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
}
