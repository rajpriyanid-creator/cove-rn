/**
 * Coordinates automatic E2EE device registration (including Render restart recovery),
 * encrypted media upload/download, message send/receive, offline queue flush, and receipts.
 */
import {
  computePairSafetyCode,
  decryptAndVerifyEnvelope,
  derivePairSharedKey,
  deterministicConversationId,
  EcPublicJwk,
  encryptAndSignEnvelope,
  EncryptedEnvelope,
  EncryptedMediaRef,
  getOrCreateIdentityKeys,
  MessagePayload,
  ReceiptPayload,
} from './crypto';
import { downloadAndDecryptMedia, uploadEncryptedMedia } from './media';
import { normalizeServerUrl, PeerResponse, relayClient } from './relay';
import {
  generateId,
  getPrimaryPeer,
  listPendingOutgoingMessages,
  loadProfile,
  LocalProfile,
  PairedPeer,
  saveMediaItem,
  saveMessage,
  saveProfileField,
  StoredMessage,
  updateMessageStatus,
  upsertPeer,
} from './storage';

let registrationPromise: Promise<LocalProfile> | null = null;
let reauthInFlight = false;

/**
 * Ensures device identity keys exist, auto-registers on the relay (clearing stale
 * tokens if the server URL changed or `forceRegister` is requested), and connects WS.
 */
export async function ensureRelaySession(
  serverUrlOverride?: string,
  forceRegister = false,
): Promise<LocalProfile> {
  if (registrationPromise) return registrationPromise;

  registrationPromise = (async () => {
    const profile = await loadProfile();
    const identity = await getOrCreateIdentityKeys();

    if (profile.fingerprint !== identity.publicKeys.fingerprint) {
      await saveProfileField('fingerprint', identity.publicKeys.fingerprint);
      profile.fingerprint = identity.publicKeys.fingerprint;
    }

    const prevUrl = normalizeServerUrl(profile.serverUrl);
    const targetUrl = normalizeServerUrl(serverUrlOverride ?? profile.serverUrl);

    if (serverUrlOverride !== undefined && targetUrl !== prevUrl) {
      await saveProfileField('serverUrl', targetUrl);
      await saveProfileField('authToken', '');
      profile.serverUrl = targetUrl;
      profile.authToken = '';
    }

    if (forceRegister) {
      await saveProfileField('authToken', '');
      profile.authToken = '';
    }

    if (!targetUrl) return profile;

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
 * Called automatically when the relay rejects a stale bearer token (e.g. after a restart).
 */
export async function recoverFromAuthError(): Promise<void> {
  if (reauthInFlight) return;
  reauthInFlight = true;
  try {
    await ensureRelaySession(undefined, true);
  } catch {
    // Will retry naturally on next user action / foreground
  } finally {
    reauthInFlight = false;
  }
}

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
  mediaKind?: 'photo' | 'video' | 'audio',
): Promise<'sent' | 'pending'> {
  const profile = await loadProfile();
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) {
    return 'pending';
  }

  let mediaRef: EncryptedMediaRef | undefined;
  if (msg.mediaId && mediaKind) {
    const mimeType =
      mediaKind === 'video' ? 'video/mp4' : mediaKind === 'audio' ? 'audio/m4a' : 'image/jpeg';
    mediaRef = await uploadEncryptedMedia({
      blobId: await generateId('blob'),
      localUri: msg.mediaId,
      recipientDeviceId: peer.deviceId,
      mediaKind,
      mimeType,
      title: msg.text,
    });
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
    media: mediaRef,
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

export async function processIncomingEnvelope(envelope: EncryptedEnvelope): Promise<StoredMessage | null> {
  const [profile, peer] = await Promise.all([loadProfile(), getPrimaryPeer()]);
  if (!peer || peer.deviceId !== envelope.senderDeviceId) return null;
  if (envelope.recipientDeviceId !== profile.deviceId) return null;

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

    let localMediaUri: string | null = null;
    const mediaKind = payload.media?.mediaKind ?? payload.mediaKind ?? null;

    if (payload.media?.blobId) {
      try {
        const localId = await generateId('media');
        const downloaded = await downloadAndDecryptMedia({
          localId,
          media: payload.media,
        });
        localMediaUri = downloaded.uri;
        await saveMediaItem({
          id: localId,
          kind: payload.media.mediaKind,
          uri: downloaded.uri,
          title: payload.media.title || `${payload.media.mediaKind === 'video' ? 'Video' : 'Photo'} Snap`,
          mimeType: payload.media.mimeType,
          sizeBytes: downloaded.sizeBytes,
          saved: false,
          favourite: false,
          source: 'snap',
          direction: 'received',
          createdAt: envelope.sentAt,
        });
      } catch {
        // Keep message text fallback if blob already expired/missing
      }
    }

    const stored: StoredMessage = {
      id: envelope.id,
      peerId: envelope.senderDeviceId,
      senderId: envelope.senderDeviceId,
      direction: 'received',
      text: payload.text,
      replyToId: payload.replyToId ?? null,
      replyPreview: payload.replyPreview ?? null,
      mediaId: localMediaUri,
      mediaKind,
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

/**
 * Pulls incoming queued envelopes AND retries outgoing pending messages on reconnect.
 */
export async function syncPendingEnvelopes(): Promise<number> {
  if (!relayClient.isRegistered) return 0;
  let count = 0;

  try {
    const pending = await relayClient.fetchPendingEnvelopes();
    for (const env of pending) {
      const saved = await processIncomingEnvelope(env).catch(() => null);
      if (saved) count++;
    }
  } catch {
    // Ignore transient fetch failure
  }

  try {
    const peer = await getPrimaryPeer();
    if (peer) {
      const outgoing = await listPendingOutgoingMessages(peer.deviceId);
      for (const msg of outgoing) {
        const status = await sendEncryptedMessage(
          peer,
          msg,
          msg.mediaId ? 'snap' : 'text',
          msg.mediaKind ?? undefined,
        ).catch(() => 'pending' as const);
        if (status === 'sent') count++;
      }
    }
  } catch {
    // Retry on next reconnect
  }

  return count;
}
