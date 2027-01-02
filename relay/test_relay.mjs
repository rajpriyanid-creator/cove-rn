/**
 * Real integration test suite for Cove zero-knowledge relay (Phase 1 security & durability).
 * Tests run against real HTTP/WS relay instances on ephemeral ports with real P-256 ECDSA keys
 * and isolated temp data directories (never mocks crypto or HTTP).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const RELAY_ENTRY = path.resolve(process.cwd(), 'server.js');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cove-relay-test-'));
}

function generateP256Identity() {
  const ecdh = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsa = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdhPublicJwk = ecdh.publicKey.export({ format: 'jwk' });
  const ecdsaPublicJwk = ecdsa.publicKey.export({ format: 'jwk' });
  const canon = (j) => JSON.stringify({ kty: j.kty, crv: j.crv, x: j.x, y: j.y });
  const hex = sha256(`${canon(ecdhPublicJwk)}|${canon(ecdsaPublicJwk)}`);
  const groups = [];
  for (let i = 0; i < 6; i++) {
    groups.push(String(parseInt(hex.slice(i * 6, i * 6 + 6), 16) % 100000).padStart(5, '0'));
  }
  return {
    ecdh,
    ecdsa,
    publicKeys: {
      ecdhPublicJwk: { kty: 'EC', crv: 'P-256', x: ecdhPublicJwk.x, y: ecdhPublicJwk.y, ext: true, key_ops: [] },
      ecdsaPublicJwk: { kty: 'EC', crv: 'P-256', x: ecdsaPublicJwk.x, y: ecdsaPublicJwk.y, ext: true, key_ops: ['verify'] },
      fingerprint: groups.join(' '),
    },
  };
}

function signRegistration(identity, { deviceId, nonce, timestamp }) {
  const canon = (j) => JSON.stringify({ kty: j.kty, crv: j.crv, x: j.x, y: j.y });
  const bundleHash = sha256(`${canon(identity.publicKeys.ecdhPublicJwk)}|${canon(identity.publicKeys.ecdsaPublicJwk)}`);
  const msg = Buffer.from(`cove-reg-v1|${nonce}|${timestamp}|${deviceId}|${bundleHash}`, 'utf8');
  return crypto.sign('sha256', msg, { key: identity.ecdsa.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
}

function convIdFor(a, b) {
  return `conv_${sha256([a, b].sort().join(':')).slice(0, 24)}`;
}

async function startRelay(extraEnv = {}, dataDir = makeTempDir()) {
  const port = 35000 + Math.floor(Math.random() * 15000);
  const child = spawn(process.execPath, [RELAY_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      ...extraEnv,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Relay exited early (${child.exitCode}): ${stderr}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) {
        return {
          port,
          baseUrl,
          wsUrl,
          dataDir,
          getStderr: () => stderr,
          isAlive: () => child.exitCode === null,
          async stop(signal = 'SIGTERM') {
            if (child.exitCode !== null || child.signalCode !== null) return;
            await new Promise((resolve) => {
              child.once('exit', resolve);
              child.kill(signal);
            });
          },
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill('SIGKILL');
  throw new Error(`Relay health timeout: ${stderr}`);
}

async function reqJson(baseUrl, pathName, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${pathName}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function registerWithPoP(baseUrl, deviceId, identity, extraHeaders = {}) {
  const nonceRes = await reqJson(baseUrl, `/api/auth/nonce?deviceId=${encodeURIComponent(deviceId)}`, {
    headers: extraHeaders,
  });
  assert.equal(nonceRes.status, 200, `nonce failed: ${nonceRes.text}`);
  const { nonce, serverTime } = nonceRes.json;
  const timestamp = serverTime ?? Date.now();
  const signature = signRegistration(identity, { deviceId, nonce, timestamp });
  return {
    nonce,
    timestamp,
    signature,
    res: await reqJson(baseUrl, '/api/devices/register', {
      method: 'POST',
      headers: extraHeaders,
      body: { deviceId, publicKeys: identity.publicKeys, nonce, timestamp, signature },
    }),
  };
}

async function openWs(wsUrl, deviceId, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages = [];
    ws.on('message', (data) => {
      try {
        messages.push(JSON.parse(String(data)));
      } catch {}
    });
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', deviceId, token }));
    });
    ws.on('error', reject);
    const check = setInterval(() => {
      const ok = messages.find((m) => m.type === 'auth:ok');
      const err = messages.find((m) => m.type === 'auth:error');
      if (ok) {
        clearInterval(check);
        resolve({ ws, messages });
      } else if (err) {
        clearInterval(check);
        ws.close();
        reject(new Error(`WS auth error: ${err.error}`));
      }
    }, 20);
    setTimeout(() => {
      clearInterval(check);
      try { ws.close(); } catch {}
      reject(new Error('WS auth timeout'));
    }, 4000);
  });
}

async function pairTwo(baseUrl, idA = 'dev_alice_01', idB = 'dev_bobby_02', extraHeaders = {}) {
  const a = generateP256Identity();
  const b = generateP256Identity();
  const regA = await registerWithPoP(baseUrl, idA, a, extraHeaders);
  const regB = await registerWithPoP(baseUrl, idB, b, extraHeaders);
  assert.equal(regA.res.status, 200);
  assert.equal(regB.res.status, 200);
  const tokA = regA.res.json.authToken;
  const tokB = regB.res.json.authToken;
  const inv = await reqJson(baseUrl, '/api/pairing/invite', { method: 'POST', token: tokA });
  assert.equal(inv.status, 200);
  assert.ok(inv.json.code.length >= 8, `Expected invite code >= 8 chars, got ${inv.json.code}`);
  const acc = await reqJson(baseUrl, '/api/pairing/accept', {
    method: 'POST',
    token: tokB,
    body: { code: inv.json.code },
  });
  assert.equal(acc.status, 200);
  return { a, b, idA, idB, tokA, tokB, convId: acc.json.conversationId };
}

function makeEnvelope({ id, sender, recipient, convId, kind = 'msg', expiresAt = Date.now() + 60_000 }) {
  return {
    v: 2,
    id,
    conversationId: convId,
    senderDeviceId: sender,
    recipientDeviceId: recipient,
    ciphertext: Buffer.from('ciphertext-payload').toString('base64'),
    iv: crypto.randomBytes(12).toString('base64'),
    signature: crypto.randomBytes(64).toString('base64'),
    sentAt: Date.now(),
    expiresAt,
    kind,
  };
}

test('1.1 Device registration enforces single-use nonce + ECDSA PoP and blocks takeover', async () => {
  const relay = await startRelay({ RATE_LIMIT_REGISTER_PER_MIN: '30' });
  try {
    const victim = generateP256Identity();
    const attacker = generateP256Identity();
    const deviceId = 'dev_victim_001';

    // Register victim legitimately
    const leg = await registerWithPoP(relay.baseUrl, deviceId, victim);
    assert.equal(leg.res.status, 200);
    assert.ok(leg.res.json.authToken);

    // 1. Omitted fingerprint + attacker keys
    const n1 = await reqJson(relay.baseUrl, `/api/auth/nonce?deviceId=${deviceId}`);
    const attackerKeysNoFp = { ...attacker.publicKeys };
    delete attackerKeysNoFp.fingerprint;
    const omitFp = await reqJson(relay.baseUrl, '/api/devices/register', {
      method: 'POST',
      body: {
        deviceId,
        publicKeys: attackerKeysNoFp,
        nonce: n1.json.nonce,
        timestamp: n1.json.serverTime,
        signature: signRegistration(attacker, { deviceId, nonce: n1.json.nonce, timestamp: n1.json.serverTime }),
      },
    });
    assert.ok([401, 403, 409].includes(omitFp.status), `Omitted fp bypass returned ${omitFp.status}`);

    // 2. Spoofed victim fingerprint + attacker keys
    const n2 = await reqJson(relay.baseUrl, `/api/auth/nonce?deviceId=${deviceId}`);
    const spoofFp = await reqJson(relay.baseUrl, '/api/devices/register', {
      method: 'POST',
      body: {
        deviceId,
        publicKeys: { ...attacker.publicKeys, fingerprint: victim.publicKeys.fingerprint },
        nonce: n2.json.nonce,
        timestamp: n2.json.serverTime,
        signature: signRegistration(attacker, { deviceId, nonce: n2.json.nonce, timestamp: n2.json.serverTime }),
      },
    });
    assert.ok([400, 401, 403, 409].includes(spoofFp.status), `Spoofed fp returned ${spoofFp.status}`);

    // 3. Copied victim exact publicKeys without valid PoP signature
    const n3 = await reqJson(relay.baseUrl, `/api/auth/nonce?deviceId=${deviceId}`);
    const copiedNoPoP = await reqJson(relay.baseUrl, '/api/devices/register', {
      method: 'POST',
      body: {
        deviceId,
        publicKeys: victim.publicKeys,
        nonce: n3.json.nonce,
        timestamp: n3.json.serverTime,
        signature: Buffer.alloc(64, 1).toString('base64'),
      },
    });
    assert.ok([401, 403].includes(copiedNoPoP.status), `Copied keys w/o PoP returned ${copiedNoPoP.status}`);

    // 4. Replayed nonce with victim's own signature
    const replay = await reqJson(relay.baseUrl, '/api/devices/register', {
      method: 'POST',
      body: {
        deviceId,
        publicKeys: victim.publicKeys,
        nonce: leg.nonce,
        timestamp: leg.timestamp,
        signature: leg.signature,
      },
    });
    assert.ok([401, 403].includes(replay.status), `Replayed nonce returned ${replay.status}`);

    // 5. Invalid non-P-256 JWK
    const badJwk = await reqJson(relay.baseUrl, '/api/devices/register', {
      method: 'POST',
      body: {
        deviceId: 'dev_badjwk_01',
        publicKeys: {
          ecdhPublicJwk: { kty: 'EC', crv: 'P-384', x: 'aa', y: 'bb' },
          ecdsaPublicJwk: { kty: 'EC', crv: 'P-256', x: 'aa', y: 'bb' },
        },
        nonce: n3.json.nonce,
        timestamp: n3.json.serverTime,
        signature: 'AAAA',
      },
    });
    assert.equal(badJwk.status, 400);

    // 6. Legitimate re-registration with fresh nonce & victim's PoP succeeds
    const reReg = await registerWithPoP(relay.baseUrl, deviceId, victim);
    assert.equal(reReg.res.status, 200);
    assert.notEqual(reReg.res.json.authToken, leg.res.json.authToken);
  } finally {
    await relay.stop();
  }
});

test('1.2 Plaintext WS call signals are rejected; encrypted signed signal envelope is forwarded', async () => {
  const relay = await startRelay();
  try {
    const { idA, idB, tokA, tokB, convId } = await pairTwo(relay.baseUrl);
    const sockA = await openWs(relay.wsUrl, idA, tokA);
    const sockB = await openWs(relay.wsUrl, idB, tokB);

    // Plaintext SDP offer must be rejected and NOT delivered to B
    sockA.ws.send(JSON.stringify({
      type: 'signal',
      toDeviceId: idB,
      signal: { type: 'call:offer', callId: 'call_1', callType: 'video', sdp: { type: 'offer', sdp: 'v=0\r\n' } },
    }));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sockB.messages.filter((m) => m.type === 'signal').length, 0, 'Plaintext signal leaked!');
    assert.ok(sockA.messages.some((m) => m.type === 'signal:error'), 'Sender should receive signal:error');

    // Encrypted signed signal envelope must be forwarded without exposing SDP
    const sigEnv = makeEnvelope({
      id: 'sig_0001',
      sender: idA,
      recipient: idB,
      convId,
      kind: 'signal',
      expiresAt: Date.now() + 30_000,
    });
    sockA.ws.send(JSON.stringify({ type: 'signal', toDeviceId: idB, envelope: sigEnv }));
    await new Promise((r) => setTimeout(r, 150));
    const delivered = sockB.messages.find((m) => m.type === 'signal' && m.envelope?.id === 'sig_0001');
    assert.ok(delivered, 'Encrypted signal envelope not delivered');
    assert.equal(delivered.envelope.ciphertext, sigEnv.ciphertext);
    assert.equal(delivered.signal, undefined);

    sockA.ws.close();
    sockB.ws.close();
  } finally {
    await relay.stop();
  }
});

test('1.3 Restart persists devices, pairings, queued envelopes, invites, and scoped ACKs; corrupt file fails closed', async () => {
  const dir = makeTempDir();
  const r1 = await startRelay({}, dir);
  let convId;
  let tokA;
  let tokB;
  let invCode;
  try {
    const pair = await pairTwo(r1.baseUrl, 'dev_persist_a', 'dev_persist_b');
    convId = pair.convId;
    tokA = pair.tokA;
    tokB = pair.tokB;

    const env = makeEnvelope({ id: 'env_persist_1', sender: pair.idA, recipient: pair.idB, convId });
    const sendRes = await reqJson(r1.baseUrl, '/api/envelopes', {
      method: 'POST',
      token: tokA,
      body: { envelope: env },
    });
    assert.equal(sendRes.status, 200);

    // Also create a pending invite before SIGTERM
    const inv = await reqJson(r1.baseUrl, '/api/pairing/invite', { method: 'POST', token: tokA });
    invCode = inv.json.code;

    // Immediate SIGTERM (before 400ms debounce timer) must still flush
    await r1.stop('SIGTERM');

    const r2 = await startRelay({}, dir);
    try {
      const peers = await reqJson(r2.baseUrl, '/api/peers', { token: tokB });
      assert.equal(peers.status, 200);
      assert.equal(peers.json.peers.length, 1);

      const pending = await reqJson(r2.baseUrl, '/api/envelopes', { token: tokB });
      assert.equal(pending.status, 200);
      assert.ok(pending.json.envelopes.some((e) => e.id === 'env_persist_1'));

      // ACK and restart again — dedup cache must survive
      const ackRes = await reqJson(r2.baseUrl, '/api/envelopes/ack', {
        method: 'POST',
        token: tokB,
        body: { envelopeIds: ['env_persist_1'] },
      });
      assert.equal(ackRes.status, 200);

      // Invites survive restart (self-accept fails with 400, not 404)
      const selfInv = await reqJson(r2.baseUrl, '/api/pairing/accept', {
        method: 'POST',
        token: tokA,
        body: { code: invCode },
      });
      assert.equal(selfInv.status, 400);
      await r2.stop('SIGTERM');

      const r3 = await startRelay({}, dir);
      try {
        const dup = await reqJson(r3.baseUrl, '/api/envelopes', {
          method: 'POST',
          token: tokA,
          body: { envelope: env },
        });
        assert.equal(dup.json.stored, false);
        assert.equal(dup.json.duplicate, true);
      } finally {
        await r3.stop();
      }
    } finally {
      await r2.stop();
    }
  } finally {
    await r1.stop();
  }

  // Corrupt state file must fail startup instead of wiping disk
  const corruptDir = makeTempDir();
  fs.writeFileSync(path.join(corruptDir, 'relay_state.json'), '{not-valid-json', 'utf8');
  await assert.rejects(() => startRelay({}, corruptDir), /exited early|timeout/);
});

test('1.10 WS null JSON does not crash server; duplicate auth & malformed envelopes rejected', async () => {
  const relay = await startRelay();
  try {
    const { idA, idB, tokA, tokB, convId } = await pairTwo(relay.baseUrl, 'dev_ws_a001', 'dev_ws_b002');
    const sock = await openWs(relay.wsUrl, idA, tokA);

    // Send poison non-object JSON payloads
    for (const raw of ['null', '[]', '123', '"hello"', '{bad']) {
      sock.ws.send(raw);
    }
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(relay.isAlive(), true, 'Relay crashed on non-object WS JSON!');
    const health = await reqJson(relay.baseUrl, '/api/health');
    assert.equal(health.status, 200);

    // Security headers present
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('cache-control'), 'no-store');

    // Duplicate auth on same socket rejected
    sock.ws.send(JSON.stringify({ type: 'auth', deviceId: idB, token: tokB }));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(sock.messages.some((m) => m.type === 'auth:error'));

    // Malformed / bad expiresAt / mass-assignment / wrong conversationId rejected
    const badPast = await reqJson(relay.baseUrl, '/api/envelopes', {
      method: 'POST',
      token: tokA,
      body: { envelope: makeEnvelope({ id: 'exp_past', sender: idA, recipient: idB, convId, expiresAt: Date.now() - 1000 }) },
    });
    assert.equal(badPast.status, 400);

    const badZero = await reqJson(relay.baseUrl, '/api/envelopes', {
      method: 'POST',
      token: tokA,
      body: { envelope: makeEnvelope({ id: 'exp_zero', sender: idA, recipient: idB, convId, expiresAt: 0 }) },
    });
    assert.equal(badZero.status, 400);

    const badConv = await reqJson(relay.baseUrl, '/api/envelopes', {
      method: 'POST',
      token: tokA,
      body: { envelope: makeEnvelope({ id: 'bad_conv', sender: idA, recipient: idB, convId: 'conv_wrong' }) },
    });
    assert.equal(badConv.status, 400);

    const badAck = await reqJson(relay.baseUrl, '/api/envelopes/ack', {
      method: 'POST',
      token: tokA,
      body: { envelopeIds: [123, null] },
    });
    assert.equal(badAck.status, 400);

    // Extra fields stripped (no mass assignment)
    const cleanEnv = {
      ...makeEnvelope({ id: 'strip_01', sender: idA, recipient: idB, convId }),
      __proto__x: 'evil',
      injectedField: 'should-not-persist',
    };
    const okSend = await reqJson(relay.baseUrl, '/api/envelopes', {
      method: 'POST',
      token: tokA,
      body: { envelope: cleanEnv },
    });
    assert.equal(okSend.status, 200);
    const fetched = await reqJson(relay.baseUrl, '/api/envelopes', { token: tokB });
    const stored = fetched.json.envelopes.find((e) => e.id === 'strip_01');
    assert.ok(stored);
    assert.equal(stored.injectedField, undefined);

    sock.ws.close();
  } finally {
    await relay.stop();
  }
});

test('1.10 Queue full returns 429 without dropping oldest; ACK dedup is recipient-scoped', async () => {
  const relay = await startRelay({ MAX_ENVELOPES_PER_DEVICE: '3', RATE_LIMIT_ENVELOPES_PER_MIN: '50' });
  try {
    const p1 = await pairTwo(relay.baseUrl, 'dev_q_a001', 'dev_q_b002');
    const p2 = await pairTwo(relay.baseUrl, 'dev_q_c003', 'dev_q_d004');

    for (let i = 1; i <= 3; i++) {
      const r = await reqJson(relay.baseUrl, '/api/envelopes', {
        method: 'POST',
        token: p1.tokA,
        body: { envelope: makeEnvelope({ id: `q_msg_${i}`, sender: p1.idA, recipient: p1.idB, convId: p1.convId }) },
      });
      assert.equal(r.status, 200);
    }

    // 4th envelope must fail 429 and preserve q_msg_1
    const full = await reqJson(relay.baseUrl, '/api/envelopes', {
      method: 'POST',
      token: p1.tokA,
      body: { envelope: makeEnvelope({ id: 'q_msg_4', sender: p1.idA, recipient: p1.idB, convId: p1.convId }) },
    });
    assert.equal(full.status, 429);

    const pending = await reqJson(relay.baseUrl, '/api/envelopes', { token: p1.tokB });
    assert.deepEqual(pending.json.envelopes.map((e) => e.id), ['q_msg_1', 'q_msg_2', 'q_msg_3']);

    // ACK by B must NOT block D from receiving the same envelope ID
    await reqJson(relay.baseUrl, '/api/envelopes/ack', {
      method: 'POST',
      token: p1.tokB,
      body: { envelopeIds: ['q_msg_1'] },
    });
    const otherSend = await reqJson(relay.baseUrl, '/api/envelopes', {
      method: 'POST',
      token: p2.tokA,
      body: { envelope: makeEnvelope({ id: 'q_msg_1', sender: p2.idA, recipient: p2.idB, convId: p2.convId }) },
    });
    assert.equal(otherSend.status, 200);
    assert.equal(otherSend.json.stored, true);

    // Reject/quarantine stops poison pill from re-delivering
    const rej = await reqJson(relay.baseUrl, '/api/envelopes/reject', {
      method: 'POST',
      token: p1.tokB,
      body: { items: [{ id: 'q_msg_2', reason: 'BAD_SIGNATURE' }] },
    });
    assert.equal(rej.status, 200);
    const afterRej = await reqJson(relay.baseUrl, '/api/envelopes', { token: p1.tokB });
    assert.deepEqual(afterRej.json.envelopes.map((e) => e.id), ['q_msg_3']);
  } finally {
    await relay.stop();
  }
});

test('1.10 Blob ownership blocks overwrite, revoke deletes blobs, TURN returns short TTL', async () => {
  const relay = await startRelay({
    TURN_URL: 'turn:turn.example.com:3478',
    TURN_SECRET: 'test-coturn-hmac-secret',
    TURN_TTL_SECONDS: '300',
    MAX_BLOB_BYTES: '1024',
  });
  try {
    const p1 = await pairTwo(relay.baseUrl, 'dev_b_a001', 'dev_b_b002');
    const p2 = await pairTwo(relay.baseUrl, 'dev_b_c003', 'dev_b_d004');
    const blobId = 'blob_unique_0001';
    const payload = Buffer.from('encrypted-blob-bytes');

    const put1 = await fetch(`${relay.baseUrl}/api/media/${blobId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${p1.tokA}`, 'X-Recipient-Id': p1.idB, 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(put1.status, 200);

    // Attacker pair trying to overwrite same blobId gets 409
    const putAttacker = await fetch(`${relay.baseUrl}/api/media/${blobId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${p2.tokA}`, 'X-Recipient-Id': p2.idB, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('evil'),
    });
    assert.equal(putAttacker.status, 409);

    // Oversized blob rejected immediately with 413
    const tooBig = await fetch(`${relay.baseUrl}/api/media/blob_toobig_001`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${p1.tokA}`, 'X-Recipient-Id': p1.idB, 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(2048, 7),
    });
    assert.equal(tooBig.status, 413);

    // Short-lived per-device HMAC TURN credential
    const ice = await reqJson(relay.baseUrl, '/api/ice-servers', { token: p1.tokA });
    assert.equal(ice.status, 200);
    assert.equal(ice.headers.get('cache-control'), 'no-store');
    assert.equal(ice.json.hasTurn, true);
    assert.equal(ice.json.ttlSeconds, 300);
    const turn = ice.json.iceServers.find((s) => s.username);
    assert.ok(turn.username.endsWith(`:${p1.idA}`), `Expected device-bound TURN username, got ${turn.username}`);

    // Revoking pairing deletes pair's encrypted blobs so revoked peer cannot download
    const rev = await reqJson(relay.baseUrl, '/api/pairing/revoke', {
      method: 'POST',
      token: p1.tokA,
      body: { peerDeviceId: p1.idB },
    });
    assert.equal(rev.status, 200);
    const getAfterRevoke = await fetch(`${relay.baseUrl}/api/media/${blobId}`, {
      headers: { Authorization: `Bearer ${p1.tokB}` },
    });
    assert.ok([403, 404].includes(getAfterRevoke.status), `Revoked blob still readable: ${getAfterRevoke.status}`);
  } finally {
    await relay.stop();
  }
});

test('1.10 Registration secret gates open signups & rate limiter returns 429', async () => {
  const relay = await startRelay({
    REGISTRATION_SECRET: 'super-private-invite-key',
    RATE_LIMIT_REGISTER_PER_MIN: '2',
  });
  try {
    const id = generateP256Identity();
    const noSecret = await reqJson(relay.baseUrl, '/api/auth/nonce?deviceId=dev_priv_001');
    assert.equal(noSecret.status, 401);

    const ok1 = await registerWithPoP(relay.baseUrl, 'dev_priv_001', id, {
      'X-Registration-Secret': 'super-private-invite-key',
    });
    assert.equal(ok1.res.status, 200);

    const ok2 = await registerWithPoP(relay.baseUrl, 'dev_priv_002', generateP256Identity(), {
      'X-Registration-Secret': 'super-private-invite-key',
    });
    assert.equal(ok2.res.status, 200);

    const limited = await reqJson(relay.baseUrl, '/api/auth/nonce?deviceId=dev_priv_003', {
      headers: { 'X-Registration-Secret': 'super-private-invite-key' },
    });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
  } finally {
    await relay.stop();
  }
});
