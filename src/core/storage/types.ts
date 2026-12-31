import type { CallType, DeliveryState, MessageKind, PublicKeyBundle } from '../../shared/protocol';

export interface LocalProfile {
  deviceId: string;
  authToken: string;
  displayName: string;
  avatarColor: string;
  publicKeys: PublicKeyBundle;
  createdAt: number;
}

export interface PairedDevice {
  deviceId: string;
  conversationId: string;
  displayName: string;
  avatarColor: string;
  publicKeys: PublicKeyBundle;
  pairedAt: number;
  verified: boolean;
  verifiedAt?: number;
  revoked: boolean;
  online?: boolean;
  lastSeenAt?: number | null;
}

export type MediaCategory = 'photo' | 'video' | 'audio' | 'voice' | 'recording' | 'file';

export type MediaOrigin = 'chat' | 'snap' | 'camera' | 'voice_note' | 'call_recording' | 'import';

export interface MediaAttachmentRef {
  mediaId: string;
  blobId: string;
  name: string;
  mimeType: string;
  category: MediaCategory;
  origin: MediaOrigin;
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
  plainSha256: string;
  ciphertextSha256: string;
  ivB64: string;
  dekRawB64: string;
  viewOnce?: boolean;
  expiresAt?: number;
  allowSave?: boolean;
  /** Optional small encrypted thumbnail metadata */
  thumbBlobId?: string;
  thumbIvB64?: string;
  thumbDekRawB64?: string;
  thumbCipherSha256?: string;
}

export interface LocalMessage {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  isMine: boolean;
  kind: MessageKind;
  text: string;
  createdAt: number;
  editedAt?: number;
  deleted?: boolean;
  deletedForAll?: boolean;
  deliveryState: DeliveryState;
  replyToId?: string;
  replyPreview?: string;
  replySenderName?: string;
  reactions: Record<string, string[]>; // emoji -> deviceIds[]
  starred: boolean;
  pinned: boolean;
  saved: boolean;
  expiresAt?: number;
  viewOnce?: boolean;
  viewedAt?: number;
  batchId?: string;
  attachments?: MediaAttachmentRef[];
  callSummary?: {
    callId: string;
    callType: CallType;
    outcome: 'completed' | 'missed' | 'declined' | 'failed';
    durationSec: number;
  };
}

export interface MediaItem {
  id: string;
  contentHash: string;
  filename: string;
  archivePath?: string;
  mimeType: string;
  category: MediaCategory;
  origin: MediaOrigin;
  sizeBytes: number;
  width?: number;
  height?: number;
  durationSec?: number;
  createdAt: number;
  originalTimestamp?: number | null;
  timezone?: string;
  senderDeviceId?: string;
  senderLabel: string; // 'Me', peer display name, or 'Unknown'
  recipientLabel?: string;
  caption?: string;
  conversationId?: string;
  importSourceId?: string;
  importSourceLabel?: string;
  saved: boolean;
  favourite: boolean;
  hasThumbnail: boolean;
  linkedMessageId?: string;
  /** If true, encrypted payload is currently cached locally in IndexedDB */
  isLocalCached: boolean;
  /** Metadata for remote download if not cached locally */
  remoteRef?: {
    blobId: string;
    ivB64: string;
    dekRawB64: string;
    ciphertextSha256: string;
  };
  recordingMeta?: {
    callId: string;
    participants: string[];
    startedAt: number;
    durationSec: number;
    bothConsented: boolean;
  };
}

export interface TransferJob {
  id: string;
  batchId?: string;
  direction: 'upload' | 'download';
  mediaId: string;
  blobId: string;
  filename: string;
  totalBytes: number;
  bytesDone: number;
  status: 'queued' | 'encrypting' | 'transferring' | 'verifying' | 'completed' | 'failed' | 'paused' | 'cancelled';
  error?: string;
  startedAt: number;
  updatedAt: number;
}

export interface CallRecord {
  id: string;
  conversationId: string;
  peerDeviceId: string;
  peerName: string;
  direction: 'incoming' | 'outgoing';
  callType: CallType;
  startedAt: number;
  endedAt?: number;
  durationSec: number;
  outcome: 'completed' | 'missed' | 'declined' | 'busy' | 'failed';
  recordingMediaId?: string;
  recordingConsented?: boolean;
}

export interface ImportRecord {
  id: string;
  filename: string;
  sourceLabel: string;
  manifestHash: string;
  importedAt: number;
  photoCount: number;
  videoCount: number;
  audioCount: number;
  metadataCount: number;
  duplicateCount: number;
  errorCount: number;
  totalBytes: number;
}

export interface ImportErrorRecord {
  id: string;
  importId: string;
  entryPath: string;
  category: 'path_traversal' | 'executable' | 'zip_bomb' | 'corrupt' | 'unsupported' | 'read_error';
  details: string;
}

export interface AppSettings {
  theme: 'light' | 'dark';
  readReceipts: boolean;
  typingIndicator: boolean;
  shareOnlineStatus: boolean;
  notificationPreviews: boolean;
  notificationsEnabled: boolean;
  screenshotGuardNotice: boolean;
  defaultDisappearMs: number; // 0 = off
  saveSentMediaLocally: boolean;
  wifiOnlyDownloads: boolean;
  chatMuted: boolean;
  maxUploadConcurrency: number;
  compressVideoByDefault: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  readReceipts: true,
  typingIndicator: true,
  shareOnlineStatus: true,
  notificationPreviews: false,
  notificationsEnabled: true,
  screenshotGuardNotice: true,
  defaultDisappearMs: 0,
  saveSentMediaLocally: true,
  wifiOnlyDownloads: false,
  chatMuted: false,
  maxUploadConcurrency: 2,
  compressVideoByDefault: false,
};

// Decrypted envelope payloads sent end-to-end inside AES-256-GCM ciphertext
export type DecryptedPayload =
  | {
      type: 'msg';
      messageId: string;
      kind: MessageKind;
      text: string;
      createdAt: number;
      senderName: string;
      senderColor: string;
      replyToId?: string;
      replyPreview?: string;
      replySenderName?: string;
      expiresAt?: number;
      viewOnce?: boolean;
      batchId?: string;
      attachments?: MediaAttachmentRef[];
      callSummary?: LocalMessage['callSummary'];
    }
  | {
      type: 'receipt';
      messageIds: string[];
      status: 'delivered' | 'read' | 'viewed';
      at: number;
    }
  | {
      type: 'reaction';
      messageId: string;
      emoji: string;
      active: boolean;
    }
  | {
      type: 'edit';
      messageId: string;
      text: string;
      editedAt: number;
    }
  | {
      type: 'delete';
      messageId: string;
      forAll: boolean;
    }
  | {
      type: 'profile';
      displayName: string;
      avatarColor: string;
    }
  | {
      type: 'revoke';
      reason: string;
    };
