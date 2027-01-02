/**
 * Coordinates automatic E2EE registration (nonce + ECDSA PoP), key-pinned peer
 * reconciliation, E2EE call signaling, deduplicated send/receive, durable media
 * retry, persistent outbox (edits/deletes/receipts), quarantine, and Vault migration.
 */
import * as FileSystem from 'expo-file-system';
import {
  clearCryptoCaches,
  computePairSafetyCode,
  decryptAndVerifyEnvelope,
  decryptAndVerifySignal,
  DeletePayload,
  derivePairSharedKey,
  deterministicConversationId,
  EcPublicJwk,
  EditPayload,
  encryptAndSignEnvelope,
  encryptAndSignSignal,
  EncryptedEnvelope,
  EncryptedMediaRef,
  getOrCreateIdentityKeys,
  MessagePayload,
  ReceiptPayload,
  signRegistrationPoP,
  validatePeerPublicKeys,
} from './crypto';
import {
  downloadAndDecryptMedia,
  encryptExistingVaultFile,
  isEncryptedVaultUri,
  MediaBlobExpiredError,
  uploadEncryptedMedia,
} from './media';
import { fetchNativeFcmToken } from './notifications';
import { normalizeServerUrl, PeerResponse, relayClient, RejectReason, SignalPayload } from './relay';
import {
  bumpOutboxAttempt,
  deleteMessageById,
  enqueueOutbox,
  generateId,
  getMessageById,
  getMessageMeta,
  getPrimaryPeer,
  isMessageTombstoned,
  listDueOutbox,
  listPendingOutgoingMessages,
  listUnencryptedMediaItems,
  loadProfile,
  loadRegistrationSecret,
  LocalProfile,
  markMediaItemEncrypted,
  markOutboxDone,
  markReadReceiptsSent,
  PairedPeer,
  saveMediaItem,
  saveMessage,
  savePendingEdit,
  saveProfileField,
  saveQuarantinedEnvelope,
  saveTombstone,
  StoredMessage,
  updateMessageMediaState,
  updateMessageStatus,
  updateMessageText,
  upsertPeer,
} from './storage';

let registrationPromise: Promise<LocalProfile> | null = null;
let registrationKey = '';
let reauthInFlight = false;
let outboxInFlight = false;
let migrationInFlight = false;
const inFlightOutgoing = new Set<string>();
const inFlightIncoming = new Set<string>();
const inFlightDownloads = new Set<string>();

export interface IncomingProcessResult {
  chatChanged: boolean;
  vaultChanged: boolean;
  msg?: StoredMessage;
  quarantined?: boolean;
}

export async function ensureRelaySession(
  serverUrlOverride?: string,
  forceRegister = false,
): Promise<LocalProfile> {
  const reqKey = `${serverUrlOverride ?? ''}|${forceRegister ? 'force' : 'normal'}`;
  while (registrationPromise) {
    if (registrationKey === reqKey) return registrationPromise;
    await registrationPromise.catch(() => {});
  }

  registrationKey = reqKey;
  registrationPromise = (async () => {
    const [profile, identity, regSecret] = await Promise.all([
      loadProfile(),
      getOrCreateIdentityKeys(),
      loadRegistrationSecret(),
    ]);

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
      registrationSecret: regSecret,
    });

    if (!profile.authToken) {
      // 1.1 Fetch single-use nonce and sign ECDSA PoP over nonce|timestamp|deviceId|bundleHash
      const challenge = await relayClient.fetchAuthNonce(profile.deviceId);
      const timestamp = challenge.serverTime ?? Date.now();
      const signature = await signRegistrationPoP({
        nonce: challenge.nonce,
        timestamp,
        deviceId: profile.deviceId,
        publicKeys: identity.publicKeys,
        ecdsaPrivateBytes: identity.ecdsaPrivateBytes,
      });
      const reg = await relayClient.registerDevice({
        deviceId: profile.deviceId,
        publicKeys: identity.publicKeys,
        nonce: challenge.nonce,
        timestamp,
        signature,
      });
      await saveProfileField('authToken', reg.authToken);
      profile.authToken = reg.authToken;
    }

    relayClient.configure({
      serverUrl: targetUrl,
      authToken: profile.authToken,
      deviceId: profile.deviceId,
      registrationSecret: regSecret,
    });
    relayClient.connect();
    return profile;
  })().finally(() => {
    registrationPromise = null;
    registrationKey = '';
  });

  return registrationPromise;
}

export async function recoverFromAuthError(): Promise<void> {
  if (reauthInFlight) return;
  reauthInFlight = true;
  try {
    await ensureRelaySession(undefined, true);
  } catch {
    // Retry on next resume / action
  } finally {
    reauthInFlight = false;
  }
}

export function resetSessionCryptoCaches(): void {
  clearCryptoCaches();
}

export async function persistPairedPeer(
  myProfile: LocalProfile,
  remotePeer: PeerResponse,
  conversationId?: string,
  allowKeyRotation = false,
): Promise<{ peer: PairedPeer; keyChanged: boolean }> {
  const check = validatePeerPublicKeys(remotePeer.publicKeys);
  if (!check.ok) {
    throw new Error(`Invalid peer public keys: ${check.error}`);
  }
  const identity = await getOrCreateIdentityKeys();
  const safetyNumber = computePairSafetyCode(identity.publicKeys.fingerprint, check.fingerprint);
  const convId =
    conversationId || deterministicConversationId(myProfile.deviceId, remotePeer.deviceId);

  const candidate: PairedPeer = {
    deviceId: remotePeer.deviceId,
    displayName: 'Paired Contact',
    safetyNumber,
    pairedAt: remotePeer.pairedAt || Date.now(),
    lastSeenAt: remotePeer.lastSeenAt ?? null,
    conversationId: convId,
    ecdhPublicJwk: JSON.stringify(remotePeer.publicKeys.ecdhPublicJwk),
    ecdsaPublicJwk: JSON.stringify(remotePeer.publicKeys.ecdsaPublicJwk),
    fingerprint: check.fingerprint,
    verified: false,
    keyChanged: false,
    previousFingerprint: null,
  };
  const result = await upsertPeer(candidate, allowKeyRotation);
  if (allowKeyRotation) clearCryptoCaches();
  return result;
}

/**
 * 1.4 Reconciles paired peers via GET /api/peers on connect and app resume.
 * Fixes invite creator permanently missing peer:paired while app was backgrounded.
 */
export async function reconcilePeers(): Promise<{
  peer: PairedPeer | null;
  changed: boolean;
  keyChanged: boolean;
}> {
  if (!relayClient.isRegistered) {
    return { peer: await getPrimaryPeer(), changed: false, keyChanged: false };
  }
  try {
    const [profile, remotePeers, currentLocal] = await Promise.all([
      loadProfile(),
      relayClient.fetchPeers(),
      getPrimaryPeer(),
    ]);
    if (remotePeers.length === 0) {
      return { peer: currentLocal, changed: false, keyChanged: false };
    }
    const primary = remotePeers.sort((a, b) => (b.pairedAt || 0) - (a.pairedAt || 0))[0];
    const convId = deterministicConversationId(profile.deviceId, primary.deviceId);
    const { peer, keyChanged } = await persistPairedPeer(profile, primary, convId, false);
    const changed = !currentLocal || currentLocal.deviceId !== peer.deviceId || keyChanged;
    return { peer, changed, keyChanged };
  } catch {
    return { peer: await getPrimaryPeer(), changed: false, keyChanged: false };
  }
}

export async function acceptPeerKeyChange(peerDeviceId: string): Promise<PairedPeer | null> {
  const [profile, remotePeers] = await Promise.all([loadProfile(), relayClient.fetchPeers()]);
  const target = remotePeers.find((p) => p.deviceId === peerDeviceId);
  if (!target) return null;
  const convId = deterministicConversationId(profile.deviceId, target.deviceId);
  const { peer } = await persistPairedPeer(profile, target, convId, true);
  return peer;
}

function parsePeerKeys(peer: PairedPeer): { ecdh: EcPublicJwk; ecdsa: EcPublicJwk } | null {
  if (!peer.ecdhPublicJwk || !peer.ecdsaPublicJwk) return null;
  try {
    const ecdh = JSON.parse(peer.ecdhPublicJwk) as EcPublicJwk;
    const ecdsa = JSON.parse(peer.ecdsaPublicJwk) as EcPublicJwk;
    const check = validatePeerPublicKeys({
      ecdhPublicJwk: ecdh,
      ecdsaPublicJwk: ecdsa,
      fingerprint: peer.fingerprint ?? '',
    });
    if (!check.ok) return null;
    return { ecdh, ecdsa };
  } catch {
    return null;
  }
}

// --- 1.2 E2EE Call Signaling ---

export async function sendEncryptedCallSignal(
  peerId: string,
  signal: SignalPayload,
): Promise<boolean> {
  const [profile, peer] = await Promise.all([loadProfile(), getPrimaryPeer()]);
  if (!peer || peer.deviceId !== peerId || peer.keyChanged) return false;
  const keys = parsePeerKeys(peer);
  if (!keys || !relayClient.isRegistered) return false;

  const identity = await getOrCreateIdentityKeys();
  const convId = peer.conversationId || deterministicConversationId(profile.deviceId, peer.deviceId);
  const sharedKey = derivePairSharedKey(identity.ecdhPrivateBytes, keys.ecdh, convId);
  const envelope = await encryptAndSignSignal({
    id: await generateId('sig'),
    conversationId: convId,
    senderDeviceId: profile.deviceId,
    recipientDeviceId: peer.deviceId,
    signal,
    sharedKey,
    myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
  });
  return relayClient.sendCallSignalEnvelope(peer.deviceId, envelope);
}

export async function decryptIncomingCallSignal(
  fromDeviceId: string,
  envelope: EncryptedEnvelope,
): Promise<{ peerName: string; signal: SignalPayload } | null> {
  const [profile, peer] = await Promise.all([loadProfile(), getPrimaryPeer()]);
  if (!peer || peer.deviceId !== fromDeviceId || peer.keyChanged) return null;
  const keys = parsePeerKeys(peer);
  if (!keys) return null;

  const identity = await getOrCreateIdentityKeys();
  const convId = peer.conversationId || deterministicConversationId(profile.deviceId, peer.deviceId);
  const sharedKey = derivePairSharedKey(identity.ecdhPrivateBytes, keys.ecdh, convId);
  try {
    const signal = decryptAndVerifySignal<SignalPayload>({
      envelope,
      expectedSenderId: peer.deviceId,
      expectedRecipientId: profile.deviceId,
      expectedConversationId: convId,
      sharedKey,
      peerEcdsaPublicJwk: keys.ecdsa,
    });
    return { peerName: peer.displayName, signal };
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
  if (peer.keyChanged) return 'pending';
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

// --- 1.6 Persistent Outbox for edits, deletes, and read receipts ---

export async function sendMessageEdit(
  peer: PairedPeer,
  messageId: string,
  text: string,
  editedAt: number,
): Promise<void> {
  const outboxId = `edit_${messageId}`;
  await enqueueOutbox({
    id: outboxId,
    kind: 'edit',
    peerId: peer.deviceId,
    targetId: messageId,
    payloadJson: JSON.stringify({ messageId, text, editedAt }),
  });
  await flushOutbox().catch(() => {});
}

export async function sendMessageDelete(peer: PairedPeer, messageId: string): Promise<void> {
  const outboxId = `del_${messageId}`;
  await enqueueOutbox({
    id: outboxId,
    kind: 'delete',
    peerId: peer.deviceId,
    targetId: messageId,
    payloadJson: JSON.stringify({ messageId, deletedAt: Date.now() }),
  });
  await flushOutbox().catch(() => {});
}

export async function syncPushTokenToRelay(): Promise<void> {
  if (!relayClient.isRegistered) return;
  const token = await fetchNativeFcmToken();
  if (token) {
    await relayClient.registerPushToken(token).catch(() => {});
  }
}

export async function sendDeliveredReceipt(peer: PairedPeer, messageIds: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(messageIds)).slice(0, 200);
  if (uniqueIds.length === 0) return;
  const outboxId = await generateId('dlvr');
  await enqueueOutbox({
    id: outboxId,
    kind: 'receipt',
    peerId: peer.deviceId,
    targetId: uniqueIds[0],
    payloadJson: JSON.stringify({ messageIds: uniqueIds, status: 'delivered' }),
  });
  await flushOutbox().catch(() => {});
}

export async function sendReadReceipt(peer: PairedPeer, messageIds: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(messageIds)).slice(0, 200);
  if (uniqueIds.length === 0) return;
  const outboxId = await generateId('rcpt');
  await enqueueOutbox({
    id: outboxId,
    kind: 'receipt',
    peerId: peer.deviceId,
    targetId: uniqueIds[0],
    payloadJson: JSON.stringify({ messageIds: uniqueIds, status: 'read' }),
  });
  await flushOutbox().catch(() => {});
}

export async function flushOutbox(): Promise<void> {
  if (outboxInFlight || !relayClient.isRegistered) return;
  outboxInFlight = true;
  try {
    const [profile, peer, items] = await Promise.all([
      loadProfile(),
      getPrimaryPeer(),
      listDueOutbox(30),
    ]);
    if (!peer || peer.keyChanged || items.length === 0) return;
    const keys = parsePeerKeys(peer);
    if (!keys) return;

    const identity = await getOrCreateIdentityKeys();
    const convId = peer.conversationId || deterministicConversationId(profile.deviceId, peer.deviceId);
    const sharedKey = derivePairSharedKey(identity.ecdhPrivateBytes, keys.ecdh, convId);

    for (const item of items) {
      if (item.peerId !== peer.deviceId) continue;
      try {
        if (item.kind === 'edit') {
          const payload = JSON.parse(item.payloadJson) as EditPayload;
          const env = await encryptAndSignEnvelope<EditPayload>({
            id: item.id,
            conversationId: convId,
            senderDeviceId: profile.deviceId,
            recipientDeviceId: peer.deviceId,
            kind: 'edit',
            payload,
            sharedKey,
            myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
          });
          await relayClient.sendEnvelope(env);
          await markOutboxDone(item.id);
        } else if (item.kind === 'delete') {
          const payload = JSON.parse(item.payloadJson) as DeletePayload;
          const env = await encryptAndSignEnvelope<DeletePayload>({
            id: item.id,
            conversationId: convId,
            senderDeviceId: profile.deviceId,
            recipientDeviceId: peer.deviceId,
            kind: 'delete',
            payload,
            sharedKey,
            myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
          });
          await relayClient.sendEnvelope(env);
          await markOutboxDone(item.id);
        } else if (item.kind === 'receipt') {
          const payload = JSON.parse(item.payloadJson) as ReceiptPayload;
          const env = await encryptAndSignEnvelope<ReceiptPayload>({
            id: item.id,
            conversationId: convId,
            senderDeviceId: profile.deviceId,
            recipientDeviceId: peer.deviceId,
            kind: 'receipt',
            payload,
            sharedKey,
            myEcdsaPrivateBytes: identity.ecdsaPrivateBytes,
          });
          await relayClient.sendEnvelope(env);
          if (payload.status === 'read') {
            await markReadReceiptsSent(payload.messageIds);
          }
          await markOutboxDone(item.id);
        }
      } catch {
        await bumpOutboxAttempt(item.id, item.attempts);
      }
    }
  } finally {
    outboxInFlight = false;
  }
}

async function quarantineEnvelope(envelope: EncryptedEnvelope, reason: RejectReason): Promise<void> {
  await saveQuarantinedEnvelope(envelope.id, envelope.senderDeviceId || 'unknown', reason).catch(() => {});
  await relayClient.rejectEnvelopes([{ id: envelope.id, reason }]).catch(() => {});
}

export async function processIncomingEnvelope(
  envelope: EncryptedEnvelope,
): Promise<IncomingProcessResult> {
  if (!envelope?.id || !envelope?.senderDeviceId || !envelope?.recipientDeviceId) {
    return { chatChanged: false, vaultChanged: false };
  }
  if (inFlightIncoming.has(envelope.id)) {
    return { chatChanged: false, vaultChanged: false };
  }
  inFlightIncoming.add(envelope.id);

  try {
    const [profile, peer] = await Promise.all([loadProfile(), getPrimaryPeer()]);
    if (envelope.recipientDeviceId !== profile.deviceId) {
      await quarantineEnvelope(envelope, 'WRONG_RECIPIENT');
      return { chatChanged: false, vaultChanged: false, quarantined: true };
    }
    if (!peer || peer.deviceId !== envelope.senderDeviceId) {
      await quarantineEnvelope(envelope, 'UNKNOWN_SENDER');
      return { chatChanged: false, vaultChanged: false, quarantined: true };
    }
    if (peer.keyChanged) {
      // Do not decrypt or ACK while peer key rotation is unverified
      return { chatChanged: false, vaultChanged: false };
    }
    if (!Number.isFinite(envelope.expiresAt) || envelope.expiresAt <= Date.now()) {
      await quarantineEnvelope(envelope, 'EXPIRED');
      return { chatChanged: false, vaultChanged: false, quarantined: true };
    }
    const expectedConvId = deterministicConversationId(profile.deviceId, peer.deviceId);
    if (envelope.conversationId !== expectedConvId) {
      await quarantineEnvelope(envelope, 'SCHEMA_INVALID');
      return { chatChanged: false, vaultChanged: false, quarantined: true };
    }

    const keys = parsePeerKeys(peer);
    if (!keys) return { chatChanged: false, vaultChanged: false };

    const identity = await getOrCreateIdentityKeys();
    const sharedKey = derivePairSharedKey(
      identity.ecdhPrivateBytes,
      keys.ecdh,
      envelope.conversationId,
    );

    const decryptOrQuarantine = <T,>(): T | null => {
      try {
        return decryptAndVerifyEnvelope<T>({
          envelope,
          sharedKey,
          peerEcdsaPublicJwk: keys.ecdsa,
          enforceExpiry: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        const reason: RejectReason = msg.includes('signature')
          ? 'BAD_SIGNATURE'
          : msg.includes('expired')
            ? 'EXPIRED'
            : 'DECRYPT_FAIL';
        quarantineEnvelope(envelope, reason).catch(() => {});
        return null;
      }
    };

    if (envelope.kind === 'receipt') {
      const receipt = decryptOrQuarantine<ReceiptPayload>();
      if (!receipt || !Array.isArray(receipt.messageIds)) {
        return { chatChanged: false, vaultChanged: false, quarantined: true };
      }
      if (receipt.status === 'delivered' || receipt.status === 'read') {
        await Promise.all(
          receipt.messageIds
            .filter((id): id is string => typeof id === 'string')
            .map((id) => updateMessageStatus(id, receipt.status, envelope.senderDeviceId)),
        );
      }
      await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: true, vaultChanged: false };
    }

    if (envelope.kind === 'edit') {
      const payload = decryptOrQuarantine<EditPayload>();
      if (!payload || typeof payload.messageId !== 'string' || typeof payload.text !== 'string') {
        return { chatChanged: false, vaultChanged: false, quarantined: true };
      }
      const existing = await getMessageMeta(payload.messageId);
      if (existing && existing.senderId === envelope.senderDeviceId) {
        await updateMessageText(payload.messageId, payload.text, payload.editedAt || envelope.sentAt);
      } else if (!existing) {
        // 1.6 Buffer out-of-order edit until the message arrives
        await savePendingEdit(
          payload.messageId,
          envelope.senderDeviceId,
          payload.text,
          payload.editedAt || envelope.sentAt,
        );
      }
      await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: true, vaultChanged: false };
    }

    if (envelope.kind === 'delete') {
      const payload = decryptOrQuarantine<DeletePayload>();
      if (!payload || typeof payload.messageId !== 'string') {
        return { chatChanged: false, vaultChanged: false, quarantined: true };
      }
      let deletedMedia = false;
      const existing = await getMessageMeta(payload.messageId);
      if (existing && existing.senderId === envelope.senderDeviceId) {
        const res = await deleteMessageById(payload.messageId, true, {
          peerId: envelope.senderDeviceId,
          senderId: envelope.senderDeviceId,
          deletedAt: payload.deletedAt || envelope.sentAt,
        });
        deletedMedia = res.deletedMedia;
      } else if (!existing) {
        // 1.6 Record tombstone so late-arriving message is never resurrected
        await saveTombstone(
          payload.messageId,
          envelope.senderDeviceId,
          envelope.senderDeviceId,
          payload.deletedAt || envelope.sentAt,
        );
      }
      await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: true, vaultChanged: deletedMedia };
    }

    if (envelope.kind === 'msg') {
      const payload = decryptOrQuarantine<MessagePayload>();
      if (!payload || typeof payload.text !== 'string') {
        return { chatChanged: false, vaultChanged: false, quarantined: true };
      }

      // 1.6 Check tombstones BEFORE downloading media so deleted messages never leave orphan Vault files
      if (await isMessageTombstoned(envelope.id)) {
        await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
        return { chatChanged: false, vaultChanged: false };
      }

      const validMediaRef =
        payload.media &&
        typeof payload.media.blobId === 'string' &&
        (payload.media.mediaKind === 'photo' ||
          payload.media.mediaKind === 'video' ||
          payload.media.mediaKind === 'audio') &&
        typeof payload.media.mimeType === 'string' &&
        typeof payload.media.mediaKeyB64 === 'string' &&
        typeof payload.media.mediaIvB64 === 'string'
          ? payload.media
          : undefined;

      let localMediaUri: string | null = null;
      let mediaState: StoredMessage['mediaState'] = 'none';
      const mediaRefJson = validMediaRef ? JSON.stringify(validMediaRef) : null;
      const mediaKind = validMediaRef?.mediaKind ?? payload.mediaKind ?? null;
      let vaultChanged = false;
      let blobIdToDeleteAfterCommit: string | null = null;

      if (validMediaRef) {
        mediaState = 'pending';
        try {
          const localId = await generateId('media');
          const downloaded = await downloadAndDecryptMedia({
            localId,
            media: validMediaRef,
          });
          localMediaUri = downloaded.uri;
          await saveMediaItem({
            id: localId,
            kind: validMediaRef.mediaKind,
            uri: downloaded.uri,
            title:
              validMediaRef.title ||
              `${validMediaRef.mediaKind === 'video' ? 'Video' : validMediaRef.mediaKind === 'audio' ? 'Voice note' : 'Photo'} Snap`,
            mimeType: validMediaRef.mimeType,
            sizeBytes: downloaded.sizeBytes,
            saved: false,
            favourite: false,
            source: validMediaRef.mediaKind === 'audio' ? 'chat' : 'snap',
            direction: 'received',
            encrypted: downloaded.encrypted,
            createdAt: envelope.sentAt,
          });
          mediaState = 'done';
          vaultChanged = true;
          blobIdToDeleteAfterCommit = validMediaRef.blobId;
        } catch (err) {
          // 1.5 Preserve mediaRefJson + state so user can retry download instead of losing media forever
          mediaState = err instanceof MediaBlobExpiredError ? 'expired' : 'failed';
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
        mediaRefJson,
        mediaState,
        status: 'delivered',
        readReceiptSent: false,
        editedAt: null,
        starred: false,
        createdAt: envelope.sentAt,
      };
      const saved = await saveMessage(stored);
      // 1.5 Delete relay blob strictly AFTER both saveMediaItem and saveMessage succeed
      if (saved && blobIdToDeleteAfterCommit) {
        relayClient.deleteMediaBlob(blobIdToDeleteAfterCommit).catch(() => {});
      }
      if (saved) {
        // 2.4 Send real delivered receipt (two grey ticks) via persistent outbox
        sendDeliveredReceipt(peer, [envelope.id]).catch(() => {});
      }
      // Always ACK envelope once durable message row (+ mediaRefJson if failed) is persisted safely
      await relayClient.ackEnvelopes([envelope.id]).catch(() => {});
      return { chatChanged: saved, vaultChanged, msg: stored };
    }

    await quarantineEnvelope(envelope, 'UNSUPPORTED_KIND');
    return { chatChanged: false, vaultChanged: false, quarantined: true };
  } finally {
    inFlightIncoming.delete(envelope.id);
  }
}

/**
 * 1.5 Tap-to-retry download for a received message whose media download previously failed.
 */
export async function retryDownloadMessageMedia(
  messageId: string,
): Promise<{ ok: boolean; state: 'done' | 'failed' | 'expired'; uri?: string }> {
  if (inFlightDownloads.has(messageId)) {
    return { ok: false, state: 'failed' };
  }
  const msg = await getMessageById(messageId);
  if (msg?.mediaState === 'done' && msg.mediaId) {
    return { ok: true, state: 'done', uri: msg.mediaId };
  }
  if (!msg || !msg.mediaRefJson) return { ok: false, state: 'expired' };
  let ref: EncryptedMediaRef;
  try {
    ref = JSON.parse(msg.mediaRefJson) as EncryptedMediaRef;
  } catch {
    await updateMessageMediaState(messageId, 'expired');
    return { ok: false, state: 'expired' };
  }

  inFlightDownloads.add(messageId);
  await updateMessageMediaState(messageId, 'pending');
  try {
    const localId = await generateId('media');
    const downloaded = await downloadAndDecryptMedia({ localId, media: ref });
    await saveMediaItem({
      id: localId,
      kind: ref.mediaKind,
      uri: downloaded.uri,
      title:
        ref.title ||
        `${ref.mediaKind === 'video' ? 'Video' : ref.mediaKind === 'audio' ? 'Voice note' : 'Photo'} Snap`,
      mimeType: ref.mimeType,
      sizeBytes: downloaded.sizeBytes,
      saved: false,
      favourite: false,
      source: ref.mediaKind === 'audio' ? 'chat' : 'snap',
      direction: 'received',
      encrypted: downloaded.encrypted,
      createdAt: msg.createdAt,
    });
    await updateMessageMediaState(messageId, 'done', downloaded.uri);
    relayClient.deleteMediaBlob(ref.blobId).catch(() => {});
    return { ok: true, state: 'done', uri: downloaded.uri };
  } catch (err) {
    const nextState = err instanceof MediaBlobExpiredError ? 'expired' : 'failed';
    await updateMessageMediaState(messageId, nextState);
    return { ok: false, state: nextState };
  } finally {
    inFlightDownloads.delete(messageId);
  }
}

/**
 * 1.9 Background migration: encrypts any legacy plaintext Vault files into `.cove`
 * (write -> verify decrypt -> update DB -> delete plaintext original).
 */
export async function migratePlaintextVaultFiles(): Promise<boolean> {
  if (migrationInFlight) return false;
  migrationInFlight = true;
  let migratedAny = false;
  try {
    let offset = 0;
    for (let page = 0; page < 10; page++) {
      const pending = await listUnencryptedMediaItems(offset, 50);
      if (pending.length === 0) break;
      let pageMigrated = 0;
      for (const item of pending) {
        if (isEncryptedVaultUri(item.uri)) {
          await markMediaItemEncrypted(item.id, item.uri, item.uri, item.sizeBytes);
          pageMigrated++;
          continue;
        }
        try {
          const res = await encryptExistingVaultFile(item.uri, item.id);
          await markMediaItemEncrypted(item.id, res.uri, item.uri, res.sizeBytes);
          await FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => {});
          migratedAny = true;
          pageMigrated++;
        } catch {
          // Leave original untouched & advance offset so missing files never starve later items
        }
      }
      if (pageMigrated === 0) offset += pending.length;
      if (pending.length < 50) break;
    }
  } finally {
    migrationInFlight = false;
  }
  return migratedAny;
}

export async function syncPendingEnvelopes(): Promise<{
  chatChanged: boolean;
  vaultChanged: boolean;
  keyChanged?: boolean;
}> {
  if (!relayClient.isRegistered) return { chatChanged: false, vaultChanged: false };
  let chatChanged = false;
  let vaultChanged = false;
  let keyChanged = false;

  const peerSync = await reconcilePeers();
  if (peerSync.changed) chatChanged = true;
  if (peerSync.keyChanged) keyChanged = true;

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
    // Transient fetch error
  }

  await flushOutbox().catch(() => {});

  try {
    const peer = await getPrimaryPeer();
    if (peer && !peer.keyChanged) {
      const outgoing = await listPendingOutgoingMessages(peer.deviceId);
      for (const msg of outgoing) {
        if (inFlightOutgoing.has(msg.id)) continue;
        const inferredKind =
          msg.mediaKind ??
          (msg.mediaId
            ? msg.text.toLowerCase().includes('video')
              ? 'video'
              : msg.text.toLowerCase().includes('voice')
                ? 'audio'
                : 'photo'
            : undefined);
        const status = await sendEncryptedMessage(
          peer,
          msg,
          msg.mediaId ? 'snap' : 'text',
          inferredKind,
        ).catch(() => 'pending' as const);
        if (status === 'sent') chatChanged = true;
      }
    }
  } catch {
    // Retry next reconnect
  }

  return { chatChanged, vaultChanged, keyChanged };
}
