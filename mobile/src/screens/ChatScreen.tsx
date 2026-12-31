import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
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
  Check,
  CheckCheck,
  KeyRound,
  Lock,
  Mic,
  Phone,
  Play,
  RotateCw,
  Send,
  Server,
  ShieldCheck,
  Trash2,
  Video,
  X,
} from 'lucide-react-native';
import { MediaViewerModal, ViewerMediaPayload } from '../components/MediaViewerModal';
import { VoiceNoteBubble } from '../components/VoiceNoteBubble';
import { persistMediaToVault } from '../core/media';
import { normalizeServerUrl, relayClient, RelayConnectionState } from '../core/relay';
import {
  ensureRelaySession,
  persistPairedPeer,
  sendEncryptedMessage,
  sendReadReceipt,
} from '../core/session';
import {
  AppSettings,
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
} from '../core/storage';
import { webrtcCallManager } from '../core/webrtc';
import { colors, radius, spacing } from '../theme/colors';

type ChatFilter = 'all' | 'sent' | 'received' | 'media';

const CHAT_FILTERS: { key: ChatFilter; label: string }[] = [
  { key: 'all', label: 'ALL' },
  { key: 'sent', label: 'SENT' },
  { key: 'received', label: 'RECEIVED' },
  { key: 'media', label: 'MEDIA' },
];

interface ChatScreenProps {
  onOpenSnap?: () => void;
  pendingSnap?: { uri: string; kind: 'photo' | 'video' } | null;
  onConsumePendingSnap?: () => void;
  profileVersion?: number;
  refreshToken?: number;
  onPeerChanged?: (peer: PairedPeer | null) => void;
}

export function ChatScreen({
  onOpenSnap,
  pendingSnap,
  onConsumePendingSnap,
  profileVersion = 0,
  refreshToken = 0,
  onPeerChanged,
}: ChatScreenProps) {
  const insets = useSafeAreaInsets();
  const listRef = useRef<FlatList<StoredMessage> | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordingRef = useRef<Audio.Recording | null>(null);
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const draftInitRef = useRef(false);
  const [hydrated, setHydrated] = useState(false);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceSec, setVoiceSec] = useState(0);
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
  const [viewerMedia, setViewerMedia] = useState<ViewerMediaPayload | null>(null);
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
      setMessages(list);
      if (s.readReceipts && relayClient.isRegistered) {
        const unreadIds = list
          .filter((m) => m.direction === 'received' && m.status !== 'read')
          .map((m) => m.id);
        if (unreadIds.length > 0) {
          sendReadReceipt(primaryPeer, unreadIds).catch(() => {});
        }
      }
    } else {
      setMessages([]);
      setPeerOnline(false);
      setPeerTyping(false);
    }
    setHydrated(true);
  }, [onPeerChanged]);

  useEffect(() => {
    hydrate();
  }, [hydrate, profileVersion, refreshToken]);

  useEffect(() => {
    return () => {
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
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
        if (peer && deviceId === peer.deviceId) setPeerOnline(online);
      },
      onTyping: (fromDeviceId, isTyping) => {
        if (peer && fromDeviceId === peer.deviceId) setPeerTyping(isTyping);
      },
      onPeerPaired: async (remotePeer, conversationId) => {
        const p = profile ?? (await loadProfile());
        const saved = await persistPairedPeer(p, remotePeer, conversationId);
        setPeer(saved);
        onPeerChanged?.(saved);
        setGeneratedCode(null);
      },
    });
    return unsub;
  }, [peer, profile, onPeerChanged]);

  // Handle Snap sent from camera tab (uploads encrypted blob & renders immediately!)
  useEffect(() => {
    if (!pendingSnap || !hydrated) return;
    if (!profile || !peer) {
      onConsumePendingSnap?.();
      Alert.alert('Pair a device first', 'Pair with your contact to send Snaps. Your capture is saved in Vault.');
      return;
    }

    (async () => {
      const msg: StoredMessage = {
        id: await generateId('msg'),
        peerId: peer.deviceId,
        senderId: profile.deviceId,
        direction: 'sent',
        text: pendingSnap.kind === 'video' ? 'Video Snap' : 'Photo Snap',
        replyToId: null,
        replyPreview: null,
        mediaId: pendingSnap.uri,
        mediaKind: pendingSnap.kind,
        status: 'pending',
        createdAt: Date.now(),
      };
      await saveMessage(msg);
      setMessages((prev) => [...prev, msg]);
      onConsumePendingSnap?.();
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

      try {
        const status = await sendEncryptedMessage(peer, msg, 'snap', pendingSnap.kind);
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status } : m)));
      } catch (err) {
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
        Alert.alert('Snap upload failed', err instanceof Error ? err.message : 'Will retry when connected');
      }
    })();
  }, [pendingSnap, hydrated, profile, peer, onConsumePendingSnap]);

  const filteredMessages = useMemo(() => {
    if (chatFilter === 'all') return messages;
    if (chatFilter === 'sent') return messages.filter((m) => m.direction === 'sent');
    if (chatFilter === 'received') return messages.filter((m) => m.direction === 'received');
    return messages.filter((m) => Boolean(m.mediaId || m.mediaKind));
  }, [messages, chatFilter]);

  const runInvite = useCallback(async () => {
    setIsPairingBusy(true);
    try {
      const p = await ensureRelaySession();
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
      setProfile(p);
      const res = await relayClient.acceptInvite(clean);
      const saved = await persistPairedPeer(p, res.peer, res.conversationId);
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
    if (settings.typingIndicator && peer?.conversationId && relayState === 'connected') {
      relayClient.sendTyping(peer.deviceId, peer.conversationId, val.length > 0);
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      typingTimerRef.current = setTimeout(() => {
        if (peer.conversationId) {
          relayClient.sendTyping(peer.deviceId, peer.conversationId, false);
        }
      }, 2000);
    }
  };

  const handleSend = useCallback(async () => {
    const text = draft.trim();
    if (!text || !profile || !peer) return;

    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const msg: StoredMessage = {
      id: await generateId('msg'),
      peerId: peer.deviceId,
      senderId: profile.deviceId,
      direction: 'sent',
      text,
      replyToId: replyTarget?.id ?? null,
      replyPreview: replyTarget?.text.slice(0, 60) ?? null,
      mediaId: null,
      mediaKind: null,
      status: 'pending',
      createdAt: Date.now(),
    };

    setDraft('');
    setReplyTarget(null);
    if (settings.typingIndicator && peer.conversationId) {
      relayClient.sendTyping(peer.deviceId, peer.conversationId, false);
    }
    await saveMessage(msg);
    setMessages((prev) => [...prev, msg]);
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

    try {
      const nextStatus = await sendEncryptedMessage(peer, msg);
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: nextStatus } : m)));
    } catch {
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
    }
  }, [draft, profile, peer, replyTarget, settings.typingIndicator]);

  const handleRetryMessage = useCallback(
    async (item: StoredMessage) => {
      if (!peer) return;
      try {
        const status = await sendEncryptedMessage(
          peer,
          item,
          item.mediaId ? 'snap' : 'text',
          item.mediaKind ?? undefined,
        );
        setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status } : m)));
      } catch (err) {
        Alert.alert('Retry failed', err instanceof Error ? err.message : 'Check server connection');
      }
    },
    [peer],
  );

  const handleCall = async (kind: 'audio' | 'video') => {
    if (!peer) return;
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      await webrtcCallManager.startOutgoingCall({
        peerId: peer.deviceId,
        peerName: peer.displayName,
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
    if (!peer || !profile || isRecordingVoice) return;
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
    if (rec) {
      await rec.stopAndUnloadAsync().catch(() => {});
    }
  };

  const handleSendVoice = async () => {
    const rec = recordingRef.current;
    const duration = voiceSec;
    stopRecTimer();
    recordingRef.current = null;
    setIsRecordingVoice(false);
    setVoiceSec(0);
    if (!rec || !peer || !profile) return;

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

      const msg: StoredMessage = {
        id: await generateId('msg'),
        peerId: peer.deviceId,
        senderId: profile.deviceId,
        direction: 'sent',
        text: title,
        replyToId: replyTarget?.id ?? null,
        replyPreview: replyTarget?.text.slice(0, 60) ?? null,
        mediaId: stored.uri,
        mediaKind: 'audio',
        status: 'pending',
        createdAt: Date.now(),
      };

      setReplyTarget(null);
      await saveMessage(msg);
      setMessages((prev) => [...prev, msg]);
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

      try {
        const status = await sendEncryptedMessage(peer, msg, 'snap', 'audio');
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status } : m)));
      } catch {
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
      }
    } catch (err) {
      Alert.alert('Voice error', err instanceof Error ? err.message : 'Could not send voice note');
    }
  };

  const renderMessage = useCallback(
    ({ item }: { item: StoredMessage }) => {
      const isSent = item.direction === 'sent';
      const hasMedia = Boolean(item.mediaId);
      const isVideo = item.mediaKind === 'video';

      return (
        <Pressable
          onLongPress={() => {
            Haptics.selectionAsync().catch(() => {});
            setReplyTarget(item);
          }}
          style={[styles.bubbleRow, isSent ? styles.rowEnd : styles.rowStart]}
        >
          <View
            style={[
              styles.bubble,
              isSent ? styles.bubbleSent : styles.bubbleReceived,
              hasMedia && styles.mediaBubble,
            ]}
          >
            {item.replyPreview && (
              <View style={styles.replyQuote}>
                <Text style={styles.replyQuoteText} numberOfLines={1}>
                  {item.replyPreview}
                </Text>
              </View>
            )}

            {hasMedia && item.mediaId ? (
              item.mediaKind === 'audio' ? (
                <VoiceNoteBubble uri={item.mediaId} label={item.text} />
              ) : (
                <Pressable
                  onPress={() =>
                    setViewerMedia({
                      uri: item.mediaId as string,
                      kind: isVideo ? 'video' : 'photo',
                      title: item.text || (isVideo ? 'Video Snap' : 'Photo Snap'),
                    })
                  }
                  style={styles.mediaPreviewBox}
                >
                  {isVideo ? (
                    <View style={styles.videoTile}>
                      <View style={styles.playCircle}>
                        <Play size={22} color={colors.accentText} fill={colors.accentText} />
                      </View>
                      <Text style={styles.videoLabel}>Tap to play video</Text>
                    </View>
                  ) : (
                    <Image
                      source={{ uri: item.mediaId }}
                      style={styles.photoThumb}
                      resizeMode="cover"
                    />
                  )}
                </Pressable>
              )
            ) : (
              <Text style={styles.msgText}>{item.text}</Text>
            )}

            <View style={styles.msgFooter}>
              {isSent && (item.status === 'failed' || item.status === 'pending') && (
                <Pressable onPress={() => handleRetryMessage(item)} style={styles.retryBtn}>
                  <RotateCw size={11} color={item.status === 'failed' ? colors.danger : colors.textMuted} />
                </Pressable>
              )}
              <Text style={styles.msgTime}>
                {new Date(item.createdAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </Text>
              {isSent &&
                (item.status === 'read' || item.status === 'delivered' ? (
                  <CheckCheck
                    size={12}
                    color={item.status === 'read' ? colors.textPrimary : colors.textSecondary}
                  />
                ) : (
                  <Check
                    size={12}
                    color={
                      item.status === 'sent'
                        ? colors.textSecondary
                        : item.status === 'failed'
                          ? colors.danger
                          : colors.textMuted
                    }
                  />
                ))}
            </View>
          </View>
        </Pressable>
      );
    },
    [handleRetryMessage],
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
          <View style={styles.filterBar}>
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
          </View>

          <FlatList
            ref={listRef}
            data={filteredMessages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            removeClippedSubviews
            initialNumToRender={20}
            maxToRenderPerBatch={15}
            windowSize={9}
            onContentSizeChange={() => {
              if (chatFilter === 'all' && filteredMessages.length > 0) {
                listRef.current?.scrollToEnd({ animated: false });
              }
            }}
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
                    ? 'Messages, snaps, and calls are secured directly between your devices.'
                    : `No ${chatFilter} items yet.`}
                </Text>
              </View>
            }
          />

          {replyTarget && (
            <View style={styles.replyBar}>
              <View style={styles.replyBarTextWrap}>
                <Text style={styles.replyBarLabel}>REPLYING TO</Text>
                <Text style={styles.replyBarPreview} numberOfLines={1}>
                  {replyTarget.text}
                </Text>
              </View>
              <Pressable onPress={() => setReplyTarget(null)} style={styles.replyClose}>
                <X size={15} color={colors.textSecondary} />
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
                  placeholder="Message..."
                  placeholderTextColor={colors.textMuted}
                  multiline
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
    width: 36,
    height: 36,
    borderRadius: radius.sm,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatar: {
    width: 38,
    height: 38,
    borderRadius: radius.sm,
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
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.xs,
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
  filterBar: {
    flexDirection: 'row',
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  filterChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
    borderRadius: radius.xs,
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
    borderRadius: radius.md,
    padding: spacing.xxl,
    alignItems: 'center',
  },
  pairIcon: {
    width: 50,
    height: 50,
    borderRadius: radius.sm,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.md,
  },
  pairTitle: {
    fontSize: 18,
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
    borderRadius: radius.sm,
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
    borderRadius: radius.sm,
    paddingVertical: spacing.md,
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
    height: 42,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    color: colors.textPrimary,
    fontSize: 13,
  },
  joinBtn: {
    height: 42,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.sm,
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
    borderRadius: radius.md,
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
  bubbleRow: {
    flexDirection: 'row',
    width: '100%',
  },
  rowEnd: {
    justifyContent: 'flex-end',
  },
  rowStart: {
    justifyContent: 'flex-start',
  },
  bubble: {
    maxWidth: '80%',
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: 1,
  },
  mediaBubble: {
    padding: 6,
  },
  bubbleSent: {
    backgroundColor: colors.cardElevated,
    borderColor: colors.borderStrong,
  },
  bubbleReceived: {
    backgroundColor: colors.bgSecondary,
    borderColor: colors.border,
  },
  mediaPreviewBox: {
    borderRadius: radius.sm,
    overflow: 'hidden',
    backgroundColor: colors.bgPrimary,
  },
  photoThumb: {
    width: 210,
    height: 240,
    borderRadius: radius.sm,
  },
  videoTile: {
    width: 210,
    height: 160,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
  },
  playCircle: {
    width: 48,
    height: 48,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  replyQuote: {
    borderLeftWidth: 2,
    borderLeftColor: colors.accent,
    paddingLeft: spacing.sm,
    marginBottom: 4,
  },
  replyQuoteText: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  msgText: {
    fontSize: 14.5,
    color: colors.textPrimary,
    lineHeight: 20,
  },
  msgFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
    marginTop: 4,
    paddingHorizontal: 2,
  },
  retryBtn: {
    padding: 2,
  },
  msgTime: {
    fontSize: 10,
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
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
    width: 40,
    height: 40,
    borderRadius: radius.sm,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    flex: 1,
    maxHeight: 110,
    minHeight: 40,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    paddingTop: 9,
    paddingBottom: 9,
    color: colors.textPrimary,
    fontSize: 14,
  },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.sm,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnDisabled: {
    opacity: 0.35,
  },
  cancelVoiceBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.sm,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: 'rgba(220, 38, 38, 0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  recordingBar: {
    flex: 1,
    height: 40,
    borderRadius: radius.sm,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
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
    borderRadius: radius.md,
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
    height: 44,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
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
