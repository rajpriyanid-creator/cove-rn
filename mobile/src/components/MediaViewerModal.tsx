/**
 * Unified full-screen encrypted Media Viewer for Chat & Vault (v2.1.0).
 * - Edge-to-edge pure black; tap toggles controls
 * - Pinch zoom (1x–4x), double-tap zoom (1x <-> 2.2x), pan while zoomed, swipe down to close
 * - Dynamic useWindowDimensions() for clean rotation / split-screen
 * - Thumbnail-first progressive loading (instant display while full image decrypts)
 * - Video controls: play/pause, mute, seek bar, elapsed/duration, landscape toggle; stops on swipe/close
 * - Actions: Reply, Save, Like, Memory, In chat, Send, Delete (respects 24h moments)
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useVideoPlayer, VideoView } from 'expo-video';
import {
  Bookmark,
  CornerUpLeft,
  Heart,
  Maximize2,
  MessageCircle,
  Minimize2,
  Pause,
  Play,
  Send,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react-native';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { VoiceNoteBubble } from './VoiceNoteBubble';
import { MediaKind } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

export interface ViewerMediaPayload {
  id?: string;
  uri: string;
  kind: MediaKind;
  title?: string;
  saved?: boolean;
  favourite?: boolean;
  isMoment?: boolean;
  isSharedMemory?: boolean;
  messageId?: string | null;
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function VideoSlidePlayer({
  uri,
  isActive,
  controlsVisible,
  onToggleControls,
  landscape,
  onToggleLandscape,
  viewW,
  viewH,
}: {
  uri: string;
  isActive: boolean;
  controlsVisible: boolean;
  onToggleControls: () => void;
  landscape: boolean;
  onToggleLandscape: () => void;
  viewW: number;
  viewH: number;
}) {
  const [playing, setPlaying] = useState(isActive);
  const [muted, setMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const trackWidthRef = useRef(1);

  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    if (isActive) p.play();
  });

  useEffect(() => {
    try {
      if (isActive) {
        player.play();
        setPlaying(true);
      } else {
        player.pause();
        setPlaying(false);
      }
    } catch {}
  }, [isActive, player]);

  useEffect(() => {
    const id = setInterval(() => {
      try {
        setCurrentTime(player.currentTime || 0);
        setDuration(player.duration || 0);
        setPlaying(Boolean(player.playing));
      } catch {}
    }, 250);
    return () => clearInterval(id);
  }, [player]);

  const togglePlay = () => {
    try {
      if (player.playing) {
        player.pause();
        setPlaying(false);
      } else {
        player.play();
        setPlaying(true);
      }
    } catch {}
  };

  const toggleMute = () => {
    try {
      const next = !muted;
      player.muted = next;
      setMuted(next);
    } catch {}
  };

  const handleSeek = (x: number) => {
    if (duration <= 0) return;
    const ratio = Math.max(0, Math.min(1, x / Math.max(1, trackWidthRef.current)));
    try {
      player.currentTime = ratio * duration;
      setCurrentTime(ratio * duration);
    } catch {}
  };

  const videoStyle = landscape
    ? {
        width: viewH,
        height: viewW,
        transform: [{ rotate: '90deg' }],
      }
    : { width: viewW, height: viewH };

  const progress = duration > 0 ? Math.min(1, currentTime / duration) : 0;

  return (
    <Pressable onPress={onToggleControls} style={styles.videoWrap}>
      <VideoView player={player} style={videoStyle} nativeControls={false} contentFit="contain" />
      {controlsVisible && (
        <View style={styles.videoControlsBar} pointerEvents="box-none">
          <Pressable onPress={togglePlay} style={styles.ctrlRoundBtn} hitSlop={8}>
            {playing ? (
              <Pause size={18} color="#FFFFFF" />
            ) : (
              <Play size={18} color="#FFFFFF" fill="#FFFFFF" />
            )}
          </Pressable>
          <Text style={styles.ctrlTime}>{fmtTime(currentTime)}</Text>
          <Pressable
            onLayout={(e) => {
              trackWidthRef.current = e.nativeEvent.layout.width || 1;
            }}
            onPress={(e) => handleSeek(e.nativeEvent.locationX)}
            style={styles.seekHit}
          >
            <View style={styles.seekTrack}>
              <View style={[styles.seekFill, { width: `${Math.round(progress * 100)}%` }]} />
            </View>
          </Pressable>
          <Text style={styles.ctrlTime}>{fmtTime(duration)}</Text>
          <Pressable onPress={toggleMute} style={styles.ctrlRoundBtn} hitSlop={8}>
            {muted ? <VolumeX size={16} color="#FFFFFF" /> : <Volume2 size={16} color="#FFFFFF" />}
          </Pressable>
          <Pressable onPress={onToggleLandscape} style={styles.ctrlRoundBtn} hitSlop={8}>
            {landscape ? (
              <Minimize2 size={16} color="#FFFFFF" />
            ) : (
              <Maximize2 size={16} color="#FFFFFF" />
            )}
          </Pressable>
        </View>
      )}
    </Pressable>
  );
}

function ZoomableImageSlide({
  thumbUri,
  fullUri,
  failed,
  onToggleControls,
  onDismiss,
  onZoomChange,
  width,
  height,
}: {
  thumbUri: string | null;
  fullUri: string | null;
  failed: boolean;
  onToggleControls: () => void;
  onDismiss: () => void;
  onZoomChange: (zoomed: boolean) => void;
  width: number;
  height: number;
}) {
  const [zoomedLocal, setZoomedLocal] = useState(false);
  const scale = useRef(new Animated.Value(1)).current;
  const tx = useRef(new Animated.Value(0)).current;
  const ty = useRef(new Animated.Value(0)).current;
  const scaleValRef = useRef(1);
  const baseScaleRef = useRef(1);
  const txValRef = useRef(0);
  const tyValRef = useRef(0);
  const baseTxRef = useRef(0);
  const baseTyRef = useRef(0);

  const setZoomed = useCallback(
    (z: boolean) => {
      setZoomedLocal((prev) => (prev === z ? prev : z));
      onZoomChange(z);
    },
    [onZoomChange],
  );

  const resetTransform = useCallback(() => {
    scaleValRef.current = 1;
    txValRef.current = 0;
    tyValRef.current = 0;
    setZoomed(false);
    Animated.parallel([
      Animated.spring(scale, { toValue: 1, useNativeDriver: true }),
      Animated.spring(tx, { toValue: 0, useNativeDriver: true }),
      Animated.spring(ty, { toValue: 0, useNativeDriver: true }),
    ]).start();
  }, [setZoomed, scale, tx, ty]);

  const gesture = useMemo(() => {
    const singleTap = Gesture.Tap()
      .maxDuration(250)
      .runOnJS(true)
      .onEnd(() => onToggleControls());

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .runOnJS(true)
      .onEnd(() => {
        if (scaleValRef.current > 1.2) {
          resetTransform();
        } else {
          scaleValRef.current = 2.2;
          setZoomed(true);
          Animated.spring(scale, { toValue: 2.2, useNativeDriver: true }).start();
        }
      });

    const pinch = Gesture.Pinch()
      .runOnJS(true)
      .onBegin(() => {
        baseScaleRef.current = scaleValRef.current;
      })
      .onUpdate((e) => {
        const next = Math.max(1, Math.min(4, baseScaleRef.current * e.scale));
        scaleValRef.current = next;
        scale.setValue(next);
        setZoomed(next > 1.05);
      })
      .onEnd(() => {
        if (scaleValRef.current < 1.08) resetTransform();
      });

    let pan = Gesture.Pan()
      .runOnJS(true)
      .onBegin(() => {
        baseTxRef.current = txValRef.current;
        baseTyRef.current = tyValRef.current;
      })
      .onUpdate((e) => {
        if (scaleValRef.current > 1.05) {
          const maxPanX = ((scaleValRef.current - 1) * width) / 2;
          const maxPanY = ((scaleValRef.current - 1) * height) / 2;
          const nx = Math.max(-maxPanX, Math.min(maxPanX, baseTxRef.current + e.translationX));
          const ny = Math.max(-maxPanY, Math.min(maxPanY, baseTyRef.current + e.translationY));
          txValRef.current = nx;
          tyValRef.current = ny;
          tx.setValue(nx);
          ty.setValue(ny);
        } else if (e.translationY > 0 && Math.abs(e.translationY) > Math.abs(e.translationX)) {
          ty.setValue(e.translationY);
        }
      })
      .onEnd((e) => {
        if (scaleValRef.current <= 1.05) {
          if (e.translationY > 110 || (e.translationY > 60 && e.velocityY > 600)) {
            onDismiss();
          } else {
            Animated.spring(ty, { toValue: 0, useNativeDriver: true }).start();
          }
        }
      });

    if (!zoomedLocal) {
      // Let horizontal FlatList swipe freely between slides when not zoomed in
      pan = pan.activeOffsetY([14, 999]).failOffsetX([-14, 14]);
    }

    return Gesture.Simultaneous(pinch, pan, Gesture.Exclusive(doubleTap, singleTap));
  }, [height, onDismiss, onToggleControls, resetTransform, scale, setZoomed, tx, ty, width, zoomedLocal]);

  const showUri = fullUri ?? thumbUri;

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        style={[
          styles.stage,
          { width, height, transform: [{ translateX: tx }, { translateY: ty }, { scale }] },
        ]}
      >
        {failed && !showUri ? (
          <Text style={styles.audioLabel}>Unable to decrypt media</Text>
        ) : !showUri ? (
          <ActivityIndicator size="large" color={colors.textPrimary} />
        ) : (
          <Image source={{ uri: showUri }} style={{ width, height }} resizeMode="contain" fadeDuration={0} />
        )}
      </Animated.View>
    </GestureDetector>
  );
}

function ViewerSlide({
  item,
  isActive,
  controlsVisible,
  onToggleControls,
  onDismiss,
  onZoomChange,
  landscape,
  onToggleLandscape,
  width,
  height,
}: {
  item: ViewerMediaPayload;
  isActive: boolean;
  controlsVisible: boolean;
  onToggleControls: () => void;
  onDismiss: () => void;
  onZoomChange: (zoomed: boolean) => void;
  landscape: boolean;
  onToggleLandscape: () => void;
  width: number;
  height: number;
}) {
  const { uri: thumbUri } = useDecryptedMediaUri(
    item.kind === 'photo' ? item.uri : null,
    'photo',
    undefined,
    true,
  );
  const { uri: fullUri, failed } = useDecryptedMediaUri(item.uri, item.kind, undefined, false);

  if (item.kind === 'photo') {
    return (
      <ZoomableImageSlide
        thumbUri={thumbUri}
        fullUri={fullUri}
        failed={failed}
        onToggleControls={onToggleControls}
        onDismiss={onDismiss}
        onZoomChange={onZoomChange}
        width={width}
        height={height}
      />
    );
  }

  return (
    <View style={[styles.stage, { width, height }]}>
      {failed ? (
        <Text style={styles.audioLabel}>Unable to decrypt media</Text>
      ) : !fullUri ? (
        <ActivityIndicator size="large" color={colors.textPrimary} />
      ) : item.kind === 'video' ? (
        <VideoSlidePlayer
          uri={fullUri}
          isActive={isActive}
          controlsVisible={controlsVisible}
          onToggleControls={onToggleControls}
          landscape={landscape}
          onToggleLandscape={onToggleLandscape}
          viewW={width}
          viewH={height}
        />
      ) : (
        <View style={styles.audioBox}>
          <Text style={styles.audioLabel}>Voice / Audio</Text>
          <Text style={styles.audioTitle}>{item.title || 'Audio file'}</Text>
          <VoiceNoteBubble uri={item.uri} label="Tap to play" wide />
        </View>
      )}
    </View>
  );
}

export function MediaViewerModal({
  media,
  items,
  initialIndex = 0,
  onClose,
  onReply,
  onToggleSaved,
  onToggleFavourite,
  onToggleMemory,
  onShowInChat,
  onSendToChat,
  onDelete,
}: {
  media: ViewerMediaPayload | null;
  items?: ViewerMediaPayload[];
  initialIndex?: number;
  onClose: () => void;
  onReply?: (item: ViewerMediaPayload) => void;
  onToggleSaved?: (item: ViewerMediaPayload) => void;
  onToggleFavourite?: (item: ViewerMediaPayload) => void;
  onToggleMemory?: (item: ViewerMediaPayload) => void;
  onShowInChat?: (item: ViewerMediaPayload) => void;
  onSendToChat?: (item: ViewerMediaPayload) => void;
  onDelete?: (item: ViewerMediaPayload) => void;
}) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const list = items && items.length > 0 ? items : media ? [media] : [];
  const [activeIdx, setActiveIdx] = useState(initialIndex);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);
  const [landscape, setLandscape] = useState(false);

  const safeStartIdx = useMemo(() => {
    if (!media) return 0;
    const found = list.findIndex((x) => x.uri === media.uri && (x.id ?? '') === (media.id ?? ''));
    if (found >= 0) return found;
    return Math.min(Math.max(0, initialIndex), Math.max(0, list.length - 1));
  }, [media, list, initialIndex]);

  useEffect(() => {
    if (!media) {
      setActiveIdx(0);
      setIsZoomed(false);
      setLandscape(false);
      setControlsVisible(true);
      return;
    }
    setActiveIdx(safeStartIdx);
    setIsZoomed(false);
    setLandscape(false);
    setControlsVisible(true);
  }, [media?.uri, safeStartIdx]);

  const toggleControls = useCallback(() => setControlsVisible((v) => !v), []);
  const toggleLandscape = useCallback(() => setLandscape((v) => !v), []);

  if (!media || list.length === 0) return null;
  const current = list[Math.min(activeIdx, list.length - 1)] ?? media;

  const hasActions = Boolean(
    onReply ||
      onToggleSaved ||
      onToggleFavourite ||
      onToggleMemory ||
      onShowInChat ||
      onSendToChat ||
      onDelete,
  );

  return (
    <Modal visible animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <GestureHandlerRootView style={styles.container}>
        <FlatList
          data={list}
          keyExtractor={(item, i) => item.id || `${item.uri}-${i}`}
          horizontal
          pagingEnabled
          scrollEnabled={!isZoomed && !landscape}
          showsHorizontalScrollIndicator={false}
          initialScrollIndex={safeStartIdx}
          getItemLayout={(_, index) => ({
            length: width,
            offset: width * index,
            index,
          })}
          onMomentumScrollEnd={(e) => {
            const idx = Math.round(e.nativeEvent.contentOffset.x / Math.max(1, width));
            if (idx >= 0 && idx < list.length) {
              setActiveIdx(idx);
              setIsZoomed(false);
              setLandscape(false);
            }
          }}
          renderItem={({ item, index }) => (
            <ViewerSlide
              item={item}
              isActive={index === activeIdx}
              controlsVisible={controlsVisible}
              onToggleControls={toggleControls}
              onDismiss={onClose}
              onZoomChange={setIsZoomed}
              landscape={landscape && index === activeIdx}
              onToggleLandscape={toggleLandscape}
              width={width}
              height={height}
            />
          )}
        />

        {controlsVisible && (
          <View style={[styles.topBar, { paddingTop: insets.top + spacing.sm }]}>
            <View style={styles.titleWrap}>
              <Text style={styles.title} numberOfLines={1}>
                {current.title || (current.kind === 'video' ? 'Video' : 'Photo')}
              </Text>
              {list.length > 1 && (
                <Text style={styles.counter}>
                  {activeIdx + 1} / {list.length}
                </Text>
              )}
            </View>
            <Pressable onPress={onClose} style={styles.iconBtn} accessibilityLabel="Close viewer">
              <X size={20} color="#FFFFFF" />
            </Pressable>
          </View>
        )}

        {controlsVisible && hasActions && (
          <View
            style={[
              styles.actions,
              { paddingBottom: Math.max(insets.bottom, spacing.md) },
            ]}
          >
            {onReply && (
              <Pressable onPress={() => onReply(current)} style={styles.actionBtn}>
                <CornerUpLeft size={18} color="#FFFFFF" />
                <Text style={styles.actionLabel}>Reply</Text>
              </Pressable>
            )}
            {onToggleSaved && !current.isMoment && (
              <Pressable onPress={() => onToggleSaved(current)} style={styles.actionBtn}>
                <Bookmark
                  size={18}
                  color="#FFFFFF"
                  fill={current.saved ? '#FFFFFF' : 'transparent'}
                />
                <Text style={styles.actionLabel}>{current.saved ? 'Saved' : 'Save'}</Text>
              </Pressable>
            )}
            {onToggleFavourite && (
              <Pressable onPress={() => onToggleFavourite(current)} style={styles.actionBtn}>
                <Heart
                  size={18}
                  color="#FFFFFF"
                  fill={current.favourite ? '#FFFFFF' : 'transparent'}
                />
                <Text style={styles.actionLabel}>{current.favourite ? 'Liked' : 'Like'}</Text>
              </Pressable>
            )}
            {onToggleMemory && current.kind === 'photo' && !current.isMoment && (
              <Pressable onPress={() => onToggleMemory(current)} style={styles.actionBtn}>
                <Sparkles
                  size={18}
                  color={current.isSharedMemory ? colors.warning : '#FFFFFF'}
                />
                <Text style={styles.actionLabel}>
                  {current.isSharedMemory ? 'Unpin' : 'Memory'}
                </Text>
              </Pressable>
            )}
            {onShowInChat && (
              <Pressable onPress={() => onShowInChat(current)} style={styles.actionBtn}>
                <MessageCircle size={18} color="#FFFFFF" />
                <Text style={styles.actionLabel}>In chat</Text>
              </Pressable>
            )}
            {onSendToChat && (
              <Pressable onPress={() => onSendToChat(current)} style={styles.actionBtn}>
                <Send size={18} color="#FFFFFF" />
                <Text style={styles.actionLabel}>Send</Text>
              </Pressable>
            )}
            {onDelete && (
              <Pressable onPress={() => onDelete(current)} style={styles.actionBtn}>
                <Trash2 size={18} color={colors.danger} />
                <Text style={[styles.actionLabel, { color: colors.danger }]}>Delete</Text>
              </Pressable>
            )}
          </View>
        )}
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000000',
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    backgroundColor: 'rgba(0,0,0,0.58)',
  },
  titleWrap: {
    flex: 1,
    marginRight: spacing.md,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  counter: {
    fontSize: 11,
    color: 'rgba(255,255,255,0.75)',
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: radius.full,
    backgroundColor: 'rgba(255,255,255,0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stage: {
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#000000',
  },
  videoWrap: {
    flex: 1,
    width: '100%',
    height: '100%',
    justifyContent: 'center',
    alignItems: 'center',
  },
  videoControlsBar: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    bottom: 92,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.72)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  ctrlRoundBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctrlTime: {
    fontSize: 11,
    color: '#FFFFFF',
    fontVariant: ['tabular-nums'],
    minWidth: 34,
    textAlign: 'center',
  },
  seekHit: {
    flex: 1,
    height: 28,
    justifyContent: 'center',
  },
  seekTrack: {
    height: 3,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.28)',
    overflow: 'hidden',
  },
  seekFill: {
    height: '100%',
    backgroundColor: '#FFFFFF',
  },
  audioBox: {
    width: '88%',
    padding: spacing.xl,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.lg,
    alignItems: 'center',
    gap: spacing.sm,
  },
  audioLabel: {
    fontSize: 11,
    letterSpacing: 1,
    color: colors.textSecondary,
    textTransform: 'uppercase',
  },
  audioTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  actions: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-around',
    paddingTop: spacing.md,
    backgroundColor: 'rgba(0,0,0,0.68)',
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.12)',
  },
  actionBtn: {
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  actionLabel: {
    fontSize: 10.5,
    fontWeight: '600',
    color: '#FFFFFF',
  },
});
