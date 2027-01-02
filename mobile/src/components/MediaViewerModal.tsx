/**
 * Full-screen encrypted Vault & Chat media viewer with horizontal swipe between items,
 * Show in chat, Send to chat, Pin Shared Memory (blocked for 24h moments), Save, Like, Delete.
 */
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useVideoPlayer, VideoView } from 'expo-video';
import {
  Bookmark,
  Heart,
  MessageCircle,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react-native';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { VoiceNoteBubble } from './VoiceNoteBubble';
import { MediaKind } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

const SCREEN_WIDTH = Dimensions.get('window').width;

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

function VideoPlayerBox({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    p.play();
  });
  return <VideoView player={player} style={styles.media} nativeControls contentFit="contain" />;
}

function ViewerSlide({ item }: { item: ViewerMediaPayload }) {
  const { uri: resolvedUri, failed } = useDecryptedMediaUri(item.uri, item.kind);
  return (
    <View style={[styles.stage, { width: SCREEN_WIDTH }]}>
      {failed ? (
        <Text style={styles.audioLabel}>Unable to decrypt media</Text>
      ) : !resolvedUri ? (
        <ActivityIndicator size="large" color={colors.textPrimary} />
      ) : item.kind === 'video' ? (
        <VideoPlayerBox uri={resolvedUri} />
      ) : item.kind === 'photo' ? (
        <Image source={{ uri: resolvedUri }} style={styles.media} resizeMode="contain" />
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
  onToggleSaved?: (item: ViewerMediaPayload) => void;
  onToggleFavourite?: (item: ViewerMediaPayload) => void;
  onToggleMemory?: (item: ViewerMediaPayload) => void;
  onShowInChat?: (item: ViewerMediaPayload) => void;
  onSendToChat?: (item: ViewerMediaPayload) => void;
  onDelete?: (item: ViewerMediaPayload) => void;
}) {
  const insets = useSafeAreaInsets();
  const list = items && items.length > 0 ? items : media ? [media] : [];
  const [activeIdx, setActiveIdx] = useState(initialIndex);

  useEffect(() => {
    if (!media) {
      setActiveIdx(0);
      return;
    }
    const foundIdx = list.findIndex((x) => x.uri === media.uri);
    setActiveIdx(foundIdx >= 0 ? foundIdx : Math.min(Math.max(0, initialIndex), Math.max(0, list.length - 1)));
  }, [media?.uri, initialIndex]);

  if (!media || list.length === 0) return null;
  const current = list[Math.min(activeIdx, list.length - 1)] ?? media;

  return (
    <Modal visible animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View
        style={[
          styles.container,
          { paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, spacing.md) },
        ]}
      >
        <View style={styles.topBar}>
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
            <X size={20} color={colors.textPrimary} />
          </Pressable>
        </View>

        <FlatList
          data={list}
          keyExtractor={(item, i) => item.id || `${item.uri}-${i}`}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          initialScrollIndex={Math.min(Math.max(0, initialIndex), list.length - 1)}
          getItemLayout={(_, index) => ({
            length: SCREEN_WIDTH,
            offset: SCREEN_WIDTH * index,
            index,
          })}
          onMomentumScrollEnd={(e) => {
            const idx = Math.round(e.nativeEvent.contentOffset.x / SCREEN_WIDTH);
            if (idx >= 0 && idx < list.length) setActiveIdx(idx);
          }}
          renderItem={({ item }) => <ViewerSlide item={item} />}
        />

        {(onToggleSaved ||
          onToggleFavourite ||
          onToggleMemory ||
          onShowInChat ||
          onSendToChat ||
          onDelete) && (
          <View style={styles.actions}>
            {onToggleSaved && !current.isMoment && (
              <Pressable onPress={() => onToggleSaved(current)} style={styles.actionBtn}>
                <Bookmark
                  size={18}
                  color={colors.textPrimary}
                  fill={current.saved ? colors.textPrimary : 'transparent'}
                />
                <Text style={styles.actionLabel}>{current.saved ? 'Saved' : 'Save'}</Text>
              </Pressable>
            )}
            {onToggleFavourite && (
              <Pressable onPress={() => onToggleFavourite(current)} style={styles.actionBtn}>
                <Heart
                  size={18}
                  color={colors.textPrimary}
                  fill={current.favourite ? colors.textPrimary : 'transparent'}
                />
                <Text style={styles.actionLabel}>{current.favourite ? 'Liked' : 'Like'}</Text>
              </Pressable>
            )}
            {onToggleMemory && current.kind === 'photo' && !current.isMoment && (
              <Pressable onPress={() => onToggleMemory(current)} style={styles.actionBtn}>
                <Sparkles
                  size={18}
                  color={current.isSharedMemory ? colors.warning : colors.textPrimary}
                />
                <Text style={styles.actionLabel}>
                  {current.isSharedMemory ? 'Unpin' : 'Memory'}
                </Text>
              </Pressable>
            )}
            {onShowInChat && (
              <Pressable onPress={() => onShowInChat(current)} style={styles.actionBtn}>
                <MessageCircle size={18} color={colors.textPrimary} />
                <Text style={styles.actionLabel}>In chat</Text>
              </Pressable>
            )}
            {onSendToChat && (
              <Pressable onPress={() => onSendToChat(current)} style={styles.actionBtn}>
                <Send size={18} color={colors.textPrimary} />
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
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  titleWrap: {
    flex: 1,
    marginRight: spacing.md,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  counter: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stage: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.bgPrimary,
  },
  media: {
    width: '100%',
    height: '100%',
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
    color: colors.textPrimary,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-around',
    paddingVertical: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.bgSecondary,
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
    color: colors.textPrimary,
  },
});
