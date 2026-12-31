/**
 * Coordinates automatic E2EE registration, deduplicated in-flight send/receive,
 * encrypted media blobs, synced edit/delete, read receipts, and offline queue flush.
 */
import {
  computePairSafetyCode,
  decryptAndVerifyEnvelope,
  DeletePayload,
  derivePairSharedKey,
  deterministicConversationId,
  EcPublicJwk,
  EditPayload,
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
  deleteMessageById,
  generateId,
  getMessageMeta,
  getPrimaryPeer,
  listPendingOutgoingMessages,
  loadProfile,
  LocalProfile,
  markMessagesReadLocally,
  PairedPeer,
  saveMediaItem,
  saveMessage,
  saveProfileField,
  StoredMessage,
  updateMessageStatus,
  updateMessageText,
  upsertPeer,
} from './storage';

let registrationPromise: Promise<LocalProfile> | null = null;
let reauthInFlight = false;
const inFlightOutgoing = new Set<string>();
const inFlightIncoming = new Set<string>();

export interface IncomingProcessResult {
  chatChanged: boolean;
  vaultChanged: boolean;
  msg?: StoredMessage;
}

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

export async function recoverFromAuthError(): Promise<void> {
  if (reauthInFlight) return;
  reauthInFlight = true;
  try {
    await ensureRelaySession(undefined, true);
  } catch {
    // Will retry naturally on resume / next action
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
  if (inFlightOutgoing.has(msg.id)) return 'pending';
  const profile = await loadProfile();
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) return 'pending';

  inFlightOutgoing.add(msg.id);
  try {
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
  } finally {
    inFlightOutgoing.delete(msg.id);
  }
}

export async function sendMessageEdit(
  peer: PairedPeer,
  messageId: string,
  text: string,
  editedAt: number,
): Promise<void> {
  const profile = await loadProfile();
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) return;

  const identity = await getOrCreateIdentityKeys();
  const convId = peer.conversationId || deterministicConversationId(profile.deviceId, peer.deviceId);
  const sharedKey = derivePairSharedKey(identity.ecdhPrivateBytes, keys.ecdh, convId);

  const envelope = await encryptAndSignEnvelope<EditPayload>({
    id: await generateId('edit'),
    conversationId: convId,
    senderDeviceId: profile.deviceId,
    recipientDeviceId: peer.deviceId,
    kind: 'edit',
    payload: { messageId, text, editedAt },
    sharedKey,
    myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
  });

  await relayClient.sendEnvelope(envelope);
}

export async function sendMessageDelete(peer: PairedPeer, messageId: string): Promise<void> {
  const profile = await loadProfile();
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) return;

  const identity = await getOrCreateIdentityKeys();
  const convId = peer.conversationId || deterministicConversationId(profile.deviceId, peer.deviceId);
  const sharedKey = derivePairSharedKey(identity.ecdhPrivateBytes, keys.ecdh, convId);

  const envelope = await encryptAndSignEnvelope<DeletePayload>({
    id: await generateId('del'),
    conversationId: convId,
    senderDeviceId: profile.deviceId,
    recipientDeviceId: peer.deviceId,
    kind: 'delete',
    payload: { messageId, deletedAt: Date.now() },
    sharedKey,
    myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
  });

  await relayClient.sendEnvelope(envelope);
}

export async function sendReadReceipt(peer: PairedPeer, messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return;
  const profile = await loadProfile();
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) return;

  // Mark locally read immediately so receipts are sent strictly ONCE per message
  await markMessagesReadLocally(messageIds);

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

export async function processIncomingEnvelope(
  envelope: EncryptedEnvelope,
): Promise<IncomingProcessResult> {
  if (inFlightIncoming.has(envelope.id)) {
    return { chatChanged: false, vaultChanged: false };
  }
  inFlightIncoming.add(envelope.id);

  try {
    const [profile, peer] = await Promise.all([loadProfile(), getPrimaryPeer()]);
    if (!peer || peer.deviceId !== envelope.senderDeviceId) {
      return { chatChanged: false, vaultChanged: false };
    }
    if (envelope.recipientDeviceId !== profile.deviceId) {
      return { chatChanged: false, vaultChanged: false };
    }

    const keys = parsePeerKeys(peer);
    if (!keys) return { chatChanged: false, vaultChanged: false };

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
      await Promise.all(receipt.messageIds.map((id) => updateMessageStatus(id, receipt.status)));
      relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: true, vaultChanged: false };
    }

    if (envelope.kind === 'edit') {
      const payload = decryptAndVerifyEnvelope<EditPayload>({
        envelope,
        sharedKey,
        peerEcdsaPublicJwk: keys.ecdsa,
      });
      const existing = await getMessageMeta(payload.messageId);
      if (existing && existing.senderId === envelope.senderDeviceId) {
        await updateMessageText(payload.messageId, payload.text, payload.editedAt);
      }
      relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: true, vaultChanged: false };
    }

    if (envelope.kind === 'delete') {
      const payload = decryptAndVerifyEnvelope<DeletePayload>({
        envelope,
        sharedKey,
        peerEcdsaPublicJwk: keys.ecdsa,
      });
      let deletedMedia = false;
      const existing = await getMessageMeta(payload.messageId);
      if (existing && existing.senderId === envelope.senderDeviceId) {
        const res = await deleteMessageById(payload.messageId, true);
        deletedMedia = res.deletedMedia;
      }
      relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: true, vaultChanged: deletedMedia };
    }

    if (envelope.kind === 'msg') {
      const payload = decryptAndVerifyEnvelope<MessagePayload>({
        envelope,
        sharedKey,
        peerEcdsaPublicJwk: keys.ecdsa,
      });

      let localMediaUri: string | null = null;
      const mediaKind = payload.media?.mediaKind ?? payload.mediaKind ?? null;
      let vaultChanged = false;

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
            title:
              payload.media.title ||
              `${payload.media.mediaKind === 'video' ? 'Video' : payload.media.mediaKind === 'audio' ? 'Voice note' : 'Photo'} Snap`,
            mimeType: payload.media.mimeType,
            sizeBytes: downloaded.sizeBytes,
            saved: false,
            favourite: false,
            source: payload.media.mediaKind === 'audio' ? 'chat' : 'snap',
            direction: 'received',
            createdAt: envelope.sentAt,
          });
          vaultChanged = true;
        } catch {
          // Keep message row if blob expired/missing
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
        editedAt: null,
        starred: false,
        createdAt: envelope.sentAt,
      };
      await saveMessage(stored);
      relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: true, vaultChanged, msg: stored };
    }

    relayClient.ackEnvelopes([envelope.id]).catch(() => {});
    return { chatChanged: false, vaultChanged: false };
  } finally {
    inFlightIncoming.delete(envelope.id);
  }
}

export async function syncPendingEnvelopes(): Promise<{ chatChanged: boolean; vaultChanged: boolean }> {
  if (!relayClient.isRegistered) return { chatChanged: false, vaultChanged: false };
  let chatChanged = false;
  let vaultChanged = false;

  try {
    const pending = await relayClient.fetchPendingEnvelopes();
    for (const env of pending) {
      const res = await processIncomingEnvelope(env).catch(() => ({
        chatChanged: false,
        vaultChanged: false,
      }));
      if (res.chatChanged) chatChanged = true;
      if (res.vaultChanged) vaultChanged = true;
    }
  } catch {
    // Ignore transient fetch error
  }

  try {
    const peer = await getPrimaryPeer();
    if (peer) {
      const outgoing = await listPendingOutgoingMessages(peer.deviceId);
      for (const msg of outgoing) {
        if (inFlightOutgoing.has(msg.id)) continue;
        const status = await sendEncryptedMessage(
          peer,
          msg,
          msg.mediaId ? 'snap' : 'text',
          msg.mediaKind ?? undefined,
        ).catch(() => 'pending' as const);
        if (status === 'sent') chatChanged = true;
      }
    }
  } catch {
    // Retry next reconnect
  }

  return { chatChanged, vaultChanged };
}
