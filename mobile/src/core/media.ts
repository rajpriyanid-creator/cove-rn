/**
 * Encrypted at-rest Vault file storage + E2EE binary blob upload/download (Phase 1.5 & 1.9).
 *
 * Security invariants:
 * - Every file persisted in documentDirectory/vault/ is encrypted as CVF2 (IV + AES-256-GCM)
 *   using a 32-byte Keystore-held key (WHEN_UNLOCKED_THIS_DEVICE_ONLY).
 * - Plaintext only exists transiently inside cacheDirectory/cove_view/ while displayed/played,
 *   and wipeViewCache() removes it on startup, background, and viewer close.
 * - Never falls back to saving an ephemeral cache URI in Vault.
 * - Relay blob DELETE is NEVER fired until caller commits DB rows.
 */
import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import * as ImageManipulator from 'expo-image-manipulator';
import * as SecureStore from 'expo-secure-store';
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
const VAULT_KEY_NAME = 'cove_vault_file_key_hex_v1';
const KEYSTORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

let cachedVaultKey: Uint8Array | null = null;
const decryptCache = new Map<string, string>(); // vaultUri -> temp view URI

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
  // Deterministic filename derived from vault filename (no plaintext leak in filename)
  const base = vaultUri.split('/').pop()?.replace(/[^A-Za-z0-9_-]/g, '') || 'item';
  return `${viewCacheDir()}${base}.${ext}`;
}

/**
 * Removes all transiently decrypted media files from cacheDirectory/cove_view/.
 */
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

/**
 * Compresses photos before encryption (long edge <= 1600px, JPEG 0.78).
 * Falls back cleanly to original URI if ImageManipulator cannot decode format.
 */
export async function compressPhotoForSend(sourceUri: string): Promise<string> {
  try {
    const result = await ImageManipulator.manipulateAsync(
      sourceUri,
      [{ resize: { width: 1600 } }],
      { compress: 0.78, format: ImageManipulator.SaveFormat.JPEG },
    );
    return result.uri;
  } catch {
    return sourceUri;
  }
}

export async function generateThumbnailForPhoto(sourceUri: string): Promise<string | null> {
  try {
    const result = await ImageManipulator.manipulateAsync(
      sourceUri,
      [{ resize: { width: 320 } }],
      { compress: 0.6, format: ImageManipulator.SaveFormat.JPEG },
    );
    return result.uri;
  } catch {
    return null;
  }
}

/**
 * Removes orphaned temp recordings and encrypt/download staging files on startup.
 */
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

/**
 * Encrypts a local photo/video/audio file into permanent private Vault storage (.cove).
 * Throws on failure — never stores a volatile cache URI fallback.
 */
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
    return { uri: dest, sizeBytes: plainBytes.length, encrypted: true };
  } catch (err) {
    await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    throw err;
  }
}

/**
 * Safely encrypts an existing legacy plaintext file on disk:
 * write .cove -> verify decrypt roundtrip -> caller updates DB -> delete plaintext original.
 */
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
    // Verify written file decrypts cleanly before caller deletes original
    const verifyB64 = await FileSystem.readAsStringAsync(dest, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const verifyPlain = decryptVaultBytes(base64ToBytes(verifyB64), vaultKey);
    if (verifyPlain.length !== plainBytes.length) {
      throw new Error('Encrypted file verification failed');
    }
    return { uri: dest, sizeBytes: plainBytes.length };
  } catch (err) {
    await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    throw err;
  }
}

/**
 * Decrypts a `.cove` Vault file transiently to cacheDirectory/cove_view/ for display or playback.
 */
export async function resolveDecryptedMediaUri(
  vaultUri: string,
  kind: 'photo' | 'video' | 'audio',
  mimeType?: string,
): Promise<string> {
  if (!isEncryptedVaultUri(vaultUri)) return vaultUri;
  const cached = decryptCache.get(vaultUri);
  if (cached) {
    const exists = await FileSystem.getInfoAsync(cached).catch(() => ({ exists: false }));
    if (exists.exists) return cached;
  }

  await ensureDir(viewCacheDir());
  const encB64 = await FileSystem.readAsStringAsync(vaultUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  const vaultKey = await getOrCreateVaultFileKey();
  const plainBytes = decryptVaultBytes(base64ToBytes(encB64), vaultKey);
  const dest = cacheNameFor(vaultUri, extForKind(kind, mimeType));
  await FileSystem.writeAsStringAsync(dest, bytesToBase64(plainBytes), {
    encoding: FileSystem.EncodingType.Base64,
  });
  decryptCache.set(vaultUri, dest);
  return dest;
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
  } catch {
    // Best-effort wipe
  }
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
  const cached = decryptCache.get(uri);
  if (cached) {
    decryptCache.delete(uri);
    await FileSystem.deleteAsync(cached, { idempotent: true }).catch(() => {});
  }
  if (!uri.startsWith(dir)) return;
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (info.exists) await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Reads a Vault file (decrypting in memory if `.cove`), re-encrypts with a fresh
 * per-message 256-bit DEK for transit, and uploads ciphertext to the relay.
 */
export async function uploadEncryptedMedia(params: {
  blobId: string;
  localUri: string;
  recipientDeviceId: string;
  mediaKind: 'photo' | 'video' | 'audio';
  mimeType: string;
  title?: string;
}): Promise<EncryptedMediaRef> {
  const info = await FileSystem.getInfoAsync(params.localUri);
  const rawSize = info.exists && 'size' in info ? Number(info.size || 0) : 0;
  if (rawSize <= 0) {
    throw new Error('Media file is missing or empty');
  }
  if (rawSize > MAX_MEDIA_BYTES + 1024) {
    throw new Error('Media exceeds 14 MB limit');
  }

  const rawB64 = await FileSystem.readAsStringAsync(params.localUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  let plainBytes = base64ToBytes(rawB64);
  if (isEncryptedVaultUri(params.localUri)) {
    const vaultKey = await getOrCreateVaultFileKey();
    plainBytes = decryptVaultBytes(plainBytes, vaultKey);
  }
  if (plainBytes.length > MAX_MEDIA_BYTES) {
    throw new Error('Media exceeds 14 MB limit');
  }

  const { ciphertextBytes, mediaKeyB64, mediaIvB64 } = await encryptMediaBytes(plainBytes);
  const tmpEnc = `${FileSystem.cacheDirectory ?? ''}enc_${params.blobId}.bin`;
  await FileSystem.writeAsStringAsync(tmpEnc, bytesToBase64(ciphertextBytes), {
    encoding: FileSystem.EncodingType.Base64,
  });

  try {
    await relayClient.uploadMediaBlob(params.blobId, tmpEnc, params.recipientDeviceId);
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

/**
 * Downloads encrypted blob from relay, decrypts with per-message DEK+IV,
 * re-encrypts at rest as `.cove` in Vault, and cleans up partial files on error.
 * IMPORTANT (1.5): Caller deletes relay blob ONLY AFTER DB rows are committed!
 */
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
    if (res.status === 401) {
      throw new Error('Unauthorized media download (401)');
    }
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
    const cipherBytes = base64ToBytes(encB64);
    const plainBytes = decryptMediaBytes(
      cipherBytes,
      params.media.mediaKeyB64,
      params.media.mediaIvB64,
    );

    const vaultKey = await getOrCreateVaultFileKey();
    const vaultBlob = await encryptVaultBytes(plainBytes, vaultKey);
    await FileSystem.writeAsStringAsync(dest, bytesToBase64(vaultBlob), {
      encoding: FileSystem.EncodingType.Base64,
    });

    return { uri: dest, sizeBytes: plainBytes.length, encrypted: true };
  } catch (err) {
    await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    throw err;
  } finally {
    await FileSystem.deleteAsync(tmpEnc, { idempotent: true }).catch(() => {});
  }
}
