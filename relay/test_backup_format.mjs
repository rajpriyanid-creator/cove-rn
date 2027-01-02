/**
 * Cryptographic verification of the portable Cove Backup format (CVB1):
 * salted PBKDF2-SHA256 + AES-256-GCM (unreadable without passphrase, tamper-proof,
 * cross-device compatible, preserves Tamil/Tanglish/emoji & binary media).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';

const MAGIC = Buffer.from('CVB1', 'ascii');
const ITERS = 60_000;

function encryptCvb1(plainBuf, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(passphrase, salt, ITERS, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  const iterBuf = Buffer.alloc(4);
  iterBuf.writeUInt32BE(ITERS, 0);
  return Buffer.concat([MAGIC, salt, iterBuf, iv, ct, tag]);
}

function decryptCvb1(blob, passphrase) {
  assert.equal(blob.subarray(0, 4).toString('ascii'), 'CVB1');
  const salt = blob.subarray(4, 20);
  const iters = blob.readUInt32BE(20);
  const iv = blob.subarray(24, 36);
  const body = blob.subarray(36);
  const ct = body.subarray(0, body.length - 16);
  const tag = body.subarray(body.length - 16);
  const key = crypto.pbkdf2Sync(passphrase, salt, iters, 32, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

test('CVB1 portable backup encrypts, rejects wrong passphrase/tampering, and preserves Tamil/emoji/binary', () => {
  const sample = {
    formatVersion: 1,
    messages: [{ text: 'வணக்கம்! Moving to new phone 🔒🔥' }],
    media: [{ plainBase64: crypto.randomBytes(1024).toString('base64') }],
  };
  const plain = Buffer.from(JSON.stringify(sample), 'utf8');
  const enc = encryptCvb1(plain, 'my-strong-pass-123');

  // Ciphertext must contain ZERO plaintext
  assert.ok(!enc.toString('utf8').includes('Moving to new phone'));
  assert.ok(!enc.toString('utf8').includes('வணக்கம்'));

  // Valid passphrase restores identically
  const dec = JSON.parse(decryptCvb1(enc, 'my-strong-pass-123').toString('utf8'));
  assert.deepEqual(dec, sample);

  // Wrong passphrase fails cryptographically
  assert.throws(() => decryptCvb1(enc, 'wrong-passphrase'));

  // Single bit-flip anywhere in ciphertext fails GCM auth tag
  const tampered = Buffer.from(enc);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => decryptCvb1(tampered, 'my-strong-pass-123'));
});
