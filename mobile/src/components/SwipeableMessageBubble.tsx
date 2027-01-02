/**
 * Borderless rounded media & swipe-to-reply message bubble (v2.1.0).
 * - Photo & video messages render borderless with rounded corners & dark bottom-right time/ticks pill
 * - Real aspect ratio reserved via module-level dimension cache (prevents list jumping)
 * - Encrypted .thumb.cove thumbnails for instant photo & video previews
 * - Upload progress & cancel button support
 * - Tight horizontal-only swipe-to-reply (eliminates accidental replies during vertical scroll)
 * - Tap-to-retry on decrypt/image load failure (no latched "Media removed")
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Image,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import * as Haptics from 'expo-haptics';
import {
  Camera,
  Check,
  CheckCheck,
  Clock,
  CornerUpLeft,
  ImageOff,
  Pin,
  Play,
  RotateCw,
  Star,
  X,
} from 'lucide-react-native';
import { coveAlert } from './CoveDialog';
import { getImageDimensions } from '../core/media';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { parseReactionsMap, StoredMessage } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';
import { VoiceNoteBubble } from './VoiceNoteBubble';

const REPLY_THRESHOLD = 68;
const MAX_DRAG = 84;
const MEDIA_MAX_W = 242;
const MEDIA_MIN_W = 152;
const MEDIA_MAX_H = 310;
const MEDIA_MIN_H = 116;

// Cache computed bubble dimensions so scrolling never causes layout jumps
const sizeCache = new Map<string, { w: number; h: number }>();

function clampMediaSize(rawW: number, rawH: number): { w: number; h: number } {
  if (!rawW || !rawH) return { w: 224, h: 224 };
  const ratio = rawW / rawH;
  let w = MEDIA_MAX_W;
  let h = w / ratio;
  if (h > MEDIA_MAX_H) {
    h = MEDIA_MAX_H;
    w = h * ratio;
  }
  if (h < MEDIA_MIN_H) {
    h = MEDIA_MIN_H;
    w = Math.min(MEDIA_MAX_W, h * ratio);
  }
  if (w < MEDIA_MIN_W) {
    w = MEDIA_MIN_W;
  }
  return { w: Math.round(w), h: Math.round(h) };
}

const DEFAULT_MEDIA_LABELS = new Set([
  'Photo',
  'Video',
  'Photo Snap',
  'Video Snap',
  '24h Photo Snap',
  '24h Video Snap',
  '[Photo Snap]',
  '[Video Snap]',
]);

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
  dateHeaderLabel?: string | null;
  selecting?: boolean;
  selected?: boolean;
  uploadProgress?: number | null;
  onCancelUpload?: (item: StoredMessage) => void;
  onReply: (item: StoredMessage) => void;
  onPressReplyQuote?: (replyToId: string) => void;
  onToggleSelect?: (item: StoredMessage) => void;
  onOpenActions: (item: StoredMessage) => void;
  onOpenMedia: (item: StoredMessage) => void;
  onRetry: (item: StoredMessage) => void;
  onRetryDownload?: (item: StoredMessage) => void;
  onReplyDragChange?: (dragging: boolean) => void;
}

const URL_REGEX = /(https?:\/\/[^\s<>'"]+)/gi;

function LinkedMessageText({ text, style }: { text: string; style: any }) {
  const parts = useMemo(() => text.split(URL_REGEX), [text]);
  if (parts.length === 1) return <Text style={style}>{text}</Text>;
  return (
    <Text style={style}>
      {parts.map((part, i) => {
        if (/^https?:\/\//i.test(part)) {
          return (
            <Text
              key={i}
              style={styles.linkText}
              onPress={() => {
                coveAlert('Open external link?', part, [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: 'Open',
                    onPress: () => {
                      Linking.openURL(part).catch(() => {});
                    },
                  },
                ]);
              }}
            >
              {part}
            </Text>
          );
        }
        return <Text key={i}>{part}</Text>;
      })}
    </Text>
  );
}

export const SwipeableMessageBubble = React.memo(function SwipeableMessageBubble({
  item,
  highlighted = false,
  showUnreadDivider = false,
  dateHeaderLabel = null,
  selecting = false,
  selected = false,
  uploadProgress = null,
  onCancelUpload,
  onReply,
  onPressReplyQuote,
  onToggleSelect,
  onOpenActions,
  onOpenMedia,
  onRetry,
  onRetryDownload,
  onReplyDragChange,
}: SwipeableMessageBubbleProps) {
  const isSent = item.direction === 'sent';
  const hasMedia = Boolean(item.mediaId);
  const isVideo = item.mediaKind === 'video';
  const isAudio = item.mediaKind === 'audio';
  const isUnopenedMedia =
    (item.mediaKind === 'photo' || item.mediaKind === 'video') && !item.openedAt;
  const isBorderlessMedia = (!isUnopenedMedia && hasMedia && !isAudio) || (
    !hasMedia &&
    (item.mediaState === 'failed' || item.mediaState === 'expired' || item.mediaState === 'pending')
  );
  const hasFailedDownload =
    !hasMedia &&
    (item.mediaState === 'failed' || item.mediaState === 'expired' || item.mediaState === 'pending');

  const [imgFailed, setImgFailed] = useState(false);
  const [boxSize, setBoxSize] = useState<{ w: number; h: number }>(() => {
    if (item.mediaId && sizeCache.has(item.mediaId)) return sizeCache.get(item.mediaId)!;
    return isVideo ? { w: 232, h: 162 } : { w: 226, h: 240 };
  });

  // Never load or decrypt thumbnails for unopened Snapchat-style tap-to-view media
  const {
    uri: displayUri,
    failed: decryptFailed,
    retry: retryDecrypt,
  } = useDecryptedMediaUri(
    hasMedia && !isAudio && !isUnopenedMedia ? item.mediaId : null,
    isVideo ? 'video' : 'photo',
    undefined,
    true, // preferThumb for fast list rendering
  );

  useEffect(() => {
    setImgFailed(false);
  }, [item.mediaId, displayUri]);

  useEffect(() => {
    if (!displayUri || !item.mediaId) return;
    if (sizeCache.has(item.mediaId)) {
      setBoxSize(sizeCache.get(item.mediaId)!);
      return;
    }
    let alive = true;
    getImageDimensions(displayUri).then((dims) => {
      if (!alive || !dims) return;
      const clamped = clampMediaSize(dims.width, dims.height);
      sizeCache.set(item.mediaId!, clamped);
      setBoxSize(clamped);
    });
    return () => {
      alive = false;
    };
  }, [displayUri, item.mediaId]);

  const showCaption = isBorderlessMedia && item.text && !DEFAULT_MEDIA_LABELS.has(item.text.trim());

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
  const draggingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (draggingRef.current) {
        draggingRef.current = false;
        onReplyDragChange?.(false);
      }
    };
  }, [onReplyDragChange]);

  const setDragging = (active: boolean) => {
    if (draggingRef.current !== active) {
      draggingRef.current = active;
      onReplyDragChange?.(active);
    }
  };

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .runOnJS(true)
        // Correct RNGH 2.20 API: single positive number = drag right >= 14px activates;
        // failOffsetX(-10) hands left drags immediately to the tab pager (Chat -> Vault);
        // failOffsetY([-10, 10]) hands vertical drags immediately to the FlatList scroll.
        .activeOffsetX(14)
        .failOffsetX(-10)
        .failOffsetY([-10, 10])
        .onStart(() => {
          setDragging(true);
        })
        .onUpdate((e) => {
          if (e.translationX <= 0) {
            tx.setValue(0);
            return;
          }
          const raw = Math.max(0, e.translationX);
          const clamped =
            raw <= REPLY_THRESHOLD ? raw : REPLY_THRESHOLD + (raw - REPLY_THRESHOLD) * 0.22;
          tx.setValue(Math.min(MAX_DRAG, clamped));
          if (raw >= REPLY_THRESHOLD && !triggeredRef.current) {
            triggeredRef.current = true;
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
          } else if (raw < REPLY_THRESHOLD && triggeredRef.current) {
            triggeredRef.current = false;
          }
        })
        .onEnd((e) => {
          const clearlyHorizontal =
            e.translationX >= REPLY_THRESHOLD &&
            Math.abs(e.translationX) > Math.abs(e.translationY) * 1.4;
          triggeredRef.current = false;
          setDragging(false);
          Animated.spring(tx, {
            toValue: 0,
            useNativeDriver: true,
            speed: 28,
            bounciness: 4,
          }).start();
          if (clearlyHorizontal) onReply(item);
        })
        .onFinalize(() => {
          triggeredRef.current = false;
          setDragging(false);
          Animated.spring(tx, {
            toValue: 0,
            useNativeDriver: true,
            speed: 28,
            bounciness: 4,
          }).start();
        }),
    [item, onReply, onReplyDragChange, tx],
  );

  const iconOpacity = tx.interpolate({
    inputRange: [0, 24, REPLY_THRESHOLD],
    outputRange: [0, 0.35, 1],
    extrapolate: 'clamp',
  });
  const iconScale = tx.interpolate({
    inputRange: [0, REPLY_THRESHOLD],
    outputRange: [0.65, 1.05],
    extrapolate: 'clamp',
  });

  const renderStatusTicks = (overlay = false) => {
    const dim = overlay ? 'rgba(255,255,255,0.82)' : colors.textSecondary;
    const bright = overlay ? '#FFFFFF' : colors.textPrimary;
    if (!isSent) return null;
    if (item.status === 'opened') {
      return <CheckCheck size={12} color={bright} />;
    }
    if (item.status === 'read' || item.status === 'delivered') {
      return <CheckCheck size={12} color={item.status === 'read' ? bright : dim} />;
    }
    if (item.status === 'sent') return <Check size={12} color={dim} />;
    if (item.status === 'pending') return <Clock size={11} color={dim} />;
    return <Check size={12} color={colors.danger} />;
  };

  const statusTextLabel =
    isSent && (item.mediaKind === 'photo' || item.mediaKind === 'video')
      ? item.status === 'opened'
        ? 'Opened'
        : item.status === 'delivered' || item.status === 'read'
          ? 'Delivered'
          : item.status === 'sent'
            ? 'Sent'
            : null
      : null;

  const renderMetaContent = (overlay = false) => (
    <>
      {item.pinned && <Pin size={10} color={overlay ? '#FFFFFF' : colors.textPrimary} />}
      {item.starred && <Star size={10} color={colors.warning} fill={colors.warning} />}
      {item.editedAt != null && (
        <Text style={[styles.editedTag, overlay && styles.overlayMetaText]}>edited</Text>
      )}
      {isSent && (item.status === 'failed' || item.status === 'pending') && (
        <Pressable onPress={() => onRetry(item)} hitSlop={10} style={styles.retryBtn}>
          <RotateCw
            size={12}
            color={item.status === 'failed' ? colors.danger : overlay ? '#FFFFFF' : colors.textMuted}
          />
        </Pressable>
      )}
      {statusTextLabel && (
        <Text style={[styles.editedTag, overlay && styles.overlayMetaText]}>{statusTextLabel}</Text>
      )}
      <Text style={[styles.msgTime, overlay && styles.overlayTimeText]}>
        {formatMsgTime(item.createdAt)}
      </Text>
      {renderStatusTicks(overlay)}
    </>
  );

  const handleRetryTap = () => {
    setImgFailed(false);
    retryDecrypt();
  };

  return (
    <View>
      {dateHeaderLabel && (
        <View style={styles.datePillWrap}>
          <View style={styles.datePill}>
            <Text style={styles.datePillText}>{dateHeaderLabel}</Text>
          </View>
        </View>
      )}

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

        {/* Attach pan gesture ONLY to the bubble column, never the full 100%-wide row */}
        <Pressable
          disabled={!selecting}
          onPress={() => onToggleSelect?.(item)}
          style={[styles.bubbleRow, isSent ? styles.rowEnd : styles.rowStart]}
        >
          {selecting && (
            <View style={[styles.selectCheck, selected && styles.selectCheckActive]}>
              {selected && <Check size={12} color={colors.accentText} />}
            </View>
          )}
          <GestureDetector gesture={panGesture}>
            <Animated.View
              style={[
                styles.bubbleColumn,
                isBorderlessMedia && styles.mediaColumn,
                { transform: [{ translateX: tx }] },
              ]}
            >
              {isUnopenedMedia ? (
                <Pressable
                  onPress={() => {
                    if (hasFailedDownload) {
                      if (item.mediaState === 'failed' && onRetryDownload) onRetryDownload(item);
                    } else if (hasMedia) {
                      onOpenMedia(item);
                    }
                  }}
                  onLongPress={() => {
                    Haptics.selectionAsync().catch(() => {});
                    onOpenActions(item);
                  }}
                  delayLongPress={260}
                  style={[
                    styles.bubble,
                    styles.coveredMediaCard,
                    isSent ? styles.bubbleSent : styles.bubbleReceived,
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

                  <View style={styles.coveredRow}>
                    <View style={styles.coveredIconWrap}>
                      {isVideo ? (
                        <Play size={15} color={colors.accentText} fill={colors.accentText} />
                      ) : (
                        <Camera size={15} color={colors.accentText} />
                      )}
                    </View>
                    <Text style={styles.coveredTitle}>
                      {hasFailedDownload
                        ? item.mediaState === 'pending'
                          ? 'Downloading…'
                          : item.mediaState === 'expired'
                            ? 'Media expired'
                            : 'Tap to retry download'
                        : isVideo
                          ? 'Video · Tap to view'
                          : 'Photo · Tap to view'}
                    </Text>
                  </View>

                  {uploadProgress !== null && uploadProgress < 1 && (
                    <View style={styles.coveredProgressRow}>
                      <View style={styles.progressTrack}>
                        <View
                          style={[
                            styles.progressFill,
                            { width: `${Math.max(6, Math.round(uploadProgress * 100))}%` },
                          ]}
                        />
                      </View>
                      {onCancelUpload && (
                        <Pressable onPress={() => onCancelUpload(item)} hitSlop={8}>
                          <X size={13} color={colors.textSecondary} />
                        </Pressable>
                      )}
                    </View>
                  )}

                  <View style={styles.msgFooter}>{renderMetaContent(false)}</View>
                </Pressable>
              ) : isBorderlessMedia ? (
                <View style={[styles.borderlessWrap, highlighted && styles.mediaHighlighted]}>
                  {item.replyPreview && (
                    <Pressable
                      disabled={!item.replyToId || !onPressReplyQuote}
                      onPress={() => item.replyToId && onPressReplyQuote?.(item.replyToId)}
                      style={styles.mediaReplyPill}
                    >
                      <Text style={styles.replyQuoteText} numberOfLines={2}>
                        {item.replyPreview}
                      </Text>
                    </Pressable>
                  )}

                  {hasFailedDownload ? (
                    <Pressable
                      onPress={() => {
                        if (item.mediaState === 'failed' && onRetryDownload) onRetryDownload(item);
                      }}
                      onLongPress={() => {
                        Haptics.selectionAsync().catch(() => {});
                        onOpenActions(item);
                      }}
                      delayLongPress={260}
                      style={[styles.mediaSurface, styles.missingBox]}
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
                      <View style={styles.timeOverlayPill}>{renderMetaContent(true)}</View>
                    </Pressable>
                  ) : (
                    <Pressable
                      onPress={() => {
                        if (imgFailed || decryptFailed) {
                          handleRetryTap();
                          return;
                        }
                        onOpenMedia(item);
                      }}
                      onLongPress={() => {
                        Haptics.selectionAsync().catch(() => {});
                        onOpenActions(item);
                      }}
                      delayLongPress={260}
                      style={[
                        styles.mediaSurface,
                        { width: boxSize.w, height: boxSize.h },
                      ]}
                    >
                      {imgFailed || (decryptFailed && !isVideo) ? (
                        <View style={styles.fallbackFill}>
                          <RotateCw size={20} color={colors.textPrimary} />
                          <Text style={styles.videoLabel}>Tap to retry</Text>
                        </View>
                      ) : !displayUri && !isVideo ? (
                        <View style={styles.fallbackFill}>
                          <ActivityIndicator size="small" color={colors.textSecondary} />
                        </View>
                      ) : isVideo ? (
                        <>
                          {displayUri && !imgFailed ? (
                            <Image
                              source={{ uri: displayUri }}
                              style={StyleSheet.absoluteFill}
                              resizeMode="cover"
                              fadeDuration={0}
                              onError={() => setImgFailed(true)}
                            />
                          ) : (
                            <View style={styles.videoFallbackBg} />
                          )}
                          <View style={styles.videoCenterOverlay}>
                            <View style={styles.playCircle}>
                              <Play size={22} color={colors.accentText} fill={colors.accentText} />
                            </View>
                          </View>
                          <View style={styles.videoTagPill}>
                            <Text style={styles.videoTagText}>VIDEO</Text>
                          </View>
                        </>
                      ) : (
                        <Image
                          source={{ uri: displayUri! }}
                          style={StyleSheet.absoluteFill}
                          resizeMode="cover"
                          fadeDuration={0}
                          onError={() => setImgFailed(true)}
                        />
                      )}

                      {item.isMoment && item.expiresAt ? (
                        <View style={styles.momentOverlayPill}>
                          <Clock size={10} color={colors.warning} />
                          <Text style={styles.momentBadgeText}>
                            {formatMomentLeft(item.expiresAt)}
                          </Text>
                        </View>
                      ) : null}

                      {uploadProgress !== null && uploadProgress < 1 && (
                        <View style={styles.uploadOverlay}>
                          <View style={styles.progressTrack}>
                            <View
                              style={[
                                styles.progressFill,
                                { width: `${Math.max(6, Math.round(uploadProgress * 100))}%` },
                              ]}
                            />
                          </View>
                          {onCancelUpload && (
                            <Pressable
                              onPress={() => onCancelUpload(item)}
                              style={styles.cancelUploadBtn}
                              hitSlop={8}
                            >
                              <X size={14} color="#FFFFFF" />
                            </Pressable>
                          )}
                        </View>
                      )}

                      {!showCaption && (
                        <View style={styles.timeOverlayPill}>{renderMetaContent(true)}</View>
                      )}
                    </Pressable>
                  )}

                  {showCaption && (
                    <Pressable
                      onLongPress={() => {
                        Haptics.selectionAsync().catch(() => {});
                        onOpenActions(item);
                      }}
                      delayLongPress={260}
                      style={[
                        styles.captionPill,
                        { maxWidth: boxSize.w },
                        isSent ? styles.captionSent : styles.captionReceived,
                      ]}
                    >
                      <Text style={styles.captionText}>{item.text}</Text>
                      <View style={styles.msgFooter}>{renderMetaContent(false)}</View>
                    </Pressable>
                  )}
                </View>
              ) : (
                <Pressable
                  onLongPress={() => {
                    Haptics.selectionAsync().catch(() => {});
                    onOpenActions(item);
                  }}
                  delayLongPress={260}
                  style={[
                    styles.bubble,
                    isSent ? styles.bubbleSent : styles.bubbleReceived,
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
                    <Pressable
                      disabled={!item.replyToId || !onPressReplyQuote}
                      onPress={() => item.replyToId && onPressReplyQuote?.(item.replyToId)}
                      style={styles.replyQuote}
                    >
                      <Text style={styles.replyQuoteText} numberOfLines={2}>
                        {item.replyPreview}
                      </Text>
                    </Pressable>
                  )}

                  {isAudio && item.mediaId ? (
                    <VoiceNoteBubble uri={item.mediaId} label={item.text} />
                  ) : (
                    <LinkedMessageText text={item.text} style={styles.msgText} />
                  )}

                  <View style={styles.msgFooter}>{renderMetaContent(false)}</View>
                </Pressable>
              )}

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
            </Animated.View>
          </GestureDetector>
        </Pressable>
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
  datePillWrap: {
    alignItems: 'center',
    marginVertical: spacing.sm,
  },
  datePill: {
    backgroundColor: 'rgba(28,28,30,0.9)',
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: 12,
    paddingVertical: 3,
  },
  datePillText: {
    fontSize: 10.5,
    fontWeight: '700',
    color: colors.textSecondary,
    letterSpacing: 0.3,
  },
  selectCheck: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    marginRight: 8,
  },
  selectCheckActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  linkText: {
    color: '#60A5FA',
    textDecorationLine: 'underline',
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
  mediaColumn: {
    maxWidth: '78%',
  },
  rowEnd: {
    justifyContent: 'flex-end',
  },
  rowStart: {
    justifyContent: 'flex-start',
  },
  coveredMediaCard: {
    minWidth: 205,
    gap: 6,
  },
  coveredRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  coveredIconWrap: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  coveredTitle: {
    fontSize: 13.5,
    fontWeight: '700',
    color: colors.textPrimary,
    flexShrink: 1,
  },
  coveredProgressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
  },
  borderlessWrap: {
    gap: 4,
    borderRadius: radius.lg,
  },
  mediaHighlighted: {
    borderWidth: 2,
    borderColor: colors.warning,
    padding: 2,
  },
  mediaSurface: {
    borderRadius: radius.lg,
    overflow: 'hidden',
    backgroundColor: '#121212',
    position: 'relative',
  },
  mediaReplyPill: {
    backgroundColor: 'rgba(18,18,18,0.9)',
    borderLeftWidth: 2,
    borderLeftColor: colors.accent,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  fallbackFill: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: '#141414',
  },
  videoFallbackBg: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#181818',
  },
  videoCenterOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.22)',
  },
  videoTagPill: {
    position: 'absolute',
    bottom: 8,
    left: 8,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.62)',
  },
  videoTagText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: 0.6,
  },
  momentOverlayPill: {
    position: 'absolute',
    top: 8,
    left: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.68)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  uploadOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.45)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  progressTrack: {
    flex: 1,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.28)',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#FFFFFF',
  },
  cancelUploadBtn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: 'rgba(0,0,0,0.68)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  timeOverlayPill: {
    position: 'absolute',
    right: 8,
    bottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.62)',
  },
  overlayTimeText: {
    color: '#FFFFFF',
  },
  overlayMetaText: {
    color: 'rgba(255,255,255,0.85)',
  },
  captionPill: {
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderWidth: 1,
  },
  captionSent: {
    backgroundColor: colors.cardElevated,
    borderColor: colors.borderStrong,
  },
  captionReceived: {
    backgroundColor: colors.bgSecondary,
    borderColor: colors.border,
  },
  captionText: {
    fontSize: 13.5,
    color: colors.textPrimary,
    lineHeight: 19,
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
  missingBox: {
    width: 210,
    height: 120,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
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
