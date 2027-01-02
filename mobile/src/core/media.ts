/**
 * Fast, Encrypted at-rest Vault file storage + E2EE binary blob upload/download (v2.1.0).
 *
 * Performance & Security upgrades:
 * - In-flight decrypt promise deduplication (no duplicate decrypts across Chat/Vault/Memories)
 * - Bounded concurrency queue (max 2 parallel decrypts — stops JS thread starvation!)
 * - Warm disk cache check + LRU size cap (60 MB) so photos open instantly on revisit
 * - Thumbnails (.thumb.cove) generated via expo-image-manipulator / expo-video-thumbnails
 * - Never upscales small photos when compressing; respects HD mode
 * - Upload progress & cancel support via FileSystem.createUploadTask
 * - Vault files stay strictly encrypted as CVF2 (IV + AES-256-GCM)
 */
import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import * as ImageManipulator from 'expo-image-manipulator';
import * as SecureStore from 'expo-secure-store';
import * as VideoThumbnails from 'expo-video-thumbnails';
import { Image } from 'react-native';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  decryptMediaBytes,
  decryptVaultBytes,
  EncryptedMediaRef,
  encryptMediaBytes,
  encryptVaultBytes,
  hexToBytes,
} from './crypto';
import { relayClient } from './relay';

const MAX_MEDIA_BYTES = 14 * 1024 * 1024;
const MIN_FREE_STORAGE_BYTES = 25 * 1024 * 1024;
const MAX_VIEW_CACHE_BYTES = 60 * 1024 * 1024;
const MAX_CONCURRENT_DECRYPTS = 2;
const VAULT_KEY_NAME = 'cove_vault_file_key_hex_v1';
const KEYSTORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

let cachedVaultKey: Uint8Array | null = null;
const decryptCache = new Map<string, string>(); // vaultUri -> temp view URI
const inFlightDecrypts = new Map<string, Promise<string>>();
let activeDecrypts = 0;
const decryptQueue: (() => void)[] = [];

function acquireDecryptSlot(): Promise<void> {
  if (activeDecrypts < MAX_CONCURRENT_DECRYPTS) {
    activeDecrypts++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    decryptQueue.push(() => {
      activeDecrypts++;
      resolve();
    });
  });
}

function releaseDecryptSlot(): void {
  activeDecrypts = Math.max(0, activeDecrypts - 1);
  const next = decryptQueue.shift();
  if (next) next();
}

export function getCachedDecryptedUri(vaultUri: string | null | undefined): string | null {
  if (!vaultUri) return null;
  if (!isEncryptedVaultUri(vaultUri)) return vaultUri;
  return decryptCache.get(vaultUri) ?? null;
}

export function thumbnailUriFor(vaultUri: string): string {
  return `${vaultUri}.thumb.cove`;
}

async function getOrCreateVaultFileKey(): Promise<Uint8Array> {
  if (cachedVaultKey) return cachedVaultKey;
  const raw = await SecureStore.getItemAsync(VAULT_KEY_NAME, KEYSTORE_OPTIONS);
  if (raw && /^[0-9a-f]{64}$/i.test(raw)) {
    cachedVaultKey = hexToBytes(raw);
    return cachedVaultKey;
  }
  const key = await Crypto.getRandomBytesAsync(32);
  await SecureStore.setItemAsync(VAULT_KEY_NAME, bytesToHex(key), KEYSTORE_OPTIONS);
  cachedVaultKey = key;
  return key;
}

export function vaultDir(): string {
  if (!FileSystem.documentDirectory) {
    throw new Error('Persistent documentDirectory unavailable');
  }
  return `${FileSystem.documentDirectory}vault/`;
}

function viewCacheDir(): string {
  if (!FileSystem.cacheDirectory) {
    throw new Error('Temporary cacheDirectory unavailable');
  }
  return `${FileSystem.cacheDirectory}cove_view/`;
}

async function ensureDir(dir: string): Promise<void> {
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  }
}

export function isEncryptedVaultUri(uri: string): boolean {
  return uri.endsWith('.cove');
}

export function extForKind(kind: 'photo' | 'video' | 'audio', mimeType?: string): string {
  if (mimeType?.includes('png')) return 'png';
  if (mimeType?.includes('webp')) return 'webp';
  if (mimeType?.includes('quicktime')) return 'mov';
  if (mimeType?.includes('m4a') || (mimeType?.includes('mp4') && kind === 'audio')) return 'm4a';
  if (mimeType?.includes('mpeg')) return 'mp3';
  if (kind === 'video') return 'mp4';
  if (kind === 'audio') return 'm4a';
  return 'jpg';
}

function cacheNameFor(vaultUri: string, ext: string): string {
  const base = vaultUri.split('/').pop()?.replace(/[^A-Za-z0-9_.-]/g, '') || 'item';
  return `${viewCacheDir()}${base}.${ext}`;
}

export async function wipeViewCache(): Promise<void> {
  decryptCache.clear();
  try {
    const dir = viewCacheDir();
    const info = await FileSystem.getInfoAsync(dir);
    if (info.exists) {
      await FileSystem.deleteAsync(dir, { idempotent: true });
    }
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Keeps temp decrypted cache under 60 MB (oldest evicted first) so chats launch fast
 * without unbounded disk growth. Respects App Lock (full wipe when locked).
 */
export async function pruneViewCache(): Promise<void> {
  try {
    const dir = viewCacheDir();
    const info = await FileSystem.getInfoAsync(dir);
    if (!info.exists) return;
    const names = await FileSystem.readDirectoryAsync(dir);
    const stats: { uri: string; size: number; mod: number }[] = [];
    let total = 0;
    for (const name of names) {
      const uri = `${dir}${name}`;
      const f = await FileSystem.getInfoAsync(uri).catch(() => null);
      if (f && f.exists && 'size' in f) {
        const size = Number(f.size || 0);
        const mod = 'modificationTime' in f ? Number(f.modificationTime || 0) : 0;
        total += size;
        stats.push({ uri, size, mod });
      }
    }
    if (total <= MAX_VIEW_CACHE_BYTES) return;
    stats.sort((a, b) => a.mod - b.mod);
    for (const entry of stats) {
      if (total <= MAX_VIEW_CACHE_BYTES * 0.75) break;
      await FileSystem.deleteAsync(entry.uri, { idempotent: true }).catch(() => {});
      for (const [k, v] of decryptCache.entries()) {
        if (v === entry.uri) decryptCache.delete(k);
      }
      total -= entry.size;
    }
  } catch {
    // Ignore prune errors
  }
}

export async function ensureFreeStorage(minBytes = MIN_FREE_STORAGE_BYTES): Promise<void> {
  try {
    const free = await FileSystem.getFreeDiskStorageAsync();
    if (Number.isFinite(free) && free > 0 && free < minBytes) {
      throw new Error('Low storage space. Free at least 25 MB before saving media.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Low storage space')) throw err;
  }
}

export function getImageDimensions(uri: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    Image.getSize(
      uri,
      (width, height) => resolve({ width, height }),
      () => resolve(null),
    );
  });
}

/**
 * Compresses photos without EVER upscaling small images.
 * Standard mode: long edge <= 1600px JPEG 0.78.
 * HD mode: long edge <= 2400px JPEG 0.90.
 */
export async function compressPhotoForSend(
  sourceUri: string,
  hd = false,
): Promise<string> {
  try {
    const maxEdge = hd ? 2400 : 1600;
    const quality = hd ? 0.9 : 0.78;
    const dims = await getImageDimensions(sourceUri);
    const actions: ImageManipulator.Action[] = [];
    if (dims) {
      const longEdge = Math.max(dims.width, dims.height);
      if (longEdge > maxEdge) {
        if (dims.width >= dims.height) actions.push({ resize: { width: maxEdge } });
        else actions.push({ resize: { height: maxEdge } });
      }
    }
    const result = await ImageManipulator.manipulateAsync(sourceUri, actions, {
      compress: quality,
      format: ImageManipulator.SaveFormat.JPEG,
    });
    return result.uri;
  } catch {
    return sourceUri;
  }
}

export async function generateThumbnailForPhoto(sourceUri: string): Promise<string | null> {
  try {
    const dims = await getImageDimensions(sourceUri);
    const actions: ImageManipulator.Action[] = [];
    if (!dims || Math.max(dims.width, dims.height) > 360) {
      actions.push({ resize: { width: 360 } });
    }
    const result = await ImageManipulator.manipulateAsync(sourceUri, actions, {
      compress: 0.62,
      format: ImageManipulator.SaveFormat.JPEG,
    });
    return result.uri;
  } catch {
    return null;
  }
}

export async function generateVideoThumbnail(videoUri: string): Promise<string | null> {
  try {
    const { uri } = await VideoThumbnails.getThumbnailAsync(videoUri, { time: 400, quality: 0.65 });
    return uri || null;
  } catch {
    return null;
  }
}

export async function saveEncryptedThumbnailForVault(
  vaultUri: string,
  sourceThumbUri: string,
): Promise<void> {
  try {
    const b64 = await FileSystem.readAsStringAsync(sourceThumbUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const plain = base64ToBytes(b64);
    const vaultKey = await getOrCreateVaultFileKey();
    const enc = await encryptVaultBytes(plain, vaultKey);
    await FileSystem.writeAsStringAsync(thumbnailUriFor(vaultUri), bytesToBase64(enc), {
      encoding: FileSystem.EncodingType.Base64,
    });
  } catch {
    // Non-fatal; falls back to full decrypt
  }
}

export async function cleanupOrphanedTempFiles(): Promise<void> {
  try {
    const cache = FileSystem.cacheDirectory;
    if (!cache) return;
    const entries = await FileSystem.readDirectoryAsync(cache).catch(() => []);
    for (const name of entries) {
      if (
        name.startsWith('enc_') ||
        name.startsWith('dl_') ||
        name.startsWith('ImageManipulator') ||
        (name.startsWith('recording-') && (name.endsWith('.m4a') || name.endsWith('.mp4')))
      ) {
        await FileSystem.deleteAsync(`${cache}${name}`, { idempotent: true }).catch(() => {});
      }
    }
  } catch {
    // Best-effort cleanup
  }
}

export async function persistMediaToVault(
  sourceUri: string,
  id: string,
  kind: 'photo' | 'video' | 'audio',
  mimeType?: string,
): Promise<{ uri: string; sizeBytes: number; encrypted: true }> {
  await ensureFreeStorage();
  const dir = vaultDir();
  await ensureDir(dir);
  const info = await FileSystem.getInfoAsync(sourceUri);
  const sizeBytes = info.exists && 'size' in info ? Number(info.size || 0) : 0;
  if (sizeBytes <= 0) {
    throw new Error('Source media file is missing or empty');
  }
  if (sizeBytes > MAX_MEDIA_BYTES) {
    throw new Error('Media exceeds 14 MB limit');
  }

  const plainB64 = await FileSystem.readAsStringAsync(sourceUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  const plainBytes = base64ToBytes(plainB64);
  const vaultKey = await getOrCreateVaultFileKey();
  const encBytes = await encryptVaultBytes(plainBytes, vaultKey);
  const dest = `${dir}${id}.cove`;
  try {
    await FileSystem.writeAsStringAsync(dest, bytesToBase64(encBytes), {
      encoding: FileSystem.EncodingType.Base64,
    });
    // Generate small encrypted thumbnail asynchronously (never blocks save)
    if (kind === 'photo') {
      generateThumbnailForPhoto(sourceUri).then((t) => {
        if (t) saveEncryptedThumbnailForVault(dest, t);
      });
    } else if (kind === 'video') {
      generateVideoThumbnail(sourceUri).then((t) => {
        if (t) saveEncryptedThumbnailForVault(dest, t);
      });
    }
    return { uri: dest, sizeBytes: plainBytes.length, encrypted: true };
  } catch (err) {
    await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    throw err;
  }
}

export async function encryptExistingVaultFile(
  plainUri: string,
  id: string,
): Promise<{ uri: string; sizeBytes: number }> {
  const dir = vaultDir();
  await ensureDir(dir);
  const info = await FileSystem.getInfoAsync(plainUri);
  if (!info.exists) throw new Error('Legacy file missing');
  const plainB64 = await FileSystem.readAsStringAsync(plainUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  const plainBytes = base64ToBytes(plainB64);
  if (plainBytes.length === 0) throw new Error('Legacy file empty');

  const vaultKey = await getOrCreateVaultFileKey();
  const encBytes = await encryptVaultBytes(plainBytes, vaultKey);
  const dest = `${dir}${id}.cove`;
  try {
    await FileSystem.writeAsStringAsync(dest, bytesToBase64(encBytes), {
      encoding: FileSystem.EncodingType.Base64,
    });
    return { uri: dest, sizeBytes: plainBytes.length };
  } catch (err) {
    await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    throw err;
  }
}

/**
 * Decrypts a `.cove` Vault file transiently to cacheDirectory/cove_view/ with:
 * - Warm disk-cache reuse (instant reopen!)
 * - In-flight promise deduplication
 * - Bounded concurrency queue (max 2 parallel decrypts)
 */
export async function resolveDecryptedMediaUri(
  vaultUri: string,
  kind: 'photo' | 'video' | 'audio',
  mimeType?: string,
  preferThumb = false,
): Promise<string> {
  if (!isEncryptedVaultUri(vaultUri)) return vaultUri;

  // For photo/video thumbnails, check `.thumb.cove` first (10x-30x faster!)
  let targetVaultUri = vaultUri;
  if (preferThumb && (kind === 'photo' || kind === 'video')) {
    const thumbCandidate = thumbnailUriFor(vaultUri);
    const thumbMem = decryptCache.get(thumbCandidate);
    if (thumbMem) {
      const ok = await FileSystem.getInfoAsync(thumbMem).catch(() => ({ exists: false }));
      if (ok.exists) return thumbMem;
    }
    const thumbOnDisk = await FileSystem.getInfoAsync(thumbCandidate).catch(() => ({ exists: false }));
    if (thumbOnDisk.exists) targetVaultUri = thumbCandidate;
  }

  const mem = decryptCache.get(targetVaultUri);
  if (mem) {
    const ok = await FileSystem.getInfoAsync(mem).catch(() => ({ exists: false }));
    if (ok.exists) return mem;
    decryptCache.delete(targetVaultUri);
  }

  const dest = cacheNameFor(
    targetVaultUri,
    targetVaultUri.endsWith('.thumb.cove') ? 'jpg' : extForKind(kind, mimeType),
  );
  const warmDisk = await FileSystem.getInfoAsync(dest).catch(() => ({ exists: false }));
  if (warmDisk.exists && 'size' in warmDisk && Number(warmDisk.size || 0) > 0) {
    decryptCache.set(targetVaultUri, dest);
    return dest;
  }

  const existing = inFlightDecrypts.get(targetVaultUri);
  if (existing) return existing;

  const job = (async () => {
    await acquireDecryptSlot();
    try {
      await ensureDir(viewCacheDir());
      const encB64 = await FileSystem.readAsStringAsync(targetVaultUri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const vaultKey = await getOrCreateVaultFileKey();
      const plainBytes = decryptVaultBytes(base64ToBytes(encB64), vaultKey);
      await FileSystem.writeAsStringAsync(dest, bytesToBase64(plainBytes), {
        encoding: FileSystem.EncodingType.Base64,
      });
      decryptCache.set(targetVaultUri, dest);
      return dest;
    } finally {
      releaseDecryptSlot();
      inFlightDecrypts.delete(targetVaultUri);
    }
  })();

  inFlightDecrypts.set(targetVaultUri, job);
  return job;
}

export async function wipeAllVaultStorage(): Promise<void> {
  await wipeViewCache();
  cachedVaultKey = null;
  await SecureStore.deleteItemAsync(VAULT_KEY_NAME, KEYSTORE_OPTIONS).catch(() => {});
  try {
    const dir = vaultDir();
    const info = await FileSystem.getInfoAsync(dir);
    if (info.exists) {
      await FileSystem.deleteAsync(dir, { idempotent: true });
    }
  } catch {}
}

export async function readVaultFilePlainBase64(vaultUri: string): Promise<string> {
  const rawB64 = await FileSystem.readAsStringAsync(vaultUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  if (!isEncryptedVaultUri(vaultUri)) return rawB64;
  const vaultKey = await getOrCreateVaultFileKey();
  const plainBytes = decryptVaultBytes(base64ToBytes(rawB64), vaultKey);
  return bytesToBase64(plainBytes);
}

export async function writeVaultFileFromPlainBase64(
  id: string,
  plainBase64: string,
): Promise<{ uri: string; sizeBytes: number }> {
  const dir = vaultDir();
  await ensureDir(dir);
  const plainBytes = base64ToBytes(plainBase64);
  const vaultKey = await getOrCreateVaultFileKey();
  const encBytes = await encryptVaultBytes(plainBytes, vaultKey);
  const dest = `${dir}${id}.cove`;
  await FileSystem.writeAsStringAsync(dest, bytesToBase64(encBytes), {
    encoding: FileSystem.EncodingType.Base64,
  });
  return { uri: dest, sizeBytes: plainBytes.length };
}

export async function deleteVaultFile(uri: string): Promise<void> {
  let dir = '';
  try {
    dir = vaultDir();
  } catch {
    return;
  }
  const thumb = thumbnailUriFor(uri);
  for (const target of [uri, thumb]) {
    const cached = decryptCache.get(target);
    if (cached) {
      decryptCache.delete(target);
      await FileSystem.deleteAsync(cached, { idempotent: true }).catch(() => {});
    }
    if (target.startsWith(dir)) {
      await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
    }
  }
}

export async function uploadEncryptedMedia(params: {
  blobId: string;
  localUri: string;
  recipientDeviceId: string;
  mediaKind: 'photo' | 'video' | 'audio';
  mimeType: string;
  title?: string;
  onProgress?: (fraction: number) => void;
  signalCancel?: (cancelFn: () => void) => void;
}): Promise<EncryptedMediaRef> {
  const info = await FileSystem.getInfoAsync(params.localUri);
  const rawSize = info.exists && 'size' in info ? Number(info.size || 0) : 0;
  if (rawSize <= 0) throw new Error('Media file is missing or empty');
  if (rawSize > MAX_MEDIA_BYTES + 1024) throw new Error('Media exceeds 14 MB limit');

  const rawB64 = await FileSystem.readAsStringAsync(params.localUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  let plainBytes = base64ToBytes(rawB64);
  if (isEncryptedVaultUri(params.localUri)) {
    const vaultKey = await getOrCreateVaultFileKey();
    plainBytes = decryptVaultBytes(plainBytes, vaultKey);
  }
  if (plainBytes.length > MAX_MEDIA_BYTES) throw new Error('Media exceeds 14 MB limit');

  const { ciphertextBytes, mediaKeyB64, mediaIvB64 } = await encryptMediaBytes(plainBytes);
  const tmpEnc = `${FileSystem.cacheDirectory ?? ''}enc_${params.blobId}.bin`;
  await FileSystem.writeAsStringAsync(tmpEnc, bytesToBase64(ciphertextBytes), {
    encoding: FileSystem.EncodingType.Base64,
  });

  try {
    await relayClient.uploadMediaBlob(
      params.blobId,
      tmpEnc,
      params.recipientDeviceId,
      params.onProgress,
      params.signalCancel,
    );
  } finally {
    await FileSystem.deleteAsync(tmpEnc, { idempotent: true }).catch(() => {});
  }

  return {
    blobId: params.blobId,
    mediaKeyB64,
    mediaIvB64,
    mimeType: params.mimeType,
    sizeBytes: plainBytes.length,
    mediaKind: params.mediaKind,
    title: params.title,
  };
}

export class MediaBlobExpiredError extends Error {
  constructor(msg = 'Media blob expired or missing on relay') {
    super(msg);
    this.name = 'MediaBlobExpiredError';
  }
}

export async function downloadAndDecryptMedia(params: {
  localId: string;
  media: EncryptedMediaRef;
}): Promise<{ uri: string; sizeBytes: number; encrypted: true }> {
  const dir = vaultDir();
  await ensureDir(dir);
  const tmpEnc = `${FileSystem.cacheDirectory ?? ''}dl_${params.media.blobId}.bin`;
  const dest = `${dir}${params.localId}.cove`;
  const url = relayClient.mediaBlobUrl(params.media.blobId);
  const authHeader = relayClient.authHeader();

  try {
    const res = await FileSystem.downloadAsync(url, tmpEnc, { headers: authHeader });
    if (res.status === 401) throw new Error('Unauthorized media download (401)');
    if (res.status === 404 || res.status === 410) {
      throw new MediaBlobExpiredError(`Media expired (${res.status})`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Media download failed (${res.status})`);
    }
    const dlInfo = await FileSystem.getInfoAsync(tmpEnc);
    const dlSize = dlInfo.exists && 'size' in dlInfo ? Number(dlInfo.size || 0) : 0;
    if (dlSize <= 0 || dlSize > MAX_MEDIA_BYTES + 1024) {
      throw new Error('Downloaded media size invalid or exceeds limit');
    }

    const encB64 = await FileSystem.readAsStringAsync(tmpEnc, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const plainBytes = decryptMediaBytes(
      base64ToBytes(encB64),
      params.media.mediaKeyB64,
      params.media.mediaIvB64,
    );

    const vaultKey = await getOrCreateVaultFileKey();
    const vaultBlob = await encryptVaultBytes(plainBytes, vaultKey);
    await FileSystem.writeAsStringAsync(dest, bytesToBase64(vaultBlob), {
      encoding: FileSystem.EncodingType.Base64,
    });

    // Generate encrypted thumbnail asynchronously right after saving received photo/video
    if (params.media.mediaKind === 'photo' || params.media.mediaKind === 'video') {
      resolveDecryptedMediaUri(dest, params.media.mediaKind, params.media.mimeType, false)
        .then(async (plainTmp) => {
          const thumb =
            params.media.mediaKind === 'video'
              ? await generateVideoThumbnail(plainTmp)
              : await generateThumbnailForPhoto(plainTmp);
          if (thumb) await saveEncryptedThumbnailForVault(dest, thumb);
        })
        .catch(() => {});
    }

    return { uri: dest, sizeBytes: plainBytes.length, encrypted: true };
  } catch (err) {
    await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    throw err;
  } finally {
    await FileSystem.deleteAsync(tmpEnc, { idempotent: true }).catch(() => {});
  }
}
