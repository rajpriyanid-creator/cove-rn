import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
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
import * as Haptics from 'expo-haptics';
import {
  Camera,
  Check,
  CheckCheck,
  KeyRound,
  Lock,
  Phone,
  Send,
  Server,
  ShieldCheck,
  Video,
  X,
} from 'lucide-react-native';
import { normalizeServerUrl, relayClient, RelayConnectionState } from '../core/relay';
import {
  ensureRelaySession,
  persistPairedPeer,
  sendEncryptedMessage,
  sendReadReceipt,
} from '../core/session';
import {
  generateId,
  getPrimaryPeer,
  listMessages,
  loadProfile,
  LocalProfile,
  PairedPeer,
  saveMessage,
  StoredMessage,
} from '../core/storage';
import { webrtcCallManager } from '../core/webrtc';
import { colors, radius, spacing } from '../theme/colors';

interface ChatScreenProps {
  onOpenSnap?: () => void;
  pendingSnap?: { uri: string; kind: 'photo' | 'video' } | null;
  onConsumePendingSnap?: () => void;
  profileVersion?: number;
  refreshToken?: number;
}

export function ChatScreen({
  onOpenSnap,
  pendingSnap,
  onConsumePendingSnap,
  profileVersion = 0,
  refreshToken = 0,
}: ChatScreenProps) {
  const insets = useSafeAreaInsets();
  const listRef = useRef<FlatList<StoredMessage> | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [peer, setPeer] = useState<PairedPeer | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<StoredMessage | null>(null);
  const [relayState, setRelayState] = useState<RelayConnectionState>(relayClient.connectionState);
  const [peerOnline, setPeerOnline] = useState(false);
  const [peerTyping, setPeerTyping] = useState(false);
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [isPairingBusy, setIsPairingBusy] = useState(false);

  // Inline server connection modal (eliminates dead-end "Relay setup required" alerts)
  const [serverModalVisible, setServerModalVisible] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState('');
  const [serverSaving, setServerSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'invite' | 'accept' | null>(null);

  const hydrate = useCallback(async () => {
    const [p, primaryPeer] = await Promise.all([loadProfile(), getPrimaryPeer()]);
    setProfile(p);
    setServerUrlDraft(p.serverUrl);
    setPeer(primaryPeer);
    if (primaryPeer) {
      const list = await listMessages(primaryPeer.deviceId);
      setMessages(list);
      const unreadIds = list
        .filter((m) => m.direction === 'received' && m.status !== 'read')
        .map((m) => m.id);
      if (unreadIds.length > 0 && relayClient.isRegistered) {
        sendReadReceipt(primaryPeer, unreadIds).catch(() => {});
      }
    } else {
      setMessages([]);
    }
  }, []);

  useEffect(() => {
    hydrate();
  }, [hydrate, profileVersion, refreshToken]);

  useEffect(() => {
    const unsub = relayClient.subscribe({
      onStateChange: setRelayState,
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
        setGeneratedCode(null);
      },
    });
    return unsub;
  }, [peer, profile]);

  useEffect(() => {
    if (!pendingSnap || !profile || !peer) return;
    (async () => {
      const msg: StoredMessage = {
        id: await generateId('msg'),
        peerId: peer.deviceId,
        senderId: profile.deviceId,
        direction: 'sent',
        text: pendingSnap.kind === 'video' ? '[Video Snap]' : '[Photo Snap]',
        replyToId: null,
        replyPreview: null,
        mediaId: pendingSnap.uri,
        status: 'pending',
        createdAt: Date.now(),
      };
      await saveMessage(msg);
      const status = await sendEncryptedMessage(peer, msg, 'snap', pendingSnap.kind).catch(() => 'pending' as const);
      setMessages(await listMessages(peer.deviceId));
      onConsumePendingSnap?.();
      if (status === 'sent') {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
    })();
  }, [pendingSnap, profile, peer, onConsumePendingSnap]);

  const runInvite = useCallback(async () => {
    setIsPairingBusy(true);
    try {
      const p = await ensureRelaySession();
      setProfile(p);
      const invite = await relayClient.createInvite();
      setGeneratedCode(invite.code);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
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
      setPairCodeInput('');
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err) {
      Alert.alert('Pairing failed', err instanceof Error ? err.message : 'Connection error');
    } finally {
      setIsPairingBusy(false);
    }
  }, [pairCodeInput]);

  const handleGenerateInvite = async () => {
    if (!profile?.serverUrl) {
      setPendingAction('invite');
      setServerError(null);
      setServerModalVisible(true);
      return;
    }
    await runInvite();
  };

  const handleAcceptInvite = async () => {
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
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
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
    if (peer?.conversationId && relayState === 'connected') {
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

    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const msg: StoredMessage = {
      id: await generateId('msg'),
      peerId: peer.deviceId,
      senderId: profile.deviceId,
      direction: 'sent',
      text,
      replyToId: replyTarget?.id ?? null,
      replyPreview: replyTarget?.text.slice(0, 60) ?? null,
      mediaId: null,
      status: 'pending',
      createdAt: Date.now(),
    };

    setDraft('');
    setReplyTarget(null);
    if (peer.conversationId) {
      relayClient.sendTyping(peer.deviceId, peer.conversationId, false);
    }
    await saveMessage(msg);
    setMessages((prev) => [...prev, msg]);
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

    const nextStatus = await sendEncryptedMessage(peer, msg).catch(() => 'pending' as const);
    if (nextStatus !== msg.status) {
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: nextStatus } : m)));
    }
  }, [draft, profile, peer, replyTarget]);

  const handleCall = async (kind: 'audio' | 'video') => {
    if (!peer) return;
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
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

  const renderMessage = useCallback(({ item }: { item: StoredMessage }) => {
    const isSent = item.direction === 'sent';
    return (
      <Pressable
        onLongPress={() => {
          Haptics.selectionAsync();
          setReplyTarget(item);
        }}
        style={[styles.bubbleRow, isSent ? styles.rowEnd : styles.rowStart]}
      >
        <View style={[styles.bubble, isSent ? styles.bubbleSent : styles.bubbleReceived]}>
          {item.replyPreview && (
            <View style={styles.replyQuote}>
              <Text style={styles.replyQuoteText} numberOfLines={1}>
                {item.replyPreview}
              </Text>
            </View>
          )}
          <Text style={styles.msgText}>{item.text}</Text>
          <View style={styles.msgFooter}>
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
                <Check size={12} color={item.status === 'sent' ? colors.textSecondary : colors.textMuted} />
              ))}
          </View>
        </View>
      </Pressable>
    );
  }, []);

  const statusColor =
    peerOnline || relayState === 'connected'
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
          : 'Encrypted'
      : relayState === 'connected'
        ? 'Ready to pair'
        : 'Private 1:1 messenger';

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
                <Text style={styles.codeLabel}>INVITE CODE</Text>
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
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            removeClippedSubviews
            initialNumToRender={20}
            maxToRenderPerBatch={15}
            windowSize={9}
            contentContainerStyle={messages.length === 0 ? styles.emptyChatWrap : styles.chatList}
            ListEmptyComponent={
              <View style={styles.emptyChatCard}>
                <Text style={styles.emptyChatTitle}>End-to-end encrypted</Text>
                <Text style={styles.emptyChatSub}>
                  Messages and calls are secured directly between your devices.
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
            <Pressable
              onPress={handleSend}
              disabled={!draft.trim()}
              style={({ pressed }) => [
                styles.sendBtn,
                !draft.trim() && styles.sendBtnDisabled,
                pressed && styles.pressed,
              ]}
              accessibilityLabel="Send message"
            >
              <Send size={16} color={colors.accentText} />
            </Pressable>
          </View>
        </>
      )}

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
              placeholder="https://your-relay.onrender.com"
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
  bubbleSent: {
    backgroundColor: colors.cardElevated,
    borderColor: colors.borderStrong,
  },
  bubbleReceived: {
    backgroundColor: colors.bgSecondary,
    borderColor: colors.border,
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
