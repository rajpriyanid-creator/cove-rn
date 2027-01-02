/**
 * Memoized, swipe-to-reply message bubble with:
 * - Native RNGH rightward swipe claiming gesture before Android ViewPager2
 * - Phase 2 delivery states (Clock, Check, grey CheckCheck, bright CheckCheck, red RotateCw)
 * - Phase 4 emoji reactions pill, Pin indicator, 24h Moment timer badge, highlight flash
 * - Phase 1.5 encrypted .cove thumbnail decryption + tap-to-retry failed downloads
 * - Font-scale safe (no fixed maxHeight on text rows)
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import * as Haptics from 'expo-haptics';
import {
  Check,
  CheckCheck,
  Clock,
  CornerUpLeft,
  ImageOff,
  Pin,
  Play,
  RotateCw,
  Star,
} from 'lucide-react-native';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { parseReactionsMap, StoredMessage } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';
import { VoiceNoteBubble } from './VoiceNoteBubble';

const REPLY_THRESHOLD = 52;
const MAX_DRAG = 72;

export function formatMsgTime(ts: number): string {
  const d = new Date(ts);
  const h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hh = h % 12 || 12;
  return `${hh}:${String(m).padStart(2, '0')} ${ampm}`;
}

function formatMomentLeft(expiresAt: number): string {
  const diffMs = expiresAt - Date.now();
  if (diffMs <= 0) return 'Expired';
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `${mins}m left`;
  return `${Math.floor(mins / 60)}h left`;
}

interface SwipeableMessageBubbleProps {
  item: StoredMessage;
  highlighted?: boolean;
  showUnreadDivider?: boolean;
  onReply: (item: StoredMessage) => void;
  onOpenActions: (item: StoredMessage) => void;
  onOpenMedia: (item: StoredMessage) => void;
  onRetry: (item: StoredMessage) => void;
  onRetryDownload?: (item: StoredMessage) => void;
}

export const SwipeableMessageBubble = React.memo(function SwipeableMessageBubble({
  item,
  highlighted = false,
  showUnreadDivider = false,
  onReply,
  onOpenActions,
  onOpenMedia,
  onRetry,
  onRetryDownload,
}: SwipeableMessageBubbleProps) {
  const isSent = item.direction === 'sent';
  const hasMedia = Boolean(item.mediaId);
  const isVideo = item.mediaKind === 'video';
  const isAudio = item.mediaKind === 'audio';
  const hasFailedDownload =
    !hasMedia &&
    (item.mediaState === 'failed' || item.mediaState === 'expired' || item.mediaState === 'pending');

  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [item.mediaId]);

  const { uri: displayUri, failed: decryptFailed } = useDecryptedMediaUri(
    hasMedia && !isVideo && !isAudio ? item.mediaId : null,
    'photo',
  );

  const reactionSummary = useMemo(() => {
    const map = parseReactionsMap(item.reactionsJson);
    const counts = new Map<string, number>();
    for (const emoji of Object.values(map)) {
      counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
    }
    return Array.from(counts.entries());
  }, [item.reactionsJson]);

  const tx = useRef(new Animated.Value(0)).current;
  const triggeredRef = useRef(false);

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .runOnJS(true)
        .activeOffsetX([10, 999])
        .failOffsetY([-12, 12])
        .onUpdate((e) => {
          const raw = Math.max(0, e.translationX);
          const clamped =
            raw <= REPLY_THRESHOLD ? raw : REPLY_THRESHOLD + (raw - REPLY_THRESHOLD) * 0.28;
          tx.setValue(Math.min(MAX_DRAG, clamped));
          if (raw >= REPLY_THRESHOLD && !triggeredRef.current) {
            triggeredRef.current = true;
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
          } else if (raw < REPLY_THRESHOLD && triggeredRef.current) {
            triggeredRef.current = false;
          }
        })
        .onEnd((e) => {
          const shouldReply = e.translationX >= REPLY_THRESHOLD;
          triggeredRef.current = false;
          Animated.spring(tx, {
            toValue: 0,
            useNativeDriver: true,
            speed: 28,
            bounciness: 4,
          }).start();
          if (shouldReply) onReply(item);
        })
        .onFinalize(() => {
          if (triggeredRef.current) triggeredRef.current = false;
          Animated.spring(tx, {
            toValue: 0,
            useNativeDriver: true,
            speed: 28,
            bounciness: 4,
          }).start();
        }),
    [item, onReply, tx],
  );

  const iconOpacity = tx.interpolate({
    inputRange: [0, 18, REPLY_THRESHOLD],
    outputRange: [0, 0.4, 1],
    extrapolate: 'clamp',
  });
  const iconScale = tx.interpolate({
    inputRange: [0, REPLY_THRESHOLD],
    outputRange: [0.65, 1.05],
    extrapolate: 'clamp',
  });

  return (
    <View>
      {showUnreadDivider && (
        <View style={styles.unreadDivider}>
          <View style={styles.unreadLine} />
          <Text style={styles.unreadText}>Unread messages</Text>
          <View style={styles.unreadLine} />
        </View>
      )}

      <View style={styles.outer}>
        <Animated.View
          pointerEvents="none"
          style={[
            styles.replyHint,
            { opacity: iconOpacity, transform: [{ scale: iconScale }] },
          ]}
        >
          <CornerUpLeft size={16} color={colors.textPrimary} />
        </Animated.View>

        <GestureDetector gesture={panGesture}>
          <Animated.View
            style={[
              styles.bubbleRow,
              isSent ? styles.rowEnd : styles.rowStart,
              { transform: [{ translateX: tx }] },
            ]}
          >
            <View style={styles.bubbleColumn}>
              <Pressable
                onLongPress={() => {
                  Haptics.selectionAsync().catch(() => {});
                  onOpenActions(item);
                }}
                delayLongPress={240}
                style={[
                  styles.bubble,
                  isSent ? styles.bubbleSent : styles.bubbleReceived,
                  (hasMedia || hasFailedDownload) && styles.mediaBubble,
                  highlighted && styles.bubbleHighlighted,
                ]}
              >
                {item.isMoment && item.expiresAt ? (
                  <View style={styles.momentBadge}>
                    <Clock size={10} color={colors.warning} />
                    <Text style={styles.momentBadgeText}>
                      24h moment · {formatMomentLeft(item.expiresAt)}
                    </Text>
                  </View>
                ) : null}

                {item.replyPreview && (
                  <View style={styles.replyQuote}>
                    <Text style={styles.replyQuoteText} numberOfLines={2}>
                      {item.replyPreview}
                    </Text>
                  </View>
                )}

                {hasFailedDownload ? (
                  <Pressable
                    onPress={() => {
                      if (item.mediaState === 'failed' && onRetryDownload) onRetryDownload(item);
                    }}
                    style={styles.missingBox}
                  >
                    {item.mediaState === 'pending' ? (
                      <>
                        <ActivityIndicator size="small" color={colors.textPrimary} />
                        <Text style={styles.videoLabel}>Downloading...</Text>
                      </>
                    ) : item.mediaState === 'expired' ? (
                      <>
                        <ImageOff size={20} color={colors.textSecondary} />
                        <Text style={styles.videoLabel}>Media expired</Text>
                      </>
                    ) : (
                      <>
                        <RotateCw size={20} color={colors.textPrimary} />
                        <Text style={styles.videoLabel}>Tap to retry download</Text>
                      </>
                    )}
                  </Pressable>
                ) : hasMedia && item.mediaId ? (
                  isAudio ? (
                    <VoiceNoteBubble uri={item.mediaId} label={item.text} />
                  ) : (
                    <Pressable
                      onPress={() => !imgFailed && !decryptFailed && onOpenMedia(item)}
                      onLongPress={() => {
                        Haptics.selectionAsync().catch(() => {});
                        onOpenActions(item);
                      }}
                      delayLongPress={240}
                      style={styles.mediaPreviewBox}
                    >
                      {isVideo ? (
                        <View style={styles.videoTile}>
                          <View style={styles.playCircle}>
                            <Play size={22} color={colors.accentText} fill={colors.accentText} />
                          </View>
                          <Text style={styles.videoLabel}>Tap to play video</Text>
                        </View>
                      ) : imgFailed || decryptFailed ? (
                        <View style={styles.missingBox}>
                          <ImageOff size={22} color={colors.textSecondary} />
                          <Text style={styles.videoLabel}>Media removed</Text>
                        </View>
                      ) : !displayUri ? (
                        <View style={styles.missingBox}>
                          <ActivityIndicator size="small" color={colors.textSecondary} />
                        </View>
                      ) : (
                        <Image
                          source={{ uri: displayUri }}
                          style={styles.photoThumb}
                          resizeMode="cover"
                          fadeDuration={0}
                          onError={() => setImgFailed(true)}
                        />
                      )}
                    </Pressable>
                  )
                ) : (
                  <Text style={styles.msgText}>{item.text}</Text>
                )}

                <View style={styles.msgFooter}>
                  {item.pinned && <Pin size={10} color={colors.textPrimary} />}
                  {item.starred && (
                    <Star size={10} color={colors.warning} fill={colors.warning} />
                  )}
                  {item.editedAt != null && <Text style={styles.editedTag}>edited</Text>}
                  {isSent && (item.status === 'failed' || item.status === 'pending') && (
                    <Pressable onPress={() => onRetry(item)} hitSlop={10} style={styles.retryBtn}>
                      <RotateCw
                        size={12}
                        color={item.status === 'failed' ? colors.danger : colors.textMuted}
                      />
                    </Pressable>
                  )}
                  <Text style={styles.msgTime}>{formatMsgTime(item.createdAt)}</Text>
                  {isSent &&
                    (item.status === 'read' || item.status === 'delivered' ? (
                      <CheckCheck
                        size={12}
                        color={item.status === 'read' ? colors.textPrimary : colors.textSecondary}
                      />
                    ) : item.status === 'sent' ? (
                      <Check size={12} color={colors.textSecondary} />
                    ) : item.status === 'pending' ? (
                      <Clock size={11} color={colors.textMuted} />
                    ) : (
                      <Check size={12} color={colors.danger} />
                    ))}
                </View>
              </Pressable>

              {reactionSummary.length > 0 && (
                <View style={[styles.reactionsRow, isSent ? styles.rowEnd : styles.rowStart]}>
                  {reactionSummary.map(([emoji, count]) => (
                    <View key={emoji} style={styles.reactionPill}>
                      <Text style={styles.reactionText}>
                        {emoji}
                        {count > 1 ? ` ${count}` : ''}
                      </Text>
                    </View>
                  ))}
                </View>
              )}
            </View>
          </Animated.View>
        </GestureDetector>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  unreadDivider: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginVertical: spacing.md,
  },
  unreadLine: {
    flex: 1,
    height: 1,
    backgroundColor: colors.borderStrong,
  },
  unreadText: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: 0.4,
  },
  outer: {
    position: 'relative',
    justifyContent: 'center',
  },
  replyHint: {
    position: 'absolute',
    left: 6,
    width: 32,
    height: 32,
    borderRadius: radius.full,
    backgroundColor: colors.cardElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bubbleRow: {
    flexDirection: 'row',
    width: '100%',
  },
  bubbleColumn: {
    maxWidth: '82%',
  },
  rowEnd: {
    justifyContent: 'flex-end',
  },
  rowStart: {
    justifyContent: 'flex-start',
  },
  bubble: {
    borderRadius: radius.md,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm + 2,
    borderWidth: 1,
  },
  bubbleHighlighted: {
    borderColor: colors.warning,
    borderWidth: 2,
  },
  mediaBubble: {
    padding: 6,
  },
  bubbleSent: {
    backgroundColor: colors.cardElevated,
    borderColor: colors.borderStrong,
    borderBottomRightRadius: radius.xs,
  },
  bubbleReceived: {
    backgroundColor: colors.bgSecondary,
    borderColor: colors.border,
    borderBottomLeftRadius: radius.xs,
  },
  momentBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    paddingHorizontal: 7,
    paddingVertical: 2,
    marginBottom: 4,
    borderRadius: radius.full,
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.4)',
  },
  momentBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.warning,
  },
  replyQuote: {
    borderLeftWidth: 2,
    borderLeftColor: colors.accent,
    paddingLeft: spacing.sm,
    marginBottom: 4,
    paddingVertical: 1,
  },
  replyQuoteText: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  mediaPreviewBox: {
    borderRadius: radius.sm,
    overflow: 'hidden',
    backgroundColor: colors.bgPrimary,
  },
  photoThumb: {
    width: 215,
    height: 245,
    borderRadius: radius.sm,
  },
  videoTile: {
    width: 215,
    height: 162,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
  },
  missingBox: {
    width: 190,
    height: 110,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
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
  msgText: {
    fontSize: 14.5,
    color: colors.textPrimary,
    lineHeight: 21,
  },
  msgFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
    marginTop: 4,
    paddingHorizontal: 2,
    flexWrap: 'wrap',
  },
  editedTag: {
    fontSize: 9.5,
    color: colors.textMuted,
    fontStyle: 'italic',
  },
  retryBtn: {
    padding: 2,
  },
  msgTime: {
    fontSize: 10,
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  reactionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginTop: 3,
    paddingHorizontal: 2,
  },
  reactionPill: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  reactionText: {
    fontSize: 12,
    color: colors.textPrimary,
  },
});
