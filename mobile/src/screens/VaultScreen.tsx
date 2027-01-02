/**
 * Better Vault (Features #6, #11, #12):
 * - Shared memories pinned horizontal strip (synced E2EE to both phones)
 * - Date-grouped thumbnail grid (Today, Yesterday, formatted date)
 * - Filters: ALL, PHOTOS, VIDEOS, VOICE, MOMENTS, SENT, RECEIVED, SAVED, FAVOURITES
 * - Multi-select mode (long-press any item -> batch Save / Favourite / Delete)
 * - Swipeable full-screen viewer with Show in chat, Send to chat, Pin memory
 * - Floating up arrow to return to top
 * - Scroll position & filters preserved across tab switches
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  ArrowUp,
  Bookmark,
  Camera,
  Check,
  Clock,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  Play,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react-native';
import { coveAlert } from '../components/CoveDialog';
import { MediaViewerModal, ViewerMediaPayload } from '../components/MediaViewerModal';
import { compressPhotoForSend, persistMediaToVault } from '../core/media';
import { sendOpenedReceipt, sendSharedMemoryToggle } from '../core/session';
import {
  deleteMediaItem,
  generateId,
  getMessageByMediaUri,
  getPrimaryPeer,
  listMediaItems,
  loadSettings,
  markMessageOpened,
  saveMediaItem,
  setMediaSharedMemory,
  StoredMediaItem,
  toggleMediaFlag,
} from '../core/storage';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { colors, radius, spacing } from '../theme/colors';

type FilterChip =
  | 'all'
  | 'photo'
  | 'video'
  | 'audio'
  | 'moment'
  | 'sent'
  | 'received'
  | 'saved'
  | 'favourite';

const FILTERS: { key: FilterChip; label: string }[] = [
  { key: 'all', label: 'ALL' },
  { key: 'photo', label: 'PHOTOS' },
  { key: 'video', label: 'VIDEOS' },
  { key: 'audio', label: 'VOICE' },
  { key: 'moment', label: 'MOMENTS' },
  { key: 'sent', label: 'SENT' },
  { key: 'received', label: 'RECEIVED' },
  { key: 'saved', label: 'SAVED' },
  { key: 'favourite', label: 'FAVOURITES' },
];

type VaultRow =
  | { type: 'header'; key: string; label: string }
  | { type: 'pair'; key: string; items: StoredMediaItem[] };

function dateGroupLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

const VaultPhotoThumb = React.memo(function VaultPhotoThumb({ uri }: { uri: string }) {
  const { uri: resolved } = useDecryptedMediaUri(uri, 'photo', undefined, true);
  if (!resolved) return <View style={styles.thumb} />;
  return <Image source={{ uri: resolved }} style={styles.thumb} resizeMode="cover" fadeDuration={0} />;
});

const VaultVideoThumb = React.memo(function VaultVideoThumb({ uri }: { uri: string }) {
  const { uri: resolved } = useDecryptedMediaUri(uri, 'video', undefined, true);
  return (
    <View style={styles.mediaIconFill}>
      {resolved && (
        <Image source={{ uri: resolved }} style={StyleSheet.absoluteFill} resizeMode="cover" fadeDuration={0} />
      )}
      <View style={styles.playOverlay}>
        <Play size={20} color={colors.accentText} fill={colors.accentText} />
      </View>
    </View>
  );
});

export function VaultScreen({
  refreshToken = 0,
  onShowInChat,
  onSendToChat,
}: {
  refreshToken?: number;
  onShowInChat?: (messageId: string) => void;
  onSendToChat?: (uri: string, kind: 'photo' | 'video') => void;
}) {
  const insets = useSafeAreaInsets();
  const listRef = useRef<FlatList<VaultRow> | null>(null);
  const [items, setItems] = useState<StoredMediaItem[]>([]);
  const [query, setQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<FilterChip>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeViewerId, setActiveViewerId] = useState<string | null>(null);
  const [showUpArrow, setShowUpArrow] = useState(false);

  const selecting = selectedIds.size > 0;

  const loadVault = useCallback(async () => {
    const data = await listMediaItems();
    setItems(data);
  }, []);

  useEffect(() => {
    loadVault();
  }, [loadVault, refreshToken]);

  const memories = useMemo(
    () => items.filter((i) => i.isSharedMemory && !i.isMoment && i.kind === 'photo' && Boolean(i.openedAt)),
    [items],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (q && !item.title.toLowerCase().includes(q)) return false;
      if (activeFilter === 'all') return true;
      if (activeFilter === 'photo') return item.kind === 'photo';
      if (activeFilter === 'video') return item.kind === 'video';
      if (activeFilter === 'audio') return item.kind === 'audio';
      if (activeFilter === 'moment') return Boolean(item.isMoment);
      if (activeFilter === 'sent') return item.direction === 'sent';
      if (activeFilter === 'received') return item.direction === 'received';
      if (activeFilter === 'saved') return item.saved;
      if (activeFilter === 'favourite') return item.favourite;
      return true;
    });
  }, [items, query, activeFilter]);

  const groupedRows = useMemo<VaultRow[]>(() => {
    const rows: VaultRow[] = [];
    let currentLabel = '';
    let bucket: StoredMediaItem[] = [];

    const flush = () => {
      for (let i = 0; i < bucket.length; i += 2) {
        const pair = bucket.slice(i, i + 2);
        rows.push({
          type: 'pair',
          key: `pair_${currentLabel}_${pair[0].id}`,
          items: pair,
        });
      }
      bucket = [];
    };

    for (const item of filtered) {
      const label = dateGroupLabel(item.createdAt);
      if (label !== currentLabel) {
        if (bucket.length > 0) flush();
        currentLabel = label;
        rows.push({ type: 'header', key: `hdr_${label}`, label });
      }
      bucket.push(item);
    }
    if (bucket.length > 0) flush();
    return rows;
  }, [filtered]);

  // Viewer swipe includes ONLY opened items, plus the one just tapped (zero leaks)
  const viewerItems = useMemo<ViewerMediaPayload[]>(() => {
    if (!activeViewerId) return [];
    return filtered
      .filter((item) => item.kind === 'audio' || Boolean(item.openedAt) || item.id === activeViewerId)
      .map((item) => ({
        id: item.id,
        uri: item.uri,
        kind: item.kind,
        title: item.title,
        saved: item.saved,
        favourite: item.favourite,
        isMoment: item.isMoment,
        isSharedMemory: item.isSharedMemory,
        messageId: item.messageId,
      }));
  }, [filtered, activeViewerId]);

  const activeViewerMedia = useMemo(
    () => viewerItems.find((v) => v.id === activeViewerId) ?? null,
    [viewerItems, activeViewerId],
  );

  const activeViewerIndex = useMemo(
    () => Math.max(0, viewerItems.findIndex((v) => v.id === activeViewerId)),
    [viewerItems, activeViewerId],
  );

  const handleCloseViewer = useCallback(async () => {
    const id = activeViewerId;
    setActiveViewerId(null);
    if (!id) return;
    const item = items.find((x) => x.id === id);
    if (item && item.kind !== 'audio' && !item.openedAt) {
      const openedAt = Date.now();
      setItems((prev) => prev.map((x) => (x.id === id ? { ...x, openedAt } : x)));
      await markMessageOpened(item.messageId, item.uri, openedAt).catch(() => {});
      if (item.direction === 'received') {
        const [peer, s] = await Promise.all([getPrimaryPeer(), loadSettings()]);
        if (peer && s.readReceipts && item.messageId) {
          sendOpenedReceipt(peer, [item.messageId]).catch(() => {});
        }
      }
    }
  }, [activeViewerId, items]);

  const toggleSelect = (id: string) => {
    Haptics.selectionAsync().catch(() => {});
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatchFlag = async (flag: 'saved' | 'favourite') => {
    const ids = Array.from(selectedIds);
    for (const id of ids) {
      const item = items.find((i) => i.id === id);
      if (flag === 'saved' && item?.isMoment) continue;
      await toggleMediaFlag(id, flag, true);
    }
    setSelectedIds(new Set());
    await loadVault();
  };

  const handleBatchDelete = () => {
    const ids = Array.from(selectedIds);
    coveAlert('Delete selected', `Delete ${ids.length} item(s) from your Vault?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          for (const id of ids) {
            await deleteMediaItem(id);
          }
          setSelectedIds(new Set());
          await loadVault();
        },
      },
    ]);
  };

  const addFromGallery = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        coveAlert('Permission needed', 'Allow gallery access to import media into your Vault.');
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images', 'videos'],
        allowsMultipleSelection: true,
        quality: 0.8,
      });
      if (res.canceled) return;
      for (const asset of res.assets) {
        const id = await generateId('media');
        const kind = asset.type === 'video' ? 'video' : 'photo';
        const mimeType = asset.mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg');
        const src = kind === 'photo' ? await compressPhotoForSend(asset.uri) : asset.uri;
        const persisted = await persistMediaToVault(src, id, kind, mimeType);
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
          openedAt: Date.now(),
          createdAt: Date.now(),
        });
      }
      await loadVault();
    } catch (err) {
      coveAlert('Import failed', err instanceof Error ? err.message : 'Could not import media.');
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
        const src = kind === 'photo' ? await compressPhotoForSend(file.uri) : file.uri;
        const persisted = await persistMediaToVault(src, id, kind, mime);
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
          openedAt: Date.now(),
          createdAt: Date.now(),
        });
      }
      await loadVault();
    } catch (err) {
      coveAlert('Import failed', err instanceof Error ? err.message : 'Could not import file.');
    }
  };

  const handleToggleFlag = useCallback(async (item: ViewerMediaPayload, flag: 'saved' | 'favourite') => {
    if (!item.id) return;
    if (flag === 'saved' && item.isMoment) {
      coveAlert('24h moment', 'Moments disappear after 24 hours and cannot be saved.');
      return;
    }
    const nextVal = !item[flag];
    await Haptics.selectionAsync().catch(() => {});
    setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, [flag]: nextVal } : x)));
    await toggleMediaFlag(item.id, flag, nextVal);
  }, []);

  const handleToggleMemory = useCallback(async (payload: ViewerMediaPayload) => {
    if (!payload.id) return;
    const item = items.find((i) => i.id === payload.id);
    if (!item) return;
    if (item.isMoment) {
      coveAlert('24h moment', 'Moments cannot be pinned to Shared memories.');
      return;
    }
    const next = !item.isSharedMemory;
    const res = await setMediaSharedMemory(item.id, next);
    if (!res.ok) {
      coveAlert('Cannot pin', res.error || 'Try again');
      return;
    }
    setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, isSharedMemory: next } : x)));
    const peer = await getPrimaryPeer();
    if (peer) {
      sendSharedMemoryToggle(peer, { ...item, isSharedMemory: next }, next).catch(() => {});
    }
  }, [items]);

  const handleShowInChat = useCallback(async (payload: ViewerMediaPayload) => {
    setActiveViewerId(null);
    let msgId = payload.messageId ?? null;
    if (!msgId) {
      const m = await getMessageByMediaUri(payload.uri);
      msgId = m?.id ?? null;
    }
    if (!msgId) {
      coveAlert('Not in chat', 'This item was imported directly into your Vault.');
      return;
    }
    onShowInChat?.(msgId);
  }, [onShowInChat]);

  const handleSendToChat = useCallback((payload: ViewerMediaPayload) => {
    if (payload.kind === 'audio') {
      coveAlert('Audio', 'Send voice notes directly from the Chat screen.');
      return;
    }
    setActiveViewerId(null);
    onSendToChat?.(payload.uri, payload.kind);
  }, [onSendToChat]);

  const handleDeleteOne = useCallback((payload: ViewerMediaPayload) => {
    if (!payload.id) return;
    coveAlert('Remove item', `Delete "${payload.title || 'item'}" from your Vault?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          await deleteMediaItem(payload.id!);
          setActiveViewerId(null);
          await loadVault();
        },
      },
    ]);
  }, [loadVault]);

  const renderCard = (item: StoredMediaItem) => {
    const isSelected = selectedIds.has(item.id);
    const isUnopened = item.kind !== 'audio' && !item.openedAt;
    return (
      <Pressable
        key={item.id}
        onPress={() => {
          if (selecting) toggleSelect(item.id);
          else setActiveViewerId(item.id);
        }}
        onLongPress={() => toggleSelect(item.id)}
        delayLongPress={240}
        style={[styles.card, isSelected && styles.cardSelected]}
      >
        <View style={styles.thumbWrap}>
          {isUnopened ? (
            <View style={styles.mediaIconFill}>
              <View style={styles.playOverlay}>
                {item.kind === 'video' ? (
                  <Play size={18} color={colors.accentText} fill={colors.accentText} />
                ) : (
                  <Camera size={18} color={colors.accentText} />
                )}
              </View>
              <Text style={styles.audioTag}>TAP TO VIEW</Text>
            </View>
          ) : item.kind === 'photo' ? (
            <VaultPhotoThumb uri={item.uri} />
          ) : item.kind === 'video' ? (
            <VaultVideoThumb uri={item.uri} />
          ) : (
            <View style={styles.mediaIconFill}>
              <View style={styles.playOverlay}>
                <Play size={20} color={colors.accentText} fill={colors.accentText} />
              </View>
              <Text style={styles.audioTag}>VOICE</Text>
            </View>
          )}
          {item.isMoment ? (
            <View style={[styles.dirBadge, styles.momentBadge]}>
              <Clock size={9} color={colors.warning} />
              <Text style={[styles.dirBadgeText, { color: colors.warning }]}>24H</Text>
            </View>
          ) : item.direction !== 'local' ? (
            <View style={styles.dirBadge}>
              <Text style={styles.dirBadgeText}>
                {item.direction === 'sent' ? 'SENT' : 'RECV'}
              </Text>
            </View>
          ) : null}
          {item.isSharedMemory && (
            <View style={styles.memDot}>
              <Sparkles size={10} color={colors.warning} />
            </View>
          )}
          {isSelected && (
            <View style={styles.checkBadge}>
              <Check size={13} color={colors.accentText} />
            </View>
          )}
        </View>
        <Text style={styles.cardTitle} numberOfLines={1}>
          {isUnopened ? (item.kind === 'video' ? 'Video · Tap to view' : 'Photo · Tap to view') : item.title}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        {selecting ? (
          <>
            <View style={styles.selLeft}>
              <Pressable onPress={() => setSelectedIds(new Set())} hitSlop={8}>
                <X size={20} color={colors.textPrimary} />
              </Pressable>
              <Text style={styles.title}>{selectedIds.size} selected</Text>
            </View>
            <View style={styles.headerBtns}>
              <Pressable onPress={() => handleBatchFlag('saved')} style={styles.headerBtn}>
                <Bookmark size={16} color={colors.textPrimary} />
              </Pressable>
              <Pressable onPress={() => handleBatchFlag('favourite')} style={styles.headerBtn}>
                <Heart size={16} color={colors.textPrimary} />
              </Pressable>
              <Pressable onPress={handleBatchDelete} style={styles.headerBtn}>
                <Trash2 size={16} color={colors.danger} />
              </Pressable>
            </View>
          </>
        ) : (
          <>
            <View>
              <Text style={styles.title}>Vault</Text>
              <Text style={styles.subtitle}>{filtered.length} items</Text>
            </View>
            <View style={styles.headerBtns}>
              <Pressable onPress={importFile} style={styles.headerBtn} accessibilityLabel="Import files">
                <FolderPlus size={17} color={colors.textPrimary} />
              </Pressable>
              <Pressable
                onPress={addFromGallery}
                style={[styles.headerBtn, styles.headerBtnPrimary]}
                accessibilityLabel="Add from gallery"
              >
                <Plus size={17} color={colors.accentText} />
              </Pressable>
            </View>
          </>
        )}
      </View>

      <View style={styles.searchWrap}>
        <Search size={15} color={colors.textSecondary} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search Vault..."
          placeholderTextColor={colors.textMuted}
          style={styles.searchInput}
        />
        {query.length > 0 && (
          <Pressable onPress={() => setQuery('')} hitSlop={8}>
            <X size={15} color={colors.textSecondary} />
          </Pressable>
        )}
      </View>

      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator={false}
        style={styles.filterBar}
        contentContainerStyle={styles.filterContent}
      >
        {FILTERS.map((f) => {
          const active = activeFilter === f.key;
          return (
            <Pressable
              key={f.key}
              onPress={() => {
                Haptics.selectionAsync().catch(() => {});
                setActiveFilter(f.key);
              }}
              style={[styles.chip, active && styles.chipActive]}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{f.label}</Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <FlatList
        ref={listRef}
        data={groupedRows}
        keyExtractor={(r) => r.key}
        removeClippedSubviews
        onScroll={(e) => setShowUpArrow(e.nativeEvent.contentOffset.y > 420)}
        scrollEventThrottle={120}
        contentContainerStyle={groupedRows.length === 0 ? styles.emptyContainer : styles.grid}
        ListHeaderComponent={
          memories.length > 0 ? (
            <View style={styles.memoriesBox}>
              <View style={styles.memHeader}>
                <Sparkles size={13} color={colors.warning} />
                <Text style={styles.memTitle}>SHARED MEMORIES</Text>
              </View>
              <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false} contentContainerStyle={styles.memStrip}>
                {memories.map((m) => (
                  <Pressable
                    key={m.id}
                    onPress={() => {
                      setActiveViewerId(m.id);
                    }}
                    style={styles.memThumbWrap}
                  >
                    <VaultPhotoThumb uri={m.uri} />
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          ) : null
        }
        renderItem={({ item: row }) =>
          row.type === 'header' ? (
            <Text style={styles.dateHeader}>{row.label}</Text>
          ) : (
            <View style={styles.row}>{row.items.map(renderCard)}</View>
          )
        }
        ListEmptyComponent={
          <View style={styles.emptyCard}>
            <View style={styles.emptyIcon}>
              <ImageIcon size={24} color={colors.textPrimary} />
            </View>
            <Text style={styles.emptyTitle}>No matching media</Text>
            <Text style={styles.emptyBody}>
              Capture Snaps, save moments, or import photos, videos, and voice notes.
            </Text>
          </View>
        }
      />

      {showUpArrow && (
        <Pressable
          onPress={() => listRef.current?.scrollToOffset({ offset: 0, animated: true })}
          style={styles.upArrowBtn}
          accessibilityLabel="Scroll to top"
        >
          <ArrowUp size={18} color={colors.accentText} />
        </Pressable>
      )}

      <MediaViewerModal
        media={activeViewerMedia}
        items={viewerItems}
        initialIndex={activeViewerIndex}
        onClose={handleCloseViewer}
        onToggleSaved={(item) => handleToggleFlag(item, 'saved')}
        onToggleFavourite={(item) => handleToggleFlag(item, 'favourite')}
        onToggleMemory={handleToggleMemory}
        onShowInChat={onShowInChat ? handleShowInChat : undefined}
        onSendToChat={onSendToChat ? handleSendToChat : undefined}
        onDelete={handleDeleteOne}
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
  selLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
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
    minHeight: 40,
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
  memoriesBox: {
    marginBottom: spacing.md,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    paddingVertical: spacing.sm + 2,
  },
  memHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.sm,
  },
  memTitle: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.warning,
  },
  memStrip: {
    paddingHorizontal: spacing.md,
    gap: spacing.sm,
  },
  memThumbWrap: {
    width: 78,
    height: 78,
    borderRadius: radius.md,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  dateHeader: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
    letterSpacing: 0.3,
    marginTop: spacing.sm,
    marginBottom: spacing.xs,
  },
  grid: {
    padding: spacing.lg,
    paddingBottom: 72,
    gap: spacing.sm,
  },
  row: {
    flexDirection: 'row',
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
    gap: spacing.xs,
  },
  cardSelected: {
    borderColor: colors.accent,
    borderWidth: 2,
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
    gap: spacing.xs,
  },
  playOverlay: {
    width: 44,
    height: 44,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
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
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  momentBadge: {
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  dirBadgeText: {
    fontSize: 8,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: 0.6,
  },
  memDot: {
    position: 'absolute',
    top: 6,
    right: 6,
    backgroundColor: colors.overlay,
    borderRadius: radius.full,
    padding: 4,
  },
  checkBadge: {
    position: 'absolute',
    bottom: 6,
    right: 6,
    width: 24,
    height: 24,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  upArrowBtn: {
    position: 'absolute',
    right: spacing.lg,
    bottom: spacing.lg,
    width: 42,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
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
    borderRadius: radius.full,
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
});
