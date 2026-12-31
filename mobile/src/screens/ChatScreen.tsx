import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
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
  ensureRelaySession,
  persistPairedPeer,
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
  listMessages,
  loadProfile,
  loadSettings,
  LocalProfile,
  PairedPeer,
  saveMediaItem,
  saveMessage,
  StoredMessage,
  toggleMessageStar,
  updateMessageText,
} from '../core/storage';
import { webrtcCallManager } from '../core/webrtc';
import { colors, radius, spacing } from '../theme/colors';

type ChatFilter = 'all' | 'sent' | 'received' | 'media' | 'starred';

const CHAT_FILTERS: { key: ChatFilter; label: string }[] = [
  { key: 'all', label: 'ALL' },
  { key: 'sent', label: 'SENT' },
  { key: 'received', label: 'RECEIVED' },
  { key: 'media', label: 'MEDIA' },
  { key: 'starred', label: 'STARRED' },
];

interface ChatScreenProps {
  onOpenSnap?: () => void;
  pendingSnap?: { id: string; uri: string; kind: 'photo' | 'video' } | null;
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

  const [hydrated, setHydrated] = useState(false);
  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [settings, setSettings] = useState<AppSettings>({
    screenshotProtection: true,
    readReceipts: true,
    typingIndicator: true,
  });
  const [peer, setPeer] = useState<PairedPeer | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [chatFilter, setChatFilter] = useState<ChatFilter>('all');
  const [draft, setDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<StoredMessage | null>(null);
  const [editingTarget, setEditingTarget] = useState<StoredMessage | null>(null);
  const [actionTarget, setActionTarget] = useState<StoredMessage | null>(null);
  const [viewerMedia, setViewerMedia] = useState<ViewerMediaPayload | null>(null);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceSec, setVoiceSec] = useState(0);
  const [relayState, setRelayState] = useState<RelayConnectionState>(relayClient.connectionState);
  const [peerOnline, setPeerOnline] = useState(false);
  const [peerTyping, setPeerTyping] = useState(false);
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [isPairingBusy, setIsPairingBusy] = useState(false);

  const [serverModalVisible, setServerModalVisible] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState('');
  const [serverSaving, setServerSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'invite' | 'accept' | null>(null);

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
      const list = await listMessages(primaryPeer.deviceId);
      const grew = list.length > msgCountRef.current;
      msgCountRef.current = list.length;
      setMessages(list);
      if (grew && chatFilter === 'all') {
        requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
      }
      if (s.readReceipts && relayClient.isRegistered) {
        const unreadIds = list
          .filter((m) => m.direction === 'received' && m.status !== 'read')
          .map((m) => m.id);
        if (unreadIds.length > 0) {
          sendReadReceipt(primaryPeer, unreadIds).catch(() => {});
        }
      }
    } else {
      msgCountRef.current = 0;
      setMessages([]);
      setPeerOnline(false);
      setPeerTyping(false);
    }
    setHydrated(true);
  }, [onPeerChanged, chatFilter]);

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
      onPresence: (deviceId, online) => {
        if (peerRef.current && deviceId === peerRef.current.deviceId) setPeerOnline(online);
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
    if (chatFilter === 'all') return messages;
    if (chatFilter === 'sent') return messages.filter((m) => m.direction === 'sent');
    if (chatFilter === 'received') return messages.filter((m) => m.direction === 'received');
    if (chatFilter === 'starred') return messages.filter((m) => m.starred);
    return messages.filter((m) => Boolean(m.mediaId || m.mediaKind));
  }, [messages, chatFilter]);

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
      const saved = await persistPairedPeer(p, res.peer, res.conversationId);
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
    try {
      const status = await sendEncryptedMessage(
        pr,
        item,
        item.mediaId ? 'snap' : 'text',
        item.mediaKind ?? undefined,
      );
      setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status } : m)));
    } catch (err) {
      Alert.alert('Retry failed', err instanceof Error ? err.message : 'Check server connection');
    }
  }, []);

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
    const res = await deleteMessageById(item.id, true);
    setMessages((prev) =>
      prev
        .filter((m) => m.id !== item.id)
        .map((m) => (m.replyToId === item.id ? { ...m, replyPreview: 'Deleted message' } : m)),
    );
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
      />
    ),
    [handleReply, handleOpenActions, handleOpenMedia, handleRetryMessage],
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

  const subtitleText = peerTyping
    ? 'Typing...'
    : peer
      ? peerOnline
        ? 'Online · Encrypted'
        : relayState === 'connected'
          ? 'Encrypted · Connected'
          : 'Offline'
      : relayState === 'connected'
        ? 'Ready to pair'
        : 'Connecting...';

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
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.filterBarScroll}
            contentContainerStyle={styles.filterBar}
          >
            {CHAT_FILTERS.map((f) => {
              const active = chatFilter === f.key;
              return (
                <Pressable
                  key={f.key}
                  onPress={() => {
                    Haptics.selectionAsync().catch(() => {});
                    setChatFilter(f.key);
                  }}
                  style={[styles.filterChip, active && styles.filterChipActive]}
                >
                  <Text style={[styles.filterChipText, active && styles.filterChipTextActive]}>
                    {f.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <FlatList
            ref={listRef}
            data={filteredMessages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            initialNumToRender={20}
            maxToRenderPerBatch={14}
            windowSize={9}
            contentContainerStyle={
              filteredMessages.length === 0 ? styles.emptyChatWrap : styles.chatList
            }
            ListEmptyComponent={
              <View style={styles.emptyChatCard}>
                <Text style={styles.emptyChatTitle}>
                  {chatFilter === 'all' ? 'End-to-end encrypted' : 'No matching messages'}
                </Text>
                <Text style={styles.emptyChatSub}>
                  {chatFilter === 'all'
                    ? 'Swipe right on any message to reply, or long-press for edit, star, and delete.'
                    : `No ${chatFilter} messages yet.`}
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
  filterBarScroll: {
    maxHeight: 48,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  filterBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  filterChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  filterChipActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  filterChipText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.6,
    color: colors.textSecondary,
  },
  filterChipTextActive: {
    color: colors.accentText,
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
  pressed: {
    opacity: 0.78,
  },
});
