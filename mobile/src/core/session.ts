/**
 * Coordinates automatic E2EE device registration, peer key persistence,
 * encrypted message send/receive, delivery receipts, and live WebRTC signalling.
 */
import {
  computePairSafetyCode,
  decryptAndVerifyEnvelope,
  derivePairSharedKey,
  deterministicConversationId,
  EcPublicJwk,
  encryptAndSignEnvelope,
  EncryptedEnvelope,
  getOrCreateIdentityKeys,
  MessagePayload,
  ReceiptPayload,
} from './crypto';
import { normalizeServerUrl, PeerResponse, relayClient } from './relay';
import {
  generateId,
  getPrimaryPeer,
  loadProfile,
  LocalProfile,
  PairedPeer,
  saveMessage,
  saveProfileField,
  StoredMessage,
  updateMessageStatus,
  upsertPeer,
} from './storage';

let registrationPromise: Promise<LocalProfile> | null = null;

/**
 * Ensures this device has real P-256 identity keys and, when a relay URL is set,
 * automatically registers with the relay and opens the authenticated WebSocket.
 */
export async function ensureRelaySession(serverUrlOverride?: string): Promise<LocalProfile> {
  if (registrationPromise) return registrationPromise;

  registrationPromise = (async () => {
    const profile = await loadProfile();
    const identity = await getOrCreateIdentityKeys();

    // Keep stored fingerprint synchronized with real P-256 keypair
    if (profile.fingerprint !== identity.publicKeys.fingerprint) {
      await saveProfileField('fingerprint', identity.publicKeys.fingerprint);
      profile.fingerprint = identity.publicKeys.fingerprint;
    }

    const targetUrl = normalizeServerUrl(serverUrlOverride ?? profile.serverUrl);
    if (serverUrlOverride !== undefined) {
      await saveProfileField('serverUrl', targetUrl);
      profile.serverUrl = targetUrl;
    }

    if (!targetUrl) {
      return profile;
    }

    relayClient.configure({
      serverUrl: targetUrl,
      authToken: profile.authToken,
      deviceId: profile.deviceId,
    });

    if (!profile.authToken) {
      const reg = await relayClient.registerDevice({
        deviceId: profile.deviceId,
        publicKeys: identity.publicKeys,
      });
      await saveProfileField('authToken', reg.authToken);
      profile.authToken = reg.authToken;
    }

    relayClient.configure({
      serverUrl: targetUrl,
      authToken: profile.authToken,
      deviceId: profile.deviceId,
    });
    relayClient.connect();
    return profile;
  })().finally(() => {
    registrationPromise = null;
  });

  return registrationPromise;
}

/**
 * Saves a paired peer with its real P-256 public keys and deterministic conversationId.
 */
export async function persistPairedPeer(
  myProfile: LocalProfile,
  remotePeer: PeerResponse,
  conversationId?: string,
): Promise<PairedPeer> {
  const identity = await getOrCreateIdentityKeys();
  const safetyNumber = computePairSafetyCode(
    identity.publicKeys.fingerprint,
    remotePeer.publicKeys.fingerprint,
  );
  const convId =
    conversationId || deterministicConversationId(myProfile.deviceId, remotePeer.deviceId);

  const saved: PairedPeer = {
    deviceId: remotePeer.deviceId,
    displayName: 'Paired Contact',
    safetyNumber,
    pairedAt: remotePeer.pairedAt || Date.now(),
    lastSeenAt: remotePeer.lastSeenAt ?? null,
    conversationId: convId,
    ecdhPublicJwk: JSON.stringify(remotePeer.publicKeys.ecdhPublicJwk),
    ecdsaPublicJwk: JSON.stringify(remotePeer.publicKeys.ecdsaPublicJwk),
    fingerprint: remotePeer.publicKeys.fingerprint,
  };
  await upsertPeer(saved);
  return saved;
}

function parsePeerKeys(peer: PairedPeer): { ecdh: EcPublicJwk; ecdsa: EcPublicJwk } | null {
  if (!peer.ecdhPublicJwk || !peer.ecdsaPublicJwk) return null;
  try {
    return {
      ecdh: JSON.parse(peer.ecdhPublicJwk) as EcPublicJwk,
      ecdsa: JSON.parse(peer.ecdsaPublicJwk) as EcPublicJwk,
    };
  } catch {
    return null;
  }
}

export async function sendEncryptedMessage(
  peer: PairedPeer,
  msg: StoredMessage,
  type: MessagePayload['type'] = 'text',
  mediaKind?: 'photo' | 'video',
): Promise<'sent' | 'pending'> {
  const profile = await loadProfile();
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) {
    return 'pending';
  }

  const identity = await getOrCreateIdentityKeys();
  const convId = peer.conversationId || deterministicConversationId(profile.deviceId, peer.deviceId);
  const sharedKey = derivePairSharedKey(identity.ecdhPrivateBytes, keys.ecdh, convId);

  const payload: MessagePayload = {
    type,
    text: msg.text,
    replyToId: msg.replyToId,
    replyPreview: msg.replyPreview,
    mediaKind,
  };

  const envelope = await encryptAndSignEnvelope({
    id: msg.id,
    conversationId: convId,
    senderDeviceId: profile.deviceId,
    recipientDeviceId: peer.deviceId,
    kind: 'msg',
    payload,
    sharedKey,
    myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
    sentAt: msg.createdAt,
  });

  await relayClient.sendEnvelope(envelope);
  await updateMessageStatus(msg.id, 'sent');
  return 'sent';
}

export async function sendReadReceipt(peer: PairedPeer, messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return;
  const profile = await loadProfile();
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) return;

  const identity = await getOrCreateIdentityKeys();
  const convId = peer.conversationId || deterministicConversationId(profile.deviceId, peer.deviceId);
  const sharedKey = derivePairSharedKey(identity.ecdhPrivateBytes, keys.ecdh, convId);

  const envelope = await encryptAndSignEnvelope<ReceiptPayload>({
    id: await generateId('rcpt'),
    conversationId: convId,
    senderDeviceId: profile.deviceId,
    recipientDeviceId: peer.deviceId,
    kind: 'receipt',
    payload: { messageIds, status: 'read' },
    sharedKey,
    myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
  });

  await relayClient.sendEnvelope(envelope).catch(() => {});
}

/**
 * Verifies ECDSA signature, decrypts AES-256-GCM envelope, persists to SQLCipher,
 * and ACKs the relay so ciphertext is immediately deleted from the server.
 */
export async function processIncomingEnvelope(envelope: EncryptedEnvelope): Promise<StoredMessage | null> {
  const peer = await getPrimaryPeer();
  if (!peer || peer.deviceId !== envelope.senderDeviceId) return null;

  const keys = parsePeerKeys(peer);
  if (!keys) return null;

  const identity = await getOrCreateIdentityKeys();
  const sharedKey = derivePairSharedKey(
    identity.ecdhPrivateBytes,
    keys.ecdh,
    envelope.conversationId,
  );

  if (envelope.kind === 'receipt') {
    const receipt = decryptAndVerifyEnvelope<ReceiptPayload>({
      envelope,
      sharedKey,
      peerEcdsaPublicJwk: keys.ecdsa,
    });
    for (const id of receipt.messageIds) {
      await updateMessageStatus(id, receipt.status);
    }
    await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
    return null;
  }

  if (envelope.kind === 'msg') {
    const payload = decryptAndVerifyEnvelope<MessagePayload>({
      envelope,
      sharedKey,
      peerEcdsaPublicJwk: keys.ecdsa,
    });
    const stored: StoredMessage = {
      id: envelope.id,
      peerId: envelope.senderDeviceId,
      senderId: envelope.senderDeviceId,
      direction: 'received',
      text: payload.text,
      replyToId: payload.replyToId ?? null,
      replyPreview: payload.replyPreview ?? null,
      mediaId: null,
      status: 'delivered',
      createdAt: envelope.sentAt,
    };
    await saveMessage(stored);
    await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
    return stored;
  }

  await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
  return null;
}

export async function syncPendingEnvelopes(): Promise<number> {
  if (!relayClient.isRegistered) return 0;
  try {
    const pending = await relayClient.fetchPendingEnvelopes();
    let count = 0;
    for (const env of pending) {
      const saved = await processIncomingEnvelope(env).catch(() => null);
      if (saved) count++;
    }
    return count;
  } catch {
    return 0;
  }
}
