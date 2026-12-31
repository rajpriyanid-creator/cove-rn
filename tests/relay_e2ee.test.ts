// Automated end-to-end integration test suite for Cove's relay server + real Web Crypto E2EE protocol.
// Runs against http://127.0.0.1:3000 (or TEST_BASE_URL) using Node 22 native fetch + WebSocket + Web Crypto.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import {
  derivePairSharedKey,
  encryptAndSignEnvelope,
  encryptMediaObjectForTransfer,
  decryptMediaObjectFromTransfer,
  generateDeviceKeys,
  verifyAndDecryptEnvelope,
} from '../src/core/crypto/e2ee.ts';

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws';

async function jsonReq<T>(urlPath: string, opts?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE}${urlPath}`, opts);
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

function connectWs(deviceId: string, token: string): Promise<{ ws: WebSocket; received: Array<Record<string, unknown>> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const received: Array<Record<string, unknown>> = [];
    const timer = setTimeout(() => reject(new Error('WS auth timeout')), 5000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', deviceId, token }));
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      received.push(msg);
      if (msg.type === 'auth:ok') {
        clearTimeout(timer);
        resolve({ ws, received });
      } else if (msg.type === 'auth:error') {
        clearTimeout(timer);
        reject(new Error(`WS auth error: ${String(msg.error)}`));
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

async function run() {
  console.log('Running Cove relay + E2EE integration tests against', BASE);

  // 1. Health check
  const health = await jsonReq<{ ok: boolean }>('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  console.log('  ✓ Health check passed');

  // 2. Unauthenticated endpoint protection
  const unauthPeers = await jsonReq('/api/peers');
  assert.equal(unauthPeers.status, 401);
  console.log('  ✓ Unauthenticated access rejected (401)');

  // 3. Register Alice and Bob with real Web Crypto ECDH/ECDSA keys
  const aliceId = `test_alice_${crypto.randomBytes(6).toString('hex')}`;
  const bobId = `test_bob_${crypto.randomBytes(6).toString('hex')}`;
  const aliceKeys = await generateDeviceKeys();
  const bobKeys = await generateDeviceKeys();

  const regA = await jsonReq<{ authToken: string }>('/api/devices/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: aliceId, publicKeys: aliceKeys.publicKeys }),
  });
  assert.equal(regA.status, 201);
  const aliceToken = regA.data.authToken;

  const regB = await jsonReq<{ authToken: string }>('/api/devices/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: bobId, publicKeys: bobKeys.publicKeys }),
  });
  assert.equal(regB.status, 201);
  const bobToken = regB.data.authToken;

  // Duplicate hijack attempt must fail
  const hijack = await jsonReq('/api/devices/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: aliceId, publicKeys: bobKeys.publicKeys }),
  });
  assert.equal(hijack.status, 409);
  console.log('  ✓ Device registration & hijack protection passed');

  // 4. Pairing invite creation & single-use acceptance
  const invRes = await jsonReq<{ code: string }>('/api/pairing/invite', {
    method: 'POST',
    headers: { Authorization: `Bearer ${aliceToken}`, 'X-Device-Id': aliceId },
  });
  assert.equal(invRes.status, 201);
  const code = invRes.data.code;
  assert.equal(code.length, 6);

  const accRes = await jsonReq<{ conversationId: string; peer: { deviceId: string } }>('/api/pairing/accept', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bobToken}`,
      'X-Device-Id': bobId,
    },
    body: JSON.stringify({ code }),
  });
  assert.equal(accRes.status, 200);
  assert.equal(accRes.data.peer.deviceId, aliceId);
  const convId = accRes.data.conversationId;

  // Re-using single-use invite must fail
  const reuse = await jsonReq('/api/pairing/accept', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bobToken}`,
      'X-Device-Id': bobId,
    },
    body: JSON.stringify({ code }),
  });
  assert.equal(reuse.status, 404);
  console.log('  ✓ Single-use invite pairing verified');

  // 5. Real E2EE WebSocket message delivery + zero-plaintext server verification
  const secretPhrase = `TOP_SECRET_MOONLIGHT_${crypto.randomBytes(6).toString('hex')}`;
  const aliceShared = await derivePairSharedKey(aliceKeys.ecdhPrivateKey, bobKeys.publicKeys.ecdhPublicJwk, convId);
  const bobShared = await derivePairSharedKey(bobKeys.ecdhPrivateKey, aliceKeys.publicKeys.ecdhPublicJwk, convId);

  const aliceWs = await connectWs(aliceId, aliceToken);
  const bobWs = await connectWs(bobId, bobToken);

  const envId = `env_${crypto.randomBytes(8).toString('hex')}`;
  const env = await encryptAndSignEnvelope({
    id: envId,
    conversationId: convId,
    senderDeviceId: aliceId,
    recipientDeviceId: bobId,
    kind: 'msg',
    payload: { type: 'msg', text: secretPhrase, ts: Date.now() },
    sharedKey: aliceShared,
    myEcdsaPrivateKey: aliceKeys.ecdsaPrivateKey,
  });

  aliceWs.ws.send(JSON.stringify({ type: 'envelope:send', envelope: env }));

  const deliveredMsg = await waitFor(() =>
    bobWs.received.find((m) => m.type === 'envelope:new' && (m.envelope as { id?: string })?.id === envId)
  );
  const decrypted = await verifyAndDecryptEnvelope<{ text: string }>({
    envelope: deliveredMsg.envelope as typeof env,
    sharedKey: bobShared,
    peerEcdsaPublicJwk: aliceKeys.publicKeys.ecdsaPublicJwk,
  });
  assert.equal(decrypted.text, secretPhrase);

  // Wait for persist debounce and verify plaintext does NOT appear in server state file
  await new Promise((r) => setTimeout(r, 250));
  const statePath = path.resolve(process.cwd(), 'data', 'relay_state.json');
  if (fs.existsSync(statePath)) {
    const rawState = fs.readFileSync(statePath, 'utf8');
    assert.equal(rawState.includes(secretPhrase), false, 'Plaintext leaked into server state!');
  }

  // Acknowledge envelope -> server must delete it immediately
  bobWs.ws.send(JSON.stringify({ type: 'envelope:ack', envelopeIds: [envId] }));
  await new Promise((r) => setTimeout(r, 150));
  const remaining = await jsonReq<{ envelopes: Array<{ id: string }> }>('/api/envelopes', {
    headers: { Authorization: `Bearer ${bobToken}`, 'X-Device-Id': bobId },
  });
  assert.equal(remaining.data.envelopes.some((e) => e.id === envId), false);
  console.log('  ✓ Live E2EE WebSocket delivery, zero-plaintext relay, & ACK deletion verified');

  // 6. Chunked resumable encrypted blob upload, SHA-256 verification, download, and cleanup
  const mediaBytes = crypto.randomBytes(600 * 1024); // 600 KB -> 3 chunks
  const encMedia = await encryptMediaObjectForTransfer(mediaBytes.buffer as ArrayBuffer);
  const blobId = `blob_${crypto.randomBytes(8).toString('hex')}`;
  const chunkSize = 256 * 1024;
  const totalChunks = Math.ceil(encMedia.ciphertext.byteLength / chunkSize);

  const initBlob = await jsonReq('/api/blobs/init', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${aliceToken}`,
      'X-Device-Id': aliceId,
    },
    body: JSON.stringify({
      blobId,
      conversationId: convId,
      recipientDeviceId: bobId,
      totalBytes: encMedia.ciphertext.byteLength,
      chunkSize,
      totalChunks,
      ciphertextSha256: encMedia.ciphertextSha256,
    }),
  });
  assert.equal(initBlob.status, 201);

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, encMedia.ciphertext.byteLength);
    const slice = encMedia.ciphertext.subarray(start, end);
    const putChunk = await fetch(`${BASE}/api/blobs/${blobId}/chunk/${i}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        Authorization: `Bearer ${aliceToken}`,
        'X-Device-Id': aliceId,
      },
      body: Buffer.from(slice),
    });
    assert.equal(putChunk.status, 200);
  }

  const complete = await jsonReq<{ meta: { completed: boolean } }>(`/api/blobs/${blobId}/complete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aliceToken}`, 'X-Device-Id': aliceId },
  });
  assert.equal(complete.status, 200);
  assert.equal(complete.data.meta.completed, true);

  const dl = await fetch(`${BASE}/api/blobs/${blobId}`, {
    headers: { Authorization: `Bearer ${bobToken}`, 'X-Device-Id': bobId },
  });
  assert.equal(dl.status, 200);
  const dlBuf = await dl.arrayBuffer();
  const decryptedMedia = await decryptMediaObjectFromTransfer(
    dlBuf,
    encMedia.ivB64,
    encMedia.dekRawB64,
    encMedia.ciphertextSha256
  );
  assert.deepEqual(new Uint8Array(decryptedMedia), new Uint8Array(mediaBytes));

  // Path traversal attempt must fail
  const badBlob = await fetch(`${BASE}/api/blobs/..%2F..%2Fpackage.json`, {
    headers: { Authorization: `Bearer ${bobToken}`, 'X-Device-Id': bobId },
  });
  assert.equal(badBlob.status === 400 || badBlob.status === 404, true);

  // Delete temporary server ciphertext after download
  const delBlob = await fetch(`${BASE}/api/blobs/${blobId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${bobToken}`, 'X-Device-Id': bobId },
  });
  assert.equal(delBlob.status, 200);
  console.log('  ✓ Chunked encrypted blob upload, SHA-256 verification, download & deletion verified');

  // 7. Revoke peer blocks future envelopes
  const rev = await jsonReq('/api/pairing/revoke', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${aliceToken}`,
      'X-Device-Id': aliceId,
    },
    body: JSON.stringify({ peerDeviceId: bobId }),
  });
  assert.equal(rev.status, 200);
  const postAfterRevoke = await jsonReq('/api/envelopes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${aliceToken}`,
      'X-Device-Id': aliceId,
    },
    body: JSON.stringify({ envelope: env }),
  });
  assert.equal(postAfterRevoke.status, 403);
  console.log('  ✓ Device revocation verified (403 on post-revoke envelope)');

  aliceWs.ws.close();
  bobWs.ws.close();
  console.log('All Cove integration tests passed!');
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
