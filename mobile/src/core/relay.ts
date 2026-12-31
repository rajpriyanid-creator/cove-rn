/**
 * Production Zero-Knowledge Relay REST + WebSocket client for Cove Android.
 * Auto-registers device with real P-256 ECDH/ECDSA public keys on connect.
 */
import type { EncryptedEnvelope, PublicKeyBundle } from './crypto';

export type { EncryptedEnvelope, PublicKeyBundle };

export type RelayConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface RelayHealth {
  ok: boolean;
  service?: string;
  serverTime?: number;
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
}

export type SignalPayload =
  | { type: 'call:offer'; callId: string; callType: 'audio' | 'video'; sdp: { type: string; sdp: string } }
  | { type: 'call:answer'; callId: string; sdp: { type: string; sdp: string } }
  | { type: 'call:ice'; callId: string; candidate: Record<string, unknown> }
  | { type: 'call:ringing' | 'call:decline' | 'call:busy' | 'call:hangup' | 'call:reconnect'; callId: string };

export interface RelayEventHandlers {
  onStateChange?: (state: RelayConnectionState) => void;
  onEnvelope?: (envelope: EncryptedEnvelope) => void;
  onPeerPaired?: (peer: PeerResponse, conversationId: string) => void;
  onPeerRevoked?: (deviceId: string) => void;
  onTyping?: (fromDeviceId: string, isTyping: boolean) => void;
  onPresence?: (deviceId: string, online: boolean) => void;
  onCallSignal?: (fromDeviceId: string, signal: SignalPayload) => void;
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

export class CoveRelayClient {
  private serverUrl = '';
  private authToken = '';
  private deviceId = '';
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private manuallyClosed = false;
  private state: RelayConnectionState = 'disconnected';
  private listeners = new Set<RelayEventHandlers>();

  configure(config: { serverUrl: string; authToken: string; deviceId: string }): void {
    const nextUrl = normalizeServerUrl(config.serverUrl);
    const changed =
      nextUrl !== this.serverUrl ||
      config.authToken !== this.authToken ||
      config.deviceId !== this.deviceId;
    if (changed) {
      if (this.ws) {
        this.ws.close();
        this.ws = null;
      }
      this.serverUrl = nextUrl;
      this.authToken = config.authToken;
      this.deviceId = config.deviceId;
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

  get hasEndpoint(): boolean {
    return this.serverUrl.length > 0;
  }

  get isRegistered(): boolean {
    return this.serverUrl.length > 0 && this.authToken.length > 0 && this.deviceId.length > 0;
  }

  private emitState(next: RelayConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const l of this.listeners) {
      l.onStateChange?.(next);
    }
  }

  private headers(): Record<string, string> {
    const base: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.authToken) {
      base.Authorization = `Bearer ${this.authToken}`;
    }
    return base;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.serverUrl) {
      throw new Error('Add your relay server URL first.');
    }
    const response = await fetch(`${this.serverUrl}${path}`, {
      ...init,
      headers: {
        ...this.headers(),
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status}: ${detail || response.statusText}`);
    }
    return (await response.json()) as T;
  }

  async checkHealth(): Promise<RelayHealth> {
    return this.request<RelayHealth>('/api/health', { method: 'GET' });
  }

  async registerDevice(params: {
    deviceId: string;
    publicKeys: PublicKeyBundle;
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
      return {
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }],
        hasTurn: false,
      };
    }
  }

  async sendEnvelope(envelope: EncryptedEnvelope): Promise<{ id: string; stored: boolean; deliveredLive: boolean }> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'envelope:send', envelope }));
      return { id: envelope.id, stored: true, deliveredLive: true };
    }
    return this.request<{ id: string; stored: boolean; deliveredLive: boolean }>('/api/envelopes', {
      method: 'POST',
      body: JSON.stringify({ envelope }),
    });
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
      this.ws.send(JSON.stringify({ type: 'envelope:ack', envelopeIds }));
      return;
    }
    await this.request('/api/envelopes/ack', {
      method: 'POST',
      body: JSON.stringify({ envelopeIds }),
    });
  }

  connect(): void {
    if (!this.serverUrl || !this.authToken || !this.deviceId) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.manuallyClosed = false;
    this.clearTimers();
    this.emitState('connecting');

    try {
      const ws = new WebSocket(toWsUrl(this.serverUrl));
      this.ws = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'auth',
            deviceId: this.deviceId,
            token: this.authToken,
          }),
        );
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (msg.type === 'auth:ok') {
            this.emitState('connected');
            const peerOnline = (msg.peerOnline as Record<string, boolean>) ?? {};
            for (const [devId, online] of Object.entries(peerOnline)) {
              for (const l of this.listeners) l.onPresence?.(devId, Boolean(online));
            }
            this.pingTimer = setInterval(() => {
              if (this.ws?.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify({ type: 'ping' }));
              }
            }, 25000);
          } else if (msg.type === 'auth:error') {
            this.emitState('disconnected');
          } else if (msg.type === 'envelope:new' && msg.envelope) {
            const env = msg.envelope as EncryptedEnvelope;
            for (const l of this.listeners) l.onEnvelope?.(env);
          } else if (msg.type === 'peer:paired' && msg.peer && typeof msg.conversationId === 'string') {
            const p = msg.peer as PeerResponse;
            for (const l of this.listeners) l.onPeerPaired?.(p, msg.conversationId as string);
          } else if (msg.type === 'peer:revoked' && typeof msg.deviceId === 'string') {
            for (const l of this.listeners) l.onPeerRevoked?.(msg.deviceId as string);
          } else if (msg.type === 'typing' && typeof msg.fromDeviceId === 'string') {
            for (const l of this.listeners) l.onTyping?.(msg.fromDeviceId as string, Boolean(msg.isTyping));
          } else if (msg.type === 'presence' && typeof msg.deviceId === 'string') {
            for (const l of this.listeners) l.onPresence?.(msg.deviceId as string, Boolean(msg.online));
          } else if (msg.type === 'signal' && typeof msg.fromDeviceId === 'string' && msg.signal) {
            for (const l of this.listeners) {
              l.onCallSignal?.(msg.fromDeviceId as string, msg.signal as SignalPayload);
            }
          }
        } catch {
          // Ignore malformed relay frame
        }
      };

      ws.onerror = () => {
        this.emitState('disconnected');
      };

      ws.onclose = () => {
        this.ws = null;
        this.clearPing();
        this.emitState('disconnected');
        if (!this.manuallyClosed) {
          this.scheduleReconnect();
        }
      };
    } catch {
      this.emitState('disconnected');
      if (!this.manuallyClosed) {
        this.scheduleReconnect();
      }
    }
  }

  sendTyping(recipientDeviceId: string, conversationId: string, isTyping: boolean): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'typing',
          toDeviceId: recipientDeviceId,
          conversationId,
          isTyping,
        }),
      );
    }
  }

  sendCallSignal(recipientDeviceId: string, signal: SignalPayload): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'signal',
          toDeviceId: recipientDeviceId,
          signal,
        }),
      );
      return true;
    }
    return false;
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.emitState('disconnected');
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      if (!this.manuallyClosed) this.connect();
    }, 3500);
  }

  private clearPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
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
