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
  FileAudio,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  Plus,
  Search,
  Trash2,
  Video,
} from 'lucide-react-native';
import {
  deleteMediaItem,
  generateId,
  listMediaItems,
  saveMediaItem,
  StoredMediaItem,
  toggleMediaFlag,
} from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

type FilterChip = 'all' | 'photo' | 'video' | 'audio' | 'saved' | 'favourite' | 'imported';

const FILTERS: { key: FilterChip; label: string }[] = [
  { key: 'all', label: 'ALL' },
  { key: 'photo', label: 'PHOTOS' },
  { key: 'video', label: 'VIDEOS' },
  { key: 'audio', label: 'AUDIO' },
  { key: 'saved', label: 'SAVED' },
  { key: 'favourite', label: 'FAVOURITES' },
  { key: 'imported', label: 'IMPORTED' },
];

export function VaultScreen({ refreshToken = 0 }: { refreshToken?: number }) {
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<StoredMediaItem[]>([]);
  const [query, setQuery] = useState('');
  const [activeFilters, setActiveFilters] = useState<FilterChip[]>(['all']);

  const loadVault = useCallback(async () => {
    const data = await listMediaItems();
    setItems(data);
  }, []);

  useEffect(() => {
    loadVault();
  }, [loadVault, refreshToken]);

  const toggleFilter = (key: FilterChip) => {
    Haptics.selectionAsync();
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
      return [...next, key];
    });
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (q && !item.title.toLowerCase().includes(q)) return false;
      if (activeFilters.includes('all')) return true;
      return activeFilters.every((f) => {
        if (f === 'photo' || f === 'video' || f === 'audio') return item.kind === f;
        if (f === 'saved') return item.saved;
        if (f === 'favourite') return item.favourite;
        if (f === 'imported') return item.source === 'imported';
        return true;
      });
    });
  }, [items, query, activeFilters]);

  const addFromGallery = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission needed', 'Allow gallery access to import media into your Vault.');
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images', 'videos'],
      allowsMultipleSelection: true,
      quality: 0.9,
    });
    if (res.canceled) return;

    for (const asset of res.assets) {
      const kind = asset.type === 'video' ? 'video' : 'photo';
      await saveMediaItem({
        id: await generateId('media'),
        kind,
        uri: asset.uri,
        title: asset.fileName || `${kind === 'video' ? 'Video' : 'Photo'} ${new Date().toLocaleDateString()}`,
        mimeType: asset.mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg'),
        sizeBytes: asset.fileSize || 0,
        saved: true,
        favourite: false,
        source: 'imported',
        createdAt: Date.now(),
      });
    }
    await loadVault();
  };

  const importFile = async () => {
    const res = await DocumentPicker.getDocumentAsync({
      type: ['image/*', 'video/*', 'audio/*'],
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (res.canceled) return;

    for (const file of res.assets) {
      const mime = file.mimeType || '';
      const kind = mime.startsWith('video')
        ? 'video'
        : mime.startsWith('audio')
          ? 'audio'
          : 'photo';
      await saveMediaItem({
        id: await generateId('media'),
        kind,
        uri: file.uri,
        title: file.name,
        mimeType: mime || 'application/octet-stream',
        sizeBytes: file.size || 0,
        saved: true,
        favourite: false,
        source: 'imported',
        createdAt: Date.now(),
      });
    }
    await loadVault();
  };

  const handleToggleFlag = useCallback(
    async (item: StoredMediaItem, flag: 'saved' | 'favourite') => {
      await Haptics.selectionAsync();
      await toggleMediaFlag(item.id, flag, !item[flag]);
      await loadVault();
    },
    [loadVault],
  );

  const handleDelete = useCallback(
    (item: StoredMediaItem) => {
      Alert.alert('Remove item', `Delete "${item.title}" from the local Vault?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await deleteMediaItem(item.id);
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
        <View style={styles.thumbWrap}>
          {item.kind === 'photo' ? (
            <Image source={{ uri: item.uri }} style={styles.thumb} resizeMode="cover" />
          ) : (
            <View style={styles.mediaIconFill}>
              {item.kind === 'video' ? (
                <Video size={26} color={colors.textPrimary} />
              ) : (
                <FileAudio size={26} color={colors.textPrimary} />
              )}
            </View>
          )}
        </View>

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

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>Vault</Text>
          <Text style={styles.subtitle}>{items.length} local items</Text>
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
            <Text style={styles.emptyTitle}>Vault is empty</Text>
            <Text style={styles.emptyBody}>
              Save captures from Snap or import photos, videos, and audio files locally.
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
    fontVariant: ['tabular-nums'],
  },
  headerBtns: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  headerBtn: {
    width: 38,
    height: 38,
    borderRadius: radius.sm,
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
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
  },
  searchInput: {
    flex: 1,
    height: 40,
    color: colors.textPrimary,
    fontSize: 13,
  },
  filterBar: {
    maxHeight: 46,
    marginTop: spacing.sm,
  },
  filterContent: {
    paddingHorizontal: spacing.lg,
    gap: spacing.xs,
    alignItems: 'center',
  },
  chip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.xs,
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
    flex: 1,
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
