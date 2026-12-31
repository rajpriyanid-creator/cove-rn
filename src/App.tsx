/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Images,
  Lock,
  MessageCircle,
  Phone,
  User,
  WifiOff,
} from 'lucide-react';
import { CallOverlay } from './components/CallOverlay';
import { CallsView } from './components/CallsView';
import { CameraOverlay } from './components/CameraOverlay';
import { ChatView } from './components/ChatView';
import { ImportWizardModal } from './components/ImportWizardModal';
import { MediaViewerModal } from './components/MediaViewerModal';
import { OnboardingView } from './components/OnboardingView';
import { PairingModal } from './components/PairingModal';
import { SettingsView } from './components/SettingsView';
import { VaultView } from './components/VaultView';
import {
  derivePairSharedKey,
  encryptAndSignEnvelope,
  encryptMediaObjectForTransfer,
  decryptMediaObjectFromTransfer,
  randomId,
  sha256Hex,
  verifyAndDecryptEnvelope,
} from './core/crypto/e2ee';
import { useOnlineStatus } from './core/hooks/usePwa';
import {
  generateImageThumbnail,
  generateVideoThumbnail,
  inferCategoryFromMime,
  inferMimeFromFilename,
  readAudioDuration,
} from './core/media/thumbnails';
import {
  acceptPairingInvite,
  createPairingInvite,
  deleteRemoteBlob,
  downloadEncryptedBlob,
  fetchPeers,
  fetchQueuedEnvelopes,
  postEnvelopeHttp,
  registerDevice,
  relaySocket,
  revokePeer,
  uploadEncryptedBlobChunked,
} from './core/network/relayClient';
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type CallRecord,
  type DecryptedPayload,
  type ImportRecord,
  type LocalMessage,
  type LocalProfile,
  type MediaAttachmentRef,
  type MediaItem,
  type PairedDevice,
  type TransferJob,
} from './core/storage/types';
import { vaultDb } from './core/storage/vaultDb';
import {
  WebRtcCallController,
  type ActiveCallSnapshot,
  type CallRecordingResult,
} from './features/calls/webrtcManager';
import type { CallType, EncryptedEnvelope, WsServerMessage } from './shared/protocol';

type NavTab = 'calls' | 'snap' | 'chat' | 'vault' | 'profile';

const AVATAR_COLORS = ['#1F1F1F', '#2E2E2E', '#3D3D3D', '#4A4A4A', '#262626', '#171717'];

export default function App() {
  const isOnline = useOnlineStatus();

  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [tab, setTab] = useState<NavTab>('chat');

  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [peers, setPeers] = useState<PairedDevice[]>([]);
  const [messages, setMessages] = useState<LocalMessage[]>([]);
  const [mediaItems, setMediaItems] = useState<MediaItem[]>([]);
  const [transfers, setTransfers] = useState<TransferJob[]>([]);
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [imports, setImports] = useState<ImportRecord[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  const [wsConnected, setWsConnected] = useState(false);
  const [peerTyping, setPeerTyping] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  // Viewer modal state
  const [viewerItems, setViewerItems] = useState<MediaItem[]>([]);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);

  // WebRTC call state
  const [activeCall, setActiveCall] = useState<ActiveCallSnapshot | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);

  // Toast banner for transient notices
  const [toast, setToast] = useState<string | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

  const sharedKeysRef = useRef<Map<string, CryptoKey>>(new Map());
  const transferAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const profileRef = useRef<LocalProfile | null>(null);
  const peersRef = useRef<PairedDevice[]>([]);
  const settingsRef = useRef<AppSettings>(DEFAULT_SETTINGS);
  const typingClearTimerRef = useRef<number | null>(null);

  profileRef.current = profile;
  peersRef.current = peers;
  settingsRef.current = settings;

  const activePeer = peers.find((p) => !p.revoked) ?? null;

  // Enforce pure black dark theme permanently
  useEffect(() => {
    document.documentElement.classList.add('dark');
  }, []);

  const reloadLocalData = useCallback(async () => {
    const [pr, ps, ms, md, ts, cs, imps, st] = await Promise.all([
      vaultDb.getProfile(),
      vaultDb.getPeers(),
      vaultDb.getMessages(),
      vaultDb.getMediaItems(),
      vaultDb.getTransfers(),
      vaultDb.getCalls(),
      vaultDb.getImports(),
      vaultDb.getSettings(),
    ]);
    setProfile(pr);
    setPeers(ps);
    setMessages(ms);
    setMediaItems(md);
    setTransfers(ts);
    setCalls(cs);
    setImports(imps);
    setSettings(st);
    return { pr, ps, ms, st };
  }, []);

  const getSharedKeyForPeer = useCallback(async (peer: PairedDevice): Promise<CryptoKey> => {
    const cached = sharedKeysRef.current.get(peer.conversationId);
    if (cached) return cached;
    const keys = await vaultDb.getOrCreateDeviceKeys();
    const derived = await derivePairSharedKey(
      keys.ecdhPrivateKey,
      peer.publicKeys.ecdhPublicJwk,
      peer.conversationId
    );
    sharedKeysRef.current.set(peer.conversationId, derived);
    return derived;
  }, []);

  const sendEncryptedPayload = useCallback(
    async (
      peer: PairedDevice,
      kind: EncryptedEnvelope['kind'],
      payload: DecryptedPayload,
      envelopeId?: string
    ): Promise<{ envelope: EncryptedEnvelope; sentLive: boolean }> => {
      const me = profileRef.current;
      if (!me) throw new Error('No local identity');
      const keys = await vaultDb.getOrCreateDeviceKeys();
      const sharedKey = await getSharedKeyForPeer(peer);
      const envelope = await encryptAndSignEnvelope({
        id: envelopeId ?? randomId('env'),
        conversationId: peer.conversationId,
        senderDeviceId: me.deviceId,
        recipientDeviceId: peer.deviceId,
        kind,
        payload,
        sharedKey,
        myEcdsaPrivateKey: keys.ecdsaPrivateKey,
      });

      let sentLive = relaySocket.sendEnvelope(envelope);
      if (!sentLive && navigator.onLine) {
        sentLive = await postEnvelopeHttp({ deviceId: me.deviceId, authToken: me.authToken }, envelope).catch(
          () => false
        );
      }
      return { envelope, sentLive };
    },
    [getSharedKeyForPeer]
  );

  // WebRTC call controller singleton
  const callCtrlRef = useRef<WebRtcCallController | null>(null);
  if (!callCtrlRef.current) {
    callCtrlRef.current = new WebRtcCallController({
      onStateChange: (s) => setActiveCall(s),
      onStreams: (l, r) => {
        setLocalStream(l);
        setRemoteStream(r);
      },
      onRecordingComplete: async (rec: CallRecordingResult) => {
        try {
          const mediaId = randomId('rec');
          const contentHash = await sha256Hex(rec.bytes);
          await vaultDb.putEncryptedMediaBlob(mediaId, rec.mimeType, rec.bytes);
          const item: MediaItem = {
            id: mediaId,
            contentHash,
            filename: `call_recording_${new Date(rec.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.webm`,
            mimeType: rec.mimeType,
            category: 'recording',
            origin: 'call_recording',
            sizeBytes: rec.bytes.byteLength,
            durationSec: rec.durationSec,
            createdAt: Date.now(),
            originalTimestamp: rec.startedAt,
            senderLabel: 'Me',
            recipientLabel: rec.peerName,
            saved: true,
            favourite: false,
            hasThumbnail: false,
            isLocalCached: true,
            recordingMeta: {
              callId: rec.callId,
              participants: ['Me', rec.peerName],
              startedAt: rec.startedAt,
              durationSec: rec.durationSec,
              bothConsented: true,
            },
          };
          await vaultDb.saveMediaItem(item);
          setMediaItems(await vaultDb.getMediaItems());
          showToast('Call recording encrypted and saved to Vault');
        } catch {
          showToast('Failed to save call recording');
        }
      },
      onCallFinished: async (finalState, outcome) => {
        const peer = peersRef.current.find((p) => p.deviceId === finalState.peerDeviceId);
        const callRec: CallRecord = {
          id: finalState.callId,
          conversationId: peer?.conversationId || 'unknown',
          peerDeviceId: finalState.peerDeviceId,
          peerName: finalState.peerName,
          direction: finalState.direction,
          callType: finalState.callType,
          startedAt: finalState.startedAt ?? Date.now(),
          endedAt: Date.now(),
          durationSec: finalState.durationSec,
          outcome,
          recordingConsented: finalState.recordingState === 'recording',
        };
        await vaultDb.saveCall(callRec);
        setCalls(await vaultDb.getCalls());

        // Add subtle call event entry into local chat timeline
        if (peer) {
          const msg: LocalMessage = {
            id: `callmsg_${finalState.callId}`,
            conversationId: peer.conversationId,
            senderDeviceId: finalState.direction === 'outgoing' ? profileRef.current?.deviceId || '' : finalState.peerDeviceId,
            isMine: finalState.direction === 'outgoing',
            kind: 'call_event',
            text: '',
            createdAt: Date.now(),
            deliveryState: 'delivered',
            reactions: {},
            starred: false,
            pinned: false,
            saved: false,
            callSummary: {
              callId: finalState.callId,
              callType: finalState.callType,
              outcome: outcome === 'busy' ? 'missed' : outcome,
              durationSec: finalState.durationSec,
            },
          };
          await vaultDb.saveMessage(msg);
          setMessages(await vaultDb.getMessages());
        }
      },
    });
  }

  // Handle incoming decrypted envelopes idempotently
  const handleIncomingEnvelope = useCallback(
    async (env: EncryptedEnvelope) => {
      const me = profileRef.current;
      if (!me) return;
      const peer = peersRef.current.find((p) => p.deviceId === env.senderDeviceId && !p.revoked);
      if (!peer) return;

      try {
        const sharedKey = await getSharedKeyForPeer(peer);
        const payload = await verifyAndDecryptEnvelope<DecryptedPayload>({
          envelope: env,
          sharedKey,
          peerEcdsaPublicJwk: peer.publicKeys.ecdsaPublicJwk,
        });

        if (payload.type === 'profile') {
          const updated: PairedDevice = {
            ...peer,
            displayName: payload.displayName,
            avatarColor: payload.avatarColor,
          };
          await vaultDb.savePeer(updated);
          setPeers(await vaultDb.getPeers());
        } else if (payload.type === 'msg') {
          const existing = await vaultDb.getMessage(payload.messageId);
          if (!existing) {
            const msg: LocalMessage = {
              id: payload.messageId,
              conversationId: peer.conversationId,
              senderDeviceId: env.senderDeviceId,
              isMine: false,
              kind: payload.kind,
              text: payload.text,
              createdAt: payload.createdAt,
              deliveryState: 'delivered',
              replyToId: payload.replyToId,
              replyPreview: payload.replyPreview,
              replySenderName: payload.replySenderName,
              reactions: {},
              starred: false,
              pinned: false,
              saved: false,
              expiresAt: payload.expiresAt,
              viewOnce: payload.viewOnce,
              batchId: payload.batchId,
              attachments: payload.attachments,
            };
            await vaultDb.saveMessage(msg);

            // Register attachment metadata in Vault & lazily pull small thumbnails
            if (payload.attachments?.length) {
              for (const att of payload.attachments) {
                const existingMedia = await vaultDb.getMediaItem(att.mediaId);
                if (!existingMedia) {
                  const mediaRec: MediaItem = {
                    id: att.mediaId,
                    contentHash: att.plainSha256,
                    filename: att.name,
                    mimeType: att.mimeType,
                    category: att.category,
                    origin: att.origin,
                    sizeBytes: att.sizeBytes,
                    width: att.width,
                    height: att.height,
                    durationSec: att.durationSec,
                    createdAt: payload.createdAt,
                    originalTimestamp: payload.createdAt,
                    senderDeviceId: env.senderDeviceId,
                    senderLabel: payload.senderName || peer.displayName,
                    recipientLabel: 'Me',
                    conversationId: peer.conversationId,
                    saved: !att.viewOnce,
                    favourite: false,
                    hasThumbnail: false,
                    linkedMessageId: msg.id,
                    isLocalCached: false,
                    remoteRef: {
                      blobId: att.blobId,
                      ivB64: att.ivB64,
                      dekRawB64: att.dekRawB64,
                      ciphertextSha256: att.ciphertextSha256,
                    },
                  };
                  await vaultDb.saveMediaItem(mediaRec);
                }

                // Fetch encrypted thumbnail right away if provided & not view-once
                if (att.thumbBlobId && att.thumbIvB64 && att.thumbDekRawB64 && !att.viewOnce) {
                  downloadEncryptedBlob({
                    creds: { deviceId: me.deviceId, authToken: me.authToken },
                    blobId: att.thumbBlobId,
                  })
                    .then(async ({ bytes }) => {
                      const plain = await decryptMediaObjectFromTransfer(
                        bytes,
                        att.thumbIvB64!,
                        att.thumbDekRawB64!,
                        att.thumbCipherSha256
                      );
                      await vaultDb.putEncryptedThumb(att.mediaId, 'image/jpeg', plain);
                      const rec = await vaultDb.getMediaItem(att.mediaId);
                      if (rec) {
                        rec.hasThumbnail = true;
                        await vaultDb.saveMediaItem(rec);
                        setMediaItems(await vaultDb.getMediaItems());
                      }
                      deleteRemoteBlob({ deviceId: me.deviceId, authToken: me.authToken }, att.thumbBlobId!);
                    })
                    .catch(() => undefined);
                }
              }
              setMediaItems(await vaultDb.getMediaItems());
            }

            // Update peer name if provided
            if (payload.senderName && payload.senderName !== peer.displayName) {
              const updatedPeer = { ...peer, displayName: payload.senderName, avatarColor: payload.senderColor || peer.avatarColor };
              await vaultDb.savePeer(updatedPeer);
              setPeers(await vaultDb.getPeers());
            }

            setMessages(await vaultDb.getMessages());

            // Send delivered/read receipt
            const status = settingsRef.current.readReceipts && document.visibilityState === 'visible' ? 'read' : 'delivered';
            sendEncryptedPayload(peer, 'receipt', {
              type: 'receipt',
              messageIds: [payload.messageId],
              status,
              at: Date.now(),
            }).catch(() => undefined);

            // Privacy-safe browser notification (no text preview by default!)
            if (
              !settingsRef.current.chatMuted &&
              document.visibilityState !== 'visible' &&
              'Notification' in window &&
              Notification.permission === 'granted'
            ) {
              new Notification('Cove', {
                body: settingsRef.current.notificationPreviews
                  ? `${payload.senderName}: ${payload.text || 'Sent media'}`
                  : 'New encrypted message',
                icon: '/pwa-192x192.png',
              });
            }
          }
        } else if (payload.type === 'receipt') {
          let changed = false;
          for (const id of payload.messageIds) {
            const m = await vaultDb.getMessage(id);
            if (!m || !m.isMine) continue;
            if (payload.status === 'read' && m.deliveryState !== 'read') {
              m.deliveryState = 'read';
              await vaultDb.saveMessage(m);
              changed = true;
            } else if (payload.status === 'delivered' && m.deliveryState !== 'read' && m.deliveryState !== 'delivered') {
              m.deliveryState = 'delivered';
              await vaultDb.saveMessage(m);
              changed = true;
            } else if (payload.status === 'viewed') {
              m.viewedAt = payload.at;
              await vaultDb.saveMessage(m);
              changed = true;
            }
          }
          if (changed) setMessages(await vaultDb.getMessages());
        } else if (payload.type === 'reaction') {
          const m = await vaultDb.getMessage(payload.messageId);
          if (m) {
            const list = new Set(m.reactions[payload.emoji] ?? []);
            if (payload.active) list.add(env.senderDeviceId);
            else list.delete(env.senderDeviceId);
            m.reactions = { ...m.reactions, [payload.emoji]: Array.from(list) };
            await vaultDb.saveMessage(m);
            setMessages(await vaultDb.getMessages());
          }
        } else if (payload.type === 'edit') {
          const m = await vaultDb.getMessage(payload.messageId);
          if (m && !m.isMine) {
            m.text = payload.text;
            m.editedAt = payload.editedAt;
            await vaultDb.saveMessage(m);
            setMessages(await vaultDb.getMessages());
          }
        } else if (payload.type === 'delete') {
          const m = await vaultDb.getMessage(payload.messageId);
          if (m) {
            m.deleted = true;
            m.deletedForAll = payload.forAll;
            m.text = '';
            m.attachments = [];
            await vaultDb.saveMessage(m);
            setMessages(await vaultDb.getMessages());
          }
        }

        // Acknowledge so server immediately deletes queued ciphertext copy
        relaySocket.ackEnvelopes([env.id]);
      } catch (err) {
        console.warn('Dropped unverified envelope:', err instanceof Error ? err.message : 'invalid');
      }
    },
    [getSharedKeyForPeer, sendEncryptedPayload]
  );

  // Sync peers + queued messages + flush offline outgoing messages
  const syncWithRelay = useCallback(
    async (me: LocalProfile) => {
      const creds = { deviceId: me.deviceId, authToken: me.authToken };
      try {
        const remotePeers = await fetchPeers(creds);
        for (const rp of remotePeers) {
          const local = peersRef.current.find((p) => p.deviceId === rp.deviceId);
          const merged: PairedDevice = {
            deviceId: rp.deviceId,
            conversationId: rp.conversationId,
            displayName: local?.displayName || `Device ${rp.deviceId.slice(-4)}`,
            avatarColor: local?.avatarColor || AVATAR_COLORS[1],
            publicKeys: rp.publicKeys,
            pairedAt: rp.pairedAt,
            verified: local?.verified ?? false,
            verifiedAt: local?.verifiedAt,
            revoked: false,
            online: rp.online,
            lastSeenAt: rp.lastSeenAt,
          };
          await vaultDb.savePeer(merged);
        }
        const refreshedPeers = await vaultDb.getPeers();
        setPeers(refreshedPeers);

        // Fetch any missed offline encrypted envelopes
        const queued = await fetchQueuedEnvelopes(creds);
        for (const env of queued) {
          await handleIncomingEnvelope(env);
        }

        // Retry any locally queued outgoing text messages
        const localMsgs = await vaultDb.getMessages();
        const unsent = localMsgs.filter((m) => m.isMine && (m.deliveryState === 'queued' || m.deliveryState === 'failed') && m.kind === 'text');
        for (const msg of unsent) {
          const peer = refreshedPeers.find((p) => p.conversationId === msg.conversationId && !p.revoked);
          if (!peer) continue;
          const { sentLive } = await sendEncryptedPayload(peer, 'msg', {
            type: 'msg',
            messageId: msg.id,
            kind: msg.kind,
            text: msg.text,
            createdAt: msg.createdAt,
            senderName: me.displayName,
            senderColor: me.avatarColor,
            replyToId: msg.replyToId,
            replyPreview: msg.replyPreview,
            replySenderName: msg.replySenderName,
            expiresAt: msg.expiresAt,
          });
          if (sentLive) {
            msg.deliveryState = 'sent';
            await vaultDb.saveMessage(msg);
          }
        }
        if (unsent.length > 0) setMessages(await vaultDb.getMessages());
      } catch {
        // Offline — local encrypted history remains fully usable
      }
    },
    [handleIncomingEnvelope, sendEncryptedPayload]
  );

  // Initial app boot
  useEffect(() => {
    (async () => {
      try {
        const { pr } = await reloadLocalData();
        // Auto-open pairing modal if opened via invite link
        if (new URLSearchParams(window.location.search).get('pair')) {
          setPairingOpen(true);
        }
        if (pr) {
          relaySocket.connect({ deviceId: pr.deviceId, authToken: pr.authToken });
          syncWithRelay(pr);
        }
      } catch (err) {
        setBootError(err instanceof Error ? err.message : 'Failed to initialize encrypted storage');
      } finally {
        setBooting(false);
      }
    })();
  }, [reloadLocalData, syncWithRelay]);

  // WebSocket event subscription
  useEffect(() => {
    const offStatus = relaySocket.onStatus((connected) => {
      setWsConnected(connected);
      if (connected && profileRef.current) {
        syncWithRelay(profileRef.current);
      }
    });

    const offMsg = relaySocket.onMessage(async (msg: WsServerMessage) => {
      if (msg.type === 'auth:ok') {
        const existing = await vaultDb.getPeers();
        for (const p of existing) {
          if (p.deviceId in msg.peerOnline) {
            p.online = msg.peerOnline[p.deviceId];
            await vaultDb.savePeer(p);
          }
        }
        setPeers(await vaultDb.getPeers());
      } else if (msg.type === 'envelope:new') {
        await handleIncomingEnvelope(msg.envelope);
      } else if (msg.type === 'envelope:sent') {
        const m = await vaultDb.getMessage(msg.id);
        if (m && m.deliveryState === 'queued') {
          m.deliveryState = 'sent';
          await vaultDb.saveMessage(m);
          setMessages(await vaultDb.getMessages());
        }
      } else if (msg.type === 'peer:paired') {
        const peer: PairedDevice = {
          deviceId: msg.peer.deviceId,
          conversationId: msg.conversationId,
          displayName: `Partner ${msg.peer.deviceId.slice(-4)}`,
          avatarColor: AVATAR_COLORS[1],
          publicKeys: msg.peer.publicKeys,
          pairedAt: msg.peer.pairedAt,
          verified: false,
          revoked: false,
          online: msg.peer.online,
          lastSeenAt: msg.peer.lastSeenAt,
        };
        await vaultDb.savePeer(peer);
        setPeers(await vaultDb.getPeers());
        setPairingOpen(false);
        showToast('Device paired successfully');
        // Share encrypted profile display name
        const me = profileRef.current;
        if (me) {
          sendEncryptedPayload(peer, 'msg', {
            type: 'profile',
            displayName: me.displayName,
            avatarColor: me.avatarColor,
          }).catch(() => undefined);
        }
      } else if (msg.type === 'peer:revoked') {
        await vaultDb.deletePeer(msg.deviceId);
        setPeers(await vaultDb.getPeers());
        showToast('Paired device disconnected');
      } else if (msg.type === 'presence') {
        const existing = await vaultDb.getPeers();
        const target = existing.find((p) => p.deviceId === msg.deviceId);
        if (target) {
          target.online = msg.online;
          target.lastSeenAt = msg.lastSeenAt;
          await vaultDb.savePeer(target);
          setPeers(await vaultDb.getPeers());
        }
      } else if (msg.type === 'typing') {
        setPeerTyping(msg.isTyping);
        if (typingClearTimerRef.current) window.clearTimeout(typingClearTimerRef.current);
        if (msg.isTyping) {
          typingClearTimerRef.current = window.setTimeout(() => setPeerTyping(false), 3500);
        }
      } else if (msg.type === 'signal') {
        const peer = peersRef.current.find((p) => p.deviceId === msg.fromDeviceId);
        await callCtrlRef.current?.handleSignal(
          msg.fromDeviceId,
          peer?.displayName || 'Partner',
          msg.signal
        );
      }
    });

    return () => {
      offStatus();
      offMsg();
    };
  }, [handleIncomingEnvelope, sendEncryptedPayload, showToast, syncWithRelay]);

  // Periodically expire disappearing messages locally
  useEffect(() => {
    const iv = window.setInterval(async () => {
      const now = Date.now();
      const all = await vaultDb.getMessages();
      let deleted = false;
      for (const m of all) {
        if (m.expiresAt && m.expiresAt <= now) {
          await vaultDb.deleteMessage(m.id);
          deleted = true;
        }
      }
      if (deleted) setMessages(await vaultDb.getMessages());
    }, 10_000);
    return () => window.clearInterval(iv);
  }, []);

  // Create local identity + register public keys with relay
  const handleCreateIdentity = async (displayName: string, avatarColor: string) => {
    setBootError(null);
    const keys = await vaultDb.getOrCreateDeviceKeys();
    const deviceId = randomId('dev');
    const reg = await registerDevice(deviceId, keys.publicKeys);
    const newProfile: LocalProfile = {
      deviceId: reg.deviceId,
      authToken: reg.authToken,
      displayName,
      avatarColor,
      publicKeys: keys.publicKeys,
      createdAt: Date.now(),
    };
    await vaultDb.saveProfile(newProfile);
    setProfile(newProfile);
    relaySocket.connect({ deviceId: reg.deviceId, authToken: reg.authToken });
    if (new URLSearchParams(window.location.search).get('pair')) {
      setPairingOpen(true);
    }
  };

  // Pairing actions
  const handleCreateInvite = async () => {
    if (!profile) throw new Error('Not ready');
    const res = await createPairingInvite({ deviceId: profile.deviceId, authToken: profile.authToken });
    return { code: res.code, expiresAt: res.expiresAt };
  };

  const handleAcceptInvite = async (code: string) => {
    if (!profile) throw new Error('Not ready');
    const res = await acceptPairingInvite({ deviceId: profile.deviceId, authToken: profile.authToken }, code);
    const peer: PairedDevice = {
      deviceId: res.peer.deviceId,
      conversationId: res.conversationId,
      displayName: `Partner ${res.peer.deviceId.slice(-4)}`,
      avatarColor: AVATAR_COLORS[1],
      publicKeys: res.peer.publicKeys,
      pairedAt: res.peer.pairedAt,
      verified: false,
      revoked: false,
      online: res.peer.online,
      lastSeenAt: res.peer.lastSeenAt,
    };
    await vaultDb.savePeer(peer);
    setPeers(await vaultDb.getPeers());
    showToast('Devices paired securely');
    // Exchange display name inside encrypted envelope
    await sendEncryptedPayload(peer, 'msg', {
      type: 'profile',
      displayName: profile.displayName,
      avatarColor: profile.avatarColor,
    }).catch(() => undefined);
  };

  const handleVerifyPeer = async (deviceId: string) => {
    const target = peers.find((p) => p.deviceId === deviceId);
    if (!target) return;
    target.verified = true;
    target.verifiedAt = Date.now();
    await vaultDb.savePeer(target);
    setPeers(await vaultDb.getPeers());
    showToast('Safety fingerprint verified');
  };

  const handleRevokePeer = async (deviceId: string) => {
    if (!profile) return;
    await revokePeer({ deviceId: profile.deviceId, authToken: profile.authToken }, deviceId).catch(() => undefined);
    await vaultDb.deletePeer(deviceId);
    sharedKeysRef.current.clear();
    setPeers(await vaultDb.getPeers());
    setPairingOpen(false);
    showToast('Device unpaired and revoked');
  };

  // Send E2EE text message (optimistic local save + offline queue)
  const handleSendText = async (text: string, replyTo?: LocalMessage | null, disappearMs?: number) => {
    if (!profile || !activePeer) return;
    const messageId = randomId('msg');
    const createdAt = Date.now();
    const expiresAt = disappearMs && disappearMs > 0 ? createdAt + disappearMs : undefined;
    const msg: LocalMessage = {
      id: messageId,
      conversationId: activePeer.conversationId,
      senderDeviceId: profile.deviceId,
      isMine: true,
      kind: 'text',
      text,
      createdAt,
      deliveryState: 'queued',
      replyToId: replyTo?.id,
      replyPreview: replyTo ? replyTo.text || 'Media attachment' : undefined,
      replySenderName: replyTo ? (replyTo.isMine ? 'You' : activePeer.displayName) : undefined,
      reactions: {},
      starred: false,
      pinned: false,
      saved: false,
      expiresAt,
    };
    await vaultDb.saveMessage(msg);
    setMessages(await vaultDb.getMessages());

    try {
      const { sentLive } = await sendEncryptedPayload(
        activePeer,
        'msg',
        {
          type: 'msg',
          messageId,
          kind: 'text',
          text,
          createdAt,
          senderName: profile.displayName,
          senderColor: profile.avatarColor,
          replyToId: msg.replyToId,
          replyPreview: msg.replyPreview,
          replySenderName: msg.replySenderName,
          expiresAt,
        },
        messageId
      );
      msg.deliveryState = sentLive ? 'sent' : 'queued';
      await vaultDb.saveMessage(msg);
      setMessages(await vaultDb.getMessages());
    } catch {
      msg.deliveryState = 'failed';
      await vaultDb.saveMessage(msg);
      setMessages(await vaultDb.getMessages());
    }
  };

  // Send multi-select batch media with bounded parallel chunked encrypted uploads
  const handleSendBatchMedia = async (
    files: File[],
    options: { asSnap: boolean; viewOnce: boolean; caption: string; originOverride?: MediaItem['origin'] }
  ) => {
    if (!profile || !activePeer || files.length === 0) return;
    const creds = { deviceId: profile.deviceId, authToken: profile.authToken };
    const batchId = randomId('batch');
    const messageId = randomId('msg');
    const createdAt = Date.now();
    const refs: MediaAttachmentRef[] = [];

    const concurrency = Math.max(1, Math.min(3, settings.maxUploadConcurrency || 2));
    const queue = [...files];

    const processOne = async (file: File) => {
      const mediaId = randomId('med');
      const blobId = randomId('blob');
      const transferId = randomId('tx');
      const mimeType = file.type || inferMimeFromFilename(file.name);
      const category =
        options.originOverride === 'voice_note'
          ? 'voice'
          : inferCategoryFromMime(mimeType, file.name);
      const origin: MediaItem['origin'] = options.originOverride
        ? options.originOverride
        : options.asSnap
          ? 'snap'
          : 'chat';

      const job: TransferJob = {
        id: transferId,
        batchId,
        direction: 'upload',
        mediaId,
        blobId,
        filename: file.name,
        totalBytes: file.size,
        bytesDone: 0,
        status: 'encrypting',
        startedAt: Date.now(),
        updatedAt: Date.now(),
      };
      await vaultDb.saveTransfer(job);
      setTransfers(await vaultDb.getTransfers());

      const abort = new AbortController();
      transferAbortsRef.current.set(transferId, abort);

      try {
        const rawBytes = await file.arrayBuffer();
        let width: number | undefined;
        let height: number | undefined;
        let durationSec: number | undefined;
        let thumbBytes: ArrayBuffer | null = null;

        if (category === 'photo') {
          const th = await generateImageThumbnail(rawBytes, mimeType);
          if (th) {
            thumbBytes = th.thumbBytes;
            width = th.width;
            height = th.height;
          }
        } else if (category === 'video') {
          const th = await generateVideoThumbnail(rawBytes, mimeType);
          if (th) {
            thumbBytes = th.thumbBytes;
            width = th.width;
            height = th.height;
            durationSec = th.durationSec;
          }
        } else if (category === 'audio' || category === 'voice') {
          durationSec = await readAudioDuration(rawBytes, mimeType);
        }

        const encrypted = await encryptMediaObjectForTransfer(rawBytes);

        // Encrypt & save locally to Vault if enabled
        if (settings.saveSentMediaLocally) {
          await vaultDb.putEncryptedMediaBlob(mediaId, mimeType, rawBytes);
          if (thumbBytes) {
            await vaultDb.putEncryptedThumb(mediaId, 'image/jpeg', thumbBytes);
          }
          const mediaItem: MediaItem = {
            id: mediaId,
            contentHash: encrypted.plainSha256,
            filename: file.name,
            mimeType,
            category,
            origin,
            sizeBytes: rawBytes.byteLength,
            width,
            height,
            durationSec,
            createdAt,
            originalTimestamp: createdAt,
            senderDeviceId: profile.deviceId,
            senderLabel: 'Me',
            recipientLabel: activePeer.displayName,
            caption: options.caption || undefined,
            conversationId: activePeer.conversationId,
            saved: true,
            favourite: false,
            hasThumbnail: Boolean(thumbBytes),
            linkedMessageId: messageId,
            isLocalCached: true,
          };
          await vaultDb.saveMediaItem(mediaItem);
          setMediaItems(await vaultDb.getMediaItems());
        }

        job.status = 'transferring';
        job.totalBytes = encrypted.ciphertext.byteLength;
        job.updatedAt = Date.now();
        await vaultDb.saveTransfer(job);
        setTransfers(await vaultDb.getTransfers());

        // Upload main encrypted blob in resumable chunks
        await uploadEncryptedBlobChunked({
          creds,
          blobId,
          conversationId: activePeer.conversationId,
          recipientDeviceId: activePeer.deviceId,
          ciphertext: encrypted.ciphertext,
          ciphertextSha256: encrypted.ciphertextSha256,
          signal: abort.signal,
          onProgress: (done, total) => {
            job.bytesDone = done;
            job.totalBytes = total;
            job.updatedAt = Date.now();
            setTransfers((prev) => prev.map((t) => (t.id === transferId ? { ...job } : t)));
          },
        });

        // Upload encrypted thumbnail if present
        let thumbRef: Partial<MediaAttachmentRef> = {};
        if (thumbBytes && !options.viewOnce) {
          const encThumb = await encryptMediaObjectForTransfer(thumbBytes);
          const thumbBlobId = randomId('thb');
          await uploadEncryptedBlobChunked({
            creds,
            blobId: thumbBlobId,
            conversationId: activePeer.conversationId,
            recipientDeviceId: activePeer.deviceId,
            ciphertext: encThumb.ciphertext,
            ciphertextSha256: encThumb.ciphertextSha256,
          });
          thumbRef = {
            thumbBlobId,
            thumbIvB64: encThumb.ivB64,
            thumbDekRawB64: encThumb.dekRawB64,
            thumbCipherSha256: encThumb.ciphertextSha256,
          };
        }

        refs.push({
          mediaId,
          blobId,
          name: file.name,
          mimeType,
          category,
          origin,
          sizeBytes: rawBytes.byteLength,
          width,
          height,
          durationSec,
          plainSha256: encrypted.plainSha256,
          ciphertextSha256: encrypted.ciphertextSha256,
          ivB64: encrypted.ivB64,
          dekRawB64: encrypted.dekRawB64,
          viewOnce: options.viewOnce,
          allowSave: !options.viewOnce,
          ...thumbRef,
        });

        job.status = 'completed';
        job.bytesDone = job.totalBytes;
        job.updatedAt = Date.now();
        await vaultDb.saveTransfer(job);
      } catch (err) {
        const isAbort = (err as { name?: string })?.name === 'AbortError';
        job.status = isAbort ? 'cancelled' : 'failed';
        job.error = err instanceof Error ? err.message : 'Upload failed';
        job.updatedAt = Date.now();
        await vaultDb.saveTransfer(job);
      } finally {
        transferAbortsRef.current.delete(transferId);
        setTransfers(await vaultDb.getTransfers());
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) await processOne(next);
      }
    });
    await Promise.all(workers);

    if (refs.length === 0) return;

    const kind: LocalMessage['kind'] = options.originOverride === 'voice_note'
      ? 'voice'
      : options.asSnap
        ? 'snap'
        : refs.length > 1
          ? 'batch'
          : 'media';

    const msg: LocalMessage = {
      id: messageId,
      conversationId: activePeer.conversationId,
      senderDeviceId: profile.deviceId,
      isMine: true,
      kind,
      text: options.caption,
      createdAt,
      deliveryState: 'queued',
      reactions: {},
      starred: false,
      pinned: false,
      saved: false,
      batchId,
      viewOnce: options.viewOnce,
      attachments: refs,
    };
    await vaultDb.saveMessage(msg);
    setMessages(await vaultDb.getMessages());

    const { sentLive } = await sendEncryptedPayload(
      activePeer,
      'msg',
      {
        type: 'msg',
        messageId,
        kind,
        text: options.caption,
        createdAt,
        senderName: profile.displayName,
        senderColor: profile.avatarColor,
        batchId,
        viewOnce: options.viewOnce,
        attachments: refs,
      },
      messageId
    );
    msg.deliveryState = sentLive ? 'sent' : 'failed';
    await vaultDb.saveMessage(msg);
    setMessages(await vaultDb.getMessages());
  };

  const handleSendVoiceNote = async (blob: Blob, durationSec: number) => {
    const file = new File([blob], `voice_${Date.now()}.webm`, { type: blob.type || 'audio/webm' });
    await handleSendBatchMedia([file], {
      asSnap: false,
      viewOnce: false,
      caption: '',
      originOverride: 'voice_note',
    });
    if (durationSec > 0) {
      // Duration metadata is also read automatically by readAudioDuration
    }
  };

  // Add local files directly to encrypted Vault
  const handleUploadToVault = async (fileList: FileList) => {
    const files = Array.from(fileList);
    let added = 0;
    for (const f of files) {
      const buf = await f.arrayBuffer();
      const hash = await sha256Hex(buf);
      const dup = await vaultDb.findMediaByHash(hash);
      if (dup) continue;
      const mimeType = f.type || inferMimeFromFilename(f.name);
      const category = inferCategoryFromMime(mimeType, f.name);
      const mediaId = randomId('med');
      let width: number | undefined;
      let height: number | undefined;
      let durationSec: number | undefined;
      let hasThumbnail = false;

      if (category === 'photo') {
        const th = await generateImageThumbnail(buf, mimeType);
        if (th) {
          await vaultDb.putEncryptedThumb(mediaId, th.thumbMime, th.thumbBytes);
          width = th.width;
          height = th.height;
          hasThumbnail = true;
        }
      } else if (category === 'video') {
        const th = await generateVideoThumbnail(buf, mimeType);
        if (th) {
          await vaultDb.putEncryptedThumb(mediaId, th.thumbMime, th.thumbBytes);
          width = th.width;
          height = th.height;
          durationSec = th.durationSec;
          hasThumbnail = true;
        }
      } else if (category === 'audio') {
        durationSec = await readAudioDuration(buf, mimeType);
      }

      await vaultDb.putEncryptedMediaBlob(mediaId, mimeType, buf);
      await vaultDb.saveMediaItem({
        id: mediaId,
        contentHash: hash,
        filename: f.name,
        mimeType,
        category,
        origin: 'chat',
        sizeBytes: buf.byteLength,
        width,
        height,
        durationSec,
        createdAt: Date.now(),
        originalTimestamp: f.lastModified || null,
        senderLabel: 'Me',
        saved: true,
        favourite: false,
        hasThumbnail,
        isLocalCached: true,
      });
      added += 1;
    }
    setMediaItems(await vaultDb.getMediaItems());
    showToast(added > 0 ? `Encrypted ${added} ${added === 1 ? 'item' : 'items'} into Vault` : 'All selected items already exist in Vault');
  };

  // Download remote encrypted attachment into local Vault & delete temporary relay blob
  const handleDownloadRemoteMedia = useCallback(
    async (item: MediaItem) => {
      if (!profile || !item.remoteRef) return;
      const creds = { deviceId: profile.deviceId, authToken: profile.authToken };
      const { bytes } = await downloadEncryptedBlob({
        creds,
        blobId: item.remoteRef.blobId,
      });
      const plain = await decryptMediaObjectFromTransfer(
        bytes,
        item.remoteRef.ivB64,
        item.remoteRef.dekRawB64,
        item.remoteRef.ciphertextSha256
      );
      await vaultDb.putEncryptedMediaBlob(item.id, item.mimeType, plain);
      item.isLocalCached = true;
      await vaultDb.saveMediaItem(item);
      setMediaItems(await vaultDb.getMediaItems());
      // Remove temporary server copy after verified decryption
      deleteRemoteBlob(creds, item.remoteRef.blobId);
    },
    [profile]
  );

  const handleOpenAttachment = async (att: MediaAttachmentRef, msg: LocalMessage) => {
    let item = await vaultDb.getMediaItem(att.mediaId);
    if (!item) {
      item = {
        id: att.mediaId,
        contentHash: att.plainSha256,
        filename: att.name,
        mimeType: att.mimeType,
        category: att.category,
        origin: att.origin,
        sizeBytes: att.sizeBytes,
        createdAt: msg.createdAt,
        originalTimestamp: msg.createdAt,
        senderLabel: msg.isMine ? 'Me' : activePeer?.displayName || 'Unknown',
        saved: !att.viewOnce,
        favourite: false,
        hasThumbnail: false,
        isLocalCached: false,
        remoteRef: {
          blobId: att.blobId,
          ivB64: att.ivB64,
          dekRawB64: att.dekRawB64,
          ciphertextSha256: att.ciphertextSha256,
        },
      };
      await vaultDb.saveMediaItem(item);
    }

    setViewerItems([item]);
    setViewerIndex(0);

    if (att.viewOnce && !msg.isMine && !msg.viewedAt) {
      msg.viewedAt = Date.now();
      await vaultDb.saveMessage(msg);
      setMessages(await vaultDb.getMessages());
      if (activePeer) {
        sendEncryptedPayload(activePeer, 'receipt', {
          type: 'receipt',
          messageIds: [msg.id],
          status: 'viewed',
          at: msg.viewedAt,
        }).catch(() => undefined);
      }
    }
  };

  // Message mutations
  const handleToggleReaction = async (msgId: string, emoji: string) => {
    if (!profile) return;
    const msg = await vaultDb.getMessage(msgId);
    if (!msg) return;
    const list = new Set(msg.reactions[emoji] ?? []);
    const active = !list.has(profile.deviceId);
    if (active) list.add(profile.deviceId);
    else list.delete(profile.deviceId);
    msg.reactions = { ...msg.reactions, [emoji]: Array.from(list) };
    await vaultDb.saveMessage(msg);
    setMessages(await vaultDb.getMessages());
    if (activePeer) {
      sendEncryptedPayload(activePeer, 'reaction', { type: 'reaction', messageId: msgId, emoji, active }).catch(() => undefined);
    }
  };

  const handleEditMessage = async (msgId: string, newText: string) => {
    const msg = await vaultDb.getMessage(msgId);
    if (!msg || !msg.isMine) return;
    msg.text = newText;
    msg.editedAt = Date.now();
    await vaultDb.saveMessage(msg);
    setMessages(await vaultDb.getMessages());
    if (activePeer) {
      sendEncryptedPayload(activePeer, 'edit', {
        type: 'edit',
        messageId: msgId,
        text: newText,
        editedAt: msg.editedAt,
      }).catch(() => undefined);
    }
  };

  const handleDeleteMessage = async (msgId: string, forAll: boolean) => {
    const msg = await vaultDb.getMessage(msgId);
    if (!msg) return;
    if (forAll && activePeer) {
      msg.deleted = true;
      msg.deletedForAll = true;
      msg.text = '';
      msg.attachments = [];
      await vaultDb.saveMessage(msg);
      sendEncryptedPayload(activePeer, 'delete', { type: 'delete', messageId: msgId, forAll: true }).catch(() => undefined);
    } else {
      await vaultDb.deleteMessage(msgId);
    }
    setMessages(await vaultDb.getMessages());
  };

  const handleToggleStar = async (msgId: string) => {
    const msg = await vaultDb.getMessage(msgId);
    if (!msg) return;
    msg.starred = !msg.starred;
    await vaultDb.saveMessage(msg);
    setMessages(await vaultDb.getMessages());
  };

  const handleTogglePin = async (msgId: string) => {
    const msg = await vaultDb.getMessage(msgId);
    if (!msg) return;
    msg.pinned = !msg.pinned;
    await vaultDb.saveMessage(msg);
    setMessages(await vaultDb.getMessages());
  };

  const handleSaveAttachment = async (att: MediaAttachmentRef) => {
    let item = await vaultDb.getMediaItem(att.mediaId);
    if (item) {
      if (!item.isLocalCached && item.remoteRef) {
        await handleDownloadRemoteMedia(item);
      }
      item.saved = true;
      await vaultDb.saveMediaItem(item);
      setMediaItems(await vaultDb.getMediaItems());
      showToast('Saved to encrypted Vault');
    }
  };

  const handleToggleFavouriteMedia = async (id: string) => {
    const item = await vaultDb.getMediaItem(id);
    if (!item) return;
    item.favourite = !item.favourite;
    await vaultDb.saveMediaItem(item);
    const updated = await vaultDb.getMediaItems();
    setMediaItems(updated);
    setViewerItems((prev) => prev.map((it) => (it.id === id ? { ...it, favourite: item.favourite } : it)));
  };

  const handleToggleSavedMedia = async (id: string) => {
    const item = await vaultDb.getMediaItem(id);
    if (!item) return;
    item.saved = !item.saved;
    await vaultDb.saveMediaItem(item);
    const updated = await vaultDb.getMediaItems();
    setMediaItems(updated);
    setViewerItems((prev) => prev.map((it) => (it.id === id ? { ...it, saved: item.saved } : it)));
  };

  const handleDeleteMedia = async (id: string) => {
    await vaultDb.deleteMediaItem(id);
    setMediaItems(await vaultDb.getMediaItems());
    showToast('Deleted from local Vault');
  };

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    await vaultDb.saveSettings(next);
  };

  const handleUpdateProfileName = async (displayName: string) => {
    if (!profile) return;
    const next = { ...profile, displayName };
    setProfile(next);
    await vaultDb.saveProfile(next);
    if (activePeer) {
      sendEncryptedPayload(activePeer, 'msg', {
        type: 'profile',
        displayName,
        avatarColor: profile.avatarColor,
      }).catch(() => undefined);
    }
    showToast('Display name updated');
  };

  const handleStartCall = async (callType: CallType) => {
    if (!profile || !activePeer) return;
    await callCtrlRef.current?.startOutgoingCall({
      creds: { deviceId: profile.deviceId, authToken: profile.authToken },
      peerDeviceId: activePeer.deviceId,
      peerName: activePeer.displayName,
      callType,
      callId: randomId('call'),
    });
  };

  const handleCameraComplete = async (payload: {
    blob: Blob;
    filename: string;
    mimeType: string;
    mode: 'chat' | 'snap' | 'vault';
    viewOnce: boolean;
  }) => {
    if (payload.mode === 'vault') {
      const buf = await payload.blob.arrayBuffer();
      const hash = await sha256Hex(buf);
      const mediaId = randomId('med');
      const category = inferCategoryFromMime(payload.mimeType, payload.filename);
      let hasThumbnail = false;
      let width: number | undefined;
      let height: number | undefined;
      let durationSec: number | undefined;
      if (category === 'photo') {
        const th = await generateImageThumbnail(buf, payload.mimeType);
        if (th) {
          await vaultDb.putEncryptedThumb(mediaId, th.thumbMime, th.thumbBytes);
          width = th.width;
          height = th.height;
          hasThumbnail = true;
        }
      } else if (category === 'video') {
        const th = await generateVideoThumbnail(buf, payload.mimeType);
        if (th) {
          await vaultDb.putEncryptedThumb(mediaId, th.thumbMime, th.thumbBytes);
          width = th.width;
          height = th.height;
          durationSec = th.durationSec;
          hasThumbnail = true;
        }
      }
      await vaultDb.putEncryptedMediaBlob(mediaId, payload.mimeType, buf);
      await vaultDb.saveMediaItem({
        id: mediaId,
        contentHash: hash,
        filename: payload.filename,
        mimeType: payload.mimeType,
        category,
        origin: 'camera',
        sizeBytes: buf.byteLength,
        width,
        height,
        durationSec,
        createdAt: Date.now(),
        originalTimestamp: Date.now(),
        senderLabel: 'Me',
        saved: true,
        favourite: false,
        hasThumbnail,
        isLocalCached: true,
      });
      setMediaItems(await vaultDb.getMediaItems());
      showToast('Saved encrypted capture to Vault');
      return;
    }

    const file = new File([payload.blob], payload.filename, { type: payload.mimeType });
    await handleSendBatchMedia([file], {
      asSnap: payload.mode === 'snap',
      viewOnce: payload.viewOnce,
      caption: '',
      originOverride: payload.mode === 'snap' ? 'snap' : 'camera',
    });
  };

  if (booting) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#000000] text-[#8C8C8C] text-sm">
        Unlocking local encrypted Vault…
      </div>
    );
  }

  if (!profile) {
    return <OnboardingView onCreateIdentity={handleCreateIdentity} error={bootError} />;
  }

  // Exact 5-item navigation layout: [ Calls ] [ Snap ] [ CHAT ● ] [ Vault ] [ Profile ]
  const navItems: Array<{ id: NavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'calls', label: 'Calls', icon: Phone },
    { id: 'snap', label: 'Snap', icon: Camera },
    { id: 'chat', label: 'Chat', icon: MessageCircle },
    { id: 'vault', label: 'Vault', icon: Images },
    { id: 'profile', label: 'Profile', icon: User },
  ];

  return (
    <div className="h-[100dvh] w-full flex flex-col lg:flex-row bg-[#000000] text-[#FFFFFF] overflow-hidden">
      {/* Desktop navigation rail (same exact 5 items & order) */}
      <aside className="hidden lg:flex flex-col w-60 border-r border-[#242424] bg-[#080808] shrink-0">
        <div className="px-5 h-15 flex items-center gap-2.5 border-b border-[#242424]">
          <div className="h-8 w-8 rounded mono-btn text-black flex items-center justify-center">
            <Lock className="h-4 w-4" />
          </div>
          <span className="text-base font-semibold tracking-tight">Cove</span>
        </div>

        <nav className="p-3 space-y-1 flex-1" aria-label="Sidebar navigation">
          {navItems.map((n) => {
            const Icon = n.icon;
            const active = tab === n.id;
            return (
              <button
                key={n.id}
                type="button"
                onClick={() => setTab(n.id)}
                className={`w-full min-h-[44px] px-3.5 rounded text-sm font-medium flex items-center justify-between transition-all ${
                  active
                    ? 'bg-[#1E1E1E]/35 border border-[#FFFFFF]/35 text-white'
                    : 'text-[#8C8C8C] border border-transparent hover:bg-[#141414] hover:text-white dark:hover:text-white'
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon className={`h-4 w-4 ${active ? 'text-[#FFFFFF]' : ''}`} />
                  <span>{n.label}</span>
                </span>
                {active && <span className="h-1.5 w-1.5 rounded-full bg-[#FFFFFF]" aria-hidden="true" />}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[#242424] space-y-2">
          <div className="flex items-center gap-2.5">
            <div
              className="h-8 w-8 rounded-full flex items-center justify-center text-white text-xs font-semibold shrink-0 ring-1 ring-[#FFFFFF]/30"
              style={{ backgroundColor: profile.avatarColor }}
            >
              {profile.displayName.slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold truncate">{profile.displayName}</p>
              <p className="text-[11px] text-neutral-400 dark:text-[#8C8C8C] truncate">
                {!isOnline ? 'Offline mode' : wsConnected ? 'Relay connected' : 'Connecting…'}
              </p>
            </div>
          </div>
        </div>
      </aside>

      {/* Main content area — preserves each tab's state when switching */}
      <main className="flex-1 min-w-0 min-h-0 flex flex-col relative pb-16 lg:pb-0">
        {!isOnline && (
          <div className="bg-[#1E1E1E]/30 text-[#FFFFFF] px-4 py-1.5 text-xs flex items-center justify-center gap-2 shrink-0 border-b border-[#242424]">
            <WifiOff className="h-3.5 w-3.5 text-[#FFFFFF]" />
            <span>Offline mode — browsing encrypted local archive. Outgoing messages will send when reconnected.</span>
          </div>
        )}

        <div className="flex-1 min-h-0 relative">
          <div className={`h-full w-full ${tab === 'calls' ? 'block' : 'hidden'}`}>
            <CallsView
              calls={calls}
              activePeer={activePeer}
              onStartCall={handleStartCall}
              onOpenPairing={() => setPairingOpen(true)}
            />
          </div>

          <div className={`h-full w-full ${tab === 'snap' ? 'block' : 'hidden'}`}>
            <CameraOverlay
              open={tab === 'snap'}
              embedded
              onCaptureComplete={async (payload) => {
                await handleCameraComplete(payload);
                if (payload.mode === 'chat' || payload.mode === 'snap') {
                  setTab('chat');
                }
              }}
            />
          </div>

          <div className={`h-full w-full ${tab === 'chat' ? 'block' : 'hidden'}`}>
            <ChatView
              messages={messages}
              mediaItems={mediaItems}
              transfers={transfers}
              activePeer={activePeer}
              peerTyping={peerTyping}
              wsConnected={wsConnected}
              isOnline={isOnline}
              settings={settings}
              onSendText={handleSendText}
              onSendBatchMedia={handleSendBatchMedia}
              onSendVoiceNote={handleSendVoiceNote}
              onTypingChange={(isTyping) => {
                if (activePeer) relaySocket.sendTyping(activePeer.deviceId, activePeer.conversationId, isTyping);
              }}
              onToggleReaction={handleToggleReaction}
              onEditMessage={handleEditMessage}
              onDeleteMessage={handleDeleteMessage}
              onToggleStar={handleToggleStar}
              onTogglePin={handleTogglePin}
              onSaveAttachment={handleSaveAttachment}
              onRetryMessage={(id) => {
                const m = messages.find((x) => x.id === id);
                if (m && profile) syncWithRelay(profile);
              }}
              onOpenAttachment={handleOpenAttachment}
              onOpenCamera={() => setTab('snap')}
              onOpenPairing={() => setPairingOpen(true)}
              onStartCall={handleStartCall}
              onCancelTransfer={(id) => {
                transferAbortsRef.current.get(id)?.abort();
              }}
              onUpdateSettings={handleUpdateSettings}
            />
          </div>

          <div className={`h-full w-full ${tab === 'vault' ? 'block' : 'hidden'}`}>
            <VaultView
              items={mediaItems}
              onOpenViewer={(list, idx) => {
                setViewerItems(list);
                setViewerIndex(idx);
              }}
              onOpenImport={() => setImportOpen(true)}
              onUploadToVault={handleUploadToVault}
              onToggleFavourite={handleToggleFavouriteMedia}
              onToggleSaved={handleToggleSavedMedia}
            />
          </div>

          <div className={`h-full w-full ${tab === 'profile' ? 'block' : 'hidden'}`}>
            <SettingsView
              profile={profile}
              activePeer={activePeer}
              settings={settings}
              imports={imports}
              onUpdateSettings={handleUpdateSettings}
              onUpdateProfileName={handleUpdateProfileName}
              onOpenPairing={() => setPairingOpen(true)}
              onOpenImport={() => setImportOpen(true)}
              onDataChanged={reloadLocalData}
            />
          </div>
        </div>
      </main>

      {/* Fixed 5-item Bottom Navigation Bar: [ Calls ] [ Snap ] [ CHAT ● ] [ Vault ] [ Profile ] */}
      <nav
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-16 pb-safe bg-[#080808]/95 backdrop-blur-md border-t border-[#242424] grid grid-cols-5 items-center"
        aria-label="Primary navigation"
      >
        {navItems.map((n) => {
          const Icon = n.icon;
          const active = tab === n.id;
          return (
            <button
              key={n.id}
              type="button"
              onClick={() => setTab(n.id)}
              aria-current={active ? 'page' : undefined}
              className={`min-h-[50px] flex flex-col items-center justify-center gap-0.5 transition-all active:scale-95 ${
                active
                  ? 'text-[#FFFFFF] dark:text-[#FFFFFF]'
                  : 'text-neutral-400 dark:text-[#8C8C8C] hover:text-white dark:hover:text-white'
              }`}
            >
              <span
                className={`flex items-center justify-center h-7 w-11 rounded transition-all ${
                  active ? 'bg-[#1E1E1E]/20 dark:bg-[#1E1E1E]/55 ring-1 ring-[#FFFFFF]/35' : ''
                }`}
              >
                <Icon className="h-[19px] w-[19px]" />
              </span>
              <span
                className={`text-[10px] tracking-tight flex items-center gap-1 ${
                  active ? 'font-semibold text-[#111111] dark:text-[#FFFFFF]' : 'font-medium text-neutral-400 dark:text-[#8C8C8C]'
                }`}
              >
                <span>{n.label}</span>
                {active && (
                  <span className="h-1 w-1 rounded-full bg-[#262626] dark:bg-[#FFFFFF]" aria-hidden="true" />
                )}
              </span>
            </button>
          );
        })}
      </nav>

      {/* Transient toast */}
      {toast && (
        <div className="fixed bottom-20 lg:bottom-6 left-1/2 -translate-x-1/2 z-50 rounded bg-[#111111] border border-[#242424] text-[#FFFFFF] px-4 py-2.5 text-xs font-medium shadow-2xl whitespace-nowrap">
          {toast}
        </div>
      )}

      {/* Modals & Overlays */}
      <PairingModal
        open={pairingOpen}
        onClose={() => setPairingOpen(false)}
        profile={profile}
        activePeer={activePeer}
        onCreateInvite={handleCreateInvite}
        onAcceptInvite={handleAcceptInvite}
        onVerifyPeer={handleVerifyPeer}
        onRevokePeer={handleRevokePeer}
      />

      <CameraOverlay
        open={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onCaptureComplete={handleCameraComplete}
      />

      <ImportWizardModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={async () => {
          const [im, md] = await Promise.all([vaultDb.getImports(), vaultDb.getMediaItems()]);
          setImports(im);
          setMediaItems(md);
          setTab('vault');
        }}
      />

      <MediaViewerModal
        items={viewerItems}
        activeIndex={viewerIndex}
        onClose={() => setViewerIndex(null)}
        onNavigate={(idx) => setViewerIndex(idx)}
        onToggleFavourite={handleToggleFavouriteMedia}
        onToggleSaved={handleToggleSavedMedia}
        onDelete={handleDeleteMedia}
        onDownloadRemote={handleDownloadRemoteMedia}
      />

      <CallOverlay
        call={activeCall}
        localStream={localStream}
        remoteStream={remoteStream}
        onAccept={() => profile && callCtrlRef.current?.acceptIncomingCall({ deviceId: profile.deviceId, authToken: profile.authToken })}
        onDecline={() => callCtrlRef.current?.declineIncomingCall()}
        onHangup={() => callCtrlRef.current?.hangup()}
        onToggleMic={() => callCtrlRef.current?.toggleMic()}
        onToggleCamera={() => callCtrlRef.current?.toggleCamera()}
        onSwitchCamera={() => callCtrlRef.current?.switchCamera()}
        onRequestRecording={() => profile && callCtrlRef.current?.requestRecording(profile.deviceId)}
        onRespondConsent={(accepted) => profile && callCtrlRef.current?.respondRecordingConsent(profile.deviceId, accepted)}
        onStopRecording={() => profile && callCtrlRef.current?.stopRecording(profile.deviceId)}
      />
    </div>
  );
}
