/**
 * Zero-knowledge relay REST + WebSocket client for Cove React Native.
 * Matches the exact `/server.ts` & `/src/shared/protocol.ts` contract.
 *
 * SECURITY NOTE:
 * React Native / Hermes does not ship browser Web Crypto (`crypto.subtle`) natively.
 * This client handles real relay auth, pairing, presence, typing, and envelope framing.
 * Before shipping to production on Android, plug in a reviewed native crypto adapter
 * (e.g., audited libsignal, vodozemac, or react-native-quick-crypto implementing
 * ECDH P-256 + ECDSA P-256 + HKDF-SHA256 + AES-256-GCM matching `/src/core/crypto/e2ee.ts`).
 */

export type RelayConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface PublicKeyBundle {
  ecdhPublicJwk: Record<string, unknown>;
  ecdsaPublicJwk: Record<string, unknown>;
  fingerprint: string;
}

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

export interface EncryptedEnvelope {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string;
  iv: string;
  signature: string;
  sentAt: number;
  expiresAt: number;
  kind: 'msg' | 'receipt' | 'edit' | 'delete' | 'reaction' | 'revoke';
}

export interface RelayEventHandlers {
  onStateChange?: (state: RelayConnectionState) => void;
  onEnvelope?: (envelope: EncryptedEnvelope) => void;
  onPeerPaired?: (peer: PeerResponse, conversationId: string) => void;
  onPeerRevoked?: (deviceId: string) => void;
  onTyping?: (fromDeviceId: string, isTyping: boolean) => void;
  onPresence?: (deviceId: string, online: boolean) => void;
  onCallSignal?: (fromDeviceId: string, signal: Record<string, unknown>) => void;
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
  private manuallyClosed = false;
  private handlers: RelayEventHandlers = {};

  configure(config: { serverUrl: string; authToken: string; deviceId: string }): void {
    this.serverUrl = normalizeServerUrl(config.serverUrl);
    this.authToken = config.authToken;
    this.deviceId = config.deviceId;
  }

  setHandlers(handlers: RelayEventHandlers): void {
    this.handlers = handlers;
  }

  get hasEndpoint(): boolean {
    return this.serverUrl.length > 0;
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
      throw new Error('Set your Cove relay server URL in Profile first.');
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
      throw new Error(`Relay HTTP ${response.status}: ${detail || response.statusText}`);
    }
    return (await response.json()) as T;
  }

  async checkHealth(): Promise<RelayHealth> {
    return this.request<RelayHealth>('/api/health', { method: 'GET' });
  }

  /**
   * Registers this device using its native PublicKeyBundle.
   * Server returns a freshly minted bearer `authToken`.
   */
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

  async sendEnvelope(envelope: EncryptedEnvelope): Promise<{ id: string; stored: boolean; deliveredLive: boolean }> {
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
    await this.request('/api/envelopes/ack', {
      method: 'POST',
      body: JSON.stringify({ envelopeIds }),
    });
  }

  connect(): void {
    if (!this.serverUrl || !this.authToken || !this.deviceId) return;
    this.manuallyClosed = false;
    this.clearReconnect();
    this.handlers.onStateChange?.('connecting');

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
            this.handlers.onStateChange?.('connected');
          } else if (msg.type === 'auth:error') {
            this.handlers.onStateChange?.('disconnected');
          } else if (msg.type === 'envelope:new' && msg.envelope) {
            this.handlers.onEnvelope?.(msg.envelope as EncryptedEnvelope);
          } else if (msg.type === 'peer:paired' && msg.peer && typeof msg.conversationId === 'string') {
            this.handlers.onPeerPaired?.(msg.peer as PeerResponse, msg.conversationId);
          } else if (msg.type === 'peer:revoked' && typeof msg.deviceId === 'string') {
            this.handlers.onPeerRevoked?.(msg.deviceId);
          } else if (msg.type === 'typing' && typeof msg.fromDeviceId === 'string') {
            this.handlers.onTyping?.(msg.fromDeviceId, Boolean(msg.isTyping));
          } else if (msg.type === 'presence' && typeof msg.deviceId === 'string') {
            this.handlers.onPresence?.(msg.deviceId, Boolean(msg.online));
          } else if (msg.type === 'signal' && typeof msg.fromDeviceId === 'string') {
            this.handlers.onCallSignal?.(
              msg.fromDeviceId,
              (msg.signal as Record<string, unknown>) ?? {},
            );
          }
        } catch {
          // Ignore malformed relay frames
        }
      };

      ws.onerror = () => {
        this.handlers.onStateChange?.('disconnected');
      };

      ws.onclose = () => {
        this.ws = null;
        this.handlers.onStateChange?.('disconnected');
        if (!this.manuallyClosed) {
          this.scheduleReconnect();
        }
      };
    } catch {
      this.handlers.onStateChange?.('disconnected');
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

  disconnect(): void {
    this.manuallyClosed = true;
    this.clearReconnect();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.handlers.onStateChange?.('disconnected');
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      if (!this.manuallyClosed) this.connect();
    }, 4000);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

export const relayClient = new CoveRelayClient();
