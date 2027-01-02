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
import { Check, CheckCheck, CornerUpLeft, ImageOff, Play, RotateCw, Star } from 'lucide-react-native';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { StoredMessage } from '../core/storage';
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

interface SwipeableMessageBubbleProps {
  item: StoredMessage;
  onReply: (item: StoredMessage) => void;
  onOpenActions: (item: StoredMessage) => void;
  onOpenMedia: (item: StoredMessage) => void;
  onRetry: (item: StoredMessage) => void;
  onRetryDownload?: (item: StoredMessage) => void;
}

export const SwipeableMessageBubble = React.memo(function SwipeableMessageBubble({
  item,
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
    !hasMedia && (item.mediaState === 'failed' || item.mediaState === 'expired' || item.mediaState === 'pending');
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [item.mediaId]);
  const { uri: displayUri, failed: decryptFailed } = useDecryptedMediaUri(
    hasMedia && !isVideo && !isAudio ? item.mediaId : null,
    'photo',
  );

  const tx = useRef(new Animated.Value(0)).current;
  const triggeredRef = useRef(false);

  // Native-thread gesture claims rightward swipe BEFORE Android ViewPager2 steals it into Snap tab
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
          if (triggeredRef.current) {
            triggeredRef.current = false;
          }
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
            ]}
          >
            {item.replyPreview && (
              <View style={styles.replyQuote}>
                <Text style={styles.replyQuoteText} numberOfLines={1}>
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
          </Pressable>
        </Animated.View>
      </GestureDetector>
    </View>
  );
});

const styles = StyleSheet.create({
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
  rowEnd: {
    justifyContent: 'flex-end',
  },
  rowStart: {
    justifyContent: 'flex-start',
  },
  bubble: {
    maxWidth: '82%',
    borderRadius: radius.md,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm + 2,
    borderWidth: 1,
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
});
