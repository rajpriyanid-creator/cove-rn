import React, { useCallback, useEffect, useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import {
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Video,
} from 'lucide-react-native';
import { coveAlert } from '../components/CoveDialog';
import {
  getPrimaryPeer,
  listCalls,
  PairedPeer,
  StoredCall,
} from '../core/storage';
import { webrtcCallManager } from '../core/webrtc';
import { colors, radius, spacing } from '../theme/colors';

function formatCallMeta(item: StoredCall): string {
  if (item.durationSec > 0) {
    const m = Math.floor(item.durationSec / 60);
    const s = item.durationSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  if (item.status === 'declined') return 'Declined';
  if (item.status === 'missed') return 'Missed';
  return 'Cancelled';
}

function formatTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function CallsScreen({ refreshToken = 0 }: { refreshToken?: number }) {
  const insets = useSafeAreaInsets();
  const isFocused = useIsFocused();
  const [calls, setCalls] = useState<StoredCall[]>([]);
  const [peer, setPeer] = useState<PairedPeer | null>(null);

  const loadData = useCallback(async () => {
    const [storedCalls, primaryPeer] = await Promise.all([listCalls(), getPrimaryPeer()]);
    setCalls(storedCalls);
    setPeer(primaryPeer);
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData, refreshToken, isFocused]);

  const startCall = useCallback(
    async (kind: 'audio' | 'video') => {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      if (!peer) {
        coveAlert('Pair a contact', 'Pair with your contact in Chat to place a call.');
        return;
      }
      try {
        await webrtcCallManager.startOutgoingCall({
          peerId: peer.deviceId,
          peerName: peer.displayName,
          kind,
        });
      } catch (err) {
        coveAlert('Unable to start call', err instanceof Error ? err.message : 'Connection error');
      }
    },
    [peer],
  );

  const renderCall = useCallback(
    ({ item }: { item: StoredCall }) => {
      const isMissed = item.status === 'missed' || item.status === 'declined';
      const Icon = isMissed
        ? PhoneMissed
        : item.direction === 'incoming'
          ? PhoneIncoming
          : PhoneOutgoing;

      return (
        <View style={styles.callRow}>
          <View style={[styles.avatar, isMissed && styles.avatarMissed]}>
            <Icon size={17} color={isMissed ? colors.danger : colors.textPrimary} />
          </View>
          <View style={styles.callMeta}>
            <Text style={[styles.peerName, isMissed && styles.missedText]}>
              {item.peerName}
            </Text>
            <Text style={styles.callSub}>
              {item.kind === 'video' ? 'Video' : 'Audio'} · {formatCallMeta(item)}
            </Text>
          </View>
          <View style={styles.callRight}>
            <Text style={styles.timeText}>{formatTime(item.createdAt)}</Text>
            <Pressable
              onPress={() => startCall(item.kind)}
              style={({ pressed }) => [styles.iconAction, pressed && styles.pressed]}
              accessibilityLabel={`Call ${item.peerName}`}
            >
              {item.kind === 'video' ? (
                <Video size={16} color={colors.textPrimary} />
              ) : (
                <Phone size={16} color={colors.textPrimary} />
              )}
            </Pressable>
          </View>
        </View>
      );
    },
    [startCall],
  );

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>Calls</Text>
          <Text style={styles.subtitle}>
            {peer ? peer.displayName : 'No paired contact'}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Pressable
            onPress={() => startCall('audio')}
            style={({ pressed }) => [styles.headerBtn, pressed && styles.pressed]}
            accessibilityLabel="Start audio call"
          >
            <Phone size={17} color={colors.textPrimary} />
          </Pressable>
          <Pressable
            onPress={() => startCall('video')}
            style={({ pressed }) => [styles.headerBtn, styles.headerBtnPrimary, pressed && styles.pressed]}
            accessibilityLabel="Start video call"
          >
            <Video size={17} color={colors.accentText} />
          </Pressable>
        </View>
      </View>

      <FlatList
        data={calls}
        keyExtractor={(item) => item.id}
        renderItem={renderCall}
        removeClippedSubviews
        initialNumToRender={16}
        maxToRenderPerBatch={12}
        windowSize={7}
        contentContainerStyle={calls.length === 0 ? styles.emptyContainer : styles.listContent}
        ListEmptyComponent={
          <View style={styles.emptyCard}>
            <View style={styles.emptyIconWrap}>
              <Phone size={24} color={colors.textPrimary} />
            </View>
            <Text style={styles.emptyTitle}>No recent calls</Text>
            <Text style={styles.emptyBody}>
              Start an encrypted audio or video call anytime.
            </Text>
          </View>
        }
      />
    </View>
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
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: -0.4,
  },
  subtitle: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 2,
  },
  headerActions: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  headerBtn: {
    width: 38,
    height: 38,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerBtnPrimary: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  listContent: {
    padding: spacing.lg,
    gap: spacing.sm,
  },
  callRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: spacing.md,
  },
  avatar: {
    width: 42,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarMissed: {
    borderColor: 'rgba(220, 38, 38, 0.5)',
  },
  callMeta: {
    flex: 1,
  },
  peerName: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  missedText: {
    color: colors.danger,
  },
  callSub: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 2,
  },
  callRight: {
    alignItems: 'flex-end',
    gap: spacing.xs,
  },
  timeText: {
    fontSize: 11,
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  iconAction: {
    width: 32,
    height: 32,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyContainer: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  emptyCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.xxl,
    alignItems: 'center',
  },
  emptyIconWrap: {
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
  emptyTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  emptyBody: {
    fontSize: 12,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xs,
    lineHeight: 18,
  },
  pressed: {
    opacity: 0.72,
  },
});
