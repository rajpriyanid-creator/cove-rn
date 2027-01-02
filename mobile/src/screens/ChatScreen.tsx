/**
 * Cove Chat Screen (Phase 4 — complete feature set):
 * - #2 Unread divider on fresh open, tab scroll preserved, follow at bottom, floating down arrow w/ count
 * - #4 Quick emoji reaction bar (1 per person, changeable/removable, E2EE synced)
 * - #5 Custom nickname/avatar + per-phone chat wallpaper with dark readability scrim
 * - #7 & #8 Keep vs 24-hour Moment for snaps & voice notes
 * - #10 Full-DB Search (prev/next jump + highlight) & Pin up to 3 messages
 * - #12 Instant offline load + gallery photo/video picker inside composer
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  ViewToken,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Audio } from 'expo-av';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import * as Haptics from 'expo-haptics';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import {
  ArrowDown,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  CornerUpLeft,
  Image as ImageIcon,
  KeyRound,
  Lock,
  Mic,
  Pencil,
  Phone,
  Pin,
  Search,
  Send,
  Server,
  ShieldCheck,
  Star,
  Trash2,
  Video,
  X,
} from 'lucide-react-native';
import { coveAlert } from '../components/CoveDialog';
import { MediaViewerModal, ViewerMediaPayload } from '../components/MediaViewerModal';
import { SwipeableMessageBubble } from '../components/SwipeableMessageBubble';
import { compressPhotoForSend, persistMediaToVault } from '../core/media';
import { normalizeServerUrl, relayClient, RelayConnectionState } from '../core/relay';
import {
  acceptPeerKeyChange,
  ensureRelaySession,
  persistPairedPeer,
  retryDownloadMessageMedia,
  sendEncryptedMessage,
  sendMessageDelete,
  sendMessageEdit,
  sendOpenedReceipt,
  sendPinToggle,
  sendReaction,
  sendReadReceipt,
} from '../core/session';
import {
  AppSettings,
  deleteMessageById,
  generateId,
  getDraftState,
  getFirstUnreadMessageId,
  getPrimaryPeer,
  listMessagesPage,
  listPinnedMessages,
  listStarredMessages,
  loadProfile,
  loadSettings,
  LocalProfile,
  markMessageOpened,
  markMessagesReadLocally,
  PairedPeer,
  parseReactionsMap,
  saveDraftState,
  saveMediaItem,
  saveMessage,
  searchMessages,
  setMessagePinned,
  setMessageReaction,
  StoredMessage,
  toggleMessageStar,
  updateMessageStatus,
  updateMessageText,
} from '../core/storage';
import { useDecryptedMediaUri } from '../hooks/useDecryptedMediaUri';
import { webrtcCallManager } from '../core/webrtc';
import { colors, radius, spacing } from '../theme/colors';

const REACTION_EMOJIS = ['❤️', '😂', '😮', '😢', '🙏', '👍', '🔥'];

function formatDateSeparator(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}
const WALLPAPER_COLORS: Record<string, string> = {
  '': '#000000',
  obsidian: '#101218',
  midnight: '#0B1628',
  forest: '#0C1A14',
};

interface ChatScreenProps {
  onOpenSnap?: () => void;
  pendingSnap?: {
    id: string;
    uri: string;
    kind: 'photo' | 'video';
    isMoment?: boolean;
    caption?: string;
  } | null;
  onConsumePendingSnap?: () => void;
  jumpToMessageId?: string | null;
  onConsumeJumpMessage?: () => void;
  profileVersion?: number;
  refreshToken?: number;
  onPeerChanged?: (peer: PairedPeer | null) => void;
  onMediaChanged?: () => void;
  onSwipeLockChange?: (locked: boolean) => void;
}

export function ChatScreen({
  onOpenSnap,
  pendingSnap,
  onConsumePendingSnap,
  jumpToMessageId,
  onConsumeJumpMessage,
  profileVersion = 0,
  refreshToken = 0,
  onPeerChanged,
  onMediaChanged,
  onSwipeLockChange,
}: ChatScreenProps) {
  const insets = useSafeAreaInsets();
  const isFocused = useIsFocused();
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const appStateRef = useRef(AppState.currentState);
  const showStarredRef = useRef(false);
  const nearBottomRef = useRef(true);
  const initialPositionedRef = useRef(false);
  const needsInitialScrollRef = useRef<'unread' | 'bottom' | null>(null);
  const scrollOffsetRef = useRef(0);
  const uploadCancelsRef = useRef<Map<string, () => void>>(new Map());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settingsRef = useRef<AppSettings>({
    screenshotProtection: true,
    readReceipts: true,
    typingIndicator: true,
    showLastSeen: true,
    appLockEnabled: false,
    appLockTimeoutSec: 60,
    appLockBiometric: true,
    chatWallpaper: '',
    muteMessagesUntil: 0,
    muteCallsUntil: 0,
  });

  const listRef = useRef<FlatList<StoredMessage> | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingThrottleRef = useRef(0);
  const peerTypingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordingRef = useRef<Audio.Recording | null>(null);
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const draftInitRef = useRef(false);
  const consumedSnapIdRef = useRef<string | null>(null);
  const profileRef = useRef<LocalProfile | null>(null);
  const peerRef = useRef<PairedPeer | null>(null);
  const msgCountRef = useRef(0);
  const sentReceiptsRef = useRef(new Set<string>());

  const [hydrated, setHydrated] = useState(false);
  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [settings, setSettings] = useState<AppSettings>(settingsRef.current);
  const [peer, setPeer] = useState<PairedPeer | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [starredMessages, setStarredMessages] = useState<StoredMessage[]>([]);
  const [pinnedMessages, setPinnedMessages] = useState<StoredMessage[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showStarredOnly, setShowStarredOnly] = useState(false);

  // Feature #2: unread divider & floating down arrow
  const [unreadDividerId, setUnreadDividerId] = useState<string | null>(null);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [showDownArrow, setShowDownArrow] = useState(false);

  // Feature #10: whole-DB search
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<StoredMessage[]>([]);
  const [searchCursor, setSearchCursor] = useState(0);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  // Voice moment option (Feature #7 & #8)
  const [voiceIsMoment, setVoiceIsMoment] = useState(false);
  const voiceSecRef = useRef(0);
  const voiceIsMomentRef = useRef(false);
  voiceIsMomentRef.current = voiceIsMoment;

  const [draft, setDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<StoredMessage | null>(null);
  const [editingTarget, setEditingTarget] = useState<StoredMessage | null>(null);
  const [actionTarget, setActionTarget] = useState<StoredMessage | null>(null);
  const [viewerMedia, setViewerMedia] = useState<ViewerMediaPayload | null>(null);
  const [uploadProgressMap, setUploadProgressMap] = useState<Record<string, number>>({});
  const [galleryPreview, setGalleryPreview] = useState<{
    uri: string;
    kind: 'photo' | 'video';
    mimeType: string;
    fileName?: string | null;
  } | null>(null);
  const [galleryCaption, setGalleryCaption] = useState('');
  const [galleryIsMoment, setGalleryIsMoment] = useState(false);
  const [galleryHd, setGalleryHd] = useState(false);
  const [galleryBusy, setGalleryBusy] = useState(false);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceLocked, setVoiceLocked] = useState(false);
  const [voiceSlideHint, setVoiceSlideHint] = useState<'none' | 'cancel' | 'lock'>('none');
  const voiceStartingRef = useRef(false);
  const voiceActiveRef = useRef(false);
  const voiceCanceledBySwipeRef = useRef(false);
  const voiceLockedRef = useRef(false);
  const draftLoadedForPeerRef = useRef<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const selecting = selectedIds.size > 0;
  const [replyDragging, setReplyDragging] = useState(false);
  const [voiceSec, setVoiceSec] = useState(0);

  useEffect(() => {
    onSwipeLockChange?.(isRecordingVoice || replyDragging);
    return () => {
      onSwipeLockChange?.(false);
    };
  }, [isRecordingVoice, replyDragging, onSwipeLockChange]);

  const handleReplyDragChange = useCallback((dragging: boolean) => {
    setReplyDragging(dragging);
  }, []);
  const [relayState, setRelayState] = useState<RelayConnectionState>(relayClient.connectionState);
  const [peerOnline, setPeerOnline] = useState(false);
  const [peerLastSeen, setPeerLastSeen] = useState<number | null>(null);
  const [peerTyping, setPeerTyping] = useState(false);
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [isPairingBusy, setIsPairingBusy] = useState(false);

  const [serverModalVisible, setServerModalVisible] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState('');
  const [serverSaving, setServerSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'invite' | 'accept' | null>(null);

  showStarredRef.current = showStarredOnly;
  settingsRef.current = settings;

  const isImageWallpaper =
    Boolean(settings.chatWallpaper) && !(settings.chatWallpaper in WALLPAPER_COLORS);
  const { uri: wallpaperUri, retry: retryWallpaper } = useDecryptedMediaUri(
    isImageWallpaper ? settings.chatWallpaper : null,
    'photo',
  );
  const { uri: avatarUri } = useDecryptedMediaUri(peer?.avatarUri ?? null, 'photo');

  const flashHighlight = useCallback((id: string) => {
    setHighlightedId(id);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlightedId(null), 1800);
  }, []);

  const jumpToId = useCallback(
    async (targetId: string) => {
      const pr = peerRef.current;
      if (!pr) return;
      let idx = messages.findIndex((m) => m.id === targetId);
      if (idx < 0) {
        // Expand message window from local SQLite until found (up to 500)
        const wide = await listMessagesPage(pr.deviceId, { limit: 500 });
        setMessages(wide.items);
        setHasMoreMessages(wide.hasMore);
        msgCountRef.current = wide.items.length;
        idx = wide.items.findIndex((m) => m.id === targetId);
      }
      if (idx >= 0) {
        setShowStarredOnly(false);
        requestAnimationFrame(() => {
          listRef.current?.scrollToIndex({ index: idx, animated: true, viewPosition: 0.35 });
          flashHighlight(targetId);
        });
      }
    },
    [messages, flashHighlight],
  );

  useEffect(() => {
    if (!jumpToMessageId || !hydrated) return;
    const id = jumpToMessageId;
    onConsumeJumpMessage?.();
    jumpToId(id).catch(() => {});
  }, [jumpToMessageId, hydrated, onConsumeJumpMessage, jumpToId]);

  const emitVisibleReceipts = useCallback(async (items: StoredMessage[]) => {
    const pr = peerRef.current;
    if (
      !pr ||
      !isFocusedRef.current ||
      appStateRef.current !== 'active' ||
      showStarredRef.current ||
      !settingsRef.current.readReceipts
    ) {
      return;
    }
    const unread = items.filter(
      (m) =>
        m.direction === 'received' &&
        !m.readReceiptSent &&
        !sentReceiptsRef.current.has(m.id),
    );
    if (unread.length === 0) return;
    const ids = unread.map((m) => m.id);
    for (const id of ids) sentReceiptsRef.current.add(id);
    await markMessagesReadLocally(ids).catch(() => {});
    await sendReadReceipt(pr, ids).catch(() => {});
  }, []);

  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 40, minimumViewTime: 250 }).current;
  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      const visibleMsgs = viewableItems
        .map((v) => v.item as StoredMessage | undefined)
        .filter((m): m is StoredMessage => Boolean(m));
      if (visibleMsgs.length > 0) {
        emitVisibleReceipts(visibleMsgs).catch(() => {});
      }
    },
  ).current;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      appStateRef.current = next;
    });
    return () => sub.remove();
  }, []);

  const hydrate = useCallback(async () => {
    const [p, primaryPeer, s] = await Promise.all([
      loadProfile(),
      getPrimaryPeer(),
      loadSettings(),
    ]);
    profileRef.current = p;
    peerRef.current = primaryPeer;
    setProfile(p);
    setSettings(s);
    if (!draftInitRef.current) {
      setServerUrlDraft(p.serverUrl);
      draftInitRef.current = true;
    }
    setPeer(primaryPeer);
    onPeerChanged?.(primaryPeer);

    if (primaryPeer) {
      setPeerLastSeen(primaryPeer.lastSeenAt ?? null);
      const [page, pinned] = await Promise.all([
        listMessagesPage(primaryPeer.deviceId, { limit: 80 }),
        listPinnedMessages(primaryPeer.deviceId),
      ]);
      const prevLen = msgCountRef.current;
      const grew = page.items.length > prevLen;
      const newCount = Math.max(0, page.items.length - prevLen);
      msgCountRef.current = page.items.length;
      setMessages(page.items);
      setPinnedMessages(pinned);
      setHasMoreMessages(page.hasMore);

      if (showStarredRef.current) {
        setStarredMessages(await listStarredMessages(primaryPeer.deviceId));
      }

      if (!initialPositionedRef.current) {
        initialPositionedRef.current = true;
        // Restore persisted unsent draft & reply target for this peer
        if (draftLoadedForPeerRef.current !== primaryPeer.deviceId) {
          draftLoadedForPeerRef.current = primaryPeer.deviceId;
          getDraftState(primaryPeer.deviceId)
            .then((saved) => {
              if (saved.text) setDraft(saved.text);
              if (saved.replyToId) {
                const match = page.items.find((m) => m.id === saved.replyToId);
                if (match) setReplyTarget(match);
              }
            })
            .catch(() => {});
        }
        const firstUnread = await getFirstUnreadMessageId(primaryPeer.deviceId);
        if (firstUnread) {
          setUnreadDividerId(firstUnread);
          const idx = page.items.findIndex((m) => m.id === firstUnread);
          if (idx >= 0) {
            needsInitialScrollRef.current = 'unread';
            requestAnimationFrame(() =>
              listRef.current?.scrollToIndex({ index: idx, animated: false, viewPosition: 0.2 }),
            );
          } else {
            needsInitialScrollRef.current = 'bottom';
            requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: false }));
          }
        } else if (page.items.length > 0) {
          needsInitialScrollRef.current = 'bottom';
          requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: false }));
        }
      } else if (grew && !showStarredRef.current) {
        if (nearBottomRef.current) {
          requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
        } else {
          // Do NOT jump when scrolled up — bump floating down arrow unread count
          setUnreadBelowCount((c) => c + newCount);
          setShowDownArrow(true);
        }
      }
    } else {
      msgCountRef.current = 0;
      setMessages([]);
      setStarredMessages([]);
      setPinnedMessages([]);
      setHasMoreMessages(false);
      setPeerOnline(false);
      setPeerTyping(false);
    }
    setHydrated(true);
  }, [onPeerChanged]);

  useEffect(() => {
    hydrate();
  }, [hydrate, profileVersion, refreshToken, isFocused]);

  // Bug 2: Preserve exact scroll offset when returning from Camera or another tab
  useEffect(() => {
    if (!isFocused || !hydrated || !initialPositionedRef.current) return;
    if (!nearBottomRef.current && scrollOffsetRef.current > 0) {
      const y = scrollOffsetRef.current;
      const t = setTimeout(() => {
        listRef.current?.scrollToOffset({ offset: y, animated: false });
      }, 60);
      return () => clearTimeout(t);
    }
  }, [isFocused, hydrated]);

  useEffect(() => {
    const pr = peerRef.current;
    if (!showStarredOnly || !pr) return;
    listStarredMessages(pr.deviceId).then(setStarredMessages).catch(() => {});
  }, [showStarredOnly]);

  // Whole-DB live search
  useEffect(() => {
    const pr = peerRef.current;
    if (!searchOpen || !pr || !searchQuery.trim()) {
      setSearchResults([]);
      setSearchCursor(0);
      return;
    }
    let cancelled = false;
    searchMessages(pr.deviceId, searchQuery).then((res) => {
      if (!cancelled) {
        setSearchResults(res);
        setSearchCursor(res.length > 0 ? res.length - 1 : 0);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [searchOpen, searchQuery]);

  const stepSearch = (delta: number) => {
    if (searchResults.length === 0) return;
    const next = (searchCursor + delta + searchResults.length) % searchResults.length;
    setSearchCursor(next);
    jumpToId(searchResults[next].id).catch(() => {});
  };

  const handleLoadOlder = useCallback(async () => {
    const pr = peerRef.current;
    if (!pr || loadingOlder || !hasMoreMessages || messages.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldest = messages[0];
      const page = await listMessagesPage(pr.deviceId, {
        limit: 80,
        beforeCreatedAt: oldest.createdAt,
        beforeId: oldest.id,
      });
      if (page.items.length > 0) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const older = page.items.filter((m) => !seen.has(m.id));
          const merged = [...older, ...prev];
          msgCountRef.current = merged.length;
          return merged;
        });
      }
      setHasMoreMessages(page.hasMore);
    } finally {
      setLoadingOlder(false);
    }
  }, [loadingOlder, hasMoreMessages, messages]);

  useEffect(() => {
    return () => {
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      if (peerTypingTimerRef.current) clearTimeout(peerTypingTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (recTimerRef.current) clearInterval(recTimerRef.current);
      if (recordingRef.current) {
        recordingRef.current.stopAndUnloadAsync().catch(() => {});
        recordingRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const unsub = relayClient.subscribe({
      onStateChange: (state) => {
        setRelayState(state);
        if (state === 'disconnected') {
          setPeerOnline(false);
          setPeerTyping(false);
        }
      },
      onPresence: (deviceId, online, lastSeenAt) => {
        if (peerRef.current && deviceId === peerRef.current.deviceId) {
          setPeerOnline(online);
          if (typeof lastSeenAt === 'number') setPeerLastSeen(lastSeenAt);
          else if (online) setPeerLastSeen(null);
        }
      },
      onTyping: (fromDeviceId, isTyping) => {
        if (peerRef.current && fromDeviceId === peerRef.current.deviceId) {
          setPeerTyping(isTyping);
          if (peerTypingTimerRef.current) clearTimeout(peerTypingTimerRef.current);
          if (isTyping) {
            peerTypingTimerRef.current = setTimeout(() => setPeerTyping(false), 4000);
          }
        }
      },
    });
    return unsub;
  }, []);

  const handleSendWithProgress = useCallback(
    async (pr: PairedPeer, msg: StoredMessage, type: 'text' | 'snap', kind?: 'photo' | 'video' | 'audio') => {
      if (msg.mediaId) {
        setUploadProgressMap((prev) => ({ ...prev, [msg.id]: 0.05 }));
      }
      try {
        const status = await sendEncryptedMessage(pr, msg, type, kind, {
          onProgress: (frac) => {
            setUploadProgressMap((prev) => ({ ...prev, [msg.id]: frac }));
          },
          onCancelHandle: (cancelFn) => {
            uploadCancelsRef.current.set(msg.id, cancelFn);
          },
        });
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status } : m)));
        return status;
      } catch (err) {
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
        throw err;
      } finally {
        uploadCancelsRef.current.delete(msg.id);
        setUploadProgressMap((prev) => {
          if (!(msg.id in prev)) return prev;
          const next = { ...prev };
          delete next[msg.id];
          return next;
        });
      }
    },
    [],
  );

  const handleCancelUpload = useCallback((item: StoredMessage) => {
    const cancelFn = uploadCancelsRef.current.get(item.id);
    if (cancelFn) {
      cancelFn();
      uploadCancelsRef.current.delete(item.id);
    }
    setUploadProgressMap((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    updateMessageStatus(item.id, 'failed').catch(() => {});
    setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status: 'failed' } : m)));
  }, []);

  // Deterministic single-send guard for pendingSnap (with storage fallback if refs are cold)
  useEffect(() => {
    if (!pendingSnap || !hydrated) return;
    if (consumedSnapIdRef.current === pendingSnap.id) return;
    consumedSnapIdRef.current = pendingSnap.id;
    const snap = pendingSnap;
    onConsumePendingSnap?.();

    (async () => {
      const p = profileRef.current ?? (await loadProfile());
      const pr = peerRef.current ?? (await getPrimaryPeer());
      if (!p || !pr) {
        coveAlert('Pair a device first', 'Pair with your contact to send Snaps. Your capture is saved in Vault.');
        return;
      }
      profileRef.current = p;
      peerRef.current = pr;
      const now = Date.now();
      const isMoment = Boolean(snap.isMoment);
      const expiresAt = isMoment ? now + 24 * 60 * 60 * 1000 : null;
      const labelText =
        snap.caption?.trim() || `${isMoment ? '24h ' : ''}${snap.kind === 'video' ? 'Video Snap' : 'Photo Snap'}`;
      const msg: StoredMessage = {
        id: await generateId('msg'),
        peerId: pr.deviceId,
        senderId: p.deviceId,
        direction: 'sent',
        text: labelText,
        replyToId: null,
        replyPreview: null,
        mediaId: snap.uri,
        mediaKind: snap.kind,
        status: 'pending',
        editedAt: null,
        starred: false,
        isMoment,
        expiresAt,
        openedAt: null,
        createdAt: now,
      };
      await saveMessage(msg);
      msgCountRef.current += 1;
      setMessages((prev) => [...prev, msg]);
      nearBottomRef.current = true;
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

      try {
        await handleSendWithProgress(pr, msg, 'snap', snap.kind);
      } catch (err) {
        coveAlert('Snap upload failed', err instanceof Error ? err.message : 'Will retry when connected');
      }
    })();
  }, [pendingSnap, hydrated, onConsumePendingSnap, handleSendWithProgress]);

  const filteredMessages = useMemo(() => {
    if (showStarredOnly) return starredMessages;
    return messages;
  }, [messages, starredMessages, showStarredOnly]);

  const safeMsgPreview = useCallback((m: StoredMessage): string => {
    if ((m.mediaKind === 'photo' || m.mediaKind === 'video') && !m.openedAt) {
      return m.mediaKind === 'video' ? 'Video · Tap to view' : 'Photo · Tap to view';
    }
    return m.text.slice(0, 60);
  }, []);

  // Viewer swipe includes ONLY opened items, plus the one just tapped (zero unopened leaks)
  const viewerSlideItems = useMemo<ViewerMediaPayload[]>(() => {
    if (!viewerMedia) return [];
    const opened = messages
      .filter(
        (m) =>
          Boolean(m.mediaId) &&
          (m.mediaKind === 'photo' || m.mediaKind === 'video') &&
          (Boolean(m.openedAt) || m.id === viewerMedia.id),
      )
      .map((m) => ({
        id: m.id,
        uri: m.mediaId!,
        kind: m.mediaKind === 'video' ? ('video' as const) : ('photo' as const),
        title: m.text || (m.mediaKind === 'video' ? 'Video Snap' : 'Photo Snap'),
        isMoment: m.isMoment,
        messageId: m.id,
      }));
    return opened.length > 0 ? opened : [viewerMedia];
  }, [messages, viewerMedia]);

  const handlePickGallerySend = async () => {
    const p = profileRef.current;
    const pr = peerRef.current;
    if (!p || !pr) return;
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        coveAlert('Permission needed', 'Allow gallery access to send photos or videos.');
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images', 'videos'],
        quality: 0.92,
      });
      if (res.canceled || !res.assets[0]) return;
      const asset = res.assets[0];
      const kind = asset.type === 'video' ? 'video' : 'photo';
      const mimeType = asset.mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg');
      setGalleryCaption('');
      setGalleryIsMoment(false);
      setGalleryHd(false);
      setGalleryPreview({
        uri: asset.uri,
        kind,
        mimeType,
        fileName: asset.fileName,
      });
    } catch (err) {
      coveAlert('Gallery error', err instanceof Error ? err.message : 'Could not open media.');
    }
  };

  const handleConfirmGallerySend = async () => {
    if (!galleryPreview || galleryBusy) return;
    const p = profileRef.current ?? (await loadProfile());
    const pr = peerRef.current ?? (await getPrimaryPeer());
    if (!p || !pr) return;
    setGalleryBusy(true);
    try {
      const { uri, kind, mimeType, fileName } = galleryPreview;
      const captionText = galleryCaption.trim();
      const asMoment = galleryIsMoment;
      const src = kind === 'photo' ? await compressPhotoForSend(uri, galleryHd) : uri;
      const mediaId = await generateId('media');
      const stored = await persistMediaToVault(src, mediaId, kind, mimeType);
      const now = Date.now();
      const expiresAt = asMoment ? now + 24 * 60 * 60 * 1000 : null;
      const msgId = await generateId('msg');
      await saveMediaItem({
        id: mediaId,
        kind,
        uri: stored.uri,
        title: captionText || fileName || (kind === 'video' ? 'Video' : 'Photo'),
        mimeType,
        sizeBytes: stored.sizeBytes,
        saved: false,
        favourite: false,
        source: 'chat',
        direction: 'sent',
        encrypted: true,
        isMoment: asMoment,
        expiresAt,
        messageId: msgId,
        createdAt: now,
      });
      onMediaChanged?.();
      const msg: StoredMessage = {
        id: msgId,
        peerId: pr.deviceId,
        senderId: p.deviceId,
        direction: 'sent',
        text: captionText || (asMoment ? `24h ${kind === 'video' ? 'Video' : 'Photo'}` : kind === 'video' ? 'Video' : 'Photo'),
        replyToId: replyTarget?.id ?? null,
        replyPreview: replyTarget ? safeMsgPreview(replyTarget) : null,
        mediaId: stored.uri,
        mediaKind: kind,
        status: 'pending',
        editedAt: null,
        starred: false,
        isMoment: asMoment,
        expiresAt,
        openedAt: null,
        createdAt: now,
      };
      setReplyTarget(null);
      setGalleryPreview(null);
      setGalleryCaption('');
      await saveMessage(msg);
      msgCountRef.current += 1;
      setMessages((prev) => [...prev, msg]);
      nearBottomRef.current = true;
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
      await handleSendWithProgress(pr, msg, 'snap', kind).catch(() => {});
    } catch (err) {
      coveAlert('Send failed', err instanceof Error ? err.message : 'Could not send media.');
    } finally {
      setGalleryBusy(false);
    }
  };

  const runInvite = useCallback(async () => {
    setIsPairingBusy(true);
    try {
      const p = await ensureRelaySession();
      profileRef.current = p;
      setProfile(p);
      const invite = await relayClient.createInvite();
      setGeneratedCode(invite.code);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (err) {
      coveAlert('Could not create code', err instanceof Error ? err.message : 'Connection error');
    } finally {
      setIsPairingBusy(false);
    }
  }, []);

  const runAccept = useCallback(async () => {
    const clean = pairCodeInput.trim().toUpperCase();
    if (clean.length < 4) {
      coveAlert('Enter pairing code', 'Enter the invite code shared by your contact.');
      return;
    }
    setIsPairingBusy(true);
    try {
      const p = await ensureRelaySession();
      profileRef.current = p;
      setProfile(p);
      const res = await relayClient.acceptInvite(clean);
      const { peer: saved } = await persistPairedPeer(p, res.peer, res.conversationId);
      peerRef.current = saved;
      setPeer(saved);
      onPeerChanged?.(saved);
      setPairCodeInput('');
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (err) {
      coveAlert('Pairing failed', err instanceof Error ? err.message : 'Connection error');
    } finally {
      setIsPairingBusy(false);
    }
  }, [pairCodeInput, onPeerChanged]);

  const handleGenerateInvite = async () => {
    if (!hydrated) return;
    if (!profile?.serverUrl) {
      setPendingAction('invite');
      setServerError(null);
      setServerModalVisible(true);
      return;
    }
    await runInvite();
  };

  const handleAcceptInvite = async () => {
    if (!hydrated) return;
    if (pairCodeInput.trim().length < 4) {
      coveAlert('Enter pairing code', 'Enter the invite code shared by your contact.');
      return;
    }
    if (!profile?.serverUrl) {
      setPendingAction('accept');
      setServerError(null);
      setServerModalVisible(true);
      return;
    }
    await runAccept();
  };

  const handleSaveServerAndContinue = async () => {
    const clean = normalizeServerUrl(serverUrlDraft);
    if (!clean) {
      setServerError('Enter your Cove server URL (https://...)');
      return;
    }
    setServerSaving(true);
    setServerError(null);
    try {
      const updated = await ensureRelaySession(clean);
      profileRef.current = updated;
      setProfile(updated);
      setServerModalVisible(false);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      const next = pendingAction;
      setPendingAction(null);
      if (next === 'invite') await runInvite();
      if (next === 'accept') await runAccept();
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'Could not reach server');
    } finally {
      setServerSaving(false);
    }
  };

  const handleDraftChange = (val: string) => {
    setDraft(val);
    const pr = peerRef.current;
    if (!editingTarget && settings.typingIndicator && pr?.conversationId && relayState === 'connected') {
      const now = Date.now();
      if (val.length > 0 && now - typingThrottleRef.current > 1800) {
        typingThrottleRef.current = now;
        relayClient.sendTyping(pr.deviceId, pr.conversationId, true);
      }
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      typingTimerRef.current = setTimeout(() => {
        if (pr.conversationId) relayClient.sendTyping(pr.deviceId, pr.conversationId, false);
      }, 2000);
    }
  };

  const handleSend = useCallback(async () => {
    const text = draft.trim();
    const p = profileRef.current;
    const pr = peerRef.current;
    if (!text || !p || !pr) return;

    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    if (editingTarget) {
      const target = editingTarget;
      const editedAt = Date.now();
      setEditingTarget(null);
      setDraft('');
      await updateMessageText(target.id, text, editedAt);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === target.id
            ? { ...m, text, editedAt }
            : m.replyToId === target.id
              ? { ...m, replyPreview: text.slice(0, 60) }
              : m,
        ),
      );
      sendMessageEdit(pr, target.id, text, editedAt).catch(() => {});
      return;
    }

    const msg: StoredMessage = {
      id: await generateId('msg'),
      peerId: pr.deviceId,
      senderId: p.deviceId,
      direction: 'sent',
      text,
      replyToId: replyTarget?.id ?? null,
      replyPreview: replyTarget ? safeMsgPreview(replyTarget) : null,
      mediaId: null,
      mediaKind: null,
      status: 'pending',
      editedAt: null,
      starred: false,
      createdAt: Date.now(),
    };

    setDraft('');
    setReplyTarget(null);
    if (settings.typingIndicator && pr.conversationId) {
      relayClient.sendTyping(pr.deviceId, pr.conversationId, false);
    }
    await saveMessage(msg);
    msgCountRef.current += 1;
    setMessages((prev) => [...prev, msg]);
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

    try {
      const nextStatus = await sendEncryptedMessage(pr, msg);
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: nextStatus } : m)));
    } catch {
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
    }
  }, [draft, editingTarget, replyTarget, settings.typingIndicator]);

  const handleRetryMessage = useCallback(async (item: StoredMessage) => {
    const pr = peerRef.current;
    if (!pr) return;
    setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status: 'pending' } : m)));
    await updateMessageStatus(item.id, 'pending').catch(() => {});
    try {
      const inferredKind =
        item.mediaKind ??
        (item.mediaId
          ? item.text.toLowerCase().includes('video')
            ? 'video'
            : item.text.toLowerCase().includes('voice')
              ? 'audio'
              : 'photo'
          : undefined);
      const status = await handleSendWithProgress(pr, item, item.mediaId ? 'snap' : 'text', inferredKind);
      void status;
    } catch (err) {
      await updateMessageStatus(item.id, 'failed').catch(() => {});
      setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, status: 'failed' } : m)));
      coveAlert('Retry failed', err instanceof Error ? err.message : 'Check server connection');
    }
  }, []);

  const handleRetryDownload = useCallback(
    async (item: StoredMessage) => {
      setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, mediaState: 'pending' } : m)));
      const res = await retryDownloadMessageMedia(item.id);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === item.id ? { ...m, mediaState: res.state, mediaId: res.uri ?? m.mediaId } : m,
        ),
      );
      if (res.ok) onMediaChanged?.();
    },
    [onMediaChanged],
  );

  const handleAcceptKeyChange = useCallback(async () => {
    const pr = peerRef.current;
    if (!pr) return;
    coveAlert(
      'Verify new encryption key',
      'Only accept if your contact reinstalled Cove or switched devices.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Accept new key',
          onPress: async () => {
            try {
              const updated = await acceptPeerKeyChange(pr.deviceId);
              if (updated) {
                peerRef.current = updated;
                setPeer(updated);
                onPeerChanged?.(updated);
              }
            } catch (err) {
              coveAlert('Verification failed', err instanceof Error ? err.message : 'Try again');
            }
          },
        },
      ],
    );
  }, [onPeerChanged]);

  const handleReply = useCallback((item: StoredMessage) => {
    setEditingTarget(null);
    setReplyTarget(item);
  }, []);

  const handleOpenActions = useCallback((item: StoredMessage) => {
    setActionTarget(item);
  }, []);

  const handleOpenMedia = useCallback((item: StoredMessage) => {
    if (!item.mediaId) return;
    setViewerMedia({
      id: item.id,
      uri: item.mediaId,
      kind: item.mediaKind === 'video' ? 'video' : 'photo',
      title: item.text || (item.mediaKind === 'video' ? 'Video Snap' : 'Photo Snap'),
      isMoment: item.isMoment,
      messageId: item.id,
    });
  }, []);

  const handleCloseViewer = useCallback(async () => {
    const active = viewerMedia;
    setViewerMedia(null);
    if (!active?.id) return;
    const msg = messages.find((m) => m.id === active.id);
    if (msg && !msg.openedAt && (msg.mediaKind === 'photo' || msg.mediaKind === 'video')) {
      const openedAt = Date.now();
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, openedAt } : m)));
      await markMessageOpened(msg.id, msg.mediaId, openedAt).catch(() => {});
      const pr = peerRef.current;
      if (pr && msg.direction === 'received' && settingsRef.current.readReceipts) {
        sendOpenedReceipt(pr, [msg.id]).catch(() => {});
      }
    }
  }, [viewerMedia, messages]);

  const handleReact = async (emoji: string) => {
    const item = actionTarget;
    const p = profileRef.current;
    const pr = peerRef.current;
    setActionTarget(null);
    if (!item || !p || !pr) return;
    const cur = parseReactionsMap(item.reactionsJson);
    const nextEmoji = cur[p.deviceId] === emoji ? null : emoji;
    await Haptics.selectionAsync().catch(() => {});
    const serialized = await setMessageReaction(item.id, p.deviceId, nextEmoji);
    setMessages((prev) =>
      prev.map((m) => (m.id === item.id ? { ...m, reactionsJson: serialized } : m)),
    );
    sendReaction(pr, item.id, nextEmoji).catch(() => {});
  };

  const handleActionPin = async () => {
    const item = actionTarget;
    const pr = peerRef.current;
    setActionTarget(null);
    if (!item || !pr) return;
    const next = !item.pinned;
    const res = await setMessagePinned(item.id, pr.deviceId, next);
    if (!res.ok) {
      coveAlert('Cannot pin', res.error || 'Try again');
      return;
    }
    const pinned = await listPinnedMessages(pr.deviceId);
    setPinnedMessages(pinned);
    setMessages((prev) =>
      prev.map((m) => (m.id === item.id ? { ...m, pinned: next, pinnedAt: next ? Date.now() : null } : m)),
    );
    sendPinToggle(pr, item.id, next).catch(() => {});
  };

  const handleActionStar = async () => {
    const item = actionTarget;
    if (!item) return;
    const next = !item.starred;
    setActionTarget(null);
    await Haptics.selectionAsync().catch(() => {});
    await toggleMessageStar(item.id, next);
    setMessages((prev) => prev.map((m) => (m.id === item.id ? { ...m, starred: next } : m)));
    setStarredMessages((prev) => {
      if (next) return [...prev.filter((m) => m.id !== item.id), { ...item, starred: true }].sort((a, b) => a.createdAt - b.createdAt);
      return prev.filter((m) => m.id !== item.id);
    });
  };

  const handleActionEdit = () => {
    const item = actionTarget;
    if (!item) return;
    setActionTarget(null);
    setReplyTarget(null);
    setEditingTarget(item);
    setDraft(item.text);
  };

  const performDelete = async (item: StoredMessage, forEveryone: boolean) => {
    const pr = peerRef.current;
    const res = await deleteMessageById(item.id, true, {
      peerId: pr?.deviceId ?? item.peerId,
      senderId: item.senderId,
    });
    msgCountRef.current = Math.max(0, msgCountRef.current - 1);
    setMessages((prev) =>
      prev
        .filter((m) => m.id !== item.id)
        .map((m) => (m.replyToId === item.id ? { ...m, replyPreview: 'Deleted message' } : m)),
    );
    setStarredMessages((prev) => prev.filter((m) => m.id !== item.id));
    setPinnedMessages((prev) => prev.filter((m) => m.id !== item.id));
    if (replyTarget?.id === item.id) setReplyTarget(null);
    if (editingTarget?.id === item.id) {
      setEditingTarget(null);
      setDraft('');
    }
    if (res.deletedMedia) onMediaChanged?.();
    if (forEveryone && pr) {
      sendMessageDelete(pr, item.id).catch(() => {});
    }
  };

  const handleActionDelete = () => {
    const item = actionTarget;
    if (!item) return;
    setActionTarget(null);
    const buttons = [
      { text: 'Cancel', style: 'cancel' as const },
      { text: 'Delete for me', style: 'destructive' as const, onPress: () => performDelete(item, false) },
    ];
    if (item.direction === 'sent') {
      buttons.push({
        text: 'Delete for everyone',
        style: 'destructive' as const,
        onPress: () => performDelete(item, true),
      });
    }
    coveAlert('Delete message', 'Choose how to remove this message.', buttons);
  };

  const handleCall = async (kind: 'audio' | 'video') => {
    const pr = peerRef.current;
    if (!pr) return;
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      await webrtcCallManager.startOutgoingCall({
        peerId: pr.deviceId,
        peerName: pr.displayName,
        kind,
      });
    } catch (err) {
      coveAlert('Cannot start call', err instanceof Error ? err.message : 'Connect first');
    }
  };

  const formatRecTime = (sec: number): string => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  };

  const stopRecTimer = () => {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
  };

  useEffect(() => {
    const pr = peerRef.current;
    if (!pr || !hydrated || draftLoadedForPeerRef.current !== pr.deviceId || editingTarget) return;
    const t = setTimeout(() => {
      saveDraftState(pr.deviceId, draft, replyTarget?.id ?? null).catch(() => {});
    }, 350);
    return () => clearTimeout(t);
  }, [draft, replyTarget, hydrated, editingTarget]);

  const toggleSelectMsg = useCallback((item: StoredMessage) => {
    Haptics.selectionAsync().catch(() => {});
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
  }, []);

  const handleBatchCopy = async () => {
    const picked = messages.filter((m) => selectedIds.has(m.id) && m.text).map((m) => m.text);
    setSelectedIds(new Set());
    if (picked.length > 0) {
      await Clipboard.setStringAsync(picked.join('\n'));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    }
  };

  const handleBatchStar = async () => {
    const ids = Array.from(selectedIds);
    setSelectedIds(new Set());
    for (const id of ids) {
      await toggleMessageStar(id, true);
    }
    setMessages((prev) => prev.map((m) => (ids.includes(m.id) ? { ...m, starred: true } : m)));
  };

  const handleBatchDelete = () => {
    const ids = Array.from(selectedIds);
    coveAlert('Delete selected', `Delete ${ids.length} message(s) for you?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          setSelectedIds(new Set());
          for (const id of ids) {
            const target = messages.find((m) => m.id === id);
            if (target) await performDelete(target, false);
          }
        },
      },
    ]);
  };

  const handleStartVoice = async (locked = false) => {
    if (!peerRef.current || !profileRef.current || voiceStartingRef.current || voiceActiveRef.current) return;
    voiceStartingRef.current = true;
    voiceCanceledBySwipeRef.current = false;
    voiceLockedRef.current = locked;
    try {
      const perm = await Audio.requestPermissionsAsync();
      if (!perm.granted) {
        coveAlert('Microphone needed', 'Allow microphone access to record voice messages.');
        return;
      }
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: true,
        playsInSilentModeIOS: true,
      });
      const { recording } = await Audio.Recording.createAsync(
        Audio.RecordingOptionsPresets.HIGH_QUALITY,
      );
      recordingRef.current = recording;
      voiceActiveRef.current = true;
      setVoiceSec(0);
      voiceSecRef.current = 0;
      setVoiceIsMoment(false);
      voiceIsMomentRef.current = false;
      setVoiceLocked(locked);
      setVoiceSlideHint('none');
      setIsRecordingVoice(true);
      recTimerRef.current = setInterval(() => {
        voiceSecRef.current += 1;
        setVoiceSec(voiceSecRef.current);
      }, 1000);
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    } catch (err) {
      stopRecTimer();
      voiceActiveRef.current = false;
      setIsRecordingVoice(false);
      setVoiceLocked(false);
      coveAlert('Recording error', err instanceof Error ? err.message : 'Could not start recording');
    } finally {
      voiceStartingRef.current = false;
    }
  };

  const handleCancelVoice = async () => {
    stopRecTimer();
    voiceActiveRef.current = false;
    voiceLockedRef.current = false;
    const rec = recordingRef.current;
    recordingRef.current = null;
    setIsRecordingVoice(false);
    setVoiceLocked(false);
    setVoiceSlideHint('none');
    setVoiceSec(0);
    if (rec) await rec.stopAndUnloadAsync().catch(() => {});
  };

  const handleSendVoice = async () => {
    const rec = recordingRef.current;
    const duration = voiceSecRef.current;
    const asMoment = voiceIsMomentRef.current;
    const p = profileRef.current;
    const pr = peerRef.current;
    stopRecTimer();
    voiceActiveRef.current = false;
    voiceLockedRef.current = false;
    recordingRef.current = null;
    setIsRecordingVoice(false);
    setVoiceLocked(false);
    setVoiceSlideHint('none');
    voiceSecRef.current = 0;
    setVoiceSec(0);
    if (!rec || !p || !pr) return;

    try {
      await rec.stopAndUnloadAsync();
      const rawUri = rec.getURI();
      if (!rawUri) return;

      const now = Date.now();
      const expiresAt = asMoment ? now + 24 * 60 * 60 * 1000 : null;
      const mediaId = await generateId('media');
      const msgId = await generateId('msg');
      const stored = await persistMediaToVault(rawUri, mediaId, 'audio', 'audio/m4a');
      const title = `${asMoment ? '24h ' : ''}Voice note · ${formatRecTime(duration)}`;
      await saveMediaItem({
        id: mediaId,
        kind: 'audio',
        uri: stored.uri,
        title,
        mimeType: 'audio/m4a',
        sizeBytes: stored.sizeBytes,
        saved: false,
        favourite: false,
        source: 'chat',
        direction: 'sent',
        encrypted: stored.encrypted,
        isMoment: asMoment,
        expiresAt,
        messageId: msgId,
        createdAt: now,
      });
      onMediaChanged?.();

      const msg: StoredMessage = {
        id: msgId,
        peerId: pr.deviceId,
        senderId: p.deviceId,
        direction: 'sent',
        text: title,
        replyToId: replyTarget?.id ?? null,
        replyPreview: replyTarget?.text.slice(0, 60) ?? null,
        mediaId: stored.uri,
        mediaKind: 'audio',
        status: 'pending',
        editedAt: null,
        starred: false,
        isMoment: asMoment,
        expiresAt,
        createdAt: now,
      };
      setReplyTarget(null);
      await saveMessage(msg);
      msgCountRef.current += 1;
      setMessages((prev) => [...prev, msg]);
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));

      try {
        const status = await sendEncryptedMessage(pr, msg, 'snap', 'audio');
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status } : m)));
      } catch {
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, status: 'failed' } : m)));
      }
    } catch (err) {
      coveAlert('Voice error', err instanceof Error ? err.message : 'Could not send voice note');
    }
  };

  const handleActionCopy = async () => {
    const item = actionTarget;
    setActionTarget(null);
    if (!item?.text) return;
    await Clipboard.setStringAsync(item.text);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const micHoldGesture = useMemo(
    () =>
      Gesture.Pan()
        .runOnJS(true)
        .minDistance(0)
        .onBegin(() => {
          voiceCanceledBySwipeRef.current = false;
          handleStartVoice(false).catch(() => {});
        })
        .onUpdate((e) => {
          if (!voiceActiveRef.current || voiceLockedRef.current) return;
          if (e.translationX < -72) {
            voiceCanceledBySwipeRef.current = true;
            setVoiceSlideHint('cancel');
            handleCancelVoice().catch(() => {});
          } else if (e.translationY < -64) {
            voiceLockedRef.current = true;
            setVoiceLocked(true);
            setVoiceSlideHint('lock');
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
          } else if (e.translationX < -24) {
            setVoiceSlideHint('cancel');
          } else if (e.translationY < -24) {
            setVoiceSlideHint('lock');
          } else {
            setVoiceSlideHint('none');
          }
        })
        .onEnd(() => {
          if (voiceCanceledBySwipeRef.current || voiceLockedRef.current) return;
          if (voiceActiveRef.current) {
            handleSendVoice().catch(() => {});
          }
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const handlePressReplyQuote = useCallback(
    (rid: string) => {
      jumpToId(rid).catch(() => {});
    },
    [jumpToId],
  );

  const renderMessage = useCallback(
    ({ item, index }: { item: StoredMessage; index: number }) => {
      const prev = index > 0 ? filteredMessages[index - 1] : null;
      const curDay = new Date(item.createdAt).toDateString();
      const prevDay = prev ? new Date(prev.createdAt).toDateString() : null;
      const dateHeaderLabel = curDay !== prevDay ? formatDateSeparator(item.createdAt) : null;
      return (
        <SwipeableMessageBubble
          item={item}
          highlighted={highlightedId === item.id}
          showUnreadDivider={!showStarredOnly && unreadDividerId === item.id}
          dateHeaderLabel={dateHeaderLabel}
          selecting={selecting}
          selected={selectedIds.has(item.id)}
          uploadProgress={uploadProgressMap[item.id] ?? null}
          onCancelUpload={handleCancelUpload}
          onReply={handleReply}
          onPressReplyQuote={handlePressReplyQuote}
          onToggleSelect={toggleSelectMsg}
          onOpenActions={handleOpenActions}
          onOpenMedia={handleOpenMedia}
          onRetry={handleRetryMessage}
          onRetryDownload={handleRetryDownload}
          onReplyDragChange={handleReplyDragChange}
        />
      );
    },
    [
      filteredMessages,
      highlightedId,
      showStarredOnly,
      unreadDividerId,
      selecting,
      selectedIds,
      uploadProgressMap,
      handleCancelUpload,
      handleReply,
      handlePressReplyQuote,
      toggleSelectMsg,
      handleOpenActions,
      handleOpenMedia,
      handleRetryMessage,
      handleRetryDownload,
      handleReplyDragChange,
    ],
  );

  const statusColor = peer
    ? peerOnline
      ? colors.success
      : relayState === 'connected'
        ? colors.warning
        : colors.textMuted
    : relayState === 'connected'
      ? colors.success
      : relayState === 'connecting'
        ? colors.warning
        : colors.textMuted;

  const formatLastSeen = (ts: number | null): string => {
    if (!ts) return 'Offline';
    const d = new Date(ts);
    const sameDay = d.toDateString() === new Date().toDateString();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return sameDay ? `Last seen ${time}` : `Last seen ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  };

  const subtitleText = peerTyping
    ? 'Typing...'
    : peer
      ? peerOnline
        ? 'Online · Encrypted'
        : relayState === 'connecting'
          ? 'Connecting to server…'
          : relayState === 'connected'
            ? formatLastSeen(peerLastSeen)
            : 'Offline · Saved locally'
      : relayState === 'connected'
        ? 'Ready to pair'
        : 'Connecting to server…';

  const bgColor = WALLPAPER_COLORS[settings.chatWallpaper] ?? colors.bgPrimary;

  return (
    <KeyboardAvoidingView
      style={[styles.container, { paddingTop: insets.top, backgroundColor: bgColor }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {wallpaperUri && (
        <>
          <Image
            source={{ uri: wallpaperUri }}
            style={StyleSheet.absoluteFill}
            resizeMode="cover"
            fadeDuration={0}
            onError={() => retryWallpaper()}
          />
          <View style={styles.wallpaperScrim} pointerEvents="none" />
        </>
      )}

      <View style={styles.header}>
        {selecting ? (
          <>
            <View style={styles.headerLeft}>
              <Pressable onPress={() => setSelectedIds(new Set())} style={styles.hdrBtn}>
                <X size={16} color={colors.textPrimary} />
              </Pressable>
              <Text style={styles.title}>{selectedIds.size} selected</Text>
            </View>
            <View style={styles.headerActions}>
              <Pressable onPress={handleBatchCopy} style={styles.hdrBtn} accessibilityLabel="Copy selected">
                <Copy size={15} color={colors.textPrimary} />
              </Pressable>
              <Pressable onPress={handleBatchStar} style={styles.hdrBtn} accessibilityLabel="Star selected">
                <Star size={15} color={colors.warning} />
              </Pressable>
              <Pressable onPress={handleBatchDelete} style={styles.hdrBtn} accessibilityLabel="Delete selected">
                <Trash2 size={15} color={colors.danger} />
              </Pressable>
            </View>
          </>
        ) : (
        <>
        <View style={styles.headerLeft}>
          <View style={styles.avatar}>
            {avatarUri ? (
              <Image source={{ uri: avatarUri }} style={styles.avatarImg} />
            ) : (
              <Lock size={15} color={colors.textPrimary} />
            )}
          </View>
          <View>
            <Text style={styles.title}>{peer ? peer.displayName : 'Cove'}</Text>
            <View style={styles.statusRow}>
              <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
              <Text style={styles.subtitle}>{subtitleText}</Text>
            </View>
          </View>
        </View>
        {peer ? (
          <View style={styles.headerActions}>
            <Pressable
              onPress={() => {
                setSearchOpen((v) => !v);
                setSearchQuery('');
              }}
              style={[styles.hdrBtn, searchOpen && styles.hdrBtnActive]}
              accessibilityLabel="Search chat"
            >
              <Search size={15} color={colors.textPrimary} />
            </Pressable>
            <Pressable
              onPress={() => {
                Haptics.selectionAsync().catch(() => {});
                setShowStarredOnly((v) => !v);
              }}
              style={[styles.hdrBtn, showStarredOnly && styles.hdrBtnActive]}
              accessibilityLabel="Toggle starred messages"
            >
              <Star
                size={15}
                color={showStarredOnly ? colors.warning : colors.textPrimary}
                fill={showStarredOnly ? colors.warning : 'transparent'}
              />
            </Pressable>
            <Pressable onPress={() => handleCall('audio')} style={styles.hdrBtn} accessibilityLabel="Audio call">
              <Phone size={15} color={colors.textPrimary} />
            </Pressable>
            <Pressable onPress={() => handleCall('video')} style={styles.hdrBtn} accessibilityLabel="Video call">
              <Video size={15} color={colors.textPrimary} />
            </Pressable>
          </View>
        ) : (
          <View style={styles.verifiedBadge}>
            <ShieldCheck size={12} color={colors.textPrimary} />
            <Text style={styles.verifiedText}>E2EE</Text>
          </View>
        )}
        </>
        )}
      </View>

      {peer && searchOpen && (
        <View style={styles.searchBar}>
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search full chat history..."
            placeholderTextColor={colors.textMuted}
            autoFocus
            style={styles.searchInput}
          />
          {searchResults.length > 0 && (
            <Text style={styles.searchCount}>
              {searchCursor + 1}/{searchResults.length}
            </Text>
          )}
          <Pressable onPress={() => stepSearch(-1)} hitSlop={6}>
            <ChevronUp size={18} color={colors.textPrimary} />
          </Pressable>
          <Pressable onPress={() => stepSearch(1)} hitSlop={6}>
            <ChevronDown size={18} color={colors.textPrimary} />
          </Pressable>
          <Pressable
            onPress={() => {
              setSearchOpen(false);
              setSearchQuery('');
            }}
            hitSlop={6}
          >
            <X size={16} color={colors.textSecondary} />
          </Pressable>
        </View>
      )}

      {peer && pinnedMessages.length > 0 && !searchOpen && (
        <Pressable
          onPress={() => jumpToId(pinnedMessages[0].id)}
          style={styles.pinBar}
        >
          <Pin size={13} color={colors.warning} />
          <Text style={styles.pinBarText} numberOfLines={1}>
            {safeMsgPreview(pinnedMessages[0])}
          </Text>
          {pinnedMessages.length > 1 && (
            <Text style={styles.pinCount}>{pinnedMessages.length} pinned</Text>
          )}
        </Pressable>
      )}

      {!hydrated ? (
        <View style={styles.skeletonWrap}>
          <View style={[styles.skeletonBubble, { width: '58%', alignSelf: 'flex-start' }]} />
          <View style={[styles.skeletonBubble, { width: '66%', alignSelf: 'flex-end' }]} />
          <View style={[styles.skeletonBubble, { width: '44%', alignSelf: 'flex-start' }]} />
          <View style={[styles.skeletonBubble, { width: '72%', alignSelf: 'flex-end' }]} />
        </View>
      ) : !peer ? (
        <View style={styles.pairContainer}>
          <View style={styles.pairCard}>
            <View style={styles.pairIcon}>
              <KeyRound size={22} color={colors.textPrimary} />
            </View>
            <Text style={styles.pairTitle}>Pair a Device</Text>
            <Text style={styles.pairBody}>
              Create a one-time invite code or enter your contact&apos;s code to start an encrypted chat.
            </Text>
            {generatedCode && (
              <View style={styles.codeBox}>
                <Text style={styles.codeLabel}>INVITE CODE (15 MIN)</Text>
                <Text style={styles.codeValue}>{generatedCode}</Text>
              </View>
            )}
            <Pressable onPress={handleGenerateInvite} disabled={isPairingBusy} style={styles.primaryBtn}>
              <Text style={styles.primaryBtnText}>
                {isPairingBusy ? 'CONNECTING...' : 'GENERATE CODE'}
              </Text>
            </Pressable>
            <View style={styles.divider} />
            <View style={styles.codeInputRow}>
              <TextInput
                value={pairCodeInput}
                onChangeText={setPairCodeInput}
                placeholder="Enter invite code"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="characters"
                style={styles.codeInput}
              />
              <Pressable onPress={handleAcceptInvite} disabled={isPairingBusy} style={styles.joinBtn}>
                <Text style={styles.joinBtnText}>PAIR</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : (
        <View style={styles.chatArea}>
          {peer.keyChanged && (
            <Pressable onPress={handleAcceptKeyChange} style={styles.keyWarningBanner}>
              <Text style={styles.keyWarningText}>
                Encryption key changed. Tap to verify before sending new messages.
              </Text>
            </Pressable>
          )}

          <View style={styles.listArea}>
            <FlatList
              ref={listRef}
              data={filteredMessages}
              keyExtractor={(item) => item.id}
              renderItem={renderMessage}
              initialNumToRender={18}
              maxToRenderPerBatch={12}
              windowSize={9}
              viewabilityConfig={viewabilityConfig}
              onViewableItemsChanged={onViewableItemsChanged}
              onContentSizeChange={() => {
                if (needsInitialScrollRef.current === 'bottom' && filteredMessages.length > 0) {
                  needsInitialScrollRef.current = null;
                  listRef.current?.scrollToEnd({ animated: false });
                }
              }}
              onScrollToIndexFailed={(info) => {
                setTimeout(() => {
                  listRef.current?.scrollToOffset({
                    offset: Math.max(0, info.averageItemLength * info.index),
                    animated: false,
                  });
                }, 80);
              }}
              scrollEventThrottle={100}
              onScroll={(e) => {
                const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
                scrollOffsetRef.current = contentOffset.y;
                const distFromBottom = contentSize.height - layoutMeasurement.height - contentOffset.y;
                const atBottom = distFromBottom < 120;
                nearBottomRef.current = atBottom;
                if (atBottom) {
                  setShowDownArrow(false);
                  setUnreadBelowCount(0);
                } else if (distFromBottom > 320) {
                  setShowDownArrow(true);
                }
              }}
              contentContainerStyle={
                filteredMessages.length === 0 ? styles.emptyChatWrap : styles.chatList
              }
              ListHeaderComponent={
                !showStarredOnly && hasMoreMessages ? (
                  <Pressable onPress={handleLoadOlder} disabled={loadingOlder} style={styles.loadOlderBtn}>
                    <Text style={styles.loadOlderText}>
                      {loadingOlder ? 'Loading...' : 'Load older messages'}
                    </Text>
                  </Pressable>
                ) : null
              }
              ListEmptyComponent={
                <View style={styles.emptyChatCard}>
                  <Text style={styles.emptyChatTitle}>
                    {showStarredOnly ? 'No starred messages' : 'End-to-end encrypted'}
                  </Text>
                  <Text style={styles.emptyChatSub}>
                    {showStarredOnly
                      ? 'Long-press any message and tap Star to pin it here.'
                      : 'Swipe right to reply, long-press to react, edit, pin, star, or delete.'}
                  </Text>
                </View>
              }
            />

            {showDownArrow && (
              <Pressable
                onPress={() => {
                  setShowDownArrow(false);
                  setUnreadBelowCount(0);
                  setUnreadDividerId(null);
                  nearBottomRef.current = true;
                  listRef.current?.scrollToEnd({ animated: true });
                }}
                style={styles.downArrowBtn}
                accessibilityLabel="Jump to latest messages"
              >
                {unreadBelowCount > 0 && (
                  <View style={styles.unreadPill}>
                    <Text style={styles.unreadPillText}>{unreadBelowCount}</Text>
                  </View>
                )}
                <ArrowDown size={18} color={colors.accentText} />
              </Pressable>
            )}
          </View>

          {(replyTarget || editingTarget) && (
            <View style={styles.replyBar}>
              <View style={styles.replyBarTextWrap}>
                <Text style={styles.replyBarLabel}>
                  {editingTarget ? 'EDITING MESSAGE' : 'REPLYING TO'}
                </Text>
                <Text style={styles.replyBarPreview} numberOfLines={1}>
                  {editingTarget ? editingTarget.text : replyTarget ? safeMsgPreview(replyTarget) : ''}
                </Text>
              </View>
              <Pressable
                onPress={() => {
                  setReplyTarget(null);
                  if (editingTarget) {
                    setEditingTarget(null);
                    setDraft('');
                  }
                }}
                style={styles.replyClose}
              >
                <X size={16} color={colors.textSecondary} />
              </Pressable>
            </View>
          )}

          <View style={styles.composer}>
            {isRecordingVoice ? (
              <>
                <Pressable onPress={handleCancelVoice} style={styles.cancelVoiceBtn}>
                  <Trash2 size={18} color={colors.danger} />
                </Pressable>
                <View style={styles.recordingBar}>
                  <View style={styles.recDot} />
                  <Text style={styles.recText}>
                    {formatRecTime(voiceSec)}
                    {!voiceLocked && voiceSlideHint === 'cancel'
                      ? ' · Cancel'
                      : !voiceLocked && voiceSlideHint === 'lock'
                        ? ' · Locked'
                        : voiceLocked
                          ? ' · Locked'
                          : ' · ← Cancel  ↑ Lock'}
                  </Text>
                  <Pressable
                    onPress={() => setVoiceIsMoment((v) => !v)}
                    style={[styles.voiceMomentChip, voiceIsMoment && styles.voiceMomentActive]}
                  >
                    <Clock size={11} color={voiceIsMoment ? colors.accentText : colors.warning} />
                    <Text style={[styles.voiceMomentText, voiceIsMoment && styles.voiceMomentTextActive]}>
                      {voiceIsMoment ? '24h' : 'Keep'}
                    </Text>
                  </Pressable>
                </View>
                <Pressable onPress={handleSendVoice} style={styles.sendBtn}>
                  <Send size={16} color={colors.accentText} />
                </Pressable>
              </>
            ) : (
              <>
                <Pressable onPress={onOpenSnap} style={styles.composerIconBtn} accessibilityLabel="Open camera">
                  <Camera size={18} color={colors.textPrimary} />
                </Pressable>
                <Pressable onPress={handlePickGallerySend} style={styles.composerIconBtn} accessibilityLabel="Send from gallery">
                  <ImageIcon size={17} color={colors.textPrimary} />
                </Pressable>
                <TextInput
                  value={draft}
                  onChangeText={handleDraftChange}
                  placeholder={editingTarget ? 'Edit message...' : 'Message...'}
                  placeholderTextColor={colors.textMuted}
                  multiline
                  textAlignVertical="center"
                  style={styles.input}
                />
                {draft.trim() ? (
                  <Pressable onPress={handleSend} style={styles.sendBtn} accessibilityLabel="Send message">
                    <Send size={16} color={colors.accentText} />
                  </Pressable>
                ) : (
                  <GestureDetector gesture={micHoldGesture}>
                    <View style={styles.composerIconBtn} accessibilityLabel="Hold to record voice message">
                      <Mic size={18} color={colors.textPrimary} />
                    </View>
                  </GestureDetector>
                )}
              </>
            )}
          </View>
        </View>
      )}

      {/* Long-press Action Sheet with Emoji Reactions */}
      <Modal
        visible={Boolean(actionTarget)}
        transparent
        animationType="fade"
        onRequestClose={() => setActionTarget(null)}
      >
        <Pressable style={styles.sheetBackdrop} onPress={() => setActionTarget(null)}>
          <View style={styles.sheetCard}>
            <View style={styles.emojiBar}>
              {REACTION_EMOJIS.map((emoji) => (
                <Pressable key={emoji} onPress={() => handleReact(emoji)} style={styles.emojiBtn}>
                  <Text style={styles.emojiChar}>{emoji}</Text>
                </Pressable>
              ))}
            </View>
            <View style={styles.sheetDivider} />
            <Pressable
              style={styles.sheetRow}
              onPress={() => {
                if (actionTarget) handleReply(actionTarget);
                setActionTarget(null);
              }}
            >
              <CornerUpLeft size={18} color={colors.textPrimary} />
              <Text style={styles.sheetText}>Reply</Text>
            </Pressable>
            {actionTarget?.text ? (
              <Pressable style={styles.sheetRow} onPress={handleActionCopy}>
                <Copy size={18} color={colors.textPrimary} />
                <Text style={styles.sheetText}>Copy</Text>
              </Pressable>
            ) : null}
            <Pressable
              style={styles.sheetRow}
              onPress={() => {
                const target = actionTarget;
                setActionTarget(null);
                if (target) toggleSelectMsg(target);
              }}
            >
              <Check size={18} color={colors.textPrimary} />
              <Text style={styles.sheetText}>Select</Text>
            </Pressable>
            {actionTarget?.direction === 'sent' && !actionTarget.mediaId && (
              <Pressable style={styles.sheetRow} onPress={handleActionEdit}>
                <Pencil size={18} color={colors.textPrimary} />
                <Text style={styles.sheetText}>Edit</Text>
              </Pressable>
            )}
            {!actionTarget?.isMoment && (
              <Pressable style={styles.sheetRow} onPress={handleActionPin}>
                <Pin size={18} color={actionTarget?.pinned ? colors.warning : colors.textPrimary} />
                <Text style={styles.sheetText}>{actionTarget?.pinned ? 'Unpin' : 'Pin (max 3)'}</Text>
              </Pressable>
            )}
            <Pressable style={styles.sheetRow} onPress={handleActionStar}>
              <Star
                size={18}
                color={actionTarget?.starred ? colors.warning : colors.textPrimary}
                fill={actionTarget?.starred ? colors.warning : 'transparent'}
              />
              <Text style={styles.sheetText}>{actionTarget?.starred ? 'Unstar' : 'Star'}</Text>
            </Pressable>
            <Pressable style={styles.sheetRow} onPress={handleActionDelete}>
              <Trash2 size={18} color={colors.danger} />
              <Text style={[styles.sheetText, { color: colors.danger }]}>Delete</Text>
            </Pressable>
          </View>
        </Pressable>
      </Modal>

      <MediaViewerModal
        media={viewerMedia}
        items={viewerSlideItems}
        initialIndex={
          viewerMedia
            ? Math.max(0, viewerSlideItems.findIndex((x) => x.id === viewerMedia.id))
            : 0
        }
        onClose={handleCloseViewer}
        onReply={(item) => {
          const target = messages.find((m) => m.id === item.messageId);
          setViewerMedia(null);
          if (target) handleReply(target);
        }}
        onDelete={(item) => {
          const target = messages.find((m) => m.id === item.messageId);
          setViewerMedia(null);
          if (target) {
            setActionTarget(target);
            setTimeout(() => {
              coveAlert('Delete message', 'Choose how to remove this message.', [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Delete for me', style: 'destructive', onPress: () => performDelete(target, false) },
                ...(target.direction === 'sent'
                  ? [{ text: 'Delete for everyone', style: 'destructive' as const, onPress: () => performDelete(target, true) }]
                  : []),
              ]);
            }, 80);
          }
        }}
      />

      <Modal
        visible={Boolean(galleryPreview)}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => !galleryBusy && setGalleryPreview(null)}
      >
        <View style={[styles.galleryPreviewWrap, { paddingTop: insets.top + spacing.sm, paddingBottom: Math.max(insets.bottom, spacing.lg) }]}>
          <View style={styles.galleryPreviewTop}>
            <Pressable
              onPress={() => !galleryBusy && setGalleryPreview(null)}
              style={styles.hdrBtn}
            >
              <X size={18} color={colors.textPrimary} />
            </Pressable>
            <View style={styles.galleryChips}>
              <Pressable
                onPress={() => setGalleryIsMoment(false)}
                style={[styles.voiceMomentChip, !galleryIsMoment && styles.voiceMomentActive]}
              >
                <Text style={[styles.voiceMomentText, !galleryIsMoment && styles.voiceMomentTextActive]}>
                  Keep
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setGalleryIsMoment(true)}
                style={[styles.voiceMomentChip, galleryIsMoment && styles.voiceMomentActive]}
              >
                <Clock size={11} color={galleryIsMoment ? colors.accentText : colors.warning} />
                <Text style={[styles.voiceMomentText, galleryIsMoment && styles.voiceMomentTextActive]}>
                  24h
                </Text>
              </Pressable>
              {galleryPreview?.kind === 'photo' && (
                <Pressable
                  onPress={() => setGalleryHd((v) => !v)}
                  style={[styles.voiceMomentChip, galleryHd && styles.voiceMomentActive]}
                >
                  <Text style={[styles.voiceMomentText, galleryHd && styles.voiceMomentTextActive]}>
                    HD
                  </Text>
                </Pressable>
              )}
            </View>
          </View>

          <View style={styles.galleryPreviewStage}>
            {galleryPreview?.kind === 'photo' ? (
              <Image source={{ uri: galleryPreview.uri }} style={styles.galleryPreviewImg} resizeMode="contain" />
            ) : (
              <View style={styles.emptyChatCard}>
                <Video size={32} color={colors.textPrimary} />
                <Text style={[styles.emptyChatTitle, { marginTop: spacing.sm }]}>
                  {galleryPreview?.fileName || 'Video ready to send'}
                </Text>
              </View>
            )}
          </View>

          <View style={styles.galleryPreviewComposer}>
            <TextInput
              value={galleryCaption}
              onChangeText={setGalleryCaption}
              placeholder="Add a caption..."
              placeholderTextColor={colors.textMuted}
              style={styles.input}
              maxLength={300}
            />
            <Pressable
              onPress={handleConfirmGallerySend}
              disabled={galleryBusy}
              style={styles.sendBtn}
            >
              <Send size={16} color={colors.accentText} />
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal visible={serverModalVisible} transparent animationType="fade" onRequestClose={() => setServerModalVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <View style={styles.modalTitleRow}>
                <Server size={16} color={colors.textPrimary} />
                <Text style={styles.modalTitle}>Connect Server</Text>
              </View>
              <Pressable onPress={() => setServerModalVisible(false)} style={styles.replyClose}>
                <X size={16} color={colors.textSecondary} />
              </Pressable>
            </View>
            <Text style={styles.modalBody}>
              Enter your Cove server address. Your device registers automatically with its hardware-backed keys.
            </Text>
            <TextInput
              value={serverUrlDraft}
              onChangeText={setServerUrlDraft}
              placeholder="https://cove-rn.onrender.com"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={styles.modalInput}
            />
            {serverError ? <Text style={styles.modalError}>{serverError}</Text> : null}
            <Pressable onPress={handleSaveServerAndContinue} disabled={serverSaving} style={styles.primaryBtn}>
              <Text style={styles.primaryBtnText}>
                {serverSaving ? 'CONNECTING...' : 'CONNECT & CONTINUE'}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgPrimary },
  wallpaperScrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.58)' },
  chatArea: { flex: 1, position: 'relative' },
  listArea: { flex: 1, position: 'relative' },
  skeletonWrap: { flex: 1, padding: spacing.lg, justifyContent: 'flex-end', gap: spacing.md },
  skeletonBubble: { height: 48, borderRadius: radius.lg, backgroundColor: '#121212', borderWidth: 1, borderColor: colors.border },
  galleryPreviewWrap: { flex: 1, backgroundColor: '#000000', paddingHorizontal: spacing.md, gap: spacing.md },
  galleryPreviewTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  galleryChips: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  galleryPreviewStage: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  galleryPreviewImg: { width: '100%', height: '100%' },
  galleryPreviewComposer: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm + 2, flex: 1 },
  headerActions: { flexDirection: 'row', gap: 6 },
  hdrBtn: {
    width: 34,
    height: 34,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hdrBtnActive: { borderColor: colors.warning },
  avatar: {
    width: 38,
    height: 38,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  avatarImg: { width: '100%', height: '100%' },
  title: { fontSize: 16, fontWeight: '700', color: colors.textPrimary, letterSpacing: -0.3 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 },
  statusDot: { width: 6, height: 6, borderRadius: radius.full },
  subtitle: { fontSize: 11, color: colors.textSecondary },
  verifiedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  verifiedText: { fontSize: 10, fontWeight: '700', color: colors.textPrimary },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  searchInput: {
    flex: 1,
    minHeight: 36,
    backgroundColor: colors.card,
    borderRadius: radius.full,
    paddingHorizontal: spacing.md,
    color: colors.textPrimary,
    fontSize: 13,
  },
  searchCount: { fontSize: 11, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  pinBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: 7,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  pinBarText: { flex: 1, fontSize: 12, color: colors.textPrimary },
  pinCount: { fontSize: 10, color: colors.warning, fontWeight: '700' },
  pairContainer: { flex: 1, justifyContent: 'center', padding: spacing.xl },
  pairCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.xl,
    padding: spacing.xxl,
    alignItems: 'center',
  },
  pairIcon: {
    width: 54,
    height: 54,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.md,
  },
  pairTitle: { fontSize: 19, fontWeight: '700', color: colors.textPrimary },
  pairBody: { fontSize: 12, color: colors.textSecondary, textAlign: 'center', marginTop: spacing.xs, marginBottom: spacing.lg, lineHeight: 18 },
  codeBox: {
    width: '100%',
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.md,
    padding: spacing.md,
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  codeLabel: { fontSize: 9, fontWeight: '700', color: colors.textSecondary, letterSpacing: 1.2 },
  codeValue: { fontSize: 24, fontWeight: '800', color: colors.textPrimary, letterSpacing: 4, marginTop: 4, fontVariant: ['tabular-nums'] },
  primaryBtn: { width: '100%', backgroundColor: colors.accent, borderRadius: radius.full, paddingVertical: spacing.md + 1, alignItems: 'center' },
  primaryBtnText: { fontSize: 12, fontWeight: '700', color: colors.accentText, letterSpacing: 0.8 },
  divider: { width: '100%', height: 1, backgroundColor: colors.border, marginVertical: spacing.lg },
  codeInputRow: { flexDirection: 'row', width: '100%', gap: spacing.sm },
  codeInput: { flex: 1, minHeight: 44, backgroundColor: colors.bgPrimary, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.full, paddingHorizontal: spacing.lg, color: colors.textPrimary, fontSize: 13 },
  joinBtn: { minHeight: 44, paddingHorizontal: spacing.xl, borderRadius: radius.full, backgroundColor: colors.cardElevated, borderWidth: 1, borderColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  joinBtnText: { fontSize: 12, fontWeight: '700', color: colors.textPrimary },
  chatList: { padding: spacing.lg, gap: spacing.sm },
  emptyChatWrap: { flexGrow: 1, justifyContent: 'center', padding: spacing.xl },
  emptyChatCard: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, padding: spacing.xl, alignItems: 'center' },
  emptyChatTitle: { fontSize: 15, fontWeight: '600', color: colors.textPrimary },
  emptyChatSub: { fontSize: 12, color: colors.textSecondary, textAlign: 'center', marginTop: spacing.xs, lineHeight: 18 },
  downArrowBtn: {
    position: 'absolute',
    right: spacing.lg,
    bottom: 14,
    width: 42,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
  },
  unreadPill: {
    position: 'absolute',
    top: -8,
    right: -4,
    backgroundColor: colors.danger,
    borderRadius: radius.full,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  unreadPillText: { fontSize: 10, fontWeight: '700', color: '#FFFFFF' },
  replyBar: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.bgSecondary, borderTopWidth: 1, borderTopColor: colors.border, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  replyBarTextWrap: { flex: 1 },
  replyBarLabel: { fontSize: 9, fontWeight: '700', letterSpacing: 0.8, color: colors.textPrimary },
  replyBarPreview: { fontSize: 12, color: colors.textSecondary },
  replyClose: { padding: 6 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 6, paddingHorizontal: spacing.sm + 2, paddingVertical: spacing.sm, backgroundColor: colors.bgSecondary, borderTopWidth: 1, borderTopColor: colors.border },
  composerIconBtn: { width: 38, height: 38, borderRadius: radius.full, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  input: { flex: 1, maxHeight: 112, minHeight: 38, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.lg, paddingHorizontal: spacing.md, paddingTop: 9, paddingBottom: 9, color: colors.textPrimary, fontSize: 14.5 },
  sendBtn: { width: 38, height: 38, borderRadius: radius.full, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  cancelVoiceBtn: { width: 38, height: 38, borderRadius: radius.full, backgroundColor: colors.card, borderWidth: 1, borderColor: 'rgba(239, 68, 68, 0.45)', alignItems: 'center', justifyContent: 'center' },
  recordingBar: { flex: 1, minHeight: 38, borderRadius: radius.full, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.borderStrong, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, paddingHorizontal: spacing.md },
  recDot: { width: 8, height: 8, borderRadius: radius.full, backgroundColor: colors.danger },
  recText: { fontSize: 13, fontWeight: '600', color: colors.textPrimary, fontVariant: ['tabular-nums'], flex: 1 },
  voiceMomentChip: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.full, borderWidth: 1, borderColor: colors.warning },
  voiceMomentActive: { backgroundColor: colors.warning },
  voiceMomentText: { fontSize: 10, fontWeight: '700', color: colors.warning },
  voiceMomentTextActive: { color: colors.accentText },
  sheetBackdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'flex-end', padding: spacing.lg },
  sheetCard: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.xl, padding: spacing.lg, gap: spacing.xs },
  emojiBar: { flexDirection: 'row', justifyContent: 'space-around', paddingVertical: spacing.xs },
  emojiBtn: { padding: 6 },
  emojiChar: { fontSize: 24 },
  sheetDivider: { height: 1, backgroundColor: colors.border, marginBottom: spacing.xs },
  sheetRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md, paddingHorizontal: spacing.sm, borderRadius: radius.sm },
  sheetText: { fontSize: 15, fontWeight: '600', color: colors.textPrimary },
  modalBackdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'center', padding: spacing.xl },
  modalCard: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.xl, padding: spacing.xl, gap: spacing.md },
  modalHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  modalTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  modalTitle: { fontSize: 16, fontWeight: '700', color: colors.textPrimary },
  modalBody: { fontSize: 12, color: colors.textSecondary, lineHeight: 18 },
  modalInput: { minHeight: 46, backgroundColor: colors.bgPrimary, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.full, paddingHorizontal: spacing.lg, color: colors.textPrimary, fontSize: 13 },
  modalError: { fontSize: 12, color: colors.danger },
  keyWarningBanner: { backgroundColor: 'rgba(245, 158, 11, 0.14)', borderBottomWidth: 1, borderBottomColor: colors.warning, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  keyWarningText: { fontSize: 12, fontWeight: '600', color: colors.warning, textAlign: 'center' },
  loadOlderBtn: { alignSelf: 'center', paddingHorizontal: spacing.lg, paddingVertical: spacing.xs + 2, marginBottom: spacing.sm, borderRadius: radius.full, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.borderStrong },
  loadOlderText: { fontSize: 11, fontWeight: '600', color: colors.textSecondary },
});
