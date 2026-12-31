import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const PORT = 34567;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_PATH = path.resolve('server.js');

function startServer(dataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error('Server start timeout'));
    }, 8000);
    proc.stdout.on('data', (d) => {
      if (String(d).includes('listening')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code})`));
    });
  });
}

async function stopServer(proc) {
  if (!proc || proc.killed) return;
  proc.kill('SIGTERM');
  await new Promise((r) => proc.once('exit', r));
}

async function json(url, opts = {}) {
  const res = await fetch(`${BASE}${url}`, opts);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('cove-relay end-to-end persistence, pairing, envelopes, and encrypted media blobs', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-relay-test-'));
  let proc = await startServer(dataDir);

  try {
    // 1. Health
    const h = await json('/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);

    // 2. Register two devices
    const makeKeys = (fp) => ({
      ecdhPublicJwk: { kty: 'EC', crv: 'P-256', x: 'a', y: 'b' },
      ecdsaPublicJwk: { kty: 'EC', crv: 'P-256', x: 'c', y: 'd' },
      fingerprint: fp,
    });
    const regA = await json('/api/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev_alice_1', publicKeys: makeKeys('11111 22222 33333 44444 55555 66666') }),
    });
    const regB = await json('/api/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev_bob_1', publicKeys: makeKeys('77777 88888 99999 00000 11111 22222') }),
    });
    assert.equal(regA.status, 200);
    assert.equal(regB.status, 200);
    const tokA = regA.body.authToken;
    const tokB = regB.body.authToken;

    // 3. Reject deviceId hijack with mismatched fingerprint
    const hijack = await json('/api/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev_alice_1', publicKeys: makeKeys('99999 99999 99999 99999 99999 99999') }),
    });
    assert.equal(hijack.status, 409);

    // 4. Pair Alice and Bob
    const inv = await json('/api/pairing/invite', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}` },
    });
    assert.equal(inv.status, 200);
    assert.equal(inv.body.code.length, 6);

    const acc = await json('/api/pairing/accept', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: inv.body.code }),
    });
    assert.equal(acc.status, 200);
    assert.equal(acc.body.peer.deviceId, 'dev_alice_1');

    // 5. Encrypted binary media blob upload -> download -> delete
    const blobId = `blob_${crypto.randomBytes(8).toString('hex')}`;
    const fakeCipher = crypto.randomBytes(2048);
    const up = await json(`/api/media/${blobId}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${tokA}`,
        'Content-Type': 'application/octet-stream',
        'X-Recipient-Id': 'dev_bob_1',
      },
      body: fakeCipher,
    });
    assert.equal(up.status, 200);
    assert.equal(up.body.sizeBytes, 2048);

    const dlRes = await fetch(`${BASE}/api/media/${blobId}`, {
      headers: { Authorization: `Bearer ${tokB}` },
    });
    assert.equal(dlRes.status, 200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(dlBuf, fakeCipher);

    const del = await json(`/api/media/${blobId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokB}` },
    });
    assert.equal(del.status, 200);

    const dlAfter = await fetch(`${BASE}/api/media/${blobId}`, {
      headers: { Authorization: `Bearer ${tokB}` },
    });
    assert.equal(dlAfter.status, 404);

    // 6. Envelope send + dedupe
    const env = {
      id: 'msg_test_1',
      conversationId: acc.body.conversationId,
      recipientDeviceId: 'dev_bob_1',
      ciphertext: 'abc',
      iv: 'def',
      signature: 'ghi',
      sentAt: Date.now(),
      kind: 'msg',
    };
    await json('/api/envelopes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope: env }),
    });
    await json('/api/envelopes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope: env }),
    });

    // 7. Wait for state flush, restart server, verify persistence!
    await new Promise((r) => setTimeout(r, 600));
    await stopServer(proc);
    proc = await startServer(dataDir);

    const pending = await json('/api/envelopes', {
      headers: { Authorization: `Bearer ${tokB}` },
    });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.envelopes.length, 1);
    assert.equal(pending.body.envelopes[0].id, 'msg_test_1');

    // 8. ACK removes envelope
    await json('/api/envelopes/ack', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelopeIds: ['msg_test_1'] }),
    });
    const afterAck = await json('/api/envelopes', {
      headers: { Authorization: `Bearer ${tokB}` },
    });
    assert.equal(afterAck.body.envelopes.length, 0);
  } finally {
    await stopServer(proc);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
