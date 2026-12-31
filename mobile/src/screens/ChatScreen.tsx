import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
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
  Send,
  ShieldCheck,
  X,
} from 'lucide-react-native';
import { relayClient, RelayConnectionState } from '../core/relay';
import {
  computeSafetyNumber,
  generateId,
  getPrimaryPeer,
  listMessages,
  loadProfile,
  LocalProfile,
  PairedPeer,
  saveMessage,
  StoredMessage,
  upsertPeer,
} from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

interface ChatScreenProps {
  onOpenSnap?: () => void;
  pendingSnap?: { uri: string; kind: 'photo' | 'video' } | null;
  onConsumePendingSnap?: () => void;
  profileVersion?: number;
}

export function ChatScreen({
  onOpenSnap,
  pendingSnap,
  onConsumePendingSnap,
  profileVersion = 0,
}: ChatScreenProps) {
  const insets = useSafeAreaInsets();
  const listRef = useRef<FlatList<StoredMessage> | null>(null);
  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [peer, setPeer] = useState<PairedPeer | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<StoredMessage | null>(null);
  const [relayState, setRelayState] = useState<RelayConnectionState>('disconnected');
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [isPairingBusy, setIsPairingBusy] = useState(false);

  const hydrate = useCallback(async () => {
    const [p, primaryPeer] = await Promise.all([loadProfile(), getPrimaryPeer()]);
    setProfile(p);
    setPeer(primaryPeer);
    if (primaryPeer) {
      setMessages(await listMessages(primaryPeer.deviceId));
    } else {
      setMessages([]);
    }

    relayClient.configure({
      serverUrl: p.serverUrl,
      authToken: p.authToken,
      deviceId: p.deviceId,
    });
    relayClient.setHandlers({
      onStateChange: setRelayState,
      onPeerPaired: async (remotePeer) => {
        const safetyNumber = await computeSafetyNumber(p.deviceId, remotePeer.deviceId);
        const savedPeer: PairedPeer = {
          deviceId: remotePeer.deviceId,
          displayName: 'Paired Contact',
          safetyNumber,
          pairedAt: remotePeer.pairedAt || Date.now(),
          lastSeenAt: remotePeer.lastSeenAt ?? null,
        };
        await upsertPeer(savedPeer);
        setPeer(savedPeer);
        setGeneratedCode(null);
      },
    });
    if (p.serverUrl && p.authToken) {
      relayClient.connect();
    }
  }, []);

  useEffect(() => {
    hydrate();
    return () => {
      relayClient.disconnect();
    };
  }, [hydrate, profileVersion]);

  useEffect(() => {
    if (!pendingSnap || !profile || !peer) return;
    (async () => {
      const msg: StoredMessage = {
        id: await generateId('msg'),
        peerId: peer.deviceId,
        senderId: profile.deviceId,
        direction: 'sent',
        text: pendingSnap.kind === 'video' ? '[Video Snap saved locally]' : '[Photo Snap saved locally]',
        replyToId: null,
        replyPreview: null,
        mediaId: pendingSnap.uri,
        status: 'pending',
        createdAt: Date.now(),
      };
      await saveMessage(msg);
      setMessages(await listMessages(peer.deviceId));
      onConsumePendingSnap?.();
    })();
  }, [pendingSnap, profile, peer, onConsumePendingSnap]);

  const handleGenerateInvite = async () => {
    if (!profile?.serverUrl || !profile?.authToken) {
      Alert.alert(
        'Relay setup required',
        'Configure your Cove relay URL in Profile. Native E2EE key registration is required for live pairing over the network.',
      );
      return;
    }
    try {
      setIsPairingBusy(true);
      const invite = await relayClient.createInvite();
      setGeneratedCode(invite.code);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err) {
      Alert.alert('Could not create code', err instanceof Error ? err.message : 'Relay error');
    } finally {
      setIsPairingBusy(false);
    }
  };

  const handleAcceptInvite = async () => {
    const clean = pairCodeInput.trim().toUpperCase();
    if (clean.length < 4) {
      Alert.alert('Enter pairing code', 'Please enter the invite code from the other device.');
      return;
    }
    if (!profile?.serverUrl || !profile?.authToken) {
      Alert.alert(
        'Relay not registered',
        'Configure your relay server URL in Profile first.',
      );
      return;
    }
    try {
      setIsPairingBusy(true);
      const res = await relayClient.acceptInvite(clean);
      const safetyNumber = await computeSafetyNumber(profile.deviceId, res.peer.deviceId);
      const newPeer: PairedPeer = {
        deviceId: res.peer.deviceId,
        displayName: 'Paired Contact',
        safetyNumber,
        pairedAt: res.peer.pairedAt || Date.now(),
        lastSeenAt: res.peer.lastSeenAt ?? null,
      };
      await upsertPeer(newPeer);
      setPeer(newPeer);
      setPairCodeInput('');
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err) {
      Alert.alert('Pairing failed', err instanceof Error ? err.message : 'Relay error');
    } finally {
      setIsPairingBusy(false);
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
    await saveMessage(msg);
    setMessages((prev) => [...prev, msg]);
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
  }, [draft, profile, peer, replyTarget]);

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
              (item.status === 'read' ? (
                <CheckCheck size={12} color={colors.textPrimary} />
              ) : (
                <Check size={12} color={colors.textSecondary} />
              ))}
          </View>
        </View>
      </Pressable>
    );
  }, []);

  const statusColor =
    relayState === 'connected'
      ? colors.success
      : relayState === 'connecting'
        ? colors.warning
        : colors.textMuted;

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
              <Text style={styles.subtitle}>
                {relayState === 'connected'
                  ? 'Relay connected'
                  : peer
                    ? 'Encrypted local storage · offline'
                    : 'Zero-knowledge 1:1 messenger'}
              </Text>
            </View>
          </View>
        </View>
        {peer && (
          <View style={styles.verifiedBadge}>
            <ShieldCheck size={12} color={colors.textPrimary} />
            <Text style={styles.verifiedText}>1:1</Text>
          </View>
        )}
      </View>

      {!peer ? (
        <View style={styles.pairContainer}>
          <View style={styles.pairCard}>
            <View style={styles.pairIcon}>
              <KeyRound size={22} color={colors.textPrimary} />
            </View>
            <Text style={styles.pairTitle}>Private 1:1 Pairing</Text>
            <Text style={styles.pairBody}>
              Configure your relay in Profile, then generate a one-time invite code or enter your contact&apos;s code.
            </Text>

            {generatedCode && (
              <View style={styles.codeBox}>
                <Text style={styles.codeLabel}>ONE-TIME INVITE CODE</Text>
                <Text style={styles.codeValue}>{generatedCode}</Text>
              </View>
            )}

            <Pressable
              onPress={handleGenerateInvite}
              disabled={isPairingBusy}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>
                {isPairingBusy ? 'WORKING...' : 'GENERATE PAIRING CODE'}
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

            <Text style={styles.noteText}>
              Local storage uses SQLCipher AES-256 with a 256-bit Android Keystore master key. Live network E2EE requires attaching a reviewed native crypto adapter.
            </Text>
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
                <Text style={styles.emptyChatTitle}>Start your private thread</Text>
                <Text style={styles.emptyChatSub}>
                  Long-press any message to reply. History stays in encrypted local storage.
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
              accessibilityLabel="Open Snap camera"
            >
              <Camera size={18} color={colors.textPrimary} />
            </Pressable>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder="Write a message..."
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
  noteText: {
    fontSize: 11,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.lg,
    lineHeight: 16,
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
  pressed: {
    opacity: 0.78,
  },
});
