// Relay network client: authenticated REST API, auto-reconnecting WebSocket,
// and chunked resumable encrypted media blob transfer with SHA-256 verification.

import type {
  AcceptInviteResponse,
  BlobMeta,
  CreateInviteResponse,
  EncryptedEnvelope,
  IceServerResponse,
  PeerInfo,
  PublicKeyBundle,
  RegisterDeviceResponse,
  SignalPayload,
  WsServerMessage,
} from '../../shared/protocol';

const CHUNK_SIZE = 256 * 1024; // 256 KB per resumable chunk

export interface AuthCreds {
  deviceId: string;
  authToken: string;
}

function authHeaders(creds: AuthCreds, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${creds.authToken}`,
    'X-Device-Id': creds.deviceId,
    ...(extra ?? {}),
  };
}

export async function checkRelayHealth(): Promise<{ ok: boolean; serverTime: number }> {
  const res = await fetch('/api/health');
  if (!res.ok) throw new Error(`Relay health failed (${res.status})`);
  return res.json();
}

export async function registerDevice(
  deviceId: string,
  publicKeys: PublicKeyBundle,
  existingToken?: string
): Promise<RegisterDeviceResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (existingToken) {
    headers.Authorization = `Bearer ${existingToken}`;
    headers['X-Device-Id'] = deviceId;
  }
  const res = await fetch('/api/devices/register', {
    method: 'POST',
    headers,
    body: JSON.stringify({ deviceId, publicKeys }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Registration failed' }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

export async function createPairingInvite(creds: AuthCreds): Promise<CreateInviteResponse> {
  const res = await fetch('/api/pairing/invite', {
    method: 'POST',
    headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Invite creation failed' }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

export async function acceptPairingInvite(creds: AuthCreds, code: string): Promise<AcceptInviteResponse> {
  const res = await fetch('/api/pairing/accept', {
    method: 'POST',
    headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ code }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Pairing failed' }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

export async function fetchPeers(creds: AuthCreds): Promise<Array<PeerInfo & { conversationId: string }>> {
  const res = await fetch('/api/peers', { headers: authHeaders(creds) });
  if (!res.ok) throw new Error(`Failed to fetch peers (${res.status})`);
  const data = await res.json();
  return data.peers ?? [];
}

export async function revokePeer(creds: AuthCreds, peerDeviceId: string): Promise<void> {
  const res = await fetch('/api/pairing/revoke', {
    method: 'POST',
    headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ peerDeviceId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Revoke failed' }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
}

export async function fetchQueuedEnvelopes(creds: AuthCreds): Promise<EncryptedEnvelope[]> {
  const res = await fetch('/api/envelopes', { headers: authHeaders(creds) });
  if (!res.ok) throw new Error(`Envelope fetch failed (${res.status})`);
  const data = await res.json();
  return data.envelopes ?? [];
}

export async function postEnvelopeHttp(creds: AuthCreds, envelope: EncryptedEnvelope): Promise<boolean> {
  const res = await fetch('/api/envelopes', {
    method: 'POST',
    headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ envelope }),
  });
  return res.ok;
}

export async function ackEnvelopesHttp(creds: AuthCreds, envelopeIds: string[]): Promise<void> {
  if (envelopeIds.length === 0) return;
  await fetch('/api/envelopes/ack', {
    method: 'POST',
    headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ envelopeIds }),
  });
}

export async function fetchIceServers(creds: AuthCreds): Promise<IceServerResponse> {
  const res = await fetch('/api/ice-servers', { headers: authHeaders(creds) });
  if (!res.ok) {
    return {
      iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
      hasTurn: false,
    };
  }
  return res.json();
}

// Chunked resumable encrypted media upload
export async function uploadEncryptedBlobChunked(params: {
  creds: AuthCreds;
  blobId: string;
  conversationId: string;
  recipientDeviceId: string;
  ciphertext: Uint8Array;
  ciphertextSha256: string;
  onProgress?: (bytesDone: number, totalBytes: number) => void;
  signal?: AbortSignal;
}): Promise<BlobMeta> {
  const { creds, blobId, conversationId, recipientDeviceId, ciphertext, ciphertextSha256, onProgress, signal } = params;
  const totalBytes = ciphertext.byteLength;
  const totalChunks = Math.max(1, Math.ceil(totalBytes / CHUNK_SIZE));

  const initRes = await fetch('/api/blobs/init', {
    method: 'POST',
    headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      blobId,
      conversationId,
      recipientDeviceId,
      totalBytes,
      chunkSize: CHUNK_SIZE,
      totalChunks,
      ciphertextSha256,
    }),
    signal,
  });
  if (!initRes.ok) {
    const err = await initRes.json().catch(() => ({ error: 'Blob init failed' }));
    throw new Error(err.error || `HTTP ${initRes.status}`);
  }
  const initData = (await initRes.json()) as { meta: BlobMeta };
  if (initData.meta.completed) {
    onProgress?.(totalBytes, totalBytes);
    return initData.meta;
  }

  const received = new Set<number>(initData.meta.receivedChunks);
  let bytesDone = 0;
  for (const idx of received) {
    const start = idx * CHUNK_SIZE;
    bytesDone += Math.min(CHUNK_SIZE, totalBytes - start);
  }
  onProgress?.(bytesDone, totalBytes);

  for (let i = 0; i < totalChunks; i++) {
    if (received.has(i)) continue;
    if (signal?.aborted) throw new DOMException('Upload aborted', 'AbortError');
    const start = i * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, totalBytes);
    const slice = ciphertext.subarray(start, end);

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`/api/blobs/${blobId}/chunk/${i}`, {
          method: 'PUT',
          headers: authHeaders(creds, { 'Content-Type': 'application/octet-stream' }),
          body: slice as BodyInit,
          signal,
        });
        if (!res.ok) throw new Error(`Chunk ${i} upload failed (${res.status})`);
        lastErr = null;
        break;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        lastErr = err instanceof Error ? err : new Error('Chunk upload error');
        await new Promise((r) => setTimeout(r, 300 * Math.pow(2, attempt) + Math.random() * 150));
      }
    }
    if (lastErr) throw lastErr;

    bytesDone += slice.byteLength;
    onProgress?.(bytesDone, totalBytes);
  }

  const doneRes = await fetch(`/api/blobs/${blobId}/complete`, {
    method: 'POST',
    headers: authHeaders(creds),
    signal,
  });
  if (!doneRes.ok) {
    const err = await doneRes.json().catch(() => ({ error: 'Blob assembly failed' }));
    throw new Error(err.error || `HTTP ${doneRes.status}`);
  }
  const doneData = (await doneRes.json()) as { meta: BlobMeta };
  return doneData.meta;
}

export async function downloadEncryptedBlob(params: {
  creds: AuthCreds;
  blobId: string;
  onProgress?: (bytesDone: number, totalBytes: number) => void;
  signal?: AbortSignal;
}): Promise<{ bytes: ArrayBuffer; sha256Header: string | null }> {
  const res = await fetch(`/api/blobs/${params.blobId}`, {
    headers: authHeaders(params.creds),
    signal: params.signal,
  });
  if (!res.ok) {
    throw new Error(`Blob download failed (${res.status})`);
  }
  const totalBytes = Number(res.headers.get('Content-Length') || 0);
  const sha256Header = res.headers.get('X-Ciphertext-Sha256');
  if (!res.body) {
    const bytes = await res.arrayBuffer();
    params.onProgress?.(bytes.byteLength, bytes.byteLength);
    return { bytes, sha256Header };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      params.onProgress?.(loaded, totalBytes || loaded);
    }
  }
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: merged.buffer, sha256Header };
}

export async function deleteRemoteBlob(creds: AuthCreds, blobId: string): Promise<void> {
  await fetch(`/api/blobs/${blobId}`, {
    method: 'DELETE',
    headers: authHeaders(creds),
  }).catch(() => undefined);
}

// Persistent auto-reconnecting WebSocket connection manager
export type WsListener = (msg: WsServerMessage) => void;
export type WsStatusListener = (connected: boolean) => void;

export class RelaySocket {
  private ws: WebSocket | null = null;
  private creds: AuthCreds | null = null;
  private listeners = new Set<WsListener>();
  private statusListeners = new Set<WsStatusListener>();
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private attempt = 0;
  private intentionalClose = false;
  public isConnected = false;

  connect(creds: AuthCreds): void {
    this.creds = creds;
    this.intentionalClose = false;
    this.openSocket();
  }

  disconnect(): void {
    this.intentionalClose = true;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    if (this.pingTimer) window.clearInterval(this.pingTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.setConnected(false);
  }

  onMessage(fn: WsListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatus(fn: WsStatusListener): () => void {
    this.statusListeners.add(fn);
    fn(this.isConnected);
    return () => this.statusListeners.delete(fn);
  }

  private setConnected(val: boolean): void {
    if (this.isConnected === val) return;
    this.isConnected = val;
    for (const fn of this.statusListeners) fn(val);
  }

  private openSocket(): void {
    if (!this.creds) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (!this.creds) return;
      ws.send(JSON.stringify({ type: 'auth', deviceId: this.creds.deviceId, token: this.creds.authToken }));
      this.pingTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 25000);
    };

    ws.onmessage = (ev) => {
      let msg: WsServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as WsServerMessage;
      } catch {
        return;
      }
      if (msg.type === 'auth:ok') {
        this.attempt = 0;
        this.setConnected(true);
      }
      for (const fn of this.listeners) fn(msg);
    };

    ws.onclose = () => {
      if (this.pingTimer) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.ws = null;
      this.setConnected(false);
      if (!this.intentionalClose && this.creds) {
        const delay = Math.min(15000, 1000 * Math.pow(1.6, this.attempt)) + Math.random() * 400;
        this.attempt += 1;
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  sendRaw(payload: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  sendEnvelope(envelope: EncryptedEnvelope): boolean {
    return this.sendRaw({ type: 'envelope:send', envelope });
  }

  ackEnvelopes(envelopeIds: string[]): void {
    if (envelopeIds.length === 0) return;
    this.sendRaw({ type: 'envelope:ack', envelopeIds });
  }

  sendTyping(toDeviceId: string, conversationId: string, isTyping: boolean): void {
    this.sendRaw({ type: 'typing', toDeviceId, conversationId, isTyping });
  }

  sendSignal(toDeviceId: string, signal: SignalPayload): boolean {
    return this.sendRaw({ type: 'signal', toDeviceId, signal });
  }
}

export const relaySocket = new RelaySocket();
