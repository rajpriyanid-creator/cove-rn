/**
 * Persistent Vault file storage + E2EE binary blob upload/download.
 * Uses FileSystem documentDirectory (survives Android cache purges) and
 * enforces a safe memory guard against Android ART OOM.
 */
import * as FileSystem from 'expo-file-system';
import {
  base64ToBytes,
  bytesToBase64,
  decryptMediaBytes,
  EncryptedMediaRef,
  encryptMediaBytes,
} from './crypto';
import { relayClient } from './relay';

const MAX_MEDIA_BYTES = 14 * 1024 * 1024; // 14 MB OOM-safe ceiling on mobile

export function vaultDir(): string {
  return `${FileSystem.documentDirectory ?? ''}vault/`;
}

async function ensureVaultDir(): Promise<void> {
  const dir = vaultDir();
  if (!dir) return;
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  }
}

export function extForKind(kind: 'photo' | 'video' | 'audio', mimeType?: string): string {
  if (mimeType?.includes('png')) return 'png';
  if (mimeType?.includes('webp')) return 'webp';
  if (mimeType?.includes('quicktime')) return 'mov';
  if (mimeType?.includes('m4a') || mimeType?.includes('mp4') && kind === 'audio') return 'm4a';
  if (mimeType?.includes('mpeg')) return 'mp3';
  if (kind === 'video') return 'mp4';
  if (kind === 'audio') return 'm4a';
  return 'jpg';
}

/**
 * Copies a camera/picker cache file into permanent app-private Vault storage.
 */
export async function persistMediaToVault(
  sourceUri: string,
  id: string,
  kind: 'photo' | 'video' | 'audio',
  mimeType?: string,
): Promise<{ uri: string; sizeBytes: number }> {
  await ensureVaultDir();
  const ext = extForKind(kind, mimeType);
  const dest = `${vaultDir()}${id}.${ext}`;
  try {
    if (sourceUri !== dest) {
      await FileSystem.copyAsync({ from: sourceUri, to: dest });
    }
    const info = await FileSystem.getInfoAsync(dest);
    return {
      uri: dest,
      sizeBytes: info.exists && 'size' in info ? Number(info.size || 0) : 0,
    };
  } catch {
    const info = await FileSystem.getInfoAsync(sourceUri).catch(() => ({ exists: false }));
    return {
      uri: sourceUri,
      sizeBytes: info.exists && 'size' in info ? Number((info as { size?: number }).size || 0) : 0,
    };
  }
}

export async function deleteVaultFile(uri: string): Promise<void> {
  const dir = vaultDir();
  if (!dir || !uri.startsWith(dir)) return;
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (info.exists) await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Encrypts a local photo/video/audio file with AES-256-GCM (fresh 256-bit DEK)
 * and uploads raw ciphertext to the relay. Only the DEK/IV travel inside E2EE JSON.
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
  const sizeBytes = info.exists && 'size' in info ? Number(info.size || 0) : 0;
  if (sizeBytes <= 0) {
    throw new Error('Media file is missing or empty');
  }
  if (sizeBytes > MAX_MEDIA_BYTES) {
    throw new Error('Media exceeds 14 MB limit');
  }

  const plainB64 = await FileSystem.readAsStringAsync(params.localUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  const plainBytes = base64ToBytes(plainB64);
  const { ciphertextBytes, mediaKeyB64, mediaIvB64 } = await encryptMediaBytes(plainBytes);

  // Write ciphertext transiently and upload as binary octet-stream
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
    sizeBytes,
    mediaKind: params.mediaKind,
    title: params.title,
  };
}

/**
 * Downloads encrypted blob from relay, decrypts with DEK+IV, saves plaintext
 * directly into persistent Vault storage, and deletes ciphertext from relay.
 */
export async function downloadAndDecryptMedia(params: {
  localId: string;
  media: EncryptedMediaRef;
}): Promise<{ uri: string; sizeBytes: number }> {
  await ensureVaultDir();
  const tmpEnc = `${FileSystem.cacheDirectory ?? ''}dl_${params.media.blobId}.bin`;
  const url = relayClient.mediaBlobUrl(params.media.blobId);
  const authHeader = relayClient.authHeader();

  try {
    const res = await FileSystem.downloadAsync(url, tmpEnc, { headers: authHeader });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Media download failed (${res.status})`);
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

    const ext = extForKind(params.media.mediaKind, params.media.mimeType);
    const dest = `${vaultDir()}${params.localId}.${ext}`;
    await FileSystem.writeAsStringAsync(dest, bytesToBase64(plainBytes), {
      encoding: FileSystem.EncodingType.Base64,
    });
    // Fire-and-forget cleanup on relay so receiving never stalls on HTTP DELETE
    relayClient.deleteMediaBlob(params.media.blobId).catch(() => {});

    return { uri: dest, sizeBytes: plainBytes.length };
  } finally {
    await FileSystem.deleteAsync(tmpEnc, { idempotent: true }).catch(() => {});
  }
}
