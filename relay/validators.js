/**
 * Strict zero-dependency input & cryptographic validators for Cove Relay.
 * Eliminates mass assignment, null-JSON crashes, non-P-256 JWK injection,
 * forged fingerprints, and unsigned/tampered expiry windows.
 */
import crypto from 'node:crypto';

export const ALLOWED_ENVELOPE_KINDS = new Set([
  'msg',
  'receipt',
  'edit',
  'delete',
  'reaction',
  'pin',
  'profile',
  'memory',
  'revoke',
  'signal',
]);

export const ALLOWED_REJECT_REASONS = new Set([
  'BAD_SIGNATURE',
  'DECRYPT_FAIL',
  'SCHEMA_INVALID',
  'EXPIRED',
  'WRONG_RECIPIENT',
  'UNKNOWN_SENDER',
  'UNSUPPORTED_KIND',
]);

export const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function convIdFor(a, b) {
  return `conv_${sha256Hex([a, b].sort().join(':')).slice(0, 24)}`;
}

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function isValidDeviceId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(id);
}

export function safeBlobId(raw) {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(raw) ? raw : null;
}

export function isValidBase64(s, minLen = 1, maxLen = 200_000) {
  if (typeof s !== 'string' || s.length < minLen || s.length > maxLen) return false;
  return /^[A-Za-z0-9+/=]+$/.test(s);
}

export function isValidBase64Url(s, expectedBytes) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) return false;
  try {
    const buf = Buffer.from(s, 'base64url');
    return buf.length === expectedBytes;
  } catch {
    return false;
  }
}

export function canonicalJwk(jwk) {
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
}

function formatNumericFingerprint(hex) {
  const groups = [];
  for (let i = 0; i < 6; i++) {
    const num = parseInt(hex.slice(i * 6, i * 6 + 6), 16) % 100000;
    groups.push(String(num).padStart(5, '0'));
  }
  return groups.join(' ');
}

export function computePublicFingerprint(ecdhPublicJwk, ecdsaPublicJwk) {
  return formatNumericFingerprint(
    sha256Hex(`${canonicalJwk(ecdhPublicJwk)}|${canonicalJwk(ecdsaPublicJwk)}`),
  );
}

export function computeBundleHash(ecdhPublicJwk, ecdsaPublicJwk) {
  return sha256Hex(`${canonicalJwk(ecdhPublicJwk)}|${canonicalJwk(ecdsaPublicJwk)}`);
}

/**
 * Validates a NIST P-256 public JWK and verifies mathematically via OpenSSL
 * that (x, y) lies on the prime256v1 curve.
 */
export function validateP256Jwk(jwk, expectedOps = []) {
  if (!isPlainObject(jwk)) return { ok: false, error: 'JWK must be an object' };
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    return { ok: false, error: 'Only EC P-256 keys are allowed' };
  }
  if (!isValidBase64Url(jwk.x, 32) || !isValidBase64Url(jwk.y, 32)) {
    return { ok: false, error: 'Invalid P-256 coordinate encoding' };
  }
  if ('d' in jwk) {
    return { ok: false, error: 'Private key material rejected' };
  }
  try {
    const keyObj = crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
      format: 'jwk',
    });
    if (keyObj.asymmetricKeyType !== 'ec') {
      return { ok: false, error: 'Invalid EC public key' };
    }
    return {
      ok: true,
      keyObj,
      normalized: {
        kty: 'EC',
        crv: 'P-256',
        x: jwk.x,
        y: jwk.y,
        ext: true,
        key_ops: expectedOps,
      },
    };
  } catch {
    return { ok: false, error: 'Point is not valid on P-256 curve' };
  }
}

export function validatePublicKeyBundle(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'publicKeys must be an object' };
  const ecdh = validateP256Jwk(raw.ecdhPublicJwk, []);
  if (!ecdh.ok) return { ok: false, error: `Invalid ecdhPublicJwk: ${ecdh.error}` };
  const ecdsa = validateP256Jwk(raw.ecdsaPublicJwk, ['verify']);
  if (!ecdsa.ok) return { ok: false, error: `Invalid ecdsaPublicJwk: ${ecdsa.error}` };

  const computedFp = computePublicFingerprint(ecdh.normalized, ecdsa.normalized);
  if (raw.fingerprint !== undefined && raw.fingerprint !== null && raw.fingerprint !== '') {
    if (typeof raw.fingerprint !== 'string' || raw.fingerprint !== computedFp) {
      return { ok: false, status: 409, error: 'Fingerprint does not match public keys' };
    }
  }

  return {
    ok: true,
    bundle: {
      ecdhPublicJwk: ecdh.normalized,
      ecdsaPublicJwk: ecdsa.normalized,
      fingerprint: computedFp,
    },
    ecdsaKeyObj: ecdsa.keyObj,
    bundleHash: computeBundleHash(ecdh.normalized, ecdsa.normalized),
  };
}

export function verifyRegistrationPoP({ ecdsaJwk, nonce, timestamp, deviceId, bundleHash, signatureB64 }) {
  if (typeof signatureB64 !== 'string' || !isValidBase64(signatureB64, 60, 200)) {
    return false;
  }
  const parsed = validateP256Jwk(ecdsaJwk, ['verify']);
  if (!parsed.ok) return false;
  let sigBytes;
  try {
    sigBytes = Buffer.from(signatureB64, 'base64');
  } catch {
    return false;
  }
  if (sigBytes.length !== 64) return false;
  const message = Buffer.from(`cove-reg-v1|${nonce}|${timestamp}|${deviceId}|${bundleHash}`, 'utf8');
  try {
    return crypto.verify('sha256', message, { key: parsed.keyObj, dsaEncoding: 'ieee-p1363' }, sigBytes);
  } catch {
    return false;
  }
}

export function validateEnvelopeInput(env, senderDeviceId, serverNow, maxTtlMs, options = {}) {
  if (!isPlainObject(env)) return { ok: false, error: 'Envelope must be an object' };
  const id = env.id;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{4,120}$/.test(id)) {
    return { ok: false, error: 'Invalid envelope id' };
  }
  const recipientDeviceId = env.recipientDeviceId;
  if (!isValidDeviceId(recipientDeviceId)) {
    return { ok: false, error: 'Invalid recipientDeviceId' };
  }
  const expectedConv = convIdFor(senderDeviceId, recipientDeviceId);
  if (typeof env.conversationId !== 'string' || env.conversationId !== expectedConv) {
    return { ok: false, error: 'Invalid conversationId' };
  }
  const kind = env.kind;
  if (typeof kind !== 'string' || !ALLOWED_ENVELOPE_KINDS.has(kind)) {
    return { ok: false, error: 'Invalid envelope kind' };
  }
  if (options.requireKind && kind !== options.requireKind) {
    return { ok: false, error: `Expected envelope kind ${options.requireKind}` };
  }
  const v = env.v === undefined ? 1 : env.v;
  if (v !== 1 && v !== 2) {
    return { ok: false, error: 'Unsupported envelope version' };
  }
  const sentAt = env.sentAt;
  if (typeof sentAt !== 'number' || !Number.isFinite(sentAt) || sentAt <= 0) {
    return { ok: false, error: 'Invalid sentAt timestamp' };
  }
  const expiresAt = env.expiresAt;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= serverNow) {
    return { ok: false, error: 'Invalid or expired expiresAt' };
  }
  const maxAllowedExpiry = serverNow + maxTtlMs;
  if (expiresAt > maxAllowedExpiry) {
    return { ok: false, error: 'expiresAt exceeds relay retention policy' };
  }
  const maxCtLen = kind === 'signal' ? 32_000 : 120_000;
  if (!isValidBase64(env.ciphertext, 16, maxCtLen)) {
    return { ok: false, error: 'Invalid ciphertext encoding or size' };
  }
  if (!isValidBase64(env.iv, 12, 64)) {
    return { ok: false, error: 'Invalid iv encoding' };
  }
  if (!isValidBase64(env.signature, 60, 200)) {
    return { ok: false, error: 'Invalid signature encoding' };
  }

  // Strictly allowlisted object — prevents mass assignment / prototype pollution
  return {
    ok: true,
    envelope: {
      v,
      id,
      conversationId: expectedConv,
      senderDeviceId,
      recipientDeviceId,
      ciphertext: env.ciphertext,
      iv: env.iv,
      signature: env.signature,
      sentAt: Math.floor(sentAt),
      expiresAt: Math.floor(expiresAt),
      kind,
    },
  };
}

export function validateAckIds(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) {
    return { ok: false, error: 'envelopeIds must be a non-empty array (max 200)' };
  }
  const clean = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !/^[A-Za-z0-9_.:-]{4,120}$/.test(item)) {
      return { ok: false, error: 'Invalid envelopeId entry' };
    }
    clean.push(item);
  }
  return { ok: true, ids: clean };
}

export function validateRejectItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) {
    return { ok: false, error: 'items must be a non-empty array (max 50)' };
  }
  const clean = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return { ok: false, error: 'Each reject item must be an object' };
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9_.:-]{4,120}$/.test(item.id)) {
      return { ok: false, error: 'Invalid reject envelope id' };
    }
    const reason = typeof item.reason === 'string' && ALLOWED_REJECT_REASONS.has(item.reason)
      ? item.reason
      : 'SCHEMA_INVALID';
    clean.push({ id: item.id, reason });
  }
  return { ok: true, items: clean };
}

export function validateTimingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(sha256Hex(a), 'hex');
  const bufB = Buffer.from(sha256Hex(b), 'hex');
  return crypto.timingSafeEqual(bufA, bufB);
}
