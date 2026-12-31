// End-to-End Encryption & Local Vault Cryptography using standard Web Crypto API.
// Primitives:
// - Identity agreement: ECDH (P-256)
// - Envelope signatures: ECDSA (P-256, SHA-256)
// - Key derivation: HKDF-SHA256
// - Authenticated encryption: AES-256-GCM with fresh 96-bit random IV per operation
// - Backup key derivation: PBKDF2-SHA256 (310,000 iterations)
// - Integrity digests: SHA-256

import type { EncryptedEnvelope, PublicKeyBundle } from '../../shared/protocol';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function randomId(prefix = 'id'): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${bytesToHex(bytes)}`;
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  const input: Uint8Array =
    typeof data === 'string'
      ? encoder.encode(data)
      : data instanceof Uint8Array
        ? data
        : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', input as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export interface DeviceKeyPair {
  ecdhPrivateKey: CryptoKey;
  ecdhPublicKey: CryptoKey;
  ecdsaPrivateKey: CryptoKey;
  ecdsaPublicKey: CryptoKey;
  publicKeys: PublicKeyBundle;
}

function canonicalJwk(jwk: JsonWebKey): string {
  return JSON.stringify({
    kty: jwk.kty,
    crv: jwk.crv,
    x: jwk.x,
    y: jwk.y,
  });
}

export async function computePublicFingerprint(
  ecdhPublicJwk: JsonWebKey,
  ecdsaPublicJwk: JsonWebKey
): Promise<string> {
  const hex = await sha256Hex(`${canonicalJwk(ecdhPublicJwk)}|${canonicalJwk(ecdsaPublicJwk)}`);
  return formatNumericFingerprint(hex);
}

export async function computePairSafetyCode(
  a: PublicKeyBundle,
  b: PublicKeyBundle
): Promise<string> {
  const pair = [a.fingerprint, b.fingerprint].sort().join('::');
  const hex = await sha256Hex(`cove-safety-v1:${pair}`);
  return formatNumericFingerprint(hex);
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

export async function generateDeviceKeys(): Promise<DeviceKeyPair> {
  const ecdhPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false, // non-extractable private key!
    ['deriveBits']
  );
  const ecdsaPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false, // non-extractable private key!
    ['sign', 'verify']
  );
  const ecdhPublicJwk = await crypto.subtle.exportKey('jwk', ecdhPair.publicKey);
  const ecdsaPublicJwk = await crypto.subtle.exportKey('jwk', ecdsaPair.publicKey);
  const fingerprint = await computePublicFingerprint(ecdhPublicJwk, ecdsaPublicJwk);

  return {
    ecdhPrivateKey: ecdhPair.privateKey,
    ecdhPublicKey: ecdhPair.publicKey,
    ecdsaPrivateKey: ecdsaPair.privateKey,
    ecdsaPublicKey: ecdsaPair.publicKey,
    publicKeys: {
      ecdhPublicJwk,
      ecdsaPublicJwk,
      fingerprint,
    },
  };
}

export async function generateVaultMasterKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false, // stays inside browser crypto boundary
    ['encrypt', 'decrypt']
  );
}

export async function derivePairSharedKey(
  myEcdhPrivateKey: CryptoKey,
  peerEcdhPublicJwk: JsonWebKey,
  conversationId: string
): Promise<CryptoKey> {
  const peerPub = await crypto.subtle.importKey(
    'jwk',
    peerEcdhPublicJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPub },
    myEcdhPrivateKey,
    256
  );
  const hkdfBase = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(`cove-e2ee-salt:${conversationId}`),
      info: encoder.encode('cove-message-key-v1'),
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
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
  return encoder.encode(
    `${env.id}|${env.conversationId}|${env.senderDeviceId}|${env.recipientDeviceId}|${env.kind}|${env.sentAt}|${env.iv}|${env.ciphertext}`
  );
}

export async function encryptAndSignEnvelope<T>(params: {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  kind: EncryptedEnvelope['kind'];
  payload: T;
  sharedKey: CryptoKey;
  myEcdsaPrivateKey: CryptoKey;
  sentAt?: number;
  ttlMs?: number;
}): Promise<EncryptedEnvelope> {
  const sentAt = params.sentAt ?? Date.now();
  const expiresAt = sentAt + (params.ttlMs ?? 7 * 24 * 60 * 60 * 1000);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(params.payload));
  const ctBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    params.sharedKey,
    plaintext
  );
  const ciphertext = bytesToBase64(new Uint8Array(ctBuf));
  const ivB64 = bytesToBase64(iv);
  const sigBytes = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    params.myEcdsaPrivateKey,
    envelopeSignBytes({
      id: params.id,
      conversationId: params.conversationId,
      senderDeviceId: params.senderDeviceId,
      recipientDeviceId: params.recipientDeviceId,
      ciphertext,
      iv: ivB64,
      sentAt,
      kind: params.kind,
    }) as BufferSource
  );
  return {
    id: params.id,
    conversationId: params.conversationId,
    senderDeviceId: params.senderDeviceId,
    recipientDeviceId: params.recipientDeviceId,
    ciphertext,
    iv: ivB64,
    signature: bytesToBase64(new Uint8Array(sigBytes)),
    sentAt,
    expiresAt,
    kind: params.kind,
  };
}

export async function verifyAndDecryptEnvelope<T>(params: {
  envelope: EncryptedEnvelope;
  sharedKey: CryptoKey;
  peerEcdsaPublicJwk: JsonWebKey;
}): Promise<T> {
  const { envelope } = params;
  const peerVerifyKey = await crypto.subtle.importKey(
    'jwk',
    params.peerEcdsaPublicJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  const sigValid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    peerVerifyKey,
    base64ToBytes(envelope.signature) as BufferSource,
    envelopeSignBytes(envelope) as BufferSource
  );
  if (!sigValid) {
    throw new Error('Invalid envelope signature — message rejected');
  }
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(envelope.iv) as BufferSource },
    params.sharedKey,
    base64ToBytes(envelope.ciphertext) as BufferSource
  );
  return JSON.parse(decoder.decode(plainBuf)) as T;
}

// Local Vault symmetric encryption (at-rest protection for DB records and media)
export async function encryptBytesWithKey(
  key: CryptoKey,
  plainBytes: ArrayBuffer | Uint8Array
): Promise<{ ciphertext: ArrayBuffer; iv: Uint8Array }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = plainBytes instanceof Uint8Array ? plainBytes : new Uint8Array(plainBytes);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    data as BufferSource
  );
  return { ciphertext, iv };
}

export async function decryptBytesWithKey(
  key: CryptoKey,
  ciphertext: ArrayBuffer,
  iv: Uint8Array
): Promise<ArrayBuffer> {
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ciphertext
  );
}

// Generate fresh per-object Data Encryption Key (DEK) for each media item
export async function encryptMediaObjectForTransfer(plainBytes: ArrayBuffer): Promise<{
  ciphertext: Uint8Array;
  ivB64: string;
  dekRawB64: string;
  ciphertextSha256: string;
  plainSha256: string;
}> {
  const dek = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plainSha256 = await sha256Hex(plainBytes);
  const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dek, plainBytes);
  const ciphertext = new Uint8Array(ctBuf);
  const ciphertextSha256 = await sha256Hex(ciphertext);
  const dekRaw = new Uint8Array(await crypto.subtle.exportKey('raw', dek));

  return {
    ciphertext,
    ivB64: bytesToBase64(iv),
    dekRawB64: bytesToBase64(dekRaw),
    ciphertextSha256,
    plainSha256,
  };
}

export async function decryptMediaObjectFromTransfer(
  ciphertext: ArrayBuffer,
  ivB64: string,
  dekRawB64: string,
  expectedCipherSha256?: string
): Promise<ArrayBuffer> {
  if (expectedCipherSha256) {
    const actualSha = await sha256Hex(ciphertext);
    if (actualSha.toLowerCase() !== expectedCipherSha256.toLowerCase()) {
      throw new Error('Ciphertext SHA-256 mismatch — transfer corrupted');
    }
  }
  const dek = await crypto.subtle.importKey(
    'raw',
    base64ToBytes(dekRawB64) as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  );
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(ivB64) as BufferSource },
    dek,
    ciphertext
  );
}

// Passphrase-protected backup encryption (PBKDF2-SHA256 310,000 iterations + AES-256-GCM)
export async function encryptBackupWithPassphrase(
  jsonString: string,
  passphrase: string
): Promise<{
  version: number;
  saltB64: string;
  ivB64: string;
  iterations: number;
  ciphertextB64: string;
}> {
  const iterations = 310000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const ctBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    encoder.encode(jsonString)
  );
  return {
    version: 1,
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv),
    iterations,
    ciphertextB64: bytesToBase64(new Uint8Array(ctBuf)),
  };
}

export async function decryptBackupWithPassphrase(
  bundle: {
    saltB64: string;
    ivB64: string;
    iterations: number;
    ciphertextB64: string;
  },
  passphrase: string
): Promise<string> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: base64ToBytes(bundle.saltB64) as BufferSource,
      iterations: bundle.iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(bundle.ivB64) as BufferSource },
    aesKey,
    base64ToBytes(bundle.ciphertextB64) as BufferSource
  );
  return decoder.decode(plainBuf);
}

// Run real cryptographic self-test for Phase 0 diagnostics
export async function runCryptoSelfTest(): Promise<{ ok: boolean; durationMs: number; details: string }> {
  const t0 = performance.now();
  const alice = await generateDeviceKeys();
  const bob = await generateDeviceKeys();
  const convId = 'selftest_conv_0001';
  const aliceKey = await derivePairSharedKey(alice.ecdhPrivateKey, bob.publicKeys.ecdhPublicJwk, convId);
  const bobKey = await derivePairSharedKey(bob.ecdhPrivateKey, alice.publicKeys.ecdhPublicJwk, convId);
  const sample = { text: 'Cove E2EE round-trip verified', ts: Date.now() };
  const env = await encryptAndSignEnvelope({
    id: 'selftest_env_0001',
    conversationId: convId,
    senderDeviceId: 'alice_test_01',
    recipientDeviceId: 'bob_test_01',
    kind: 'msg',
    payload: sample,
    sharedKey: aliceKey,
    myEcdsaPrivateKey: alice.ecdsaPrivateKey,
  });
  const decrypted = await verifyAndDecryptEnvelope<typeof sample>({
    envelope: env,
    sharedKey: bobKey,
    peerEcdsaPublicJwk: alice.publicKeys.ecdsaPublicJwk,
  });
  if (decrypted.text !== sample.text) {
    throw new Error('Decrypted payload mismatch');
  }
  const durationMs = Math.round(performance.now() - t0);
  return {
    ok: true,
    durationMs,
    details: 'ECDH P-256 + HKDF-SHA256 + AES-256-GCM + ECDSA P-256 verified',
  };
}
