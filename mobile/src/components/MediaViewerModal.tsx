import React from 'react';
import { ActivityIndicator, Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useVideoPlayer, VideoView } from 'expo-video';
import { Bookmark, Heart, Trash2, X } from 'lucide-react-native';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { VoiceNoteBubble } from './VoiceNoteBubble';
import { MediaKind } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

export interface ViewerMediaPayload {
  uri: string;
  kind: MediaKind;
  title?: string;
  saved?: boolean;
  favourite?: boolean;
}

function VideoPlayerBox({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    p.play();
  });
  return <VideoView player={player} style={styles.media} nativeControls contentFit="contain" />;
}

export function MediaViewerModal({
  media,
  onClose,
  onToggleSaved,
  onToggleFavourite,
  onDelete,
}: {
  media: ViewerMediaPayload | null;
  onClose: () => void;
  onToggleSaved?: () => void;
  onToggleFavourite?: () => void;
  onDelete?: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { uri: resolvedUri, failed } = useDecryptedMediaUri(
    media?.uri ?? null,
    media?.kind ?? 'photo',
  );
  if (!media) return null;

  return (
    <Modal visible animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View style={[styles.container, { paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
        <View style={styles.topBar}>
          <Text style={styles.title} numberOfLines={1}>
            {media.title || (media.kind === 'video' ? 'Video' : 'Photo')}
          </Text>
          <Pressable onPress={onClose} style={styles.iconBtn} accessibilityLabel="Close viewer">
            <X size={20} color={colors.textPrimary} />
          </Pressable>
        </View>

        <View style={styles.stage}>
          {failed ? (
            <Text style={styles.audioLabel}>Unable to decrypt media</Text>
          ) : !resolvedUri ? (
            <ActivityIndicator size="large" color={colors.textPrimary} />
          ) : media.kind === 'video' ? (
            <VideoPlayerBox uri={resolvedUri} />
          ) : media.kind === 'photo' ? (
            <Image source={{ uri: resolvedUri }} style={styles.media} resizeMode="contain" />
          ) : (
            <View style={styles.audioBox}>
              <Text style={styles.audioLabel}>Voice / Audio</Text>
              <Text style={styles.audioTitle}>{media.title || 'Audio file'}</Text>
              <VoiceNoteBubble uri={media.uri} label="Tap to play" wide />
            </View>
          )}
        </View>

        {(onToggleSaved || onToggleFavourite || onDelete) && (
          <View style={styles.actions}>
            {onToggleSaved && (
              <Pressable onPress={onToggleSaved} style={styles.actionBtn}>
                <Bookmark
                  size={18}
                  color={colors.textPrimary}
                  fill={media.saved ? colors.textPrimary : 'transparent'}
                />
                <Text style={styles.actionLabel}>{media.saved ? 'Saved' : 'Save'}</Text>
              </Pressable>
            )}
            {onToggleFavourite && (
              <Pressable onPress={onToggleFavourite} style={styles.actionBtn}>
                <Heart
                  size={18}
                  color={colors.textPrimary}
                  fill={media.favourite ? colors.textPrimary : 'transparent'}
                />
                <Text style={styles.actionLabel}>{media.favourite ? 'Liked' : 'Like'}</Text>
              </Pressable>
            )}
            {onDelete && (
              <Pressable onPress={onDelete} style={styles.actionBtn}>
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
  title: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
    marginRight: spacing.md,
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
    justifyContent: 'space-around',
    paddingVertical: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.bgSecondary,
  },
  actionBtn: {
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  actionLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textPrimary,
  },
});
