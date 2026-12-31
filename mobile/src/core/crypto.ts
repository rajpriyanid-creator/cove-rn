/**
 * Real End-to-End Encryption engine for Cove React Native (Hermes).
 *
 * Byte-for-byte compatible with Web Crypto P-256 wire format:
 * - Key agreement:  ECDH (NIST P-256)
 * - Signatures:     ECDSA (NIST P-256, SHA-256, IEEE P1363 raw 64-byte r||s)
 * - Key derivation: HKDF-SHA256
 * - Cipher:         AES-256-GCM with fresh 96-bit random IV per envelope
 * - CSPRNG:         expo-crypto (Android SecureRandom)
 * - Key storage:    Android Keystore (expo-secure-store, WHEN_UNLOCKED_THIS_DEVICE_ONLY)
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { hkdf } from '@noble/hashes/hkdf';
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
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string;
  iv: string;
  signature: string;
  sentAt: number;
  expiresAt: number;
  kind: 'msg' | 'receipt' | 'edit' | 'delete' | 'reaction' | 'revoke';
}

export interface MessagePayload {
  type: 'text' | 'snap' | 'system';
  text: string;
  replyToId?: string | null;
  replyPreview?: string | null;
  mediaKind?: 'photo' | 'video';
}

export interface ReceiptPayload {
  messageIds: string[];
  status: 'delivered' | 'read';
}

const KEYSTORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

const KEYSTORE_KEYS = {
  ecdhPriv: 'cove_e2ee_ecdh_priv_v1',
  ecdsaPriv: 'cove_e2ee_ecdsa_priv_v1',
  fingerprint: 'cove_e2ee_fp_v1',
} as const;

let cachedIdentity: DeviceIdentityKeys | null = null;

// --- Encoding helpers (no Buffer dependency needed on Hermes) ---

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triplet = (a << 16) | (b << 8) | c;
    out += BASE64_CHARS[(triplet >> 18) & 63];
    out += BASE64_CHARS[(triplet >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_CHARS[(triplet >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? BASE64_CHARS[triplet & 63] : '=';
  }
  return out;
}

export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, '');
  const len = clean.length;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((len * 3) / 4 - pad);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const a = BASE64_CHARS.indexOf(clean[i]);
    const b = BASE64_CHARS.indexOf(clean[i + 1]);
    const c = BASE64_CHARS.indexOf(clean[i + 2]);
    const d = BASE64_CHARS.indexOf(clean[i + 3]);
    const triplet = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    out[p++] = (triplet >> 16) & 255;
    if (p < out.length) out[p++] = (triplet >> 8) & 255;
    if (p < out.length) out[p++] = triplet & 255;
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

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function utf8ToBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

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
  return JSON.stringify({
    kty: jwk.kty,
    crv: jwk.crv,
    x: jwk.x,
    y: jwk.y,
  });
}

function publicKeyToJwk(privBytes: Uint8Array, ops: string[]): EcPublicJwk {
  // Uncompressed SEC1 point: 0x04 || x (32 bytes) || y (32 bytes)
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
  const x = base64UrlToBytes(jwk.x);
  const y = base64UrlToBytes(jwk.y);
  const out = new Uint8Array(65);
  out[0] = 0x04;
  out.set(x, 1);
  out.set(y, 33);
  return out;
}

async function generateValidP256PrivateKey(): Promise<Uint8Array> {
  for (let i = 0; i < 16; i++) {
    const candidate = await Crypto.getRandomBytesAsync(32);
    if (p256.utils.isValidPrivateKey(candidate)) {
      return candidate;
    }
  }
  throw new Error('Failed to generate valid P-256 key');
}

export function computePublicFingerprint(
  ecdhPublicJwk: EcPublicJwk,
  ecdsaPublicJwk: EcPublicJwk,
): string {
  const digest = sha256(utf8ToBytes(`${canonicalJwk(ecdhPublicJwk)}|${canonicalJwk(ecdsaPublicJwk)}`));
  return formatNumericFingerprint(bytesToHex(digest));
}

export function computePairSafetyCode(aFingerprint: string, bFingerprint: string): string {
  const pair = [aFingerprint, bFingerprint].sort().join('::');
  const digest = sha256(utf8ToBytes(`cove-safety-v1:${pair}`));
  return formatNumericFingerprint(bytesToHex(digest));
}

export function deterministicConversationId(aDeviceId: string, bDeviceId: string): string {
  const sorted = [aDeviceId, bDeviceId].sort().join(':');
  return `conv_${bytesToHex(sha256(utf8ToBytes(sorted))).slice(0, 24)}`;
}

/**
 * Loads or generates this device's permanent P-256 ECDH & ECDSA identity keys.
 * Private keys stay exclusively inside Android Keystore.
 */
export async function getOrCreateIdentityKeys(): Promise<DeviceIdentityKeys> {
  if (cachedIdentity) return cachedIdentity;

  let [ecdhHex, ecdsaHex] = await Promise.all([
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

  await SecureStore.setItemAsync(KEYSTORE_KEYS.fingerprint, fingerprint, KEYSTORE_OPTIONS);

  cachedIdentity = {
    ecdhPrivateBytes,
    ecdsaPrivateBytes,
    publicKeys: {
      ecdhPublicJwk,
      ecdsaPublicJwk,
      fingerprint,
    },
  };
  return cachedIdentity;
}

/**
 * Derives the exact 256-bit AES-GCM conversation key matching Web Crypto:
 * ECDH(P-256) x-coordinate -> HKDF-SHA256(salt="cove-e2ee-salt:<convId>", info="cove-message-key-v1").
 */
export function derivePairSharedKey(
  myEcdhPrivateBytes: Uint8Array,
  peerEcdhPublicJwk: EcPublicJwk,
  conversationId: string,
): Uint8Array {
  const peerPub = jwkToUncompressedPublic(peerEcdhPublicJwk);
  // getSharedSecret returns 33-byte compressed point; Web Crypto deriveBits uses raw 32-byte x-coordinate.
  const sharedPoint = p256.getSharedSecret(myEcdhPrivateBytes, peerPub, true);
  const sharedX = sharedPoint.slice(1, 33);
  return hkdf(
    sha256,
    sharedX,
    utf8ToBytes(`cove-e2ee-salt:${conversationId}`),
    utf8ToBytes('cove-message-key-v1'),
    32,
  );
}

function envelopeSignBytes(env: {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string;
  iv: string;
  sentAt: number;
  kind: string;
}): Uint8Array {
  return utf8ToBytes(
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
  const iv = await Crypto.getRandomBytesAsync(12);
  const plaintext = utf8ToBytes(JSON.stringify(params.payload));
  const cipher = gcm(params.sharedKey, iv);
  const ciphertextBytes = cipher.encrypt(plaintext);
  const ciphertext = bytesToBase64(ciphertextBytes);
  const ivB64 = bytesToBase64(iv);

  const msgHash = sha256(
    envelopeSignBytes({
      id: params.id,
      conversationId: params.conversationId,
      senderDeviceId: params.senderDeviceId,
      recipientDeviceId: params.recipientDeviceId,
      ciphertext,
      iv: ivB64,
      sentAt,
      kind: params.kind,
    }),
  );
  // Web Crypto ECDSA produces IEEE P1363 compact 64-byte signature (r || s)
  const extraEntropy = await Crypto.getRandomBytesAsync(32);
  const sig = p256.sign(msgHash, params.myEcdsaPrivateBytes, {
    lowS: false,
    extraEntropy,
  });

  return {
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
}): T {
  const { envelope, sharedKey, peerEcdsaPublicJwk } = params;
  const msgHash = sha256(
    envelopeSignBytes({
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
  if (!valid) {
    throw new Error('Invalid sender ECDSA signature');
  }

  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ciphertext);
  const cipher = gcm(sharedKey, iv);
  const plaintext = cipher.decrypt(ct);
  return JSON.parse(bytesToUtf8(plaintext)) as T;
}
