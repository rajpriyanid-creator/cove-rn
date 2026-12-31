import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  Camera,
  Check,
  CheckCheck,
  Clock,
  Copy,
  Edit3,
  Eye,
  FileText,
  Film,
  Image as ImageIcon,
  Lock,
  Mic,
  MoreHorizontal,
  Paperclip,
  Phone,
  Pin,
  Reply,
  RotateCw,
  Search,
  Send,
  ShieldCheck,
  Square,
  Star,
  Timer,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import {
  formatBytes,
  formatDateSeparator,
  formatDuration,
  formatTimeShort,
} from '../core/media/thumbnails';
import type {
  AppSettings,
  LocalMessage,
  MediaAttachmentRef,
  MediaItem,
  PairedDevice,
  TransferJob,
} from '../core/storage/types';
import { vaultDb } from '../core/storage/vaultDb';

const REACTIONS = ['❤️', '👍', '😂', '😮', '🙏'];

const DISAPPEAR_OPTIONS = [
  { label: 'Off', value: 0 },
  { label: '30s', value: 30_000 },
  { label: '5m', value: 5 * 60_000 },
  { label: '1h', value: 60 * 60_000 },
  { label: '24h', value: 24 * 60 * 60_000 },
];

interface ChatViewProps {
  messages: LocalMessage[];
  mediaItems: MediaItem[];
  transfers: TransferJob[];
  activePeer: PairedDevice | null;
  peerTyping: boolean;
  wsConnected: boolean;
  isOnline: boolean;
  settings: AppSettings;
  onSendText: (text: string, replyTo?: LocalMessage | null, disappearMs?: number) => Promise<void>;
  onSendBatchMedia: (files: File[], options: { asSnap: boolean; viewOnce: boolean; caption: string }) => Promise<void>;
  onSendVoiceNote: (blob: Blob, durationSec: number) => Promise<void>;
  onTypingChange: (isTyping: boolean) => void;
  onToggleReaction: (msgId: string, emoji: string) => void;
  onEditMessage: (msgId: string, newText: string) => void;
  onDeleteMessage: (msgId: string, forAll: boolean) => void;
  onToggleStar: (msgId: string) => void;
  onTogglePin: (msgId: string) => void;
  onSaveAttachment: (att: MediaAttachmentRef) => Promise<void>;
  onRetryMessage: (msgId: string) => void;
  onOpenAttachment: (att: MediaAttachmentRef, message: LocalMessage) => void;
  onOpenCamera: () => void;
  onOpenPairing: () => void;
  onStartCall: (callType: 'audio' | 'video') => void;
  onCancelTransfer: (transferId: string) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

const MessageThumbPreview: React.FC<{
  att: MediaAttachmentRef;
  isViewOnceHidden: boolean;
  onOpen: () => void;
  onSave: () => void;
}> = ({ att, isViewOnceHidden, onOpen, onSave }) => {
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  useEffect(() => {
    if (isViewOnceHidden) return;
    let revoked = false;
    let created: string | null = null;
    vaultDb.getDecryptedThumb(att.mediaId).then((res) => {
      if (revoked || !res) return;
      created = URL.createObjectURL(new Blob([res.bytes], { type: res.mimeType }));
      setThumbUrl(created);
    }).catch(() => undefined);
    return () => {
      revoked = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [att.mediaId, isViewOnceHidden]);

  if (isViewOnceHidden) {
    return (
      <button
        type="button"
        onClick={onOpen}
        className="w-full min-h-[52px] rounded bg-black/10 dark:bg-white/10 px-3.5 py-2.5 flex items-center gap-2.5 text-left hover:bg-black/15 dark:hover:bg-white/15 transition-colors"
      >
        <Eye className="h-4 w-4 shrink-0" />
        <div className="min-w-0">
          <p className="text-xs font-medium">View-once Snap</p>
          <p className="text-[11px] opacity-75">Tap to open</p>
        </div>
      </button>
    );
  }

  if (att.category === 'photo' || att.category === 'video') {
    return (
      <div className="relative overflow-hidden rounded bg-black/10 dark:bg-white/5">
        <button type="button" onClick={onOpen} className="block w-full text-left">
          {thumbUrl ? (
            <img src={thumbUrl} alt={att.name} className="w-full max-h-60 object-cover rounded" />
          ) : (
            <div className="h-36 w-52 flex flex-col items-center justify-center gap-1.5 text-xs opacity-75">
              {att.category === 'video' ? <Film className="h-6 w-6" /> : <ImageIcon className="h-6 w-6" />}
              <span className="truncate max-w-[180px]">{att.name}</span>
            </div>
          )}
        </button>
        {att.origin === 'snap' && (
          <div className="absolute top-1.5 left-1.5 rounded-md bg-black/60 text-white px-1.5 py-0.5 text-[10px] font-medium">
            Snap{att.durationSec ? ` · ${formatDuration(att.durationSec)}` : ''}
          </div>
        )}
        {att.allowSave !== false && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onSave(); }}
            aria-label="Save to Vault"
            className="absolute bottom-1.5 right-1.5 h-8 w-8 rounded-full bg-black/55 hover:bg-black/75 text-white flex items-center justify-center"
          >
            <Bookmark className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-full min-h-[48px] rounded bg-black/8 dark:bg-white/8 hover:bg-black/12 dark:hover:bg-white/12 px-3 py-2 flex items-center gap-2.5 text-left transition-colors"
    >
      {att.category === 'voice' || att.category === 'audio' ? (
        <Mic className="h-4 w-4 shrink-0" />
      ) : (
        <FileText className="h-4 w-4 shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium truncate">{att.name}</p>
        <p className="text-[11px] opacity-75 tabular-nums">
          {att.durationSec ? `${formatDuration(att.durationSec)} · ` : ''}
          {formatBytes(att.sizeBytes)}
        </p>
      </div>
    </button>
  );
};

export const ChatView: React.FC<ChatViewProps> = ({
  messages,
  transfers,
  activePeer,
  peerTyping,
  wsConnected,
  isOnline,
  settings,
  onSendText,
  onSendBatchMedia,
  onSendVoiceNote,
  onTypingChange,
  onToggleReaction,
  onEditMessage,
  onDeleteMessage,
  onToggleStar,
  onTogglePin,
  onSaveAttachment,
  onRetryMessage,
  onOpenAttachment,
  onOpenCamera,
  onOpenPairing,
  onStartCall,
  onCancelTransfer,
  onUpdateSettings,
}) => {
  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<LocalMessage | null>(null);
  const [editingMsg, setEditingMsg] = useState<LocalMessage | null>(null);
  const [activeMenuMsgId, setActiveMenuMsgId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showTimerPicker, setShowTimerPicker] = useState(false);
  const [showStarredOnly, setShowStarredOnly] = useState(false);

  // Batch media staging before send
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [stagedAsSnap, setStagedAsSnap] = useState(false);
  const [stagedViewOnce, setStagedViewOnce] = useState(false);

  // Voice note recorder
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceSec, setVoiceSec] = useState(0);
  const [voiceLevels, setVoiceLevels] = useState<number[]>(new Array(16).fill(15));
  const voiceRecorderRef = useRef<MediaRecorder | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceStartRef = useRef(0);
  const voiceStreamRef = useRef<MediaStream | null>(null);
  const voiceRafRef = useRef<number | null>(null);

  // Swipe-right-to-reply tracking
  const swipeStateRef = useRef<{ id: string; startX: number; startY: number } | null>(null);
  const [swipeOffsets, setSwipeOffsets] = useState<Record<string, number>>({});

  const endRef = useRef<HTMLDivElement | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!searchOpen) {
      endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages.length, peerTyping, searchOpen]);

  useEffect(() => {
    if (!isRecordingVoice) {
      setVoiceSec(0);
      return;
    }
    const iv = window.setInterval(() => {
      setVoiceSec(Math.floor((Date.now() - voiceStartRef.current) / 1000));
    }, 500);
    return () => window.clearInterval(iv);
  }, [isRecordingVoice]);

  const pinnedMessage = useMemo(() => {
    const pinned = messages.filter((m) => m.pinned && !m.deleted);
    return pinned[pinned.length - 1] ?? null;
  }, [messages]);

  const visibleMessages = useMemo(() => {
    const now = Date.now();
    const q = searchQuery.trim().toLowerCase();
    return messages.filter((m) => {
      if (m.expiresAt && m.expiresAt <= now) return false;
      if (showStarredOnly && !m.starred) return false;
      if (q && !m.text.toLowerCase().includes(q) && !m.attachments?.some((a) => a.name.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });
  }, [messages, searchQuery, showStarredOnly]);

  const activeTransfers = useMemo(
    () => transfers.filter((t) => t.status !== 'completed' && t.status !== 'cancelled'),
    [transfers]
  );

  const handleDraftChange = (val: string) => {
    setDraft(val);
    if (!activePeer || !settings.typingIndicator) return;
    onTypingChange(val.length > 0);
    if (typingTimeoutRef.current) window.clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = window.setTimeout(() => {
      onTypingChange(false);
    }, 2000);
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (stagedFiles.length > 0) {
      const files = [...stagedFiles];
      const caption = draft.trim();
      setStagedFiles([]);
      setDraft('');
      await onSendBatchMedia(files, { asSnap: stagedAsSnap, viewOnce: stagedViewOnce, caption });
      setStagedAsSnap(false);
      setStagedViewOnce(false);
      return;
    }

    const text = draft.trim();
    if (!text) return;

    if (editingMsg) {
      onEditMessage(editingMsg.id, text);
      setEditingMsg(null);
      setDraft('');
      return;
    }

    setDraft('');
    onTypingChange(false);
    const refMsg = replyTo;
    setReplyTo(null);
    await onSendText(text, refMsg, settings.defaultDisappearMs || undefined);
  };

  const startVoiceRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      voiceStreamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      const rec = new MediaRecorder(stream, { mimeType });
      voiceRecorderRef.current = rec;
      voiceChunksRef.current = [];
      voiceStartRef.current = Date.now();

      // Live waveform analyser
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteFrequencyData(data);
        const bars: number[] = [];
        for (let i = 0; i < 16; i++) {
          bars.push(Math.max(12, Math.round((data[i % data.length] / 255) * 100)));
        }
        setVoiceLevels(bars);
        voiceRafRef.current = requestAnimationFrame(tick);
      };
      tick();

      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) voiceChunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        if (voiceRafRef.current) cancelAnimationFrame(voiceRafRef.current);
        ctx.close().catch(() => undefined);
        stream.getTracks().forEach((t) => t.stop());
        voiceStreamRef.current = null;
        const durationSec = Math.max(1, Math.round((Date.now() - voiceStartRef.current) / 1000));
        if (voiceChunksRef.current.length > 0) {
          const blob = new Blob(voiceChunksRef.current, { type: mimeType });
          if (blob.size > 128) onSendVoiceNote(blob, durationSec);
        }
        voiceChunksRef.current = [];
      };
      rec.start(250);
      setIsRecordingVoice(true);
    } catch {
      // ignore permission denial gracefully
    }
  };

  const stopVoiceRecording = (discard = false) => {
    if (discard) voiceChunksRef.current = [];
    if (voiceRecorderRef.current && voiceRecorderRef.current.state !== 'inactive') {
      voiceRecorderRef.current.stop();
    }
    setIsRecordingVoice(false);
  };

  // Swipe-right gesture handlers
  const handleTouchStart = (msg: LocalMessage, e: React.TouchEvent) => {
    if (msg.deleted) return;
    const t = e.touches[0];
    if (!t) return;
    swipeStateRef.current = { id: msg.id, startX: t.clientX, startY: t.clientY };
  };

  const handleTouchMove = (msg: LocalMessage, e: React.TouchEvent) => {
    const s = swipeStateRef.current;
    if (!s || s.id !== msg.id) return;
    const t = e.touches[0];
    if (!t) return;
    const dx = t.clientX - s.startX;
    const dy = Math.abs(t.clientY - s.startY);
    if (dx > 8 && dy < 36) {
      const clamped = Math.min(72, dx * 0.75);
      setSwipeOffsets((prev) => ({ ...prev, [msg.id]: clamped }));
    }
  };

  const handleTouchEnd = (msg: LocalMessage) => {
    const off = swipeOffsets[msg.id] || 0;
    if (off >= 46) {
      setReplyTo(msg);
      navigator.vibrate?.(15);
    }
    swipeStateRef.current = null;
    setSwipeOffsets((prev) => {
      const next = { ...prev };
      delete next[msg.id];
      return next;
    });
  };

  // Empty unpaired state
  if (!activePeer) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-6 text-center bg-[#000000] dark:bg-[#000000]">
        <div className="max-w-md w-full rounded-md bg-[#111111] border border-[#242424] p-8 space-y-5">
          <div className="mx-auto h-14 w-14 rounded-md bg-[#1E1E1E]/30 text-[#FFFFFF] dark:text-[#FFFFFF] flex items-center justify-center">
            <Lock className="h-7 w-7" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Pair your second device</h1>
            <p className="mt-2 text-xs text-[#8C8C8C] leading-relaxed">
              Generate a short-lived invite code or enter your partner’s code. Messages, Snaps, media batches, and calls are encrypted directly between your two devices.
            </p>
          </div>
          <div className="flex flex-col gap-2.5">
            <button
              type="button"
              onClick={onOpenPairing}
              className="w-full min-h-[48px] rounded bg-[#1E1E1E] hover:bg-[#262626] text-white text-sm font-medium transition-colors"
            >
              Start pairing
            </button>
            <button
              type="button"
              onClick={onOpenCamera}
              className="w-full min-h-[44px] rounded border border-[#242424] text-xs font-medium hover:bg-[#1A1A1A]"
            >
              Open in-app camera
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[#000000] dark:bg-[#000000]">
      {/* Compact Header */}
      <header className="px-3 sm:px-5 h-14 sm:h-15 border-b border-[#242424] bg-[#080808]/95 backdrop-blur-md flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={onOpenPairing}
          className="flex items-center gap-3 min-w-0 text-left hover:opacity-85 transition-opacity"
        >
          <div
            className="h-9 w-9 rounded-full flex items-center justify-center text-white text-sm font-semibold shrink-0"
            style={{ backgroundColor: activePeer.avatarColor }}
          >
            {activePeer.displayName.slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-semibold truncate">{activePeer.displayName}</span>
              {activePeer.verified && (
                <ShieldCheck className="h-3.5 w-3.5 text-[#FFFFFF] dark:text-[#FFFFFF] shrink-0" />
              )}
            </div>
            <p className="text-[11px] text-neutral-400 dark:text-[#8C8C8C] truncate">
              {!isOnline
                ? 'Offline · queued locally'
                : !wsConnected
                  ? 'Reconnecting relay…'
                  : peerTyping
                    ? 'Typing…'
                    : settings.shareOnlineStatus
                      ? activePeer.online
                        ? 'Online'
                        : activePeer.lastSeenAt
                          ? `Last seen ${formatTimeShort(activePeer.lastSeenAt)}`
                          : 'End-to-end encrypted'
                      : 'End-to-end encrypted'}
            </p>
          </div>
        </button>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => setSearchOpen((s) => !s)}
            aria-label="Search messages"
            className="min-h-[40px] min-w-[40px] rounded flex items-center justify-center text-neutral-400 dark:text-neutral-700 hover:bg-neutral-900 dark:hover:bg-white/5"
          >
            <Search className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => onStartCall('audio')}
            aria-label="Start audio call"
            className="min-h-[40px] min-w-[40px] rounded flex items-center justify-center text-neutral-400 dark:text-neutral-700 hover:bg-neutral-900 dark:hover:bg-white/5"
          >
            <Phone className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => onStartCall('video')}
            aria-label="Start video call"
            className="min-h-[40px] min-w-[40px] rounded flex items-center justify-center text-neutral-400 dark:text-neutral-700 hover:bg-neutral-900 dark:hover:bg-white/5"
          >
            <Video className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Search & starred filter bar */}
      {searchOpen && (
        <div className="px-4 py-2 bg-[#111111] border-b border-[#242424] flex items-center gap-2 shrink-0">
          <Search className="h-4 w-4 text-neutral-400 shrink-0" />
          <input
            type="text"
            autoFocus
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search encrypted local history…"
            className="flex-1 bg-transparent text-xs focus:outline-none min-h-[34px]"
          />
          <button
            type="button"
            onClick={() => setShowStarredOnly((v) => !v)}
            className={`min-h-[32px] px-2.5 rounded-lg text-[11px] font-medium flex items-center gap-1 ${
              showStarredOnly ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'text-neutral-400 hover:bg-neutral-900 dark:hover:bg-white/5'
            }`}
          >
            <Star className={`h-3 w-3 ${showStarredOnly ? 'fill-current' : ''}`} />
            <span>Starred</span>
          </button>
          <button
            type="button"
            onClick={() => { setSearchOpen(false); setSearchQuery(''); setShowStarredOnly(false); }}
            aria-label="Close search"
            className="p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Pinned message bar */}
      {pinnedMessage && (
        <div className="px-4 py-2 bg-neutral-900/90 dark:bg-[#080808] border-b border-[#242424] flex items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Pin className="h-3.5 w-3.5 text-[#FFFFFF] dark:text-[#FFFFFF] shrink-0" />
            <span className="truncate">{pinnedMessage.text || 'Pinned media message'}</span>
          </div>
          <button
            type="button"
            onClick={() => onTogglePin(pinnedMessage.id)}
            aria-label="Unpin message"
            className="text-neutral-400 hover:text-neutral-700 dark:hover:text-white shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Batch transfer progress tray */}
      {activeTransfers.length > 0 && (
        <div className="px-4 py-2.5 bg-[#1A1A1A]/80 dark:bg-[#111111] border-b border-[#333333]/70 dark:border-[#242424] space-y-1.5 shrink-0">
          <div className="flex items-center justify-between text-[11px] font-medium text-[#FFFFFF] dark:text-[#FFFFFF] tabular-nums">
            <span>
              Transferring {activeTransfers.length} encrypted {activeTransfers.length === 1 ? 'item' : 'items'}
            </span>
            <span>
              {formatBytes(activeTransfers.reduce((s, t) => s + t.bytesDone, 0))} / {formatBytes(activeTransfers.reduce((s, t) => s + t.totalBytes, 0))}
            </span>
          </div>
          {activeTransfers.slice(0, 3).map((t) => (
            <div key={t.id} className="flex items-center gap-2 text-[11px]">
              <span className="truncate flex-1 text-neutral-700 dark:text-neutral-700">{t.filename}</span>
              <div className="w-20 h-1.5 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-[#1E1E1E]"
                  style={{ width: `${t.totalBytes ? Math.min(100, (t.bytesDone / t.totalBytes) * 100) : 0}%` }}
                />
              </div>
              <span className="text-[10px] text-neutral-400 capitalize w-16 text-right">{t.status}</span>
              <button
                type="button"
                onClick={() => onCancelTransfer(t.id)}
                aria-label={`Cancel ${t.filename}`}
                className="text-neutral-400 hover:text-rose-500"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Message stream */}
      <div className="flex-1 overflow-y-auto px-3 sm:px-5 py-4 space-y-2">
        {visibleMessages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 text-xs text-neutral-400 dark:text-[#8C8C8C] max-w-xs mx-auto">
            <Lock className="h-8 w-8 text-neutral-700 dark:text-neutral-700 mb-3" />
            <p className="font-medium text-neutral-700 dark:text-neutral-700">End-to-end encrypted conversation</p>
            <p className="mt-1 leading-relaxed">
              Messages and media are encrypted on this device before leaving for the relay. Swipe right on any message to reply.
            </p>
          </div>
        ) : (
          visibleMessages.map((msg, i) => {
            const prev = visibleMessages[i - 1];
            const showDate =
              !prev || new Date(prev.createdAt).toDateString() !== new Date(msg.createdAt).toDateString();
            const swipeX = swipeOffsets[msg.id] || 0;
            const reactionEntries = Object.entries(msg.reactions || {}).filter(([, ids]) => ids.length > 0);
            const menuOpen = activeMenuMsgId === msg.id;

            return (
              <React.Fragment key={msg.id}>
                {showDate && (
                  <div className="py-2 text-center">
                    <span className="text-[11px] font-medium text-neutral-400 dark:text-[#8C8C8C]">
                      {formatDateSeparator(msg.createdAt)}
                    </span>
                  </div>
                )}

                {msg.kind === 'call_event' && msg.callSummary ? (
                  <div className="py-1.5 flex justify-center">
                    <div className="text-xs text-neutral-400 dark:text-[#8C8C8C] flex items-center gap-1.5 tabular-nums">
                      {msg.callSummary.callType === 'video' ? <Video className="h-3.5 w-3.5" /> : <Phone className="h-3.5 w-3.5" />}
                      <span className="capitalize">{msg.callSummary.callType} call · {msg.callSummary.outcome}</span>
                      {msg.callSummary.durationSec > 0 && <span>· {formatDuration(msg.callSummary.durationSec)}</span>}
                    </div>
                  </div>
                ) : (
                  <div
                    className={`group flex flex-col ${msg.isMine ? 'items-end' : 'items-start'} relative`}
                    onTouchStart={(e) => handleTouchStart(msg, e)}
                    onTouchMove={(e) => handleTouchMove(msg, e)}
                    onTouchEnd={() => handleTouchEnd(msg)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setActiveMenuMsgId(menuOpen ? null : msg.id);
                    }}
                  >
                    {swipeX > 10 && (
                      <div
                        className="absolute left-2 top-1/2 -translate-y-1/2 text-[#FFFFFF] dark:text-[#FFFFFF]"
                        style={{ opacity: Math.min(1, swipeX / 46) }}
                      >
                        <Reply className="h-4 w-4" />
                      </div>
                    )}

                    <div
                      className={`flex items-end gap-1.5 max-w-[85%] sm:max-w-[70%] transition-transform ${
                        swipeX ? 'duration-0' : 'duration-150'
                      }`}
                      style={{ transform: swipeX ? `translateX(${swipeX}px)` : undefined }}
                    >
                      {msg.isMine && !msg.deleted && (
                        <button
                          type="button"
                          onClick={() => setActiveMenuMsgId(menuOpen ? null : msg.id)}
                          aria-label="Message actions"
                          className="opacity-0 group-hover:opacity-100 focus:opacity-100 min-h-[30px] min-w-[30px] rounded-lg flex items-center justify-center text-neutral-400 hover:bg-neutral-800/70 dark:hover:bg-white/10 transition-opacity"
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </button>
                      )}

                      <div
                        className={`rounded-md px-3.5 py-2.5 text-sm leading-relaxed space-y-1.5 ${
                          msg.deleted
                            ? 'bg-neutral-900 dark:bg-[#111111] text-neutral-400 italic border border-neutral-800/60 dark:border-[#242424]'
                            : msg.isMine
                              ? 'mono-bubble text-white border border-[#FFFFFF]/20'
                              : 'bg-[#111111] text-[#FFFFFF] border border-neutral-800/80 dark:border-[#242424]'
                        }`}
                      >
                        {/* Reply quote */}
                        {msg.replyPreview && !msg.deleted && (
                          <div
                            className={`rounded-lg px-2.5 py-1.5 text-xs ${
                              msg.isMine ? 'bg-black/15 text-white/90' : 'bg-neutral-900 dark:bg-[#000000] text-neutral-400 dark:text-neutral-700'
                            }`}
                          >
                            <p className="font-semibold text-[11px] opacity-85">{msg.replySenderName || 'Reply'}</p>
                            <p className="truncate">{msg.replyPreview}</p>
                          </div>
                        )}

                        {/* Attachments / batch */}
                        {!msg.deleted && msg.attachments && msg.attachments.length > 0 && (
                          <div className={msg.attachments.length > 1 ? 'grid grid-cols-2 gap-1.5' : 'space-y-1.5'}>
                            {msg.attachments.map((att) => {
                              const viewOnceHidden = Boolean(att.viewOnce && !msg.isMine && !msg.viewedAt);
                              const viewOnceExpired = Boolean(att.viewOnce && !msg.isMine && msg.viewedAt);
                              return viewOnceExpired ? (
                                <div key={att.mediaId} className="text-xs italic opacity-70 py-1 px-2 flex items-center gap-1.5">
                                  <Eye className="h-3.5 w-3.5" />
                                  <span>Opened</span>
                                </div>
                              ) : (
                                <MessageThumbPreview
                                  key={att.mediaId}
                                  att={att}
                                  isViewOnceHidden={viewOnceHidden}
                                  onOpen={() => onOpenAttachment(att, msg)}
                                  onSave={() => onSaveAttachment(att)}
                                />
                              );
                            })}
                          </div>
                        )}

                        {/* Text body */}
                        {msg.deleted ? (
                          <p className="text-xs">This message was deleted</p>
                        ) : msg.text ? (
                          <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                        ) : null}

                        {/* Footer metadata: time, edited, star, timer, ticks */}
                        <div
                          className={`flex items-center justify-end gap-1.5 text-[10px] tabular-nums ${
                            msg.isMine && !msg.deleted ? 'text-white/75' : 'text-neutral-400'
                          }`}
                        >
                          {msg.pinned && <Pin className="h-2.5 w-2.5" />}
                          {msg.starred && <Star className="h-2.5 w-2.5 fill-current" />}
                          {msg.expiresAt && <Timer className="h-2.5 w-2.5" />}
                          {msg.editedAt && <span>Edited</span>}
                          <span>{formatTimeShort(msg.createdAt)}</span>
                          {msg.isMine && !msg.deleted && (
                            msg.deliveryState === 'read' ? (
                              <CheckCheck className="h-3 w-3 text-[#FFFFFF]" />
                            ) : msg.deliveryState === 'delivered' ? (
                              <CheckCheck className="h-3 w-3" />
                            ) : msg.deliveryState === 'sent' ? (
                              <Check className="h-3 w-3" />
                            ) : msg.deliveryState === 'failed' ? (
                              <button
                                type="button"
                                onClick={() => onRetryMessage(msg.id)}
                                className="inline-flex items-center gap-0.5 text-amber-200 underline"
                              >
                                <RotateCw className="h-2.5 w-2.5" />
                                <span>Retry</span>
                              </button>
                            ) : (
                              <Clock className="h-2.5 w-2.5" />
                            )
                          )}
                        </div>
                      </div>

                      {!msg.isMine && !msg.deleted && (
                        <button
                          type="button"
                          onClick={() => setActiveMenuMsgId(menuOpen ? null : msg.id)}
                          aria-label="Message actions"
                          className="opacity-0 group-hover:opacity-100 focus:opacity-100 min-h-[30px] min-w-[30px] rounded-lg flex items-center justify-center text-neutral-400 hover:bg-neutral-800/70 dark:hover:bg-white/10 transition-opacity"
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </button>
                      )}
                    </div>

                    {/* Reactions row */}
                    {reactionEntries.length > 0 && (
                      <div className="mt-1 flex items-center gap-1 px-1">
                        {reactionEntries.map(([emoji, ids]) => (
                          <button
                            key={emoji}
                            type="button"
                            onClick={() => onToggleReaction(msg.id, emoji)}
                            className="rounded-full bg-[#111111] border border-[#242424] px-2 py-0.5 text-xs flex items-center gap-1 shadow-xs"
                          >
                            <span>{emoji}</span>
                            {ids.length > 1 && <span className="text-[10px] tabular-nums">{ids.length}</span>}
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Context action menu */}
                    {menuOpen && !msg.deleted && (
                      <div className={`mt-1.5 z-20 rounded-md bg-[#111111] border border-[#242424] shadow-xl p-2 space-y-1 min-w-[210px]`}>
                        <div className="flex items-center justify-between px-1 pb-1.5 border-b border-[#242424]">
                          {REACTIONS.map((emoji) => (
                            <button
                              key={emoji}
                              type="button"
                              onClick={() => { onToggleReaction(msg.id, emoji); setActiveMenuMsgId(null); }}
                              className="h-8 w-8 rounded-lg hover:bg-neutral-900 dark:hover:bg-white/10 text-base"
                            >
                              {emoji}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => { setReplyTo(msg); setActiveMenuMsgId(null); }}
                          className="w-full min-h-[34px] px-2.5 rounded-lg hover:bg-neutral-900 dark:hover:bg-white/5 text-xs flex items-center gap-2"
                        >
                          <Reply className="h-3.5 w-3.5" /> Reply
                        </button>
                        <button
                          type="button"
                          onClick={() => { onToggleStar(msg.id); setActiveMenuMsgId(null); }}
                          className="w-full min-h-[34px] px-2.5 rounded-lg hover:bg-neutral-900 dark:hover:bg-white/5 text-xs flex items-center gap-2"
                        >
                          <Star className="h-3.5 w-3.5" /> {msg.starred ? 'Unstar' : 'Star message'}
                        </button>
                        <button
                          type="button"
                          onClick={() => { onTogglePin(msg.id); setActiveMenuMsgId(null); }}
                          className="w-full min-h-[34px] px-2.5 rounded-lg hover:bg-neutral-900 dark:hover:bg-white/5 text-xs flex items-center gap-2"
                        >
                          <Pin className="h-3.5 w-3.5" /> {msg.pinned ? 'Unpin' : 'Pin message'}
                        </button>
                        {msg.text && (
                          <button
                            type="button"
                            onClick={() => { navigator.clipboard.writeText(msg.text).catch(() => undefined); setActiveMenuMsgId(null); }}
                            className="w-full min-h-[34px] px-2.5 rounded-lg hover:bg-neutral-900 dark:hover:bg-white/5 text-xs flex items-center gap-2"
                          >
                            <Copy className="h-3.5 w-3.5" /> Copy text
                          </button>
                        )}
                        {msg.isMine && msg.kind === 'text' && (
                          <button
                            type="button"
                            onClick={() => { setEditingMsg(msg); setDraft(msg.text); setActiveMenuMsgId(null); }}
                            className="w-full min-h-[34px] px-2.5 rounded-lg hover:bg-neutral-900 dark:hover:bg-white/5 text-xs flex items-center gap-2"
                          >
                            <Edit3 className="h-3.5 w-3.5" /> Edit
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => { onDeleteMessage(msg.id, msg.isMine); setActiveMenuMsgId(null); }}
                          className="w-full min-h-[34px] px-2.5 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 dark:text-rose-400 text-xs flex items-center gap-2"
                        >
                          <Trash2 className="h-3.5 w-3.5" /> {msg.isMine ? 'Delete for both' : 'Delete locally'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </React.Fragment>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      {/* Staged batch media tray */}
      {stagedFiles.length > 0 && (
        <div className="px-4 py-3 bg-[#111111] border-t border-[#242424] space-y-2.5 shrink-0">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium tabular-nums">
              {stagedFiles.length} {stagedFiles.length === 1 ? 'file' : 'files'} selected · {formatBytes(stagedFiles.reduce((s, f) => s + f.size, 0))}
            </span>
            <button
              type="button"
              onClick={() => setStagedFiles([])}
              className="text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
            >
              Clear
            </button>
          </div>
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
            {stagedFiles.map((f, i) => (
              <div
                key={`${f.name}-${i}`}
                className="shrink-0 rounded bg-neutral-900 dark:bg-[#000000] px-3 py-1.5 text-[11px] flex items-center gap-1.5 max-w-[160px]"
              >
                <span className="truncate">{f.name}</span>
                <button
                  type="button"
                  onClick={() => setStagedFiles((prev) => prev.filter((_, idx) => idx !== i))}
                  className="text-neutral-400 hover:text-rose-500"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-3 text-xs">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={stagedAsSnap}
                onChange={(e) => setStagedAsSnap(e.target.checked)}
                className="accent-[#FFFFFF]"
              />
              <span>Send as Snap</span>
            </label>
            {stagedAsSnap && (
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={stagedViewOnce}
                  onChange={(e) => setStagedViewOnce(e.target.checked)}
                  className="accent-[#FFFFFF]"
                />
                <span>View once</span>
              </label>
            )}
          </div>
        </div>
      )}

      {/* Reply / Edit preview banner */}
      {(replyTo || editingMsg) && (
        <div className="px-4 py-2 bg-neutral-900 dark:bg-[#080808] border-t border-[#242424] flex items-center justify-between gap-2 text-xs shrink-0">
          <div className="min-w-0">
            <p className="font-medium text-[#FFFFFF] dark:text-[#FFFFFF]">
              {editingMsg ? 'Editing message' : `Replying to ${replyTo?.isMine ? 'yourself' : activePeer.displayName}`}
            </p>
            <p className="truncate text-[#8C8C8C]">
              {(editingMsg ?? replyTo)?.text || 'Media attachment'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => { setReplyTo(null); setEditingMsg(null); if (editingMsg) setDraft(''); }}
            aria-label="Cancel reply or edit"
            className="text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Disappearing timer popover */}
      {showTimerPicker && (
        <div className="px-4 py-2 bg-[#111111] border-t border-[#242424] flex items-center gap-2 text-xs shrink-0 overflow-x-auto no-scrollbar">
          <span className="text-neutral-400 whitespace-nowrap">Disappearing timer:</span>
          {DISAPPEAR_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                onUpdateSettings({ defaultDisappearMs: opt.value });
                setShowTimerPicker(false);
              }}
              className={`min-h-[32px] px-3 rounded-lg font-medium whitespace-nowrap ${
                settings.defaultDisappearMs === opt.value
                  ? 'bg-[#1E1E1E] text-white'
                  : 'bg-neutral-900 dark:bg-[#000000] text-neutral-400 dark:text-neutral-700'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      {/* Composer */}
      <div className="px-3 sm:px-4 py-2.5 bg-[#111111] border-t border-[#242424] shrink-0">
        {isRecordingVoice ? (
          <div className="flex items-center gap-3 min-h-[44px]">
            <button
              type="button"
              onClick={() => stopVoiceRecording(true)}
              aria-label="Discard voice note"
              className="min-h-[40px] min-w-[40px] rounded-full text-neutral-400 hover:bg-neutral-900 dark:hover:bg-white/5 flex items-center justify-center"
            >
              <Trash2 className="h-4 w-4" />
            </button>
            <div className="flex-1 flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-rose-500 animate-pulse shrink-0" />
              <span className="text-xs font-mono tabular-nums w-10">{formatDuration(voiceSec)}</span>
              <div className="flex-1 flex items-center gap-0.5 h-7">
                {voiceLevels.map((lvl, idx) => (
                  <span
                    key={idx}
                    className="flex-1 rounded-full bg-[#1E1E1E] transition-all duration-75"
                    style={{ height: `${lvl}%` }}
                  />
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => stopVoiceRecording(false)}
              aria-label="Send voice note"
              className="min-h-[42px] px-4 rounded bg-[#1E1E1E] text-white text-xs font-medium flex items-center gap-1.5"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              <span>Send</span>
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,video/*,audio/*,.pdf,.txt,.doc,.docx,.csv,.zip"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  setStagedFiles((prev) => [...prev, ...Array.from(e.target.files!)]);
                }
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              aria-label="Attach files"
              className="min-h-[42px] min-w-[40px] rounded flex items-center justify-center text-neutral-400 dark:text-neutral-700 hover:bg-neutral-900 dark:hover:bg-white/5 shrink-0"
            >
              <Paperclip className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={onOpenCamera}
              aria-label="Open camera"
              className="min-h-[42px] min-w-[40px] rounded flex items-center justify-center text-neutral-400 dark:text-neutral-700 hover:bg-neutral-900 dark:hover:bg-white/5 shrink-0"
            >
              <Camera className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => setShowTimerPicker((v) => !v)}
              aria-label="Disappearing message timer"
              className={`min-h-[42px] min-w-[36px] rounded flex items-center justify-center hover:bg-neutral-900 dark:hover:bg-white/5 shrink-0 ${
                settings.defaultDisappearMs > 0 ? 'text-[#FFFFFF] dark:text-[#FFFFFF]' : 'text-neutral-400'
              }`}
            >
              <Timer className="h-4 w-4" />
            </button>

            <input
              type="text"
              value={draft}
              onChange={(e) => handleDraftChange(e.target.value)}
              placeholder={stagedFiles.length > 0 ? 'Add a caption…' : 'Message'}
              className="flex-1 min-h-[42px] rounded bg-neutral-900 dark:bg-[#000000] px-3.5 text-sm border border-transparent focus:border-[#FFFFFF] focus:outline-none min-w-0"
            />

            {draft.trim() || stagedFiles.length > 0 ? (
              <button
                type="submit"
                aria-label="Send message"
                className="min-h-[42px] min-w-[42px] rounded bg-[#1E1E1E] hover:bg-[#262626] text-white flex items-center justify-center shrink-0 transition-colors"
              >
                <Send className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={startVoiceRecording}
                aria-label="Record voice note"
                className="min-h-[42px] min-w-[42px] rounded bg-neutral-900 dark:bg-[#000000] hover:bg-neutral-800 dark:hover:bg-white/10 text-neutral-700 dark:text-neutral-800 flex items-center justify-center shrink-0"
              >
                <Mic className="h-4 w-4" />
              </button>
            )}
          </form>
        )}
      </div>
    </div>
  );
};
