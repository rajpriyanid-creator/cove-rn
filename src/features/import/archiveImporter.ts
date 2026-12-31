// Safe offline archive ZIP inspector & importer (Phase 3).
// Runs 100% locally in the browser using fflate — archives are never uploaded to any server.
// Security checks:
// - Rejects path traversal (../, absolute paths, backslashes)
// - Rejects executable / script extensions (.exe, .apk, .sh, .bat, .dll, .js, .mjs, .ps1, .so)
// - Protects against decompression bombs (ratio cap + total uncompressed cap)
// - Computes SHA-256 content hashes for exact deduplication across repeated/merged exports
// - Extracts metadata only when genuinely present in JSON/CSV/HTML files; marks missing fields Unknown

import { unzipSync, type Unzipped } from 'fflate';
import { randomId, sha256Hex } from '../../core/crypto/e2ee';
import {
  generateImageThumbnail,
  generateVideoThumbnail,
  inferCategoryFromMime,
  inferMimeFromFilename,
  readAudioDuration,
} from '../../core/media/thumbnails';
import type { ImportErrorRecord, ImportRecord, MediaCategory, MediaItem } from '../../core/storage/types';
import { vaultDb } from '../../core/storage/vaultDb';

const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'apk', 'aab', 'sh', 'bat', 'cmd', 'ps1', 'vbs', 'jar', 'msi', 'js', 'mjs', 'cjs', 'php', 'py',
]);

const MEDIA_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic',
  'mp4', 'mov', 'webm', 'm4v',
  'mp3', 'm4a', 'ogg', 'opus', 'wav', 'aac',
]);

const META_EXTENSIONS = new Set(['json', 'csv', 'html', 'htm']);

const MAX_TOTAL_UNCOMPRESSED = 500 * 1024 * 1024; // 500 MB safety ceiling in browser memory
const MAX_SINGLE_ENTRY = 120 * 1024 * 1024; // 120 MB safety ceiling per entry
const MAX_COMPRESSION_RATIO = 80;

export interface ParsedMetaHint {
  timestamp?: number;
  sender?: string;
  recipient?: string;
  caption?: string;
  conversationRef?: string;
}

export interface ScannedEntry {
  archivePath: string;
  filename: string;
  category: MediaCategory;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  isDuplicate: boolean;
  metaHint: ParsedMetaHint;
}

export interface ScanResult {
  archiveName: string;
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  manifestHash: string;
  entries: ScannedEntry[];
  errors: Omit<ImportErrorRecord, 'id' | 'importId'>[];
  metadataFilesParsed: number;
  counts: {
    photos: number;
    videos: number;
    audio: number;
    duplicates: number;
    rejected: number;
  };
  // Held strictly in-memory during wizard session until import finishes or cancels
  _rawZip?: Unzipped;
}

function isUnsafePath(entryPath: string): boolean {
  if (!entryPath || entryPath.startsWith('/') || entryPath.startsWith('\\')) return true;
  if (/^[a-zA-Z]:/.test(entryPath)) return true;
  const normalized = entryPath.replace(/\\/g, '/');
  return normalized.split('/').some((seg) => seg === '..');
}

function parseDateSafe(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  // Normalize common export format: "2024-03-15 18:42:05 UTC"
  const utcNorm = s.replace(' UTC', 'Z').replace(' ', 'T');
  const parsed = Date.parse(utcNorm);
  if (Number.isFinite(parsed)) return parsed;
  const fallback = Date.parse(s);
  return Number.isFinite(fallback) ? fallback : undefined;
}

function indexMetadataHints(jsonText: string, hints: Map<string, ParsedMetaHint>): number {
  let count = 0;
  try {
    const data = JSON.parse(jsonText) as unknown;
    const visit = (node: unknown) => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      count += 1;

      const dateRaw =
        obj['Date'] ?? obj['date'] ?? obj['Created'] ?? obj['created'] ?? obj['timestamp'] ?? obj['Timestamp'];
      const ts = parseDateSafe(dateRaw);
      const sender =
        typeof obj['From'] === 'string'
          ? obj['From']
          : typeof obj['sender'] === 'string'
            ? obj['sender']
            : typeof obj['Sender'] === 'string'
              ? obj['Sender']
              : undefined;
      const recipient =
        typeof obj['To'] === 'string'
          ? obj['To']
          : typeof obj['recipient'] === 'string'
            ? obj['recipient']
            : undefined;
      const caption =
        typeof obj['Text'] === 'string'
          ? obj['Text']
          : typeof obj['Content'] === 'string'
            ? obj['Content']
            : typeof obj['caption'] === 'string'
              ? obj['caption']
              : undefined;
      const mediaIdsRaw = obj['Media IDs'] ?? obj['media_id'] ?? obj['filename'] ?? obj['Filename'] ?? obj['Path'];
      const hint: ParsedMetaHint = {
        timestamp: ts,
        sender: sender?.trim() || undefined,
        recipient: recipient?.trim() || undefined,
        caption: caption?.trim() || undefined,
        conversationRef: typeof obj['Conversation Title'] === 'string' ? obj['Conversation Title'] : undefined,
      };
      if (typeof mediaIdsRaw === 'string' && mediaIdsRaw.trim()) {
        const key = mediaIdsRaw.trim().toLowerCase().split(/[\\/]/).pop() || mediaIdsRaw.trim().toLowerCase();
        if (ts || sender || caption) {
          hints.set(key, hint);
          const stem = key.replace(/\.[^.]+$/, '');
          if (stem && !hints.has(stem)) hints.set(stem, hint);
        }
      }
      for (const v of Object.values(obj)) {
        if (v && typeof v === 'object') visit(v);
      }
    };
    visit(data);
  } catch {
    return 0;
  }
  return count;
}

function indexHtmlMetaHints(htmlText: string, hints: Map<string, ParsedMetaHint>): number {
  let count = 0;
  const dateMatch = /(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\s*UTC)?)/i;
  const lines = htmlText.split(/<\/tr>|<\/div>|<\/li>/i);
  for (const chunk of lines) {
    const fileMatch = chunk.match(/([a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|mp4|mov|webp|m4a|mp3|ogg|wav))/i);
    if (!fileMatch) continue;
    const dMatch = chunk.match(dateMatch);
    if (dMatch) {
      const ts = parseDateSafe(dMatch[1]);
      if (ts) {
        hints.set(fileMatch[1].toLowerCase(), { timestamp: ts });
        count += 1;
      }
    }
  }
  return count;
}

function inferTimestampFromFilename(filename: string): number | undefined {
  // Match common export filenames like 2024-08-19_14-32-11 or 20240819_143211
  const m1 = filename.match(/(20\d{2})[-_](\d{2})[-_](\d{2})[-_T](\d{2})[-_](\d{2})[-_](\d{2})/);
  if (m1) {
    const iso = `${m1[1]}-${m1[2]}-${m1[3]}T${m1[4]}:${m1[5]}:${m1[6]}Z`;
    const t = Date.parse(iso);
    if (Number.isFinite(t)) return t;
  }
  const m2 = filename.match(/(20\d{2})[-_](\d{2})[-_](\d{2})/);
  if (m2) {
    const t = Date.parse(`${m2[1]}-${m2[2]}-${m2[3]}T00:00:00Z`);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

export async function scanArchiveZip(file: File): Promise<ScanResult> {
  if (file.size > MAX_TOTAL_UNCOMPRESSED) {
    throw new Error('Archive exceeds the 500 MB browser import safety limit.');
  }
  const compressedBuf = new Uint8Array(await file.arrayBuffer());
  const manifestHash = await sha256Hex(compressedBuf);

  const errors: Omit<ImportErrorRecord, 'id' | 'importId'>[] = [];
  let totalUncompressed = 0;

  let unzipped: Unzipped;
  try {
    unzipped = unzipSync(compressedBuf, {
      filter(entry) {
        if (isUnsafePath(entry.name)) {
          errors.push({
            entryPath: entry.name,
            category: 'path_traversal',
            details: 'Blocked unsafe path traversal or absolute path entry.',
          });
          return false;
        }
        if (entry.name.endsWith('/')) return false;
        const ext = entry.name.toLowerCase().split('.').pop() || '';
        if (BLOCKED_EXTENSIONS.has(ext)) {
          errors.push({
            entryPath: entry.name,
            category: 'executable',
            details: `Blocked executable/script file (.${ext}).`,
          });
          return false;
        }
        if (!MEDIA_EXTENSIONS.has(ext) && !META_EXTENSIONS.has(ext)) {
          return false;
        }
        const orig = entry.originalSize || 0;
        const comp = Math.max(entry.size || 1, 1);
        if (orig > MAX_SINGLE_ENTRY) {
          errors.push({
            entryPath: entry.name,
            category: 'zip_bomb',
            details: 'Entry exceeds single-file decompression safety limit.',
          });
          return false;
        }
        if (orig > 1024 * 1024 && orig / comp > MAX_COMPRESSION_RATIO) {
          errors.push({
            entryPath: entry.name,
            category: 'zip_bomb',
            details: `Suspicious compression ratio (${Math.round(orig / comp)}x).`,
          });
          return false;
        }
        totalUncompressed += orig;
        if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) {
          errors.push({
            entryPath: entry.name,
            category: 'zip_bomb',
            details: 'Archive exceeds total uncompressed size safety ceiling.',
          });
          return false;
        }
        return true;
      },
    });
  } catch (err) {
    throw new Error(`Malformed or unsupported ZIP archive: ${err instanceof Error ? err.message : 'parse error'}`);
  }

  // Pass 1: parse metadata files (JSON/HTML/CSV)
  const metaHints = new Map<string, ParsedMetaHint>();
  let metadataFilesParsed = 0;
  const textDecoder = new TextDecoder('utf-8', { fatal: false });

  for (const [entryPath, bytes] of Object.entries(unzipped)) {
    const ext = entryPath.toLowerCase().split('.').pop() || '';
    if (!META_EXTENSIONS.has(ext)) continue;
    try {
      const content = textDecoder.decode(bytes);
      if (ext === 'json') {
        const added = indexMetadataHints(content, metaHints);
        if (added > 0) metadataFilesParsed += 1;
      } else if (ext === 'html' || ext === 'htm') {
        const added = indexHtmlMetaHints(content, metaHints);
        if (added > 0) metadataFilesParsed += 1;
      } else if (ext === 'csv') {
        const added = indexHtmlMetaHints(content, metaHints);
        if (added > 0) metadataFilesParsed += 1;
      }
    } catch {
      errors.push({
        entryPath,
        category: 'read_error',
        details: 'Could not decode metadata file.',
      });
    }
  }

  // Load existing hashes from local Vault for exact deduplication
  const existingMedia = await vaultDb.getMediaItems();
  const existingHashes = new Set(existingMedia.map((m) => m.contentHash));
  const seenInBatch = new Set<string>();

  const entries: ScannedEntry[] = [];
  let photos = 0;
  let videos = 0;
  let audio = 0;
  let duplicates = 0;

  for (const [entryPath, bytes] of Object.entries(unzipped)) {
    const ext = entryPath.toLowerCase().split('.').pop() || '';
    if (!MEDIA_EXTENSIONS.has(ext)) continue;
    const filename = entryPath.split('/').pop() || entryPath;
    const mimeType = inferMimeFromFilename(filename);
    const category = inferCategoryFromMime(mimeType, filename);
    const sha256 = await sha256Hex(bytes);
    const isDuplicate = existingHashes.has(sha256) || seenInBatch.has(sha256);
    seenInBatch.add(sha256);

    const lowerName = filename.toLowerCase();
    const stem = lowerName.replace(/\.[^.]+$/, '');
    const hint = metaHints.get(lowerName) ?? metaHints.get(stem) ?? {};
    const inferredTs = hint.timestamp ?? inferTimestampFromFilename(filename);

    if (category === 'photo') photos += 1;
    else if (category === 'video') videos += 1;
    else if (category === 'audio') audio += 1;
    if (isDuplicate) duplicates += 1;

    entries.push({
      archivePath: entryPath,
      filename,
      category,
      mimeType,
      sizeBytes: bytes.byteLength,
      sha256,
      isDuplicate,
      metaHint: {
        ...hint,
        timestamp: inferredTs,
      },
    });
  }

  return {
    archiveName: file.name,
    totalCompressedBytes: file.size,
    totalUncompressedBytes: entries.reduce((s, e) => s + e.sizeBytes, 0),
    manifestHash,
    entries,
    errors,
    metadataFilesParsed,
    counts: {
      photos,
      videos,
      audio,
      duplicates,
      rejected: errors.length,
    },
    _rawZip: unzipped,
  };
}

export async function commitArchiveImport(params: {
  scan: ScanResult;
  sourceLabel: string;
  selectedCategories: Set<MediaCategory>;
  skipDuplicates: boolean;
  onProgress?: (done: number, total: number, currentFile: string) => void;
  shouldCancel?: () => boolean;
}): Promise<ImportRecord> {
  const { scan, sourceLabel, selectedCategories, skipDuplicates, onProgress, shouldCancel } = params;
  const rawZip = scan._rawZip;
  if (!rawZip) throw new Error('Archive data unavailable. Please select the ZIP again.');

  const importId = randomId('imp');
  const queue = scan.entries.filter((e) => {
    if (!selectedCategories.has(e.category)) return false;
    if (skipDuplicates && e.isDuplicate) return false;
    return true;
  });

  let importedPhotos = 0;
  let importedVideos = 0;
  let importedAudio = 0;
  let importedBytes = 0;
  let errCount = scan.errors.length;

  for (const err of scan.errors) {
    await vaultDb.saveImportError({
      id: randomId('imperr'),
      importId,
      ...err,
    });
  }

  for (let i = 0; i < queue.length; i++) {
    if (shouldCancel?.()) break;
    const entry = queue[i];
    onProgress?.(i, queue.length, entry.filename);

    const rawBytes = rawZip[entry.archivePath];
    if (!rawBytes) {
      errCount += 1;
      await vaultDb.saveImportError({
        id: randomId('imperr'),
        importId,
        entryPath: entry.archivePath,
        category: 'read_error',
        details: 'Missing extracted entry buffer.',
      });
      continue;
    }

    try {
      const buf = rawBytes.slice().buffer as ArrayBuffer;
      const mediaId = randomId('med');
      let width: number | undefined;
      let height: number | undefined;
      let durationSec: number | undefined;
      let hasThumbnail = false;

      if (entry.category === 'photo') {
        const th = await generateImageThumbnail(buf, entry.mimeType);
        if (th) {
          await vaultDb.putEncryptedThumb(mediaId, th.thumbMime, th.thumbBytes);
          width = th.width;
          height = th.height;
          hasThumbnail = true;
        }
        importedPhotos += 1;
      } else if (entry.category === 'video') {
        const th = await generateVideoThumbnail(buf, entry.mimeType);
        if (th) {
          await vaultDb.putEncryptedThumb(mediaId, th.thumbMime, th.thumbBytes);
          width = th.width;
          height = th.height;
          durationSec = th.durationSec;
          hasThumbnail = true;
        }
        importedVideos += 1;
      } else if (entry.category === 'audio') {
        durationSec = await readAudioDuration(buf, entry.mimeType);
        importedAudio += 1;
      }

      // Encrypt immediately into app-private Vault; never leaves plaintext stored
      await vaultDb.putEncryptedMediaBlob(mediaId, entry.mimeType, buf);

      const mediaItem: MediaItem = {
        id: mediaId,
        contentHash: entry.sha256,
        filename: entry.filename,
        archivePath: entry.archivePath,
        mimeType: entry.mimeType,
        category: entry.category,
        origin: 'import',
        sizeBytes: entry.sizeBytes,
        width,
        height,
        durationSec,
        createdAt: Date.now(),
        originalTimestamp: entry.metaHint.timestamp ?? null,
        senderLabel: entry.metaHint.sender || 'Unknown',
        recipientLabel: entry.metaHint.recipient || 'Unknown',
        caption: entry.metaHint.caption,
        importSourceId: importId,
        importSourceLabel: sourceLabel.trim() || `Import ${scan.archiveName}`,
        saved: true,
        favourite: false,
        hasThumbnail,
        isLocalCached: true,
      };
      await vaultDb.saveMediaItem(mediaItem);
      importedBytes += entry.sizeBytes;
    } catch (err) {
      errCount += 1;
      await vaultDb.saveImportError({
        id: randomId('imperr'),
        importId,
        entryPath: entry.archivePath,
        category: 'corrupt',
        details: err instanceof Error ? err.message : 'Failed to encrypt/import item.',
      });
    }
    onProgress?.(i + 1, queue.length, entry.filename);
  }

  // Release extracted plaintext buffers immediately
  delete scan._rawZip;

  const record: ImportRecord = {
    id: importId,
    filename: scan.archiveName,
    sourceLabel: sourceLabel.trim() || `Import ${scan.archiveName}`,
    manifestHash: scan.manifestHash,
    importedAt: Date.now(),
    photoCount: importedPhotos,
    videoCount: importedVideos,
    audioCount: importedAudio,
    metadataCount: scan.metadataFilesParsed,
    duplicateCount: scan.counts.duplicates,
    errorCount: errCount,
    totalBytes: importedBytes,
  };
  await vaultDb.saveImport(record);
  return record;
}
