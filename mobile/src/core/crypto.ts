/**
 * End-to-End Encryption engine for Cove React Native (Hermes).
 *
 * Phase 1 upgrades:
 * - Envelope v2: ECDSA signature binds `v` and `expiresAt` (prevents relay TTL tampering)
 * - Proof-of-Possession signing (`signRegistrationPoP`) for relay device registration
 * - E2EE signed call signaling (`encryptAndSignSignal` / `decryptAndVerifySignal`)
 * - Strict P-256 curve validation & fingerprint recomputation on peer key bundles
 * - Vault at-rest file encryption (`CVF2` magic + 12B IV + AES-256-GCM)
 * - Cache invalidation on unpair (`clearCryptoCaches`)
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { hkdf } from '@noble/hashes/hkdf';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { sha256 } from '@noble/hashes/sha256';

export interface EcPublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  ext?: boolean;
  key_ops?: string[];
}

export interface PublicKeyBundle {
  ecdhPublicJwk: EcPublicJwk;
  ecdsaPublicJwk: EcPublicJwk;
  fingerprint: string;
}

export interface DeviceIdentityKeys {
  ecdhPrivateBytes: Uint8Array;
  ecdsaPrivateBytes: Uint8Array;
  publicKeys: PublicKeyBundle;
}

export interface EncryptedEnvelope {
  v?: 1 | 2;
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string;
  iv: string;
  signature: string;
  sentAt: number;
  expiresAt: number;
  kind:
    | 'msg'
    | 'receipt'
    | 'edit'
    | 'delete'
    | 'reaction'
    | 'pin'
    | 'profile'
    | 'memory'
    | 'revoke'
    | 'signal';
}

export interface EncryptedMediaRef {
  blobId: string;
  mediaKeyB64: string;
  mediaIvB64: string;
  mimeType: string;
  sizeBytes: number;
  mediaKind: 'photo' | 'video' | 'audio';
  title?: string;
}

export interface MessagePayload {
  type: 'text' | 'snap' | 'system';
  text: string;
  replyToId?: string | null;
  replyPreview?: string | null;
  mediaKind?: 'photo' | 'video' | 'audio';
  media?: EncryptedMediaRef;
  isMoment?: boolean;
  expiresAt?: number | null;
}

export interface ReceiptPayload {
  messageIds: string[];
  status: 'delivered' | 'read' | 'opened';
}

export interface EditPayload {
  messageId: string;
  text: string;
  editedAt: number;
}

export interface DeletePayload {
  messageId: string;
  deletedAt: number;
}

export interface ReactionPayload {
  messageId: string;
  emoji: string | null;
  reactedAt: number;
}

export interface PinPayload {
  messageId: string;
  pinned: boolean;
  pinnedAt: number;
}

export interface ProfileSyncPayload {
  displayName: string;
  avatarMedia?: EncryptedMediaRef | null;
  updatedAt: number;
}

export interface SharedMemoryPayload {
  mediaId: string;
  messageId?: string | null;
  media?: EncryptedMediaRef;
  title: string;
  action: 'add' | 'remove';
  updatedAt: number;
}

export async function generatePinSaltHex(): Promise<string> {
  return bytesToHex(await Crypto.getRandomBytesAsync(16));
}

/** Salted slow PBKDF2-SHA256 hash for App Lock PIN (never stores plaintext PIN). */
export function hashPinWithSalt(pin: string, saltHex: string): string {
  const key = pbkdf2(sha256, textEncoder.encode(pin), hexToBytes(saltHex), {
    c: 20_000,
    dkLen: 32,
  });
  return bytesToHex(key);
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export const SIGNAL_MAX_SKEW_MS = 60 * 1000;
export const SIGNAL_TTL_MS = 45 * 1000;
const VAULT_MAGIC = new Uint8Array([0x43, 0x56, 0x46, 0x32]); // "CVF2"

const KEYSTORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

const KEYSTORE_KEYS = {
  ecdhPriv: 'cove_e2ee_ecdh_priv_v1',
  ecdsaPriv: 'cove_e2ee_ecdsa_priv_v1',
} as const;

let cachedIdentity: DeviceIdentityKeys | null = null;
const sharedKeyCache = new Map<string, Uint8Array>();
const pubPointCache = new Map<string, Uint8Array>();

export function clearCryptoCaches(): void {
  sharedKeyCache.clear();
  pubPointCache.clear();
}

export async function exportIdentityKeyHex(): Promise<{ ecdhPrivHex: string; ecdsaPrivHex: string }> {
  const id = await getOrCreateIdentityKeys();
  return {
    ecdhPrivHex: bytesToHex(id.ecdhPrivateBytes),
    ecdsaPrivHex: bytesToHex(id.ecdsaPrivateBytes),
  };
}

export async function restoreIdentityKeyHex(ecdhPrivHex: string, ecdsaPrivHex: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/i.test(ecdhPrivHex) || !/^[0-9a-f]{64}$/i.test(ecdsaPrivHex)) {
    throw new Error('Invalid backup identity key format');
  }
  await Promise.all([
    SecureStore.setItemAsync(KEYSTORE_KEYS.ecdhPriv, ecdhPrivHex, KEYSTORE_OPTIONS),
    SecureStore.setItemAsync(KEYSTORE_KEYS.ecdsaPriv, ecdsaPrivHex, KEYSTORE_OPTIONS),
  ]);
  cachedIdentity = null;
  clearCryptoCaches();
  await getOrCreateIdentityKeys();
}

export async function wipeIdentityKeys(): Promise<void> {
  cachedIdentity = null;
  clearCryptoCaches();
  await Promise.all([
    SecureStore.deleteItemAsync(KEYSTORE_KEYS.ecdhPriv, KEYSTORE_OPTIONS).catch(() => {}),
    SecureStore.deleteItemAsync(KEYSTORE_KEYS.ecdsaPriv, KEYSTORE_OPTIONS).catch(() => {}),
  ]);
}

const BACKUP_MAGIC = new Uint8Array([0x43, 0x56, 0x42, 0x31]); // "CVB1"
const BACKUP_PBKDF2_ITERS = 60_000;

/**
 * Encrypts a portable Cove backup payload with a user passphrase (never hardware-bound).
 * Format: "CVB1" (4B) || salt (16B) || iters (4B BE) || iv (12B) || AES-256-GCM(ct+tag).
 */
export async function encryptPortableBackup(
  plaintextBytes: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  if (passphrase.length < 6) {
    throw new Error('Use a backup passphrase of at least 6 characters.');
  }
  const [salt, iv] = await Promise.all([
    Crypto.getRandomBytesAsync(16),
    Crypto.getRandomBytesAsync(12),
  ]);
  const key = pbkdf2(sha256, textEncoder.encode(passphrase), salt, {
    c: BACKUP_PBKDF2_ITERS,
    dkLen: 32,
  });
  const ct = gcm(key, iv).encrypt(plaintextBytes);
  const out = new Uint8Array(4 + 16 + 4 + 12 + ct.length);
  out.set(BACKUP_MAGIC, 0);
  out.set(salt, 4);
  out[20] = (BACKUP_PBKDF2_ITERS >>> 24) & 0xff;
  out[21] = (BACKUP_PBKDF2_ITERS >>> 16) & 0xff;
  out[22] = (BACKUP_PBKDF2_ITERS >>> 8) & 0xff;
  out[23] = BACKUP_PBKDF2_ITERS & 0xff;
  out.set(iv, 24);
  out.set(ct, 36);
  return out;
}

export function decryptPortableBackup(
  blob: Uint8Array,
  passphrase: string,
): Uint8Array {
  if (blob.length < 36 + 16) {
    throw new Error('Invalid backup file.');
  }
  for (let i = 0; i < 4; i++) {
    if (blob[i] !== BACKUP_MAGIC[i]) {
      throw new Error('Not a valid Cove encrypted backup (.covevault).');
    }
  }
  const salt = blob.subarray(4, 20);
  const iters =
    ((blob[20] << 24) | (blob[21] << 16) | (blob[22] << 8) | blob[23]) >>> 0;
  if (iters < 10_000 || iters > 500_000) {
    throw new Error('Backup KDF parameters out of safe bounds.');
  }
  const iv = blob.subarray(24, 36);
  const ct = blob.subarray(36);
  const key = pbkdf2(sha256, textEncoder.encode(passphrase), salt, {
    c: iters,
    dkLen: 32,
  });
  try {
    return gcm(key, iv).decrypt(ct);
  } catch {
    throw new Error('Wrong passphrase or corrupted backup file.');
  }
}

// --- High-speed Base64 codec (zero regex copy, LUT decode, chunked encode) ---

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LUT = new Uint8Array(128);
B64_LUT.fill(255);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LUT[B64_ALPHABET.charCodeAt(i)] = i;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';
  const parts: string[] = [];
  const CHUNK_BYTES = 12288;
  for (let start = 0; start < len; start += CHUNK_BYTES) {
    const end = Math.min(len, start + CHUNK_BYTES);
    let out = '';
    for (let i = start; i < end; i += 3) {
      const a = bytes[i];
      const b = i + 1 < end ? bytes[i + 1] : 0;
      const c = i + 2 < end ? bytes[i + 2] : 0;
      const n = (a << 16) | (b << 8) | c;
      out +=
        B64_ALPHABET[(n >> 18) & 63] +
        B64_ALPHABET[(n >> 12) & 63] +
        (i + 1 < end ? B64_ALPHABET[(n >> 6) & 63] : '=') +
        (i + 2 < end ? B64_ALPHABET[n & 63] : '=');
    }
    parts.push(out);
  }
  return parts.length === 1 ? parts[0] : parts.join('');
}

export function base64ToBytes(input: string): Uint8Array {
  const len = input.length;
  if (len === 0) return new Uint8Array(0);
  let hasWs = false;
  for (let i = 0; i < len; i++) {
    const c = input.charCodeAt(i);
    if (c === 10 || c === 13 || c === 32 || c === 9) {
      hasWs = true;
      break;
    }
  }
  const clean = hasWs ? input.replace(/\s+/g, '') : input;
  const n = clean.length;
  if (n === 0) return new Uint8Array(0);
  if (n % 4 !== 0) throw new Error('Invalid base64 length');

  let pad = 0;
  if (clean.charCodeAt(n - 1) === 61) pad++;
  if (n >= 2 && clean.charCodeAt(n - 2) === 61) pad++;
  const out = new Uint8Array((n * 3) / 4 - pad);
  let p = 0;
  for (let i = 0; i < n; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const cc = clean.charCodeAt(i + 2);
    const dd = clean.charCodeAt(i + 3);
    if (c0 > 127 || c1 > 127 || cc > 127 || dd > 127) {
      throw new Error('Invalid base64 character');
    }
    const a = B64_LUT[c0];
    const b = B64_LUT[c1];
    const c = cc === 61 ? 0 : B64_LUT[cc];
    const d = dd === 61 ? 0 : B64_LUT[dd];
    if (a === 255 || b === 255 || (cc !== 61 && c === 255) || (dd !== 61 && d === 255)) {
      throw new Error('Invalid base64 character');
    }
    const t = (a << 18) | (b << 12) | (c << 6) | d;
    out[p++] = (t >> 16) & 255;
    if (p < out.length) out[p++] = (t >> 8) & 255;
    if (p < out.length) out[p++] = t & 255;
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64u: string): Uint8Array {
  let s = b64u.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4 !== 0) s += '=';
  return base64ToBytes(s);
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function formatNumericFingerprint(hex: string): string {
  const groups: string[] = [];
  for (let i = 0; i < 6; i++) {
    const slice = hex.slice(i * 6, i * 6 + 6);
    const num = parseInt(slice, 16) % 100000;
    groups.push(String(num).padStart(5, '0'));
  }
  return groups.join(' ');
}

function canonicalJwk(jwk: EcPublicJwk): string {
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
}

function publicKeyToJwk(privBytes: Uint8Array, ops: string[]): EcPublicJwk {
  const pub = p256.getPublicKey(privBytes, false);
  return {
    kty: 'EC',
    crv: 'P-256',
    x: bytesToBase64Url(pub.slice(1, 33)),
    y: bytesToBase64Url(pub.slice(33, 65)),
    ext: true,
    key_ops: ops,
  };
}

function jwkToUncompressedPublic(jwk: EcPublicJwk): Uint8Array {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new Error('Invalid P-256 JWK');
  }
  const cacheKey = `${jwk.x}.${jwk.y}`;
  const cached = pubPointCache.get(cacheKey);
  if (cached) return cached;
  const x = base64UrlToBytes(jwk.x);
  const y = base64UrlToBytes(jwk.y);
  if (x.length !== 32 || y.length !== 32) {
    throw new Error('Invalid P-256 public key coordinates');
  }
  const out = new Uint8Array(65);
  out[0] = 0x04;
  out.set(x, 1);
  out.set(y, 33);
  // Verify point actually lies on the P-256 curve
  p256.ProjectivePoint.fromHex(out).assertValidity();
  pubPointCache.set(cacheKey, out);
  return out;
}

export function validatePeerPublicKeys(bundle: PublicKeyBundle): { ok: true; fingerprint: string } | { ok: false; error: string } {
  try {
    jwkToUncompressedPublic(bundle.ecdhPublicJwk);
    jwkToUncompressedPublic(bundle.ecdsaPublicJwk);
    const computed = computePublicFingerprint(bundle.ecdhPublicJwk, bundle.ecdsaPublicJwk);
    if (bundle.fingerprint && bundle.fingerprint !== computed) {
      return { ok: false, error: 'Peer fingerprint mismatch' };
    }
    return { ok: true, fingerprint: computed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid peer keys' };
  }
}

async function generateValidP256PrivateKey(): Promise<Uint8Array> {
  for (let i = 0; i < 16; i++) {
    const candidate = await Crypto.getRandomBytesAsync(32);
    if (p256.utils.isValidPrivateKey(candidate)) return candidate;
  }
  throw new Error('Failed to generate valid P-256 key');
}

export function computeBundleHash(
  ecdhPublicJwk: EcPublicJwk,
  ecdsaPublicJwk: EcPublicJwk,
): string {
  return bytesToHex(
    sha256(textEncoder.encode(`${canonicalJwk(ecdhPublicJwk)}|${canonicalJwk(ecdsaPublicJwk)}`)),
  );
}

export function computePublicFingerprint(
  ecdhPublicJwk: EcPublicJwk,
  ecdsaPublicJwk: EcPublicJwk,
): string {
  return formatNumericFingerprint(computeBundleHash(ecdhPublicJwk, ecdsaPublicJwk));
}

export function computePairSafetyCode(aFingerprint: string, bFingerprint: string): string {
  const pair = [aFingerprint, bFingerprint].sort().join('::');
  const digest = sha256(textEncoder.encode(`cove-safety-v1:${pair}`));
  return formatNumericFingerprint(bytesToHex(digest));
}

export function deterministicConversationId(aDeviceId: string, bDeviceId: string): string {
  const sorted = [aDeviceId, bDeviceId].sort().join(':');
  return `conv_${bytesToHex(sha256(textEncoder.encode(sorted))).slice(0, 24)}`;
}

export async function signRegistrationPoP(params: {
  nonce: string;
  timestamp: number;
  deviceId: string;
  publicKeys: PublicKeyBundle;
  ecdsaPrivateBytes: Uint8Array;
}): Promise<string> {
  const bundleHash = computeBundleHash(
    params.publicKeys.ecdhPublicJwk,
    params.publicKeys.ecdsaPublicJwk,
  );
  const msg = textEncoder.encode(
    `cove-reg-v1|${params.nonce}|${params.timestamp}|${params.deviceId}|${bundleHash}`,
  );
  const extraEntropy = await Crypto.getRandomBytesAsync(32);
  const sig = p256.sign(sha256(msg), params.ecdsaPrivateBytes, {
    lowS: false,
    extraEntropy,
  });
  return bytesToBase64(sig.toCompactRawBytes());
}

export async function getOrCreateIdentityKeys(): Promise<DeviceIdentityKeys> {
  if (cachedIdentity) return cachedIdentity;

  const [ecdhHex, ecdsaHex] = await Promise.all([
    SecureStore.getItemAsync(KEYSTORE_KEYS.ecdhPriv, KEYSTORE_OPTIONS),
    SecureStore.getItemAsync(KEYSTORE_KEYS.ecdsaPriv, KEYSTORE_OPTIONS),
  ]);

  let ecdhPrivateBytes: Uint8Array;
  let ecdsaPrivateBytes: Uint8Array;

  if (ecdhHex && /^[0-9a-f]{64}$/i.test(ecdhHex)) {
    ecdhPrivateBytes = hexToBytes(ecdhHex);
  } else {
    ecdhPrivateBytes = await generateValidP256PrivateKey();
    await SecureStore.setItemAsync(KEYSTORE_KEYS.ecdhPriv, bytesToHex(ecdhPrivateBytes), KEYSTORE_OPTIONS);
  }

  if (ecdsaHex && /^[0-9a-f]{64}$/i.test(ecdsaHex)) {
    ecdsaPrivateBytes = hexToBytes(ecdsaHex);
  } else {
    ecdsaPrivateBytes = await generateValidP256PrivateKey();
    await SecureStore.setItemAsync(KEYSTORE_KEYS.ecdsaPriv, bytesToHex(ecdsaPrivateBytes), KEYSTORE_OPTIONS);
  }

  const ecdhPublicJwk = publicKeyToJwk(ecdhPrivateBytes, []);
  const ecdsaPublicJwk = publicKeyToJwk(ecdsaPrivateBytes, ['verify']);
  const fingerprint = computePublicFingerprint(ecdhPublicJwk, ecdsaPublicJwk);

  cachedIdentity = {
    ecdhPrivateBytes,
    ecdsaPrivateBytes,
    publicKeys: { ecdhPublicJwk, ecdsaPublicJwk, fingerprint },
  };
  return cachedIdentity;
}

export function derivePairSharedKey(
  myEcdhPrivateBytes: Uint8Array,
  peerEcdhPublicJwk: EcPublicJwk,
  conversationId: string,
): Uint8Array {
  const cacheKey = `${conversationId}:${peerEcdhPublicJwk.x}.${peerEcdhPublicJwk.y}`;
  const cached = sharedKeyCache.get(cacheKey);
  if (cached) return cached;

  const peerPub = jwkToUncompressedPublic(peerEcdhPublicJwk);
  const sharedPoint = p256.getSharedSecret(myEcdhPrivateBytes, peerPub, true);
  const sharedX = sharedPoint.slice(1, 33);
  const key = hkdf(
    sha256,
    sharedX,
    textEncoder.encode(`cove-e2ee-salt:${conversationId}`),
    textEncoder.encode('cove-message-key-v1'),
    32,
  );
  sharedKeyCache.set(cacheKey, key);
  return key;
}

export async function encryptMediaBytes(plainBytes: Uint8Array): Promise<{
  ciphertextBytes: Uint8Array;
  mediaKeyB64: string;
  mediaIvB64: string;
}> {
  const [key, iv] = await Promise.all([
    Crypto.getRandomBytesAsync(32),
    Crypto.getRandomBytesAsync(12),
  ]);
  const ciphertextBytes = gcm(key, iv).encrypt(plainBytes);
  return {
    ciphertextBytes,
    mediaKeyB64: bytesToBase64(key),
    mediaIvB64: bytesToBase64(iv),
  };
}

export function decryptMediaBytes(
  ciphertextBytes: Uint8Array,
  mediaKeyB64: string,
  mediaIvB64: string,
): Uint8Array {
  const key = base64ToBytes(mediaKeyB64);
  const iv = base64ToBytes(mediaIvB64);
  return gcm(key, iv).decrypt(ciphertextBytes);
}

/**
 * Encrypts a Vault file at rest with the Keystore-held 32-byte key.
 * Format: "CVF2" (4B) || IV (12B) || AES-256-GCM ciphertext+tag.
 */
export async function encryptVaultBytes(
  plainBytes: Uint8Array,
  vaultKey: Uint8Array,
): Promise<Uint8Array> {
  const iv = await Crypto.getRandomBytesAsync(12);
  const ct = gcm(vaultKey, iv).encrypt(plainBytes);
  const out = new Uint8Array(VAULT_MAGIC.length + iv.length + ct.length);
  out.set(VAULT_MAGIC, 0);
  out.set(iv, VAULT_MAGIC.length);
  out.set(ct, VAULT_MAGIC.length + iv.length);
  return out;
}

export function isEncryptedVaultBlob(bytes: Uint8Array): boolean {
  if (bytes.length < VAULT_MAGIC.length + 12 + 16) return false;
  for (let i = 0; i < VAULT_MAGIC.length; i++) {
    if (bytes[i] !== VAULT_MAGIC[i]) return false;
  }
  return true;
}

export function decryptVaultBytes(
  blob: Uint8Array,
  vaultKey: Uint8Array,
): Uint8Array {
  if (!isEncryptedVaultBlob(blob)) {
    throw new Error('Invalid encrypted Vault file header');
  }
  const iv = blob.subarray(VAULT_MAGIC.length, VAULT_MAGIC.length + 12);
  const ct = blob.subarray(VAULT_MAGIC.length + 12);
  return gcm(vaultKey, iv).decrypt(ct);
}

function envelopeSignBytesV2(env: {
  v: number;
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string;
  iv: string;
  sentAt: number;
  expiresAt: number;
  kind: string;
}): Uint8Array {
  return textEncoder.encode(
    `v${env.v}|${env.id}|${env.conversationId}|${env.senderDeviceId}|${env.recipientDeviceId}|${env.kind}|${env.sentAt}|${env.expiresAt}|${env.iv}|${env.ciphertext}`,
  );
}

function envelopeSignBytesV1(env: {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string;
  iv: string;
  sentAt: number;
  kind: string;
}): Uint8Array {
  return textEncoder.encode(
    `${env.id}|${env.conversationId}|${env.senderDeviceId}|${env.recipientDeviceId}|${env.kind}|${env.sentAt}|${env.iv}|${env.ciphertext}`,
  );
}

export async function encryptAndSignEnvelope<T>(params: {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  kind: EncryptedEnvelope['kind'];
  payload: T;
  sharedKey: Uint8Array;
  myEcdsaPrivateBytes: Uint8Array;
  sentAt?: number;
  ttlMs?: number;
}): Promise<EncryptedEnvelope> {
  const sentAt = params.sentAt ?? Date.now();
  const expiresAt = sentAt + (params.ttlMs ?? 7 * 24 * 60 * 60 * 1000);
  const [iv, extraEntropy] = await Promise.all([
    Crypto.getRandomBytesAsync(12),
    Crypto.getRandomBytesAsync(32),
  ]);
  const plaintext = textEncoder.encode(JSON.stringify(params.payload));
  const ciphertextBytes = gcm(params.sharedKey, iv).encrypt(plaintext);
  const ciphertext = bytesToBase64(ciphertextBytes);
  const ivB64 = bytesToBase64(iv);

  const msgHash = sha256(
    envelopeSignBytesV2({
      v: 2,
      id: params.id,
      conversationId: params.conversationId,
      senderDeviceId: params.senderDeviceId,
      recipientDeviceId: params.recipientDeviceId,
      ciphertext,
      iv: ivB64,
      sentAt,
      expiresAt,
      kind: params.kind,
    }),
  );
  const sig = p256.sign(msgHash, params.myEcdsaPrivateBytes, {
    lowS: false,
    extraEntropy,
  });

  return {
    v: 2,
    id: params.id,
    conversationId: params.conversationId,
    senderDeviceId: params.senderDeviceId,
    recipientDeviceId: params.recipientDeviceId,
    ciphertext,
    iv: ivB64,
    signature: bytesToBase64(sig.toCompactRawBytes()),
    sentAt,
    expiresAt,
    kind: params.kind,
  };
}

export function decryptAndVerifyEnvelope<T>(params: {
  envelope: EncryptedEnvelope;
  sharedKey: Uint8Array;
  peerEcdsaPublicJwk: EcPublicJwk;
  requireV2?: boolean;
  enforceExpiry?: boolean;
}): T {
  const { envelope, sharedKey, peerEcdsaPublicJwk, requireV2, enforceExpiry = true } = params;
  const ver = envelope.v ?? 1;
  if (requireV2 && ver !== 2) {
    throw new Error('Envelope version v2 required');
  }
  if (ver !== 1 && ver !== 2) {
    throw new Error('Unsupported envelope version');
  }
  if (enforceExpiry && (!Number.isFinite(envelope.expiresAt) || envelope.expiresAt <= Date.now())) {
    throw new Error('Envelope expired');
  }

  const msgHash = sha256(
    ver === 2
      ? envelopeSignBytesV2({
          v: 2,
          id: envelope.id,
          conversationId: envelope.conversationId,
          senderDeviceId: envelope.senderDeviceId,
          recipientDeviceId: envelope.recipientDeviceId,
          ciphertext: envelope.ciphertext,
          iv: envelope.iv,
          sentAt: envelope.sentAt,
          expiresAt: envelope.expiresAt,
          kind: envelope.kind,
        })
      : envelopeSignBytesV1({
          id: envelope.id,
          conversationId: envelope.conversationId,
          senderDeviceId: envelope.senderDeviceId,
          recipientDeviceId: envelope.recipientDeviceId,
          ciphertext: envelope.ciphertext,
          iv: envelope.iv,
          sentAt: envelope.sentAt,
          kind: envelope.kind,
        }),
  );

  const sigBytes = base64ToBytes(envelope.signature);
  const peerPub = jwkToUncompressedPublic(peerEcdsaPublicJwk);
  const valid = p256.verify(sigBytes, msgHash, peerPub, { lowS: false });
  if (!valid) throw new Error('Invalid sender ECDSA signature');

  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ciphertext);
  const plaintext = gcm(sharedKey, iv).decrypt(ct);
  return JSON.parse(textDecoder.decode(plaintext)) as T;
}

export interface SignedSignalEnvelopePayload<S = unknown> {
  callId: string;
  signal: S;
}

/**
 * 1.2 Encrypts & signs a WebRTC signaling payload (SDP/ICE/hangup) with pair keys.
 * Binds callId, sender, recipient, sentAt, expiresAt (45s TTL).
 */
export async function encryptAndSignSignal<S extends { callId: string }>(params: {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  signal: S;
  sharedKey: Uint8Array;
  myEcdsaPrivateBytes: Uint8Array;
}): Promise<EncryptedEnvelope> {
  return encryptAndSignEnvelope<SignedSignalEnvelopePayload<S>>({
    id: params.id,
    conversationId: params.conversationId,
    senderDeviceId: params.senderDeviceId,
    recipientDeviceId: params.recipientDeviceId,
    kind: 'signal',
    payload: { callId: params.signal.callId, signal: params.signal },
    sharedKey: params.sharedKey,
    myEcdsaPrivateBytes: params.myEcdsaPrivateBytes,
    ttlMs: SIGNAL_TTL_MS,
  });
}

export function decryptAndVerifySignal<S extends { callId: string }>(params: {
  envelope: EncryptedEnvelope;
  expectedSenderId: string;
  expectedRecipientId: string;
  expectedConversationId: string;
  sharedKey: Uint8Array;
  peerEcdsaPublicJwk: EcPublicJwk;
  now?: number;
}): S {
  const { envelope, expectedSenderId, expectedRecipientId, expectedConversationId } = params;
  const now = params.now ?? Date.now();
  if (envelope.kind !== 'signal') throw new Error('Not a signal envelope');
  if (envelope.senderDeviceId !== expectedSenderId) throw new Error('Signal sender mismatch');
  if (envelope.recipientDeviceId !== expectedRecipientId) throw new Error('Signal recipient mismatch');
  if (envelope.conversationId !== expectedConversationId) throw new Error('Signal conversation mismatch');
  if (!Number.isFinite(envelope.sentAt) || Math.abs(now - envelope.sentAt) > SIGNAL_MAX_SKEW_MS) {
    throw new Error('Stale signal rejected');
  }
  const inner = decryptAndVerifyEnvelope<SignedSignalEnvelopePayload<S>>({
    envelope,
    sharedKey: params.sharedKey,
    peerEcdsaPublicJwk: params.peerEcdsaPublicJwk,
    requireV2: true,
    enforceExpiry: true,
  });
  if (!inner?.signal || typeof inner.callId !== 'string' || inner.signal.callId !== inner.callId) {
    throw new Error('Malformed signal binding');
  }
  return inner.signal;
}
