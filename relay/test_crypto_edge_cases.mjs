/**
 * Real edge-case unit tests for relay validators, expiry sweep, P-256 curve checks,
 * S3/R2 SigV4 signing, and Tamil/Tanglish/emoji payload integrity (zero mocks).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { JsonFileStateStore, S3BlobStore } from './storage.js';
import { convIdFor, validateEnvelopeInput, validateP256Jwk } from './validators.js';

test('validateP256Jwk rejects off-curve coordinates and private key field d', () => {
  const offCurve = {
    kty: 'EC',
    crv: 'P-256',
    x: Buffer.alloc(32, 1).toString('base64url'),
    y: Buffer.alloc(32, 1).toString('base64url'),
  };
  assert.equal(validateP256Jwk(offCurve).ok, false);

  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privJwk = pair.privateKey.export({ format: 'jwk' });
  assert.equal(validateP256Jwk(privJwk).ok, false);

  const pubJwk = pair.publicKey.export({ format: 'jwk' });
  assert.equal(validateP256Jwk(pubJwk).ok, true);
});

test('sweepExpired strictly drops expiresAt = 0, null, NaN, and past entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-sweep-'));
  const file = path.join(dir, 'relay_state.json');
  const store = new JsonFileStateStore(file);
  await store.init();
  const now = Date.now();
  const validExp = now + 60_000;
  store.pendingEnvelopes.set('dev_rec_01', [
    { id: 'zero', expiresAt: 0 },
    { id: 'null_val', expiresAt: null },
    { id: 'nan_val', expiresAt: Number.NaN },
    { id: 'past', expiresAt: now - 10 },
    { id: 'valid', expiresAt: validExp },
  ]);
  store.blobs.set('blob_zero', { blobId: 'blob_zero', expiresAt: 0 });
  store.blobs.set('blob_valid', { blobId: 'blob_valid', expiresAt: validExp });

  const expiredBlobs = await store.sweepExpired(now);
  assert.deepEqual(expiredBlobs, ['blob_zero']);
  assert.deepEqual(
    store.pendingEnvelopes.get('dev_rec_01').map((e) => e.id),
    ['valid'],
  );
  assert.equal(store.blobs.has('blob_valid'), true);
});

test('validateEnvelopeInput rejects excessive TTL, bad base64, and enforces strict allowlist', () => {
  const now = Date.now();
  const a = 'dev_alice_01';
  const b = 'dev_bobby_02';
  const convId = convIdFor(a, b);

  const tooLong = validateEnvelopeInput(
    {
      v: 2,
      id: 'env_ttl_01',
      conversationId: convId,
      recipientDeviceId: b,
      ciphertext: Buffer.from('hello-encrypted-data').toString('base64'),
      iv: crypto.randomBytes(12).toString('base64'),
      signature: crypto.randomBytes(64).toString('base64'),
      sentAt: now,
      expiresAt: now + 30 * 24 * 60 * 60 * 1000,
      kind: 'msg',
    },
    a,
    now,
    7 * 24 * 60 * 60 * 1000,
  );
  assert.equal(tooLong.ok, false);

  const ok = validateEnvelopeInput(
    {
      v: 2,
      id: 'env_ok_01',
      conversationId: convId,
      recipientDeviceId: b,
      ciphertext: Buffer.from('வணக்கம் Tanglish 🔒🔥').toString('base64'),
      iv: crypto.randomBytes(12).toString('base64'),
      signature: crypto.randomBytes(64).toString('base64'),
      sentAt: now,
      expiresAt: now + 60_000,
      kind: 'msg',
      extraEvil: 'strip-me',
    },
    a,
    now,
    7 * 24 * 60 * 60 * 1000,
  );
  assert.equal(ok.ok, true);
  assert.equal('extraEvil' in ok.envelope, false);
});

test('S3BlobStore signs Cloudflare R2 SigV4 requests properly without leaking secret key', () => {
  const store = new S3BlobStore({
    endpoint: 'https://example-account.r2.cloudflarestorage.com',
    bucket: 'cove-blobs',
    accessKeyId: 'TESTKEYID123',
    secretAccessKey: 'TOPSECRETVALUE999',
  });
  const signed = store._sign({
    method: 'PUT',
    key: 'blobs/blob_12345678.bin',
    payloadHash: crypto.createHash('sha256').update('cipher').digest('hex'),
    contentType: 'application/octet-stream',
    contentLength: 6,
  });
  assert.equal(signed.url, 'https://example-account.r2.cloudflarestorage.com/cove-blobs/blobs/blob_12345678.bin');
  assert.match(signed.headers.authorization, /^AWS4-HMAC-SHA256 Credential=TESTKEYID123\//);
  assert.ok(!signed.headers.authorization.includes('TOPSECRETVALUE999'));
});

test('AES-256-GCM + ECDSA P-256 v2 envelope binds expiresAt and preserves Tamil/Tanglish/emoji', () => {
  const a = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const text = 'வணக்கம் நண்பா! Intha app semma safe 🔒✨';
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify({ text }), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const fullCt = Buffer.concat([ct, tag]).toString('base64');
  const ivB64 = iv.toString('base64');
  const sentAt = Date.now();
  const expiresAt = sentAt + 60_000;

  const signInput = (exp) =>
    Buffer.from(`v2|msg_1|conv_1|dev_a|dev_b|msg|${sentAt}|${exp}|${ivB64}|${fullCt}`, 'utf8');
  const sig = crypto.sign('sha256', signInput(expiresAt), { key: a.privateKey, dsaEncoding: 'ieee-p1363' });

  // Valid expiry verifies
  assert.equal(
    crypto.verify('sha256', signInput(expiresAt), { key: a.publicKey, dsaEncoding: 'ieee-p1363' }, sig),
    true,
  );
  // Tampered expiry fails verification
  assert.equal(
    crypto.verify('sha256', signInput(expiresAt + 999_999), { key: a.publicKey, dsaEncoding: 'ieee-p1363' }, sig),
    false,
  );

  // Decrypt roundtrip
  const buf = Buffer.from(fullCt, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(buf.subarray(buf.length - 16));
  const plain = Buffer.concat([decipher.update(buf.subarray(0, buf.length - 16)), decipher.final()]).toString('utf8');
  assert.equal(JSON.parse(plain).text, text);
});
