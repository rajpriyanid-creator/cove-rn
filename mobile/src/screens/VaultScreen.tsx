import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as Haptics from 'expo-haptics';
import {
  Bookmark,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  Play,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react-native';
import { MediaViewerModal } from '../components/MediaViewerModal';
import { persistMediaToVault } from '../core/media';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import {
  deleteMediaItem,
  generateId,
  listMediaItems,
  saveMediaItem,
  StoredMediaItem,
  toggleMediaFlag,
} from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

type FilterChip =
  | 'all'
  | 'sent'
  | 'received'
  | 'snap'
  | 'photo'
  | 'video'
  | 'audio'
  | 'saved'
  | 'favourite'
  | 'imported';

const KIND_CHIPS: FilterChip[] = ['photo', 'video', 'audio'];

const FILTERS: { key: FilterChip; label: string }[] = [
  { key: 'all', label: 'ALL' },
  { key: 'sent', label: 'SENT' },
  { key: 'received', label: 'RECEIVED' },
  { key: 'snap', label: 'SNAPS' },
  { key: 'photo', label: 'PHOTOS' },
  { key: 'video', label: 'VIDEOS' },
  { key: 'audio', label: 'AUDIO' },
  { key: 'saved', label: 'SAVED' },
  { key: 'favourite', label: 'FAVOURITES' },
  { key: 'imported', label: 'IMPORTED' },
];

const VaultPhotoThumb = React.memo(function VaultPhotoThumb({ uri }: { uri: string }) {
  const { uri: resolved } = useDecryptedMediaUri(uri, 'photo');
  if (!resolved) return <View style={styles.thumb} />;
  return <Image source={{ uri: resolved }} style={styles.thumb} resizeMode="cover" fadeDuration={0} />;
});

export function VaultScreen({ refreshToken = 0 }: { refreshToken?: number }) {
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<StoredMediaItem[]>([]);
  const [query, setQuery] = useState('');
  const [activeFilters, setActiveFilters] = useState<FilterChip[]>(['all']);
  const [selected, setSelected] = useState<StoredMediaItem | null>(null);

  const loadVault = useCallback(async () => {
    const data = await listMediaItems();
    setItems(data);
    setSelected((prev) => (prev ? data.find((d) => d.id === prev.id) ?? null : null));
  }, []);

  useEffect(() => {
    loadVault();
  }, [loadVault, refreshToken]);

  const toggleFilter = (key: FilterChip) => {
    Haptics.selectionAsync().catch(() => {});
    if (key === 'all') {
      setActiveFilters(['all']);
      return;
    }
    setActiveFilters((prev) => {
      const next = prev.filter((f) => f !== 'all');
      if (next.includes(key)) {
        const removed = next.filter((f) => f !== key);
        return removed.length === 0 ? ['all'] : removed;
      }
      // Make SENT and RECEIVED mutually exclusive for clarity
      if (key === 'sent') return [...next.filter((f) => f !== 'received'), 'sent'];
      if (key === 'received') return [...next.filter((f) => f !== 'sent'), 'received'];
      return [...next, key];
    });
  };

  // Fixed filter logic: OR across media kinds (PHOTO/VIDEO/AUDIO), AND across attributes/directions
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const selectedKinds = activeFilters.filter((f) => KIND_CHIPS.includes(f));
    const attrFilters = activeFilters.filter((f) => f !== 'all' && !KIND_CHIPS.includes(f));

    return items.filter((item) => {
      if (q && !item.title.toLowerCase().includes(q)) return false;
      if (activeFilters.includes('all')) return true;
      if (selectedKinds.length > 0 && !selectedKinds.includes(item.kind)) return false;
      return attrFilters.every((f) => {
        if (f === 'sent') return item.direction === 'sent';
        if (f === 'received') return item.direction === 'received';
        if (f === 'snap') return item.source === 'snap';
        if (f === 'saved') return item.saved;
        if (f === 'favourite') return item.favourite;
        if (f === 'imported') return item.source === 'imported';
        return true;
      });
    });
  }, [items, query, activeFilters]);

  const addFromGallery = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Permission needed', 'Allow gallery access to import media into your Vault.');
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images', 'videos'],
        allowsMultipleSelection: true,
        quality: 0.85,
      });
      if (res.canceled) return;

      for (const asset of res.assets) {
        const id = await generateId('media');
        const kind = asset.type === 'video' ? 'video' : 'photo';
        const mimeType = asset.mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg');
        const persisted = await persistMediaToVault(asset.uri, id, kind, mimeType);
        await saveMediaItem({
          id,
          kind,
          uri: persisted.uri,
          title: asset.fileName || `${kind === 'video' ? 'Video' : 'Photo'} ${new Date().toLocaleDateString()}`,
          mimeType,
          sizeBytes: persisted.sizeBytes || asset.fileSize || 0,
          saved: true,
          favourite: false,
          source: 'imported',
          direction: 'local',
          encrypted: persisted.encrypted,
          createdAt: Date.now(),
        });
      }
      await loadVault();
    } catch (err) {
      Alert.alert('Import failed', err instanceof Error ? err.message : 'Could not import selected media.');
    }
  };

  const importFile = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: ['image/*', 'video/*', 'audio/*'],
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (res.canceled) return;

      for (const file of res.assets) {
        const id = await generateId('media');
        const mime = file.mimeType || '';
        const kind = mime.startsWith('video')
          ? 'video'
          : mime.startsWith('audio')
            ? 'audio'
            : 'photo';
        const persisted = await persistMediaToVault(file.uri, id, kind, mime);
        await saveMediaItem({
          id,
          kind,
          uri: persisted.uri,
          title: file.name,
          mimeType: mime || 'application/octet-stream',
          sizeBytes: persisted.sizeBytes || file.size || 0,
          saved: true,
          favourite: false,
          source: 'imported',
          direction: 'local',
          encrypted: persisted.encrypted,
          createdAt: Date.now(),
        });
      }
      await loadVault();
    } catch (err) {
      Alert.alert('Import failed', err instanceof Error ? err.message : 'Could not import selected file.');
    }
  };

  // Optimistic in-memory update avoids reloading entire Vault table on every tap
  const handleToggleFlag = useCallback(async (item: StoredMediaItem, flag: 'saved' | 'favourite') => {
    const nextVal = !item[flag];
    await Haptics.selectionAsync().catch(() => {});
    setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, [flag]: nextVal } : x)));
    setSelected((prev) => (prev && prev.id === item.id ? { ...prev, [flag]: nextVal } : prev));
    await toggleMediaFlag(item.id, flag, nextVal);
  }, []);

  const handleDelete = useCallback(
    (item: StoredMediaItem) => {
      Alert.alert('Remove item', `Delete "${item.title}" from your Vault?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await deleteMediaItem(item.id);
            setSelected(null);
            await loadVault();
          },
        },
      ]);
    },
    [loadVault],
  );

  const renderItem = useCallback(
    ({ item }: { item: StoredMediaItem }) => (
      <View style={styles.card}>
        <Pressable onPress={() => setSelected(item)} style={styles.thumbWrap}>
          {item.kind === 'photo' ? (
            <VaultPhotoThumb uri={item.uri} />
          ) : (
            <View style={styles.mediaIconFill}>
              {item.kind === 'video' ? (
                <View style={styles.playOverlay}>
                  <Play size={22} color={colors.accentText} fill={colors.accentText} />
                </View>
              ) : (
                <View style={styles.audioTile}>
                  <View style={styles.playOverlay}>
                    <Play size={18} color={colors.accentText} fill={colors.accentText} />
                  </View>
                  <Text style={styles.audioTag}>AUDIO</Text>
                </View>
              )}
            </View>
          )}
          {item.direction !== 'local' && (
            <View style={styles.dirBadge}>
              <Text style={styles.dirBadgeText}>
                {item.direction === 'sent' ? 'SENT' : 'RECV'}
              </Text>
            </View>
          )}
        </Pressable>

        <Text style={styles.cardTitle} numberOfLines={1}>
          {item.title}
        </Text>

        <View style={styles.cardActions}>
          <Pressable
            onPress={() => handleToggleFlag(item, 'saved')}
            style={styles.cardIconBtn}
            accessibilityLabel="Toggle saved"
          >
            <Bookmark
              size={14}
              color={item.saved ? colors.textPrimary : colors.textSecondary}
              fill={item.saved ? colors.textPrimary : 'transparent'}
            />
          </Pressable>
          <Pressable
            onPress={() => handleToggleFlag(item, 'favourite')}
            style={styles.cardIconBtn}
            accessibilityLabel="Toggle favourite"
          >
            <Heart
              size={14}
              color={item.favourite ? colors.textPrimary : colors.textSecondary}
              fill={item.favourite ? colors.textPrimary : 'transparent'}
            />
          </Pressable>
          <Pressable
            onPress={() => handleDelete(item)}
            style={styles.cardIconBtn}
            accessibilityLabel="Delete item"
          >
            <Trash2 size={14} color={colors.textSecondary} />
          </Pressable>
        </View>
      </View>
    ),
    [handleToggleFlag, handleDelete],
  );

  const isFiltered = !activeFilters.includes('all') || query.trim().length > 0;

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>Vault</Text>
          <Text style={styles.subtitle}>
            {isFiltered ? `${filtered.length} of ${items.length} items` : `${items.length} items`}
          </Text>
        </View>
        <View style={styles.headerBtns}>
          <Pressable
            onPress={importFile}
            style={({ pressed }) => [styles.headerBtn, pressed && styles.pressed]}
            accessibilityLabel="Import files"
          >
            <FolderPlus size={17} color={colors.textPrimary} />
          </Pressable>
          <Pressable
            onPress={addFromGallery}
            style={({ pressed }) => [styles.headerBtn, styles.headerBtnPrimary, pressed && styles.pressed]}
            accessibilityLabel="Add from gallery"
          >
            <Plus size={17} color={colors.accentText} />
          </Pressable>
        </View>
      </View>

      <View style={styles.searchWrap}>
        <Search size={15} color={colors.textSecondary} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search Vault media..."
          placeholderTextColor={colors.textMuted}
          style={styles.searchInput}
        />
        {query.length > 0 && (
          <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="Clear search">
            <X size={15} color={colors.textSecondary} />
          </Pressable>
        )}
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.filterBar}
        contentContainerStyle={styles.filterContent}
      >
        {FILTERS.map((f) => {
          const active = activeFilters.includes(f.key);
          return (
            <Pressable
              key={f.key}
              onPress={() => toggleFilter(f.key)}
              style={[styles.chip, active && styles.chipActive]}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>
                {f.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <FlatList
        data={filtered}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        numColumns={2}
        removeClippedSubviews
        initialNumToRender={10}
        maxToRenderPerBatch={8}
        windowSize={7}
        columnWrapperStyle={styles.row}
        contentContainerStyle={filtered.length === 0 ? styles.emptyContainer : styles.grid}
        ListEmptyComponent={
          <View style={styles.emptyCard}>
            <View style={styles.emptyIcon}>
              <ImageIcon size={24} color={colors.textPrimary} />
            </View>
            <Text style={styles.emptyTitle}>
              {isFiltered ? 'No matching media' : 'Vault is empty'}
            </Text>
            <Text style={styles.emptyBody}>
              {isFiltered
                ? 'Try clearing search or switching filters.'
                : 'Save captures from Snap or import photos, videos, and audio files.'}
            </Text>
          </View>
        }
      />

      <MediaViewerModal
        media={
          selected
            ? {
                uri: selected.uri,
                kind: selected.kind,
                title: selected.title,
                saved: selected.saved,
                favourite: selected.favourite,
              }
            : null
        }
        onClose={() => setSelected(null)}
        onToggleSaved={selected ? () => handleToggleFlag(selected, 'saved') : undefined}
        onToggleFavourite={selected ? () => handleToggleFlag(selected, 'favourite') : undefined}
        onDelete={selected ? () => handleDelete(selected) : undefined}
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
    fontVariant: ['tabular-nums'],
  },
  headerBtns: {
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
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.full,
    paddingHorizontal: spacing.lg,
  },
  searchInput: {
    flex: 1,
    height: 40,
    color: colors.textPrimary,
    fontSize: 13,
  },
  filterBar: {
    height: 50,
    flexGrow: 0,
    flexShrink: 0,
    marginTop: spacing.sm,
  },
  filterContent: {
    paddingHorizontal: spacing.lg,
    gap: spacing.xs,
    alignItems: 'center',
  },
  chip: {
    paddingHorizontal: spacing.md + 2,
    paddingVertical: 8,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  chipText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.6,
    color: colors.textSecondary,
  },
  chipTextActive: {
    color: colors.accentText,
  },
  grid: {
    padding: spacing.lg,
    gap: spacing.md,
  },
  row: {
    gap: spacing.md,
  },
  card: {
    flexBasis: '47.5%',
    flexGrow: 0,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
    padding: spacing.sm,
    gap: spacing.sm,
  },
  thumbWrap: {
    width: '100%',
    aspectRatio: 1,
    borderRadius: radius.sm,
    overflow: 'hidden',
    backgroundColor: colors.bgSecondary,
  },
  thumb: {
    width: '100%',
    height: '100%',
  },
  mediaIconFill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playOverlay: {
    width: 44,
    height: 44,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  audioTile: {
    alignItems: 'center',
    gap: spacing.sm,
  },
  audioTag: {
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1,
    color: colors.textSecondary,
  },
  dirBadge: {
    position: 'absolute',
    top: 6,
    left: 6,
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  dirBadgeText: {
    fontSize: 8,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: 0.6,
  },
  cardTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  cardActions: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: spacing.xs,
  },
  cardIconBtn: {
    padding: 6,
    borderRadius: radius.xs,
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
  emptyIcon: {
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
    opacity: 0.78,
  },
});
