// Shared typed contracts for Cove E2EE relay and local client.
// Pure TypeScript types only (safe for both Node.js server and browser client).

export type MessageKind =
  | 'text'
  | 'media'
  | 'batch'
  | 'snap'
  | 'voice'
  | 'file'
  | 'call_event'
  | 'system';

export type DeliveryState =
  | 'queued'
  | 'encrypting'
  | 'uploading'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'cancelled';

export interface PublicKeyBundle {
  ecdhPublicJwk: JsonWebKey;
  ecdsaPublicJwk: JsonWebKey;
  fingerprint: string;
}

export interface RegisterDeviceRequest {
  deviceId: string;
  publicKeys: PublicKeyBundle;
}

export interface RegisterDeviceResponse {
  deviceId: string;
  authToken: string;
  serverTime: number;
}

export interface CreateInviteResponse {
  code: string;
  inviteId: string;
  expiresAt: number;
}

export interface AcceptInviteRequest {
  code: string;
}

export interface PeerInfo {
  deviceId: string;
  publicKeys: PublicKeyBundle;
  pairedAt: number;
  online?: boolean;
  lastSeenAt?: number | null;
}

export interface AcceptInviteResponse {
  peer: PeerInfo;
  conversationId: string;
}

export interface EncryptedEnvelope {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  /** Base64 AES-256-GCM ciphertext of the JSON payload */
  ciphertext: string;
  /** Base64 12-byte random IV */
  iv: string;
  /** Base64 ECDSA-P256 signature over envelope metadata + ciphertext */
  signature: string;
  /** Timestamp set by sender */
  sentAt: number;
  /** Optional server-side expiry timestamp */
  expiresAt: number;
  /** Minimal routing type so server never needs plaintext */
  kind: 'msg' | 'receipt' | 'edit' | 'delete' | 'reaction' | 'revoke';
}

export interface BlobInitRequest {
  blobId: string;
  conversationId: string;
  recipientDeviceId: string;
  totalBytes: number;
  chunkSize: number;
  totalChunks: number;
  ciphertextSha256: string;
  ttlMs?: number;
}

export interface BlobMeta {
  blobId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  conversationId: string;
  totalBytes: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  ciphertextSha256: string;
  completed: boolean;
  createdAt: number;
  expiresAt: number;
}

export type CallType = 'audio' | 'video';

export type SignalPayload =
  | {
      type: 'call:offer';
      callId: string;
      callType: CallType;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'call:answer';
      callId: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: 'call:ice';
      callId: string;
      candidate: RTCIceCandidateInit;
    }
  | {
      type: 'call:ringing';
      callId: string;
    }
  | {
      type: 'call:decline' | 'call:busy' | 'call:hangup' | 'call:reconnect';
      callId: string;
    }
  | {
      type: 'call:recording_request';
      callId: string;
      requestedBy: string;
    }
  | {
      type: 'call:recording_consent';
      callId: string;
      accepted: boolean;
      byDeviceId: string;
    }
  | {
      type: 'call:recording_stop';
      callId: string;
      byDeviceId: string;
    };

export type WsClientMessage =
  | { type: 'auth'; deviceId: string; token: string }
  | { type: 'ping' }
  | { type: 'envelope:send'; envelope: EncryptedEnvelope }
  | { type: 'envelope:ack'; envelopeIds: string[] }
  | { type: 'typing'; toDeviceId: string; conversationId: string; isTyping: boolean }
  | { type: 'signal'; toDeviceId: string; signal: SignalPayload };

export type WsServerMessage =
  | { type: 'auth:ok'; deviceId: string; serverTime: number; peerOnline: Record<string, boolean> }
  | { type: 'auth:error'; error: string }
  | { type: 'pong'; serverTime: number }
  | { type: 'envelope:new'; envelope: EncryptedEnvelope }
  | { type: 'envelope:sent'; id: string; stored: boolean; deliveredLive: boolean }
  | { type: 'envelope:error'; id: string; error: string }
  | { type: 'peer:paired'; peer: PeerInfo; conversationId: string }
  | { type: 'peer:revoked'; deviceId: string }
  | { type: 'presence'; deviceId: string; online: boolean; lastSeenAt: number | null }
  | { type: 'typing'; fromDeviceId: string; conversationId: string; isTyping: boolean }
  | { type: 'signal'; fromDeviceId: string; signal: SignalPayload };

export interface IceServerResponse {
  iceServers: RTCIceServer[];
  hasTurn: boolean;
}
