import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  ViewToken,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Audio } from 'expo-av';
import * as Haptics from 'expo-haptics';
import {
  Camera,
  CornerUpLeft,
  KeyRound,
  Lock,
  Mic,
  Pencil,
  Phone,
  Send,
  Server,
  ShieldCheck,
  Star,
  Trash2,
  Video,
  X,
} from 'lucide-react-native';
import { MediaViewerModal, ViewerMediaPayload } from '../components/MediaViewerModal';
import { SwipeableMessageBubble } from '../components/SwipeableMessageBubble';
import { persistMediaToVault } from '../core/media';
import { normalizeServerUrl, relayClient, RelayConnectionState } from '../core/relay';
import {
  acceptPeerKeyChange,
  ensureRelaySession,
  persistPairedPeer,
  retryDownloadMessageMedia,
  sendEncryptedMessage,
  sendMessageDelete,
  sendMessageEdit,
  sendReadReceipt,
} from '../core/session';
import {
  AppSettings,
  deleteMessageById,
  generateId,
  getPrimaryPeer,
  listMessagesPage,
  listStarredMessages,
  loadProfile,
  loadSettings,
  LocalProfile,
  markMessagesReadLocally,
  PairedPeer,
  saveMediaItem,
  saveMessage,
  StoredMessage,
  toggleMessageStar,
  updateMessageStatus,
  updateMessageText,
} from '../core/storage';
import { webrtcCallManager } from '../core/webrtc';
import { colors, radius, spacing } from '../theme/colors';

interface ChatScreenProps {
  onOpenSnap?: () => void;
  pendingSnap?: { id: string; uri: string; kind: 'photo' | 'video'; isMoment?: boolean } | null;
  onConsumePendingSnap?: () => void;
  profileVersion?: number;
  refreshToken?: number;
  onPeerChanged?: (peer: PairedPeer | null) => void;
  onMediaChanged?: () => void;
}

export function ChatScreen({
  onOpenSnap,
  pendingSnap,
  onConsumePendingSnap,
  profileVersion = 0,
  refreshToken = 0,
  onPeerChanged,
  onMediaChanged,
}: ChatScreenProps) {
  const insets = useSafeAreaInsets();
  const isFocused = useIsFocused();
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const appStateRef = useRef(AppState.currentState);
  const showStarredRef = useRef(false);
  const settingsRef = useRef<AppSettings>({
    screenshotProtection: true,
    readReceipts: true,
    typingIndicator: true,
    showLastSeen: true,
  });
  const listRef = useRef<FlatList<StoredMessage> | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingThrottleRef = useRef(0);
  const peerTypingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordingRef = useRef<Audio.Recording | null>(null);
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const draftInitRef = useRef(false);
  const consumedSnapIdRef = useRef<string | null>(null);
  const profileRef = useRef<LocalProfile | null>(null);
  const peerRef = useRef<PairedPeer | null>(null);
  const msgCountRef = useRef(0);
  const sentReceiptsRef = useRef(new Set<string>());

  const [hydrated, setHydrated] = useState(false);
  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [settings, setSettings] = useState<AppSettings>({
    screenshotProtection: true,
    readReceipts: true,
    typingIndicator: true,
    showLastSeen: true,
  });
  const [peer, setPeer] = useState<PairedPeer | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [starredMessages, setStarredMessages] = useState<StoredMessage[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showStarredOnly, setShowStarredOnly] = useState(false);
  showStarredRef.current = showStarredOnly;
  settingsRef.current = settings;
  const [draft, setDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<StoredMessage | null>(null);
  const [editingTarget, setEditingTarget] = useState<StoredMessage | null>(null);
  const [actionTarget, setActionTarget] = useState<StoredMessage | null>(null);
  const [viewerMedia, setViewerMedia] = useState<ViewerMediaPayload | null>(null);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceSec, setVoiceSec] = useState(0);
  const [relayState, setRelayState] = useState<RelayConnectionState>(relayClient.connectionState);
  const [peerOnline, setPeerOnline] = useState(false);
  const [peerLastSeen, setPeerLastSeen] = useState<number | null>(null);
  const [peerTyping, setPeerTyping] = useState(false);
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [isPairingBusy, setIsPairingBusy] = useState(false);

  const [serverModalVisible, setServerModalVisible] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState('');
  const [serverSaving, setServerSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'invite' | 'accept' | null>(null);

  // 1.7 Strict read receipts: sent ONLY when Chat tab is focused, app is active, not in Starred view, AND message is actually visible on screen
  const emitVisibleReceipts = useCallback(async (items: StoredMessage[]) => {
    const pr = peerRef.current;
    if (
      !pr ||
      !isFocusedRef.current ||
      appStateRef.current !== 'active' ||
      showStarredRef.current ||
      !settingsRef.current.readReceipts
    ) {
      return;
    }
    const unread = items.filter(
      (m) =>
        m.direction === 'received' &&
        !m.readReceiptSent &&
        !sentReceiptsRef.current.has(m.id),
    );
    if (unread.length === 0) return;
    const ids = unread.map((m) => m.id);
    for (const id of ids) sentReceiptsRef.current.add(id);
    await markMessagesReadLocally(ids).catch(() => {});
    await sendReadReceipt(pr, ids).catch(() => {});
  }, []);

  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 40, minimumViewTime: 250 }).current;
  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      const visibleMsgs = viewableItems
        .map((v) => v.item as StoredMessage | undefined)
        .filter((m): m is StoredMessage => Boolean(m));
      if (visibleMsgs.length > 0) {
        emitVisibleReceipts(visibleMsgs).catch(() => {});
      }
    },
  ).current;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      appStateRef.current = next;
    });
    return () => sub.remove();
  }, []);

  const hydrate = useCallback(async () => {
    const [p, primaryPeer, s] = await Promise.all([
      loadProfile(),
      getPrimaryPeer(),
      loadSettings(),
    ]);
    profileRef.current = p;
    peerRef.current = primaryPeer;
    setProfile(p);
    setSettings(s);
    if (!draftInitRef.current) {
      setServerUrlDraft(p.serverUrl);
      draftInitRef.current = true;
    }
    setPeer(primaryPeer);
    onPeerChanged?.(primaryPeer);
    if (primaryPeer) {
      setPeerLastSeen(primaryPeer.lastSeenAt ?? null);
      const page = await listMessagesPage(primaryPeer.deviceId, { limit: 80 });
      const grew = page.items.length > msgCountRef.current;
      msgCountRef.current = page.items.length;
      setMessages(page.items);
      setHasMoreMessages(page.hasMore);
      if (showStarredRef.current) {
        const starred = await listStarredMessages(primaryPeer.deviceId);
        setStarredMessages(starred);
      }
      if (grew && !showStarredRef.current) {
        requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
      }
    } else {
      msgCountRef.current = 0;
      setMessages([]);
      setStarredMessages([]);
      setHasMoreMessages(false);
      setPeerOnline(false);
      setPeerTyping(false);
    }
    setHydrated(true);
  }, [onPeerChanged]);

  // 1.8 Load full-DB starred messages only when toggling Star view (never fires read receipts)
  useEffect(() => {
    const pr = peerRef.current;
    if (!showStarredOnly || !pr) return;
    listStarredMessages(pr.deviceId).then(setStarredMessages).catch(() => {});
  }, [showStarredOnly]);

  const handleLoadOlder = useCallback(async () => {
    const pr = peerRef.current;
    if (!pr || loadingOlder || !hasMoreMessages || messages.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldest = messages[0];
      const page = await listMessagesPage(pr.deviceId, {
        limit: 80,
        beforeCreatedAt: oldest.createdAt,
        beforeId: oldest.id,
      });
      if (page.items.length > 0) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const older = page.items.filter((m) => !seen.has(m.id));
          const merged = [...older, ...prev];
          msgCountRef.current = merged.length;
          return merged;
        });
      }
      setHasMoreMessages(page.hasMore);
    } finally {
      setLoadingOlder(false);
    }
  }, [loadingOlder, hasMoreMessages, messages]);

  useEffect(() => {
    hydrate();
  }, [hydrate, profileVersion, refreshToken]);

  useEffect(() => {
    return () => {
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      if (peerTypingTimerRef.current) clearTimeout(peerTypingTimerRef.current);
      if (recTimerRef.current) clearInterval(recTimerRef.current);
      if (recordingRef.current) {
        recordingRef.current.stopAndUnloadAsync().catch(() => {});
        recordingRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const unsub = relayClient.subscribe({
      onStateChange: (state) => {
        setRelayState(state);
        if (state === 'disconnected') {
          setPeerOnline(false);
          setPeerTyping(false);
        }
      },
      onPresence: (deviceId, online, lastSeenAt) => {
        if (peerRef.current && deviceId === peerRef.current.deviceId) {
          setPeerOnline(online);
          if (typeof lastSeenAt === 'number') setPeerLastSeen(lastSeenAt);
          else if (online) setPeerLastSeen(null);
        }
      },
      onTyping: (fromDeviceId, isTyping) => {
        if (peerRef.current && fromDeviceId === peerRef.current.deviceId) {
          setPeerTyping(isTyping);
          if (peerTypingTimerRef.current) clearTimeout(peerTypingTimerRef.current);
          if (isTyping) {
            peerTypingTimerRef.current = setTimeout(() => setPeerTyping(false), 4000);
          }
        }
      },
    });
    return unsub;
  }, []);

  // Deterministic single-send guard: consumes snap ID synchronously BEFORE any await
  useEffect(() => {
    if (!pendingSnap || !hydrated) return;
    if (consumedSnapIdRef.current === pendingSnap.id) return;
    consumedSnapIdRef.current = pendingSnap.id;
    const snap = pendingSnap;
    onConsumePendingSnap?.();

    const p = profileRef.current;
    const pr = peerRef.current;
    if (!p || !pr) {
      Alert.alert('Pair a device first', 'Pair with your contact to send Snaps. Your capture is saved in Vault.');
      return;
    }

    (async () => {
      const msg: StoredMessage = {
        id: await generateId('msg'),
        peerId: pr.deviceId,
        senderId: p.deviceId,
        direction: 'sent',
        text: snap.kind === 'video' ? 'Video Snap' : 'Photo Snap',
        replyToId: null,
        replyPreview: null,
        mediaId: snap.uri,
        mediaKind: snap.kind,
        status: 'pending',
        editedAt: null,
        starred: false,
        createdAt: Date.now(),
      };
      await saveMessage(msg);
      msgCountRef.current += 1;
      setMessages((prev) => [...prev, msg]);
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

      try {
        const status = await sendEncryptedMessage(pr, msg, 'snap', snap.kind);
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status } : m)));
      } catch (err) {
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
        Alert.alert('Snap upload failed', err instanceof Error ? err.message : 'Will retry when connected');
      }
    })();
  }, [pendingSnap, hydrated, onConsumePendingSnap]);

  const filteredMessages = useMemo(() => {
    if (showStarredOnly) return starredMessages;
    return messages;
  }, [messages, starredMessages, showStarredOnly]);

  const runInvite = useCallback(async () => {
    setIsPairingBusy(true);
    try {
      const p = await ensureRelaySession();
      profileRef.current = p;
      setProfile(p);
      const invite = await relayClient.createInvite();
      setGeneratedCode(invite.code);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (err) {
      Alert.alert('Could not create code', err instanceof Error ? err.message : 'Connection error');
    } finally {
      setIsPairingBusy(false);
    }
  }, []);

  const runAccept = useCallback(async () => {
    const clean = pairCodeInput.trim().toUpperCase();
    if (clean.length < 4) {
      Alert.alert('Enter pairing code', 'Enter the invite code shared by your contact.');
      return;
    }
    setIsPairingBusy(true);
    try {
      const p = await ensureRelaySession();
      profileRef.current = p;
      setProfile(p);
      const res = await relayClient.acceptInvite(clean);
      const { peer: saved } = await persistPairedPeer(p, res.peer, res.conversationId);
      peerRef.current = saved;
      setPeer(saved);
      onPeerChanged?.(saved);
      setPairCodeInput('');
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (err) {
      Alert.alert('Pairing failed', err instanceof Error ? err.message : 'Connection error');
    } finally {
      setIsPairingBusy(false);
    }
  }, [pairCodeInput, onPeerChanged]);

  const handleGenerateInvite = async () => {
    if (!hydrated) return;
    if (!profile?.serverUrl) {
      setPendingAction('invite');
      setServerError(null);
      setServerModalVisible(true);
      return;
    }
    await runInvite();
  };

  const handleAcceptInvite = async () => {
    if (!hydrated) return;
    if (pairCodeInput.trim().length < 4) {
      Alert.alert('Enter pairing code', 'Enter the invite code shared by your contact.');
      return;
    }
    if (!profile?.serverUrl) {
      setPendingAction('accept');
      setServerError(null);
      setServerModalVisible(true);
      return;
    }
    await runAccept();
  };

  const handleSaveServerAndContinue = async () => {
    const clean = normalizeServerUrl(serverUrlDraft);
    if (!clean) {
      setServerError('Enter your Cove server URL (https://...)');
      return;
    }
    setServerSaving(true);
    setServerError(null);
    try {
      const updated = await ensureRelaySession(clean);
      profileRef.current = updated;
      setProfile(updated);
      setServerModalVisible(false);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      const next = pendingAction;
      setPendingAction(null);
      if (next === 'invite') await runInvite();
      if (next === 'accept') await runAccept();
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'Could not reach server');
    } finally {
      setServerSaving(false);
    }
  };

  const handleDraftChange = (val: string) => {
    setDraft(val);
    const pr = peerRef.current;
    if (!editingTarget && settings.typingIndicator && pr?.conversationId && relayState === 'connected') {
      const now = Date.now();
      if (val.length > 0 && now - typingThrottleRef.current > 1800) {
        typingThrottleRef.current = now;
        relayClient.sendTyping(pr.deviceId, pr.conversationId, true);
      }
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      typingTimerRef.current = setTimeout(() => {
        if (pr.conversationId) relayClient.sendTyping(pr.deviceId, pr.conversationId, false);
      }, 2000);
    }
  };

  const handleSend = useCallback(async () => {
    const text = draft.trim();
    const p = profileRef.current;
    const pr = peerRef.current;
    if (!text || !p || !pr) return;

    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    if (editingTarget) {
      const target = editingTarget;
      const editedAt = Date.now();
      setEditingTarget(null);
      setDraft('');
      await updateMessageText(target.id, text, editedAt);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === target.id
            ? { ...m, text, editedAt }
            : m.replyToId === target.id
              ? { ...m, replyPreview: text.slice(0, 60) }
              : m,
        ),
      );
      if (relayClient.isRegistered) {
        sendMessageEdit(pr, target.id, text, editedAt).catch(() => {});
      }
      return;
    }

    const msg: StoredMessage = {
      id: await generateId('msg'),
      peerId: pr.deviceId,
      senderId: p.deviceId,
      direction: 'sent',
      text,
      replyToId: replyTarget?.id ?? null,
      replyPreview: replyTarget?.text.slice(0, 60) ?? null,
      mediaId: null,
      mediaKind: null,
      status: 'pending',
      editedAt: null,
      starred: false,
      createdAt: Date.now(),
    };

    setDraft('');
    setReplyTarget(null);
    if (settings.typingIndicator && pr.conversationId) {
      relayClient.sendTyping(pr.deviceId, pr.conversationId, false);
    }
    await saveMessage(msg);
    msgCountRef.current += 1;
    setMessages((prev) => [...prev, msg]);
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

    try {
      const nextStatus = await sendEncryptedMessage(pr, msg);
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: nextStatus } : m)));
    } catch {
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
    }
  }, [draft, editingTarget, replyTarget, settings.typingIndicator]);

  const handleRetryMessage = useCallback(async (item: StoredMessage) => {
    const pr = peerRef.current;
    if (!pr) return;
    setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status: 'pending' } : m)));
    await updateMessageStatus(item.id, 'pending').catch(() => {});
    try {
      const inferredKind =
        item.mediaKind ??
        (item.mediaId
          ? item.text.toLowerCase().includes('video')
            ? 'video'
            : item.text.toLowerCase().includes('voice')
              ? 'audio'
              : 'photo'
          : undefined);
      const status = await sendEncryptedMessage(
        pr,
        item,
        item.mediaId ? 'snap' : 'text',
        inferredKind,
      );
      setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status } : m)));
    } catch (err) {
      await updateMessageStatus(item.id, 'failed').catch(() => {});
      setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status: 'failed' } : m)));
      Alert.alert('Retry failed', err instanceof Error ? err.message : 'Check server connection');
    }
  }, []);

  const handleRetryDownload = useCallback(
    async (item: StoredMessage) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === item.id ? { ...m, mediaState: 'pending' } : m)),
      );
      const res = await retryDownloadMessageMedia(item.id);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === item.id
            ? { ...m, mediaState: res.state, mediaId: res.uri ?? m.mediaId }
            : m,
        ),
      );
      if (res.ok) onMediaChanged?.();
    },
    [onMediaChanged],
  );

  const handleAcceptKeyChange = useCallback(async () => {
    const pr = peerRef.current;
    if (!pr) return;
    Alert.alert(
      'Verify new encryption key',
      'Only accept if your contact reinstalled Cove or switched devices. Messages before verification stay locked.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Accept new key',
          onPress: async () => {
            try {
              const updated = await acceptPeerKeyChange(pr.deviceId);
              if (updated) {
                peerRef.current = updated;
                setPeer(updated);
                onPeerChanged?.(updated);
              }
            } catch (err) {
              Alert.alert('Verification failed', err instanceof Error ? err.message : 'Try again');
            }
          },
        },
      ],
    );
  }, [onPeerChanged]);

  const handleReply = useCallback((item: StoredMessage) => {
    setEditingTarget(null);
    setReplyTarget(item);
  }, []);

  const handleOpenActions = useCallback((item: StoredMessage) => {
    setActionTarget(item);
  }, []);

  const handleOpenMedia = useCallback((item: StoredMessage) => {
    if (!item.mediaId) return;
    setViewerMedia({
      uri: item.mediaId,
      kind: item.mediaKind === 'video' ? 'video' : 'photo',
      title: item.text || (item.mediaKind === 'video' ? 'Video Snap' : 'Photo Snap'),
    });
  }, []);

  const handleActionStar = async () => {
    const item = actionTarget;
    if (!item) return;
    const next = !item.starred;
    setActionTarget(null);
    await Haptics.selectionAsync().catch(() => {});
    await toggleMessageStar(item.id, next);
    setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, starred: next } : m)));
    setStarredMessages((prev) => {
      if (next) return [...prev.filter((m) => m.id !== item.id), { ...item, starred: true }].sort((a, b) => a.createdAt - b.createdAt);
      return prev.filter((m) => m.id !== item.id);
    });
  };

  const handleActionEdit = () => {
    const item = actionTarget;
    if (!item) return;
    setActionTarget(null);
    setReplyTarget(null);
    setEditingTarget(item);
    setDraft(item.text);
  };

  const performDelete = async (item: StoredMessage, forEveryone: boolean) => {
    const pr = peerRef.current;
    const res = await deleteMessageById(item.id, true, {
      peerId: pr?.deviceId ?? item.peerId,
      senderId: item.senderId,
    });
    msgCountRef.current = Math.max(0, msgCountRef.current - 1);
    setMessages((prev) =>
      prev
        .filter((m) => m.id !== item.id)
        .map((m) => (m.replyToId === item.id ? { ...m, replyPreview: 'Deleted message' } : m)),
    );
    setStarredMessages((prev) => prev.filter((m) => m.id !== item.id));
    if (replyTarget?.id === item.id) setReplyTarget(null);
    if (editingTarget?.id === item.id) {
      setEditingTarget(null);
      setDraft('');
    }
    if (res.deletedMedia) onMediaChanged?.();
    if (forEveryone && pr && relayClient.isRegistered) {
      sendMessageDelete(pr, item.id).catch(() => {});
    }
  };

  const handleActionDelete = () => {
    const item = actionTarget;
    if (!item) return;
    setActionTarget(null);
    const isSent = item.direction === 'sent';
    const buttons = [
      { text: 'Cancel', style: 'cancel' as const },
      {
        text: 'Delete for me',
        style: 'destructive' as const,
        onPress: () => {
          performDelete(item, false);
        },
      },
    ];
    if (isSent) {
      buttons.push({
        text: 'Delete for everyone',
        style: 'destructive' as const,
        onPress: () => {
          performDelete(item, true);
        },
      });
    }
    Alert.alert('Delete message', 'Choose how to remove this message.', buttons);
  };

  const handleCall = async (kind: 'audio' | 'video') => {
    const pr = peerRef.current;
    if (!pr) return;
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      await webrtcCallManager.startOutgoingCall({
        peerId: pr.deviceId,
        peerName: pr.displayName,
        kind,
      });
    } catch (err) {
      Alert.alert('Cannot start call', err instanceof Error ? err.message : 'Connect first');
    }
  };

  const formatRecTime = (sec: number): string => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  };

  const stopRecTimer = () => {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
  };

  const handleStartVoice = async () => {
    if (!peerRef.current || !profileRef.current || isRecordingVoice) return;
    try {
      const perm = await Audio.requestPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Microphone needed', 'Allow microphone access to record voice messages.');
        return;
      }
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: true,
        playsInSilentModeIOS: true,
      });
      const { recording } = await Audio.Recording.createAsync(
        Audio.RecordingOptionsPresets.HIGH_QUALITY,
      );
      recordingRef.current = recording;
      setVoiceSec(0);
      setIsRecordingVoice(true);
      recTimerRef.current = setInterval(() => setVoiceSec((s) => s + 1), 1000);
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    } catch (err) {
      stopRecTimer();
      setIsRecordingVoice(false);
      Alert.alert('Recording error', err instanceof Error ? err.message : 'Could not start recording');
    }
  };

  const handleCancelVoice = async () => {
    stopRecTimer();
    const rec = recordingRef.current;
    recordingRef.current = null;
    setIsRecordingVoice(false);
    setVoiceSec(0);
    if (rec) await rec.stopAndUnloadAsync().catch(() => {});
  };

  const handleSendVoice = async () => {
    const rec = recordingRef.current;
    const duration = voiceSec;
    const p = profileRef.current;
    const pr = peerRef.current;
    stopRecTimer();
    recordingRef.current = null;
    setIsRecordingVoice(false);
    setVoiceSec(0);
    if (!rec || !p || !pr) return;

    try {
      await rec.stopAndUnloadAsync();
      const rawUri = rec.getURI();
      if (!rawUri) return;

      const mediaId = await generateId('media');
      const stored = await persistMediaToVault(rawUri, mediaId, 'audio', 'audio/m4a');
      const title = `Voice note · ${formatRecTime(duration)}`;
      await saveMediaItem({
        id: mediaId,
        kind: 'audio',
        uri: stored.uri,
        title,
        mimeType: 'audio/m4a',
        sizeBytes: stored.sizeBytes,
        saved: false,
        favourite: false,
        source: 'chat',
        direction: 'sent',
        encrypted: stored.encrypted,
        createdAt: Date.now(),
      });
      onMediaChanged?.();

      const msg: StoredMessage = {
        id: await generateId('msg'),
        peerId: pr.deviceId,
        senderId: p.deviceId,
        direction: 'sent',
        text: title,
        replyToId: replyTarget?.id ?? null,
        replyPreview: replyTarget?.text.slice(0, 60) ?? null,
        mediaId: stored.uri,
        mediaKind: 'audio',
        status: 'pending',
        editedAt: null,
        starred: false,
        createdAt: Date.now(),
      };

      setReplyTarget(null);
      await saveMessage(msg);
      msgCountRef.current += 1;
      setMessages((prev) => [...prev, msg]);
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

      try {
        const status = await sendEncryptedMessage(pr, msg, 'snap', 'audio');
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status } : m)));
      } catch {
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
      }
    } catch (err) {
      Alert.alert('Voice error', err instanceof Error ? err.message : 'Could not send voice note');
    }
  };

  const renderMessage = useCallback(
    ({ item }: { item: StoredMessage }) => (
      <SwipeableMessageBubble
        item={item}
        onReply={handleReply}
        onOpenActions={handleOpenActions}
        onOpenMedia={handleOpenMedia}
        onRetry={handleRetryMessage}
        onRetryDownload={handleRetryDownload}
      />
    ),
    [handleReply, handleOpenActions, handleOpenMedia, handleRetryMessage, handleRetryDownload],
  );

  const statusColor = peer
    ? peerOnline
      ? colors.success
      : relayState === 'connected'
        ? colors.warning
        : colors.textMuted
    : relayState === 'connected'
      ? colors.success
      : relayState === 'connecting'
        ? colors.warning
        : colors.textMuted;

  const formatLastSeen = (ts: number | null): string => {
    if (!ts) return 'Offline';
    const d = new Date(ts);
    const sameDay = d.toDateString() === new Date().toDateString();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return sameDay ? `Last seen ${time}` : `Last seen ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  };

  const subtitleText = peerTyping
    ? 'Typing...'
    : peer
      ? peerOnline
        ? 'Online · Encrypted'
        : relayState === 'connecting'
          ? 'Connecting to server…'
          : relayState === 'connected'
            ? formatLastSeen(peerLastSeen)
            : 'Offline · Saved locally'
      : relayState === 'connected'
        ? 'Ready to pair'
        : 'Connecting to server…';

  return (
    <KeyboardAvoidingView
      style={[styles.container, { paddingTop: insets.top }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <View style={styles.avatar}>
            <Lock size={15} color={colors.textPrimary} />
          </View>
          <View>
            <Text style={styles.title}>{peer ? peer.displayName : 'Cove'}</Text>
            <View style={styles.statusRow}>
              <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
              <Text style={styles.subtitle}>{subtitleText}</Text>
            </View>
          </View>
        </View>
        {peer ? (
          <View style={styles.headerActions}>
            <Pressable
              onPress={() => {
                Haptics.selectionAsync().catch(() => {});
                setShowStarredOnly((v) => !v);
              }}
              style={({ pressed }) => [
                styles.hdrBtn,
                showStarredOnly && styles.hdrBtnActive,
                pressed && styles.pressed,
              ]}
              accessibilityLabel="Toggle starred messages"
            >
              <Star
                size={15}
                color={showStarredOnly ? colors.warning : colors.textPrimary}
                fill={showStarredOnly ? colors.warning : 'transparent'}
              />
            </Pressable>
            <Pressable
              onPress={() => handleCall('audio')}
              style={({ pressed }) => [styles.hdrBtn, pressed && styles.pressed]}
              accessibilityLabel="Audio call"
            >
              <Phone size={16} color={colors.textPrimary} />
            </Pressable>
            <Pressable
              onPress={() => handleCall('video')}
              style={({ pressed }) => [styles.hdrBtn, pressed && styles.pressed]}
              accessibilityLabel="Video call"
            >
              <Video size={16} color={colors.textPrimary} />
            </Pressable>
          </View>
        ) : (
          <View style={styles.verifiedBadge}>
            <ShieldCheck size={12} color={colors.textPrimary} />
            <Text style={styles.verifiedText}>E2EE</Text>
          </View>
        )}
      </View>

      {!peer ? (
        <View style={styles.pairContainer}>
          <View style={styles.pairCard}>
            <View style={styles.pairIcon}>
              <KeyRound size={22} color={colors.textPrimary} />
            </View>
            <Text style={styles.pairTitle}>Pair a Device</Text>
            <Text style={styles.pairBody}>
              Create a one-time invite code or enter your contact&apos;s code to start an encrypted chat.
            </Text>

            {generatedCode && (
              <View style={styles.codeBox}>
                <Text style={styles.codeLabel}>INVITE CODE (15 MIN)</Text>
                <Text style={styles.codeValue}>{generatedCode}</Text>
              </View>
            )}

            <Pressable
              onPress={handleGenerateInvite}
              disabled={isPairingBusy}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>
                {isPairingBusy ? 'CONNECTING...' : 'GENERATE CODE'}
              </Text>
            </Pressable>

            <View style={styles.divider} />

            <View style={styles.codeInputRow}>
              <TextInput
                value={pairCodeInput}
                onChangeText={setPairCodeInput}
                placeholder="Enter invite code"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="characters"
                style={styles.codeInput}
              />
              <Pressable
                onPress={handleAcceptInvite}
                disabled={isPairingBusy}
                style={({ pressed }) => [styles.joinBtn, pressed && styles.pressed]}
              >
                <Text style={styles.joinBtnText}>PAIR</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : (
        <>
          {peer.keyChanged && (
            <Pressable onPress={handleAcceptKeyChange} style={styles.keyWarningBanner}>
              <Text style={styles.keyWarningText}>
                Encryption key changed. Tap to verify before sending new messages.
              </Text>
            </Pressable>
          )}
          <FlatList
            ref={listRef}
            data={filteredMessages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            initialNumToRender={20}
            maxToRenderPerBatch={14}
            windowSize={9}
            removeClippedSubviews
            viewabilityConfig={viewabilityConfig}
            onViewableItemsChanged={onViewableItemsChanged}
            contentContainerStyle={
              filteredMessages.length === 0 ? styles.emptyChatWrap : styles.chatList
            }
            ListHeaderComponent={
              !showStarredOnly && hasMoreMessages ? (
                <Pressable
                  onPress={handleLoadOlder}
                  disabled={loadingOlder}
                  style={styles.loadOlderBtn}
                >
                  <Text style={styles.loadOlderText}>
                    {loadingOlder ? 'Loading...' : 'Load older messages'}
                  </Text>
                </Pressable>
              ) : null
            }
            ListEmptyComponent={
              <View style={styles.emptyChatCard}>
                <Text style={styles.emptyChatTitle}>
                  {showStarredOnly ? 'No starred messages' : 'End-to-end encrypted'}
                </Text>
                <Text style={styles.emptyChatSub}>
                  {showStarredOnly
                    ? 'Long-press any message and tap Star to pin it here.'
                    : 'Swipe right on any message to reply, or long-press for edit, star, and delete.'}
                </Text>
              </View>
            }
          />

          {(replyTarget || editingTarget) && (
            <View style={styles.replyBar}>
              <View style={styles.replyBarTextWrap}>
                <Text style={styles.replyBarLabel}>
                  {editingTarget ? 'EDITING MESSAGE' : 'REPLYING TO'}
                </Text>
                <Text style={styles.replyBarPreview} numberOfLines={1}>
                  {editingTarget ? editingTarget.text : replyTarget?.text}
                </Text>
              </View>
              <Pressable
                onPress={() => {
                  setReplyTarget(null);
                  if (editingTarget) {
                    setEditingTarget(null);
                    setDraft('');
                  }
                }}
                style={styles.replyClose}
              >
                <X size={16} color={colors.textSecondary} />
              </Pressable>
            </View>
          )}

          <View style={styles.composer}>
            {isRecordingVoice ? (
              <>
                <Pressable
                  onPress={handleCancelVoice}
                  style={({ pressed }) => [styles.cancelVoiceBtn, pressed && styles.pressed]}
                  accessibilityLabel="Cancel voice message"
                >
                  <Trash2 size={18} color={colors.danger} />
                </Pressable>
                <View style={styles.recordingBar}>
                  <View style={styles.recDot} />
                  <Text style={styles.recText}>Recording {formatRecTime(voiceSec)}</Text>
                </View>
                <Pressable
                  onPress={handleSendVoice}
                  style={({ pressed }) => [styles.sendBtn, pressed && styles.pressed]}
                  accessibilityLabel="Send voice message"
                >
                  <Send size={16} color={colors.accentText} />
                </Pressable>
              </>
            ) : (
              <>
                <Pressable
                  onPress={onOpenSnap}
                  style={({ pressed }) => [styles.composerIconBtn, pressed && styles.pressed]}
                  accessibilityLabel="Open camera"
                >
                  <Camera size={18} color={colors.textPrimary} />
                </Pressable>
                <TextInput
                  value={draft}
                  onChangeText={handleDraftChange}
                  placeholder={editingTarget ? 'Edit message...' : 'Message...'}
                  placeholderTextColor={colors.textMuted}
                  multiline
                  textAlignVertical="center"
                  style={styles.input}
                />
                {draft.trim() ? (
                  <Pressable
                    onPress={handleSend}
                    style={({ pressed }) => [styles.sendBtn, pressed && styles.pressed]}
                    accessibilityLabel="Send message"
                  >
                    <Send size={16} color={colors.accentText} />
                  </Pressable>
                ) : (
                  <Pressable
                    onPress={handleStartVoice}
                    style={({ pressed }) => [styles.composerIconBtn, pressed && styles.pressed]}
                    accessibilityLabel="Record voice message"
                  >
                    <Mic size={18} color={colors.textPrimary} />
                  </Pressable>
                )}
              </>
            )}
          </View>
        </>
      )}

      {/* Long-press Message Action Sheet */}
      <Modal
        visible={Boolean(actionTarget)}
        transparent
        animationType="fade"
        onRequestClose={() => setActionTarget(null)}
      >
        <Pressable style={styles.sheetBackdrop} onPress={() => setActionTarget(null)}>
          <View style={styles.sheetCard}>
            <Text style={styles.sheetPreview} numberOfLines={2}>
              {actionTarget?.text}
            </Text>
            <View style={styles.sheetDivider} />
            <Pressable
              style={styles.sheetRow}
              onPress={() => {
                if (actionTarget) handleReply(actionTarget);
                setActionTarget(null);
              }}
            >
              <CornerUpLeft size={18} color={colors.textPrimary} />
              <Text style={styles.sheetText}>Reply</Text>
            </Pressable>
            {actionTarget?.direction === 'sent' && !actionTarget.mediaId && (
              <Pressable style={styles.sheetRow} onPress={handleActionEdit}>
                <Pencil size={18} color={colors.textPrimary} />
                <Text style={styles.sheetText}>Edit</Text>
              </Pressable>
            )}
            <Pressable style={styles.sheetRow} onPress={handleActionStar}>
              <Star
                size={18}
                color={actionTarget?.starred ? colors.warning : colors.textPrimary}
                fill={actionTarget?.starred ? colors.warning : 'transparent'}
              />
              <Text style={styles.sheetText}>{actionTarget?.starred ? 'Unstar' : 'Star'}</Text>
            </Pressable>
            <Pressable style={styles.sheetRow} onPress={handleActionDelete}>
              <Trash2 size={18} color={colors.danger} />
              <Text style={[styles.sheetText, { color: colors.danger }]}>Delete</Text>
            </Pressable>
          </View>
        </Pressable>
      </Modal>

      <MediaViewerModal media={viewerMedia} onClose={() => setViewerMedia(null)} />

      <Modal
        visible={serverModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setServerModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <View style={styles.modalTitleRow}>
                <Server size={16} color={colors.textPrimary} />
                <Text style={styles.modalTitle}>Connect Server</Text>
              </View>
              <Pressable onPress={() => setServerModalVisible(false)} style={styles.replyClose}>
                <X size={16} color={colors.textSecondary} />
              </Pressable>
            </View>
            <Text style={styles.modalBody}>
              Enter your Cove server address. Your device registers automatically with its hardware-backed keys.
            </Text>
            <TextInput
              value={serverUrlDraft}
              onChangeText={setServerUrlDraft}
              placeholder="https://cove-rn.onrender.com"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={styles.modalInput}
            />
            {serverError ? <Text style={styles.modalError}>{serverError}</Text> : null}
            <Pressable
              onPress={handleSaveServerAndContinue}
              disabled={serverSaving}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>
                {serverSaving ? 'CONNECTING...' : 'CONNECT & CONTINUE'}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  headerActions: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  hdrBtn: {
    width: 38,
    height: 38,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hdrBtnActive: {
    borderColor: colors.warning,
  },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: -0.3,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
  },
  subtitle: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  verifiedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  verifiedText: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: 0.4,
  },
  pairContainer: {
    flex: 1,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  pairCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.xl,
    padding: spacing.xxl,
    alignItems: 'center',
  },
  pairIcon: {
    width: 54,
    height: 54,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.md,
  },
  pairTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: -0.3,
  },
  pairBody: {
    fontSize: 12,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xs,
    marginBottom: spacing.lg,
    lineHeight: 18,
  },
  codeBox: {
    width: '100%',
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.md,
    padding: spacing.md,
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  codeLabel: {
    fontSize: 9,
    fontWeight: '700',
    color: colors.textSecondary,
    letterSpacing: 1.2,
  },
  codeValue: {
    fontSize: 26,
    fontWeight: '800',
    color: colors.textPrimary,
    letterSpacing: 5,
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  primaryBtn: {
    width: '100%',
    backgroundColor: colors.accent,
    borderRadius: radius.full,
    paddingVertical: spacing.md + 1,
    alignItems: 'center',
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.accentText,
    letterSpacing: 0.8,
  },
  divider: {
    width: '100%',
    height: 1,
    backgroundColor: colors.border,
    marginVertical: spacing.lg,
  },
  codeInputRow: {
    flexDirection: 'row',
    width: '100%',
    gap: spacing.sm,
  },
  codeInput: {
    flex: 1,
    height: 44,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: spacing.lg,
    color: colors.textPrimary,
    fontSize: 13,
  },
  joinBtn: {
    height: 44,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.full,
    backgroundColor: colors.cardElevated,
    borderWidth: 1,
    borderColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  joinBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: 0.8,
  },
  chatList: {
    padding: spacing.lg,
    gap: spacing.sm,
  },
  emptyChatWrap: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  emptyChatCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    padding: spacing.xl,
    alignItems: 'center',
  },
  emptyChatTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  emptyChatSub: {
    fontSize: 12,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xs,
    lineHeight: 18,
  },
  replyBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.bgSecondary,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  replyBarTextWrap: {
    flex: 1,
  },
  replyBarLabel: {
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textPrimary,
  },
  replyBarPreview: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  replyClose: {
    padding: 6,
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: colors.bgSecondary,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  composerIconBtn: {
    width: 42,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    flex: 1,
    maxHeight: 112,
    minHeight: 42,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.lg,
    paddingTop: 10,
    paddingBottom: 10,
    color: colors.textPrimary,
    fontSize: 14.5,
  },
  sendBtn: {
    width: 42,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelVoiceBtn: {
    width: 42,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  recordingBar: {
    flex: 1,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  recDot: {
    width: 8,
    height: 8,
    borderRadius: radius.full,
    backgroundColor: colors.danger,
  },
  recText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
    padding: spacing.lg,
  },
  sheetCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.xl,
    padding: spacing.lg,
    gap: spacing.xs,
  },
  sheetPreview: {
    fontSize: 12,
    color: colors.textSecondary,
    paddingHorizontal: spacing.sm,
    paddingBottom: spacing.xs,
  },
  sheetDivider: {
    height: 1,
    backgroundColor: colors.border,
    marginBottom: spacing.xs,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.sm,
  },
  sheetText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  modalCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.xl,
    padding: spacing.xl,
    gap: spacing.md,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  modalBody: {
    fontSize: 12,
    color: colors.textSecondary,
    lineHeight: 18,
  },
  modalInput: {
    height: 46,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: spacing.lg,
    color: colors.textPrimary,
    fontSize: 13,
  },
  modalError: {
    fontSize: 12,
    color: colors.danger,
  },
  keyWarningBanner: {
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderBottomWidth: 1,
    borderBottomColor: colors.warning,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  keyWarningText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.warning,
    textAlign: 'center',
  },
  loadOlderBtn: {
    alignSelf: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs + 2,
    marginBottom: spacing.sm,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  loadOlderText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  pressed: {
    opacity: 0.78,
  },
});
