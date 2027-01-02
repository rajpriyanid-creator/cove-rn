/**
 * Real integration & unit tests for Phase 2 relay features:
 * - Push token registration & cleanup
 * - Presence privacy (lastSeenAt masking)
 * - 45s offline encrypted call signal buffer & immediate delivery on wake
 * - FCM sender zero-content guard
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { FcmPushSender } from './push.js';

const RELAY_ENTRY = path.resolve(process.cwd(), 'server.js');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function makeIdentity() {
  const ecdh = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsa = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdhPublicJwk = ecdh.publicKey.export({ format: 'jwk' });
  const ecdsaPublicJwk = ecdsa.publicKey.export({ format: 'jwk' });
  const canon = (j) => JSON.stringify({ kty: j.kty, crv: j.crv, x: j.x, y: j.y });
  const hex = sha256(`${canon(ecdhPublicJwk)}|${canon(ecdsaPublicJwk)}`);
  const fp = Array.from({ length: 6 }, (_, i) => String(parseInt(hex.slice(i * 6, i * 6 + 6), 16) % 100000).padStart(5, '0')).join(' ');
  return {
    ecdsa,
    publicKeys: {
      ecdhPublicJwk: { kty: 'EC', crv: 'P-256', x: ecdhPublicJwk.x, y: ecdhPublicJwk.y, ext: true, key_ops: [] },
      ecdsaPublicJwk: { kty: 'EC', crv: 'P-256', x: ecdsaPublicJwk.x, y: ecdsaPublicJwk.y, ext: true, key_ops: ['verify'] },
      fingerprint: fp,
    },
  };
}

function signReg(id, deviceId, nonce, timestamp) {
  const canon = (j) => JSON.stringify({ kty: j.kty, crv: j.crv, x: j.x, y: j.y });
  const hash = sha256(`${canon(id.publicKeys.ecdhPublicJwk)}|${canon(id.publicKeys.ecdsaPublicJwk)}`);
  return crypto.sign('sha256', Buffer.from(`cove-reg-v1|${nonce}|${timestamp}|${deviceId}|${hash}`), {
    key: id.ecdsa.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64');
}

async function startRelay() {
  const port = 36000 + Math.floor(Math.random() * 12000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-p2-'));
  const child = spawn(process.execPath, [RELAY_ENTRY], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) {
        return {
          baseUrl,
          wsUrl,
          async stop() {
            if (child.exitCode !== null || child.signalCode !== null) return;
            await new Promise((resolve) => {
              child.once('exit', resolve);
              child.kill('SIGTERM');
            });
          },
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill('SIGKILL');
  throw new Error('Relay start timeout');
}

async function reg(baseUrl, deviceId) {
  const id = makeIdentity();
  const n = await (await fetch(`${baseUrl}/api/auth/nonce?deviceId=${deviceId}`)).json();
  const r = await fetch(`${baseUrl}/api/devices/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId,
      publicKeys: id.publicKeys,
      nonce: n.nonce,
      timestamp: n.serverTime,
      signature: signReg(id, deviceId, n.nonce, n.serverTime),
    }),
  });
  return (await r.json()).authToken;
}

function connectWs(wsUrl, deviceId, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', deviceId, token })));
    ws.on('error', reject);
    const t = setInterval(() => {
      if (msgs.some((m) => m.type === 'auth:ok')) {
        clearInterval(t);
        resolve({ ws, msgs });
      }
    }, 20);
  });
}

test('FcmPushSender stays disabled without config and rejects arbitrary event types', async () => {
  const disabled = new FcmPushSender('');
  assert.equal(disabled.enabled, false);
  const res = await disabled.sendWakePush('tok_abc', 'new_message');
  assert.equal(res.sent, false);

  const dummy = new FcmPushSender(JSON.stringify({
    project_id: 'demo',
    client_email: 'a@b.c',
    private_key: 'pem',
  }));
  assert.equal(dummy.enabled, true);
  const bad = await dummy.sendWakePush('tok_abc', 'plaintext_message');
  assert.equal(bad.reason, 'invalid_event');
});

test('Phase 2 relay: push token, last-seen privacy, and 45s offline call signal buffering', async () => {
  const relay = await startRelay();
  try {
    const tokA = await reg(relay.baseUrl, 'dev_p2_alice');
    const tokB = await reg(relay.baseUrl, 'dev_p2_bobby');

    // Pair A and B
    const inv = await (await fetch(`${relay.baseUrl}/api/pairing/invite`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}` },
    })).json();
    const acc = await (await fetch(`${relay.baseUrl}/api/pairing/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: inv.code }),
    })).json();
    const convId = acc.conversationId;

    // Push token registration
    const pt = await fetch(`${relay.baseUrl}/api/devices/push-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'fcm_fake_device_token_123' }),
    });
    assert.equal(pt.status, 200);

    // Presence privacy hides lastSeenAt from peer
    await fetch(`${relay.baseUrl}/api/devices/presence-privacy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ showLastSeen: false }),
    });
    const peers = await (await fetch(`${relay.baseUrl}/api/peers`, {
      headers: { Authorization: `Bearer ${tokA}` },
    })).json();
    assert.equal(peers.peers[0].lastSeenAt, null);

    // Alice sends encrypted call offer while Bobby is offline
    const sockA = await connectWs(relay.wsUrl, 'dev_p2_alice', tokA);
    const sigEnv = {
      v: 2,
      id: 'sig_wake_01',
      conversationId: convId,
      senderDeviceId: 'dev_p2_alice',
      recipientDeviceId: 'dev_p2_bobby',
      ciphertext: Buffer.from('encrypted-sdp-offer-payload').toString('base64'),
      iv: crypto.randomBytes(12).toString('base64'),
      signature: crypto.randomBytes(64).toString('base64'),
      sentAt: Date.now(),
      expiresAt: Date.now() + 45_000,
      kind: 'signal',
    };
    sockA.ws.send(JSON.stringify({ type: 'signal', toDeviceId: 'dev_p2_bobby', envelope: sigEnv }));
    await new Promise((r) => setTimeout(r, 150));

    // Bobby wakes up and connects — buffered encrypted signal arrives immediately
    const sockB = await connectWs(relay.wsUrl, 'dev_p2_bobby', tokB);
    await new Promise((r) => setTimeout(r, 150));
    const got = sockB.msgs.find((m) => m.type === 'signal' && m.envelope?.id === 'sig_wake_01');
    assert.ok(got, 'Buffered offline call signal was not delivered on wake');

    sockA.ws.close();
    sockB.ws.close();
  } finally {
    await relay.stop();
  }
});
