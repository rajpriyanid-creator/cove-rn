/**
 * Production Zero-Knowledge Relay REST + WebSocket client for Cove Android (Phase 1 hardened).
 * - Challenge-nonce ECDSA PoP device registration (+ optional X-Registration-Secret)
 * - E2EE signed call signaling envelopes (zero plaintext SDP/ICE)
 * - Recipient-scoped envelope quarantine/reject (stops poison-pill loops)
 * - Guaranteed ACK tracking with REST fallback
 */
import * as FileSystem from 'expo-file-system';
import type { EncryptedEnvelope, PublicKeyBundle } from './crypto';

export type { EncryptedEnvelope, PublicKeyBundle };

export type RelayConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface RelayHealth {
  ok: boolean;
  service?: string;
  serverTime?: number;
  storage?: string;
  blobStorage?: string;
}

export interface InviteResponse {
  code: string;
  inviteId: string;
  expiresAt: number;
}

export interface PeerResponse {
  deviceId: string;
  publicKeys: PublicKeyBundle;
  pairedAt: number;
  online?: boolean;
  lastSeenAt?: number | null;
}

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceServerResponse {
  iceServers: IceServerEntry[];
  hasTurn: boolean;
  ttlSeconds?: number | null;
  expiresAt?: number | null;
}

export type RejectReason =
  | 'BAD_SIGNATURE'
  | 'DECRYPT_FAIL'
  | 'SCHEMA_INVALID'
  | 'EXPIRED'
  | 'WRONG_RECIPIENT'
  | 'UNKNOWN_SENDER'
  | 'UNSUPPORTED_KIND';

export interface IceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type SignalPayload =
  | { type: 'call:offer'; callId: string; callType: 'audio' | 'video'; sdp: { type: string; sdp: string } }
  | { type: 'call:answer'; callId: string; sdp: { type: string; sdp: string } }
  | { type: 'call:ice'; callId: string; candidate: IceCandidatePayload }
  | { type: 'call:ringing' | 'call:decline' | 'call:busy' | 'call:hangup' | 'call:reconnect'; callId: string };

export interface RelayEventHandlers {
  onStateChange?: (state: RelayConnectionState) => void;
  onAuthError?: () => void;
  onEnvelope?: (envelope: EncryptedEnvelope) => void;
  onPeerPaired?: (peer: PeerResponse, conversationId: string) => void;
  onPeerRevoked?: (deviceId: string) => void;
  onTyping?: (fromDeviceId: string, isTyping: boolean) => void;
  onPresence?: (deviceId: string, online: boolean, lastSeenAt?: number | null) => void;
  onCallSignal?: (fromDeviceId: string, envelope: EncryptedEnvelope) => void;
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function toWsUrl(httpUrl: string): string {
  if (httpUrl.startsWith('https://')) {
    return `${httpUrl.replace(/^https:\/\//, 'wss://')}/ws`;
  }
  return `${httpUrl.replace(/^http:\/\//, 'ws://')}/ws`;
}

const FALLBACK_ICE: IceServerResponse = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
  ],
  hasTurn: false,
};

interface PendingAck {
  resolve: (v: { id: string; stored: boolean; duplicate?: boolean; deliveredLive: boolean }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CoveRelayClient {
  private serverUrl = '';
  private authToken = '';
  private deviceId = '';
  private registrationSecret = '';
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimeout: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimeout: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private manuallyClosed = false;
  private authBlocked = false;
  private state: RelayConnectionState = 'disconnected';
  private listeners = new Set<RelayEventHandlers>();
  private pendingAcks = new Map<string, PendingAck>();

  configure(config: {
    serverUrl: string;
    authToken: string;
    deviceId: string;
    registrationSecret?: string;
  }): void {
    const nextUrl = normalizeServerUrl(config.serverUrl);
    if (config.registrationSecret !== undefined) {
      this.registrationSecret = config.registrationSecret.trim();
    }
    const changed =
      nextUrl !== this.serverUrl ||
      config.authToken !== this.authToken ||
      config.deviceId !== this.deviceId;
    if (changed) {
      const oldWs = this.ws;
      this.ws = null;
      this.clearTimers();
      if (oldWs) {
        try {
          oldWs.close();
        } catch {}
      }
      this.serverUrl = nextUrl;
      this.authToken = config.authToken;
      this.deviceId = config.deviceId;
      this.authBlocked = false;
      this.reconnectAttempt = 0;
    }
  }

  subscribe(handlers: RelayEventHandlers): () => void {
    this.listeners.add(handlers);
    handlers.onStateChange?.(this.state);
    return () => {
      this.listeners.delete(handlers);
    };
  }

  get connectionState(): RelayConnectionState {
    return this.state;
  }

  get isRegistered(): boolean {
    return this.serverUrl.length > 0 && this.authToken.length > 0 && this.deviceId.length > 0;
  }

  authHeader(): Record<string, string> {
    return this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {};
  }

  mediaBlobUrl(blobId: string): string {
    return `${this.serverUrl}/api/media/${encodeURIComponent(blobId)}`;
  }

  private emitState(next: RelayConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const l of this.listeners) l.onStateChange?.(next);
  }

  private emitAuthError(): void {
    for (const l of this.listeners) l.onAuthError?.();
  }

  private headers(includeRegSecret = false): Record<string, string> {
    const base: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.authToken) base.Authorization = `Bearer ${this.authToken}`;
    if (includeRegSecret && this.registrationSecret) {
      base['X-Registration-Secret'] = this.registrationSecret;
    }
    return base;
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 12000): Promise<T> {
    if (!this.serverUrl) {
      throw new Error('Server URL not configured.');
    }
    const isRegEndpoint =
      path === '/api/devices/register' || path.startsWith('/api/auth/nonce');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.serverUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          ...this.headers(isRegEndpoint),
          ...((init.headers as Record<string, string> | undefined) ?? {}),
        },
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error('Server request timed out.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (
      response.status === 401 &&
      path !== '/api/devices/register' &&
      !path.startsWith('/api/auth/nonce')
    ) {
      this.emitAuthError();
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status}: ${detail || response.statusText}`);
    }
    return (await response.json()) as T;
  }

  async checkHealth(): Promise<RelayHealth> {
    return this.request<RelayHealth>('/api/health', { method: 'GET' });
  }

  async fetchAuthNonce(deviceId: string): Promise<{ nonce: string; serverTime: number; expiresAt: number }> {
    return this.request(`/api/auth/nonce?deviceId=${encodeURIComponent(deviceId)}`, { method: 'GET' });
  }

  async registerDevice(params: {
    deviceId: string;
    publicKeys: PublicKeyBundle;
    nonce: string;
    timestamp: number;
    signature: string;
  }): Promise<{ deviceId: string; authToken: string; serverTime: number }> {
    const result = await this.request<{ deviceId: string; authToken: string; serverTime: number }>(
      '/api/devices/register',
      {
        method: 'POST',
        body: JSON.stringify(params),
      },
    );
    this.deviceId = result.deviceId;
    this.authToken = result.authToken;
    this.authBlocked = false;
    return result;
  }

  async createInvite(): Promise<InviteResponse> {
    return this.request<InviteResponse>('/api/pairing/invite', { method: 'POST' });
  }

  async acceptInvite(code: string): Promise<{ peer: PeerResponse; conversationId: string }> {
    return this.request<{ peer: PeerResponse; conversationId: string }>('/api/pairing/accept', {
      method: 'POST',
      body: JSON.stringify({ code: code.trim().toUpperCase() }),
    });
  }

  async revokePairing(peerDeviceId: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/pairing/revoke', {
      method: 'POST',
      body: JSON.stringify({ peerDeviceId }),
    });
  }

  async fetchPeers(): Promise<PeerResponse[]> {
    const res = await this.request<{ peers: PeerResponse[] }>('/api/peers', { method: 'GET' });
    return res.peers ?? [];
  }

  async fetchIceServers(): Promise<IceServerResponse> {
    try {
      return await this.request<IceServerResponse>('/api/ice-servers', { method: 'GET' });
    } catch {
      return FALLBACK_ICE;
    }
  }

  async registerPushToken(token: string | null): Promise<void> {
    await this.request('/api/devices/push-token', {
      method: 'POST',
      body: JSON.stringify({ token: token ?? '' }),
    });
  }

  async updatePresencePrivacy(showLastSeen: boolean): Promise<void> {
    await this.request('/api/devices/presence-privacy', {
      method: 'POST',
      body: JSON.stringify({ showLastSeen }),
    });
  }

  async uploadMediaBlob(
    blobId: string,
    fileUri: string,
    recipientDeviceId: string,
    onProgress?: (fraction: number) => void,
    onCancelHandle?: (cancelFn: () => void) => void,
  ): Promise<void> {
    const task = FileSystem.createUploadTask(
      this.mediaBlobUrl(blobId),
      fileUri,
      {
        httpMethod: 'PUT',
        uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
        headers: {
          ...this.authHeader(),
          'Content-Type': 'application/octet-stream',
          'X-Recipient-Id': recipientDeviceId,
        },
      },
      (progress) => {
        if (onProgress && progress.totalBytesExpectedToSend > 0) {
          onProgress(
            Math.min(1, progress.totalBytesSent / progress.totalBytesExpectedToSend),
          );
        }
      },
    );
    if (onCancelHandle) {
      onCancelHandle(() => {
        task.cancelAsync().catch(() => {});
      });
    }
    const res = await task.uploadAsync();
    if (!res) {
      throw new Error('Upload cancelled');
    }
    if (res.status === 401) {
      this.emitAuthError();
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Upload failed (${res.status}): ${res.body || 'error'}`);
    }
  }

  async deleteMediaBlob(blobId: string): Promise<void> {
    try {
      await this.request(`/api/media/${encodeURIComponent(blobId)}`, { method: 'DELETE' });
    } catch (err) {
      // 404 means already deleted/expired
      if (err instanceof Error && err.message.startsWith('HTTP 404:')) return;
      throw err;
    }
  }

  async sendEnvelope(
    envelope: EncryptedEnvelope,
  ): Promise<{ id: string; stored: boolean; duplicate?: boolean; deliveredLive: boolean }> {
    const activeWs = this.ws;
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingAcks.delete(envelope.id);
          this.request<{ id: string; stored: boolean; duplicate?: boolean; deliveredLive: boolean }>(
            '/api/envelopes',
            {
              method: 'POST',
              body: JSON.stringify({ envelope }),
            },
          )
            .then(resolve)
            .catch(reject);
        }, 7000);

        this.pendingAcks.set(envelope.id, { resolve, reject, timer });
        try {
          activeWs.send(JSON.stringify({ type: 'envelope:send', envelope }));
        } catch (err) {
          clearTimeout(timer);
          this.pendingAcks.delete(envelope.id);
          reject(err instanceof Error ? err : new Error('WebSocket send failed'));
        }
      });
    }

    return this.request<{ id: string; stored: boolean; duplicate?: boolean; deliveredLive: boolean }>(
      '/api/envelopes',
      {
        method: 'POST',
        body: JSON.stringify({ envelope }),
      },
    );
  }

  async fetchPendingEnvelopes(): Promise<EncryptedEnvelope[]> {
    const res = await this.request<{ envelopes: EncryptedEnvelope[] }>('/api/envelopes', {
      method: 'GET',
    });
    return res.envelopes ?? [];
  }

  async ackEnvelopes(envelopeIds: string[]): Promise<void> {
    if (envelopeIds.length === 0) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'envelope:ack', envelopeIds }));
        return;
      } catch {
        // Fallback to REST below
      }
    }
    await this.request('/api/envelopes/ack', {
      method: 'POST',
      body: JSON.stringify({ envelopeIds }),
    });
  }

  async rejectEnvelopes(items: { id: string; reason: RejectReason }[]): Promise<void> {
    if (items.length === 0) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'envelope:reject', items }));
        return;
      } catch {
        // Fallback to REST below
      }
    }
    await this.request('/api/envelopes/reject', {
      method: 'POST',
      body: JSON.stringify({ items }),
    });
  }

  connect(): void {
    if (!this.serverUrl || !this.authToken || !this.deviceId || this.authBlocked) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.manuallyClosed = false;
    this.clearTimers();
    this.emitState('connecting');

    try {
      const ws = new WebSocket(toWsUrl(this.serverUrl));
      this.ws = ws;

      // Handshake timeout: replace stuck CONNECTING sockets cleanly within 10s
      this.connectTimeout = setTimeout(() => {
        if (this.ws === ws && this.state !== 'connected') {
          this.ws = null;
          try {
            ws.close();
          } catch {}
          this.emitState('disconnected');
          if (!this.manuallyClosed && !this.authBlocked) this.scheduleReconnect();
        }
      }, 10000);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        ws.send(
          JSON.stringify({
            type: 'auth',
            deviceId: this.deviceId,
            token: this.authToken,
          }),
        );
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) return;
        try {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'auth:ok') {
            if (this.connectTimeout) {
              clearTimeout(this.connectTimeout);
              this.connectTimeout = null;
            }
            this.reconnectAttempt = 0;
            this.authBlocked = false;
            this.emitState('connected');
            const peerOnline = (msg.peerOnline as Record<string, boolean>) ?? {};
            for (const [devId, online] of Object.entries(peerOnline)) {
              for (const l of this.listeners) l.onPresence?.(devId, Boolean(online), null);
            }
            this.clearPing();
            this.pingTimer = setInterval(() => {
              if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
                try {
                  ws.send(JSON.stringify({ type: 'ping' }));
                  if (this.pongTimeout) clearTimeout(this.pongTimeout);
                  this.pongTimeout = setTimeout(() => {
                    if (this.ws === ws) {
                      try {
                        ws.close();
                      } catch {}
                    }
                  }, 12000);
                } catch {}
              }
            }, 25000);
          } else if (msg.type === 'pong') {
            if (this.pongTimeout) {
              clearTimeout(this.pongTimeout);
              this.pongTimeout = null;
            }
          } else if (msg.type === 'auth:error') {
            this.authBlocked = true;
            this.emitState('disconnected');
            this.emitAuthError();
          } else if (msg.type === 'envelope:sent' && typeof msg.id === 'string') {
            const p = this.pendingAcks.get(msg.id);
            if (p) {
              clearTimeout(p.timer);
              this.pendingAcks.delete(msg.id);
              p.resolve({
                id: msg.id,
                stored: Boolean(msg.stored),
                duplicate: Boolean(msg.duplicate),
                deliveredLive: Boolean(msg.deliveredLive),
              });
            }
          } else if (msg.type === 'envelope:error' && typeof msg.id === 'string') {
            const p = this.pendingAcks.get(msg.id);
            if (p) {
              clearTimeout(p.timer);
              this.pendingAcks.delete(msg.id);
              p.reject(new Error(String(msg.error || 'Envelope rejected')));
            }
          } else if (msg.type === 'envelope:new' && msg.envelope) {
            const env = msg.envelope as EncryptedEnvelope;
            for (const l of this.listeners) l.onEnvelope?.(env);
          } else if (msg.type === 'peer:paired' && msg.peer && typeof msg.conversationId === 'string') {
            const peer = msg.peer as PeerResponse;
            for (const l of this.listeners) l.onPeerPaired?.(peer, msg.conversationId as string);
          } else if (msg.type === 'peer:revoked' && typeof msg.deviceId === 'string') {
            for (const l of this.listeners) l.onPeerRevoked?.(msg.deviceId as string);
          } else if (msg.type === 'typing' && typeof msg.fromDeviceId === 'string') {
            for (const l of this.listeners) l.onTyping?.(msg.fromDeviceId as string, Boolean(msg.isTyping));
          } else if (msg.type === 'presence' && typeof msg.deviceId === 'string') {
            for (const l of this.listeners) {
              l.onPresence?.(
                msg.deviceId as string,
                Boolean(msg.online),
                typeof msg.lastSeenAt === 'number' ? msg.lastSeenAt : null,
              );
            }
          } else if (msg.type === 'signal' && typeof msg.fromDeviceId === 'string' && msg.envelope) {
            for (const l of this.listeners) {
              l.onCallSignal?.(msg.fromDeviceId as string, msg.envelope as EncryptedEnvelope);
            }
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.emitState('disconnected');
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.clearPing();
        this.emitState('disconnected');
        if (!this.manuallyClosed && !this.authBlocked) {
          this.scheduleReconnect();
        }
      };
    } catch {
      this.emitState('disconnected');
      if (!this.manuallyClosed && !this.authBlocked) {
        this.scheduleReconnect();
      }
    }
  }

  sendTyping(recipientDeviceId: string, conversationId: string, isTyping: boolean): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(
          JSON.stringify({
            type: 'typing',
            toDeviceId: recipientDeviceId,
            conversationId,
            isTyping,
          }),
        );
      } catch {}
    }
  }

  sendCallSignalEnvelope(recipientDeviceId: string, envelope: EncryptedEnvelope): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(
          JSON.stringify({
            type: 'signal',
            toDeviceId: recipientDeviceId,
            envelope,
          }),
        );
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.clearTimers();
    const oldWs = this.ws;
    this.ws = null;
    if (oldWs) {
      try {
        oldWs.close();
      } catch {}
    }
    for (const [, p] of this.pendingAcks) {
      clearTimeout(p.timer);
      p.reject(new Error('Disconnected'));
    }
    this.pendingAcks.clear();
    this.emitState('disconnected');
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    // Retry schedule: 1, 2, 4, 8, max 15s (+ small jitter to avoid thundering herd)
    const steps = [1000, 2000, 4000, 8000, 15000];
    const base = steps[Math.min(this.reconnectAttempt, steps.length - 1)];
    const jitter = Math.floor(Math.random() * 400);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, steps.length - 1);
    this.reconnectTimer = setTimeout(() => {
      if (!this.manuallyClosed && !this.authBlocked) this.connect();
    }, base + jitter);
  }

  forceReconnect(): void {
    if (!this.serverUrl || !this.authToken || !this.deviceId || this.authBlocked) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'ping' }));
        if (this.pongTimeout) clearTimeout(this.pongTimeout);
        this.pongTimeout = setTimeout(() => {
          if (this.ws) {
            try {
              this.ws.close();
            } catch {}
          }
        }, 5000);
      } catch {
        this.connect();
      }
      return;
    }
    // Replace any stuck CONNECTING socket immediately instead of returning early
    if (this.ws) {
      const stuck = this.ws;
      this.ws = null;
      this.clearTimers();
      try {
        stuck.close();
      } catch {}
    }
    this.reconnectAttempt = 0;
    this.connect();
  }

  private clearPing(): void {
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearPing();
    this.clearReconnect();
  }
}

export const relayClient = new CoveRelayClient();
