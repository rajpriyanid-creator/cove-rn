/**
 * Phase 3 hardened Camera screen:
 * - Resets camReady on facing/mode switch
 * - Handles onMountError cleanly with retry UI
 * - AppState listener unmounts camera when app backgrounds
 * - Prevents recordAsync resolving into preview after tab blur
 * - Photo compression (1600px JPEG 0.78) + disk space check
 * - Keep (default) vs 24-hour moment selector when sending Snaps
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Image,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  CameraType,
  CameraView,
  FlashMode,
  useCameraPermissions,
  useMicrophonePermissions,
} from 'expo-camera';
import { useVideoPlayer, VideoView } from 'expo-video';
import * as Haptics from 'expo-haptics';
import {
  Camera,
  Clock,
  Flashlight,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Square,
} from 'lucide-react-native';
import { coveAlert } from '../components/CoveDialog';
import { compressPhotoForSend, persistMediaToVault } from '../core/media';
import { generateId, saveMediaItem } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

interface SnapScreenProps {
  onSavedToVault?: () => void;
  onSendToChat?: (uri: string, kind: 'photo' | 'video', isMoment?: boolean, caption?: string) => void;
}

function RecordedVideoPreview({ uri, active }: { uri: string; active: boolean }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = true;
    if (active) p.play();
  });
  useEffect(() => {
    if (!active) player.pause();
    else player.play();
  }, [active, player]);
  return <VideoView player={player} style={styles.previewMedia} nativeControls contentFit="cover" />;
}

function formatRecTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function SnapScreen({ onSavedToVault, onSendToChat }: SnapScreenProps) {
  const insets = useSafeAreaInsets();
  const isFocused = useIsFocused();
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const cameraRef = useRef<CameraView | null>(null);
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const busyRef = useRef(false);
  const captureBusyRef = useRef(false);
  const [camPerm, requestCamPerm] = useCameraPermissions();
  const [micPerm, requestMicPerm] = useMicrophonePermissions();
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  const [facing, setFacing] = useState<CameraType>('back');
  const [flash, setFlash] = useState<FlashMode>('off');
  const [mode, setMode] = useState<'picture' | 'video'>('picture');
  const [isRecording, setIsRecording] = useState(false);
  const [recSec, setRecSec] = useState(0);
  const [camReady, setCamReady] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);
  const [isMoment, setIsMoment] = useState(false);
  const [hdMode, setHdMode] = useState(false);
  const [caption, setCaption] = useState('');
  const [captured, setCaptured] = useState<{ uri: string; kind: 'photo' | 'video' } | null>(null);

  const cameraActive = isFocused && appActive;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
      if (next !== 'active') {
        setCamReady(false);
        if (cameraRef.current) {
          try {
            cameraRef.current.stopRecording();
          } catch {}
        }
        setIsRecording(false);
      }
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!cameraActive) {
      setCamReady(false);
      if (isRecording) {
        try {
          cameraRef.current?.stopRecording();
        } catch {}
        setIsRecording(false);
      }
    }
  }, [cameraActive, isRecording]);

  useEffect(() => {
    if (isRecording) {
      setRecSec(0);
      recTimerRef.current = setInterval(() => setRecSec((s) => s + 1), 1000);
    } else if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    return () => {
      if (recTimerRef.current) clearInterval(recTimerRef.current);
    };
  }, [isRecording]);

  if (!camPerm) return <View style={styles.container} />;

  if (!camPerm.granted) {
    const permanentlyDenied = camPerm.canAskAgain === false;
    return (
      <View style={[styles.permissionWrap, { paddingTop: insets.top }]}>
        <View style={styles.permissionCard}>
          <View style={styles.permissionIcon}>
            <Camera size={24} color={colors.textPrimary} />
          </View>
          <Text style={styles.permissionTitle}>Camera access needed</Text>
          <Text style={styles.permissionBody}>
            {permanentlyDenied
              ? 'Camera permission is disabled. Open Android Settings to enable it for Cove.'
              : 'Allow camera access to capture private photos and videos directly inside Cove.'}
          </Text>
          <Pressable
            onPress={() => (permanentlyDenied ? Linking.openSettings() : requestCamPerm())}
            style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.primaryBtnText}>
              {permanentlyDenied ? 'Open Settings' : 'Enable Camera'}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const toggleFacing = () => {
    if (isRecording) return;
    Haptics.selectionAsync().catch(() => {});
    setCamReady(false);
    setFacing((prev) => (prev === 'back' ? 'front' : 'back'));
  };

  const switchMode = (nextMode: 'picture' | 'video') => {
    if (isRecording || mode === nextMode) return;
    setCamReady(false);
    setMode(nextMode);
  };

  const toggleFlash = () => {
    Haptics.selectionAsync().catch(() => {});
    setFlash((prev) => (prev === 'off' ? 'on' : 'off'));
  };

  const handleCapture = async () => {
    if (!cameraRef.current || !camReady || captureBusyRef.current) return;
    captureBusyRef.current = true;
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});

    try {
      if (mode === 'picture') {
        const photo = await cameraRef.current.takePictureAsync({ quality: 0.78 });
        if (photo?.uri && isFocusedRef.current) {
          setIsMoment(false);
          setHdMode(false);
          setCaption('');
          setCaptured({ uri: photo.uri, kind: 'photo' });
        }
        return;
      }

      if (isRecording) {
        cameraRef.current.stopRecording();
        setIsRecording(false);
        return;
      }

      if (!micPerm?.granted) {
        const req = await requestMicPerm();
        if (!req.granted) {
          coveAlert('Microphone needed', 'Allow microphone access to record video with audio.');
          return;
        }
      }

      setIsRecording(true);
      const video = await cameraRef.current.recordAsync({ maxDuration: 30 });
      setIsRecording(false);
      // Do not open preview if user navigated away or backgrounded while recording
      if (video?.uri && isFocusedRef.current && AppState.currentState === 'active') {
        setIsMoment(false);
        setCaption('');
        setCaptured({ uri: video.uri, kind: 'video' });
      }
    } catch (err) {
      setIsRecording(false);
      coveAlert('Camera error', err instanceof Error ? err.message : 'Capture failed.');
    } finally {
      captureBusyRef.current = false;
    }
  };

  const persistCapture = async (saved: boolean, direction: 'local' | 'sent', asMoment: boolean) => {
    if (!captured) return null;
    const id = await generateId('media');
    const mimeType = captured.kind === 'photo' ? 'image/jpeg' : 'video/mp4';
    const sourceUri =
      captured.kind === 'photo' ? await compressPhotoForSend(captured.uri, hdMode) : captured.uri;
    const stored = await persistMediaToVault(sourceUri, id, captured.kind, mimeType);
    const now = Date.now();
    await saveMediaItem({
      id,
      kind: captured.kind,
      uri: stored.uri,
      title: `${asMoment ? 'Moment' : 'Snap'} ${new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      mimeType,
      sizeBytes: stored.sizeBytes,
      saved: asMoment ? false : saved,
      favourite: false,
      source: 'snap',
      direction,
      encrypted: stored.encrypted,
      openedAt: direction === 'local' ? now : null,
      createdAt: now,
    });
    return { uri: stored.uri, kind: captured.kind };
  };

  const handleSave = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const res = await persistCapture(true, 'local', false);
      if (!res) return;
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setCaptured(null);
      setCaption('');
      onSavedToVault?.();
      coveAlert('Saved', 'Added to your Vault.');
    } catch (err) {
      coveAlert('Save failed', err instanceof Error ? err.message : 'Could not save capture.');
    } finally {
      busyRef.current = false;
    }
  };

  const handleSend = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const res = await persistCapture(false, 'sent', isMoment);
      if (!res) return;
      const sendMoment = isMoment;
      const sendCaption = caption.trim();
      setCaptured(null);
      setCaption('');
      onSendToChat?.(res.uri, res.kind, sendMoment, sendCaption || undefined);
    } catch (err) {
      coveAlert('Send failed', err instanceof Error ? err.message : 'Could not prepare capture.');
    } finally {
      busyRef.current = false;
    }
  };

  if (captured) {
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        {captured.kind === 'photo' ? (
          <Image source={{ uri: captured.uri }} style={styles.previewMedia} resizeMode="cover" />
        ) : (
          <RecordedVideoPreview uri={captured.uri} active={cameraActive} />
        )}

        {/* Feature 7 & 8: Keep (default) or 24-hour Moment */}
        <View style={[styles.momentRow, { top: insets.top + spacing.md }]}>
          <Pressable
            onPress={() => {
              Haptics.selectionAsync().catch(() => {});
              setIsMoment(false);
            }}
            style={[styles.momentChip, !isMoment && styles.momentChipActive]}
          >
            <Save size={13} color={!isMoment ? colors.accentText : colors.textPrimary} />
            <Text style={[styles.momentText, !isMoment && styles.momentTextActive]}>Keep</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              Haptics.selectionAsync().catch(() => {});
              setIsMoment(true);
            }}
            style={[styles.momentChip, isMoment && styles.momentChipActive]}
          >
            <Clock size={13} color={isMoment ? colors.accentText : colors.textPrimary} />
            <Text style={[styles.momentText, isMoment && styles.momentTextActive]}>24h moment</Text>
          </Pressable>
          {captured.kind === 'photo' && (
            <Pressable
              onPress={() => {
                Haptics.selectionAsync().catch(() => {});
                setHdMode((v) => !v);
              }}
              style={[styles.momentChip, hdMode && styles.momentChipActive]}
            >
              <Text style={[styles.momentText, hdMode && styles.momentTextActive]}>HD</Text>
            </Pressable>
          )}
        </View>

        {isMoment && (
          <View style={[styles.momentNotice, { top: insets.top + 60 }]}>
            <Text style={styles.momentNoticeText}>
              Disappears after 24h on both phones. Recipients can still capture with another camera.
            </Text>
          </View>
        )}

        <View style={styles.previewCaptionWrap}>
          <TextInput
            value={caption}
            onChangeText={setCaption}
            placeholder="Add a caption..."
            placeholderTextColor={colors.textMuted}
            style={styles.previewCaptionInput}
            maxLength={300}
          />
        </View>

        <View style={[styles.previewActions, { paddingBottom: spacing.xl }]}>
          <Pressable
            onPress={() => setCaptured(null)}
            style={({ pressed }) => [styles.actionBtn, pressed && styles.pressed]}
          >
            <RotateCcw size={18} color={colors.textPrimary} />
            <Text style={styles.actionLabel}>Retake</Text>
          </Pressable>
          {!isMoment && (
            <Pressable
              onPress={handleSave}
              style={({ pressed }) => [styles.actionBtn, pressed && styles.pressed]}
            >
              <Save size={18} color={colors.textPrimary} />
              <Text style={styles.actionLabel}>Save</Text>
            </Pressable>
          )}
          <Pressable
            onPress={handleSend}
            style={({ pressed }) => [styles.primaryAction, pressed && styles.pressed]}
          >
            <Send size={17} color={colors.accentText} />
            <Text style={styles.primaryLabel}>{isMoment ? 'Send Moment' : 'Send'}</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {cameraActive && !mountError ? (
        <>
          <CameraView
            ref={cameraRef}
            style={StyleSheet.absoluteFill}
            facing={facing}
            flash={mode === 'picture' ? flash : 'off'}
            enableTorch={mode === 'video' && flash === 'on'}
            mode={mode}
            videoQuality="720p"
            onCameraReady={() => setCamReady(true)}
            onMountError={(e) => setMountError(e?.message || 'Camera unavailable')}
          />
          {!camReady && (
            <View style={styles.cameraPaused}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={styles.cameraLoaderLabel}>Starting camera…</Text>
            </View>
          )}
        </>
      ) : mountError ? (
        <View style={styles.cameraErrorBox}>
          <Text style={styles.permissionTitle}>Camera error</Text>
          <Text style={styles.permissionBody}>{mountError}</Text>
          <Pressable
            onPress={() => {
              setMountError(null);
              setCamReady(false);
            }}
            style={styles.primaryBtn}
          >
            <Text style={styles.primaryBtnText}>Retry</Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.cameraPaused} />
      )}

      <View style={[styles.topControls, { paddingTop: insets.top + spacing.sm }]}>
        <View style={[styles.badge, isRecording && styles.badgeRec]}>
          {isRecording ? (
            <>
              <View style={styles.recDot} />
              <Text style={styles.badgeText}>REC {formatRecTime(recSec)}</Text>
            </>
          ) : (
            <>
              <Lock size={11} color={colors.textPrimary} />
              <Text style={styles.badgeText}>PRIVATE CAMERA</Text>
            </>
          )}
        </View>
        <View style={styles.topBtns}>
          <Pressable onPress={toggleFlash} style={[styles.roundBtn, flash === 'on' && styles.roundBtnActive]}>
            <Flashlight
              size={17}
              color={flash === 'on' ? colors.accentText : colors.textPrimary}
            />
          </Pressable>
          <Pressable
            onPress={toggleFacing}
            disabled={isRecording}
            style={[styles.roundBtn, isRecording && styles.disabledBtn]}
          >
            <RefreshCw size={17} color={colors.textPrimary} />
          </Pressable>
        </View>
      </View>

      <View style={[styles.bottomControls, { paddingBottom: spacing.xl }]}>
        <View style={styles.modeSwitcher}>
          <Pressable
            disabled={isRecording}
            onPress={() => switchMode('picture')}
            style={[styles.modeBtn, mode === 'picture' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeText, mode === 'picture' && styles.modeTextActive]}>PHOTO</Text>
          </Pressable>
          <Pressable
            disabled={isRecording}
            onPress={() => switchMode('video')}
            style={[styles.modeBtn, mode === 'video' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeText, mode === 'video' && styles.modeTextActive]}>VIDEO</Text>
          </Pressable>
        </View>

        <Pressable
          onPress={handleCapture}
          style={({ pressed }) => [styles.shutterOuter, !camReady && styles.disabledBtn, pressed && styles.pressed]}
          accessibilityLabel={mode === 'picture' ? 'Take photo' : 'Record video'}
        >
          <View style={[styles.shutterInner, isRecording && styles.shutterRecording]}>
            {isRecording && <Square size={20} color={colors.textPrimary} fill={colors.textPrimary} />}
          </View>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  cameraPaused: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.bgPrimary,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  cameraLoaderLabel: {
    fontSize: 12,
    color: colors.textSecondary,
    fontWeight: '600',
  },
  previewCaptionWrap: {
    backgroundColor: colors.bgSecondary,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  previewCaptionInput: {
    minHeight: 42,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: spacing.lg,
    color: colors.textPrimary,
    fontSize: 14,
  },
  cameraErrorBox: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.bgPrimary,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xxl,
    gap: spacing.md,
  },
  previewMedia: {
    flex: 1,
    width: '100%',
    backgroundColor: colors.bgPrimary,
  },
  momentRow: {
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    backgroundColor: colors.overlay,
    padding: 4,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  momentChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.full,
  },
  momentChipActive: {
    backgroundColor: colors.accent,
  },
  momentText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  momentTextActive: {
    color: colors.accentText,
  },
  momentNotice: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: '86%',
    backgroundColor: colors.overlay,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  momentNoticeText: {
    fontSize: 11,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  topControls: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.full,
  },
  badgeRec: {
    borderColor: colors.danger,
  },
  recDot: {
    width: 7,
    height: 7,
    borderRadius: radius.full,
    backgroundColor: colors.danger,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  topBtns: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  roundBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.full,
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roundBtnActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  disabledBtn: {
    opacity: 0.45,
  },
  bottomControls: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: 'center',
    gap: spacing.lg,
  },
  modeSwitcher: {
    flexDirection: 'row',
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    padding: 3,
    gap: 3,
  },
  modeBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: 6,
    borderRadius: radius.full,
  },
  modeBtnActive: {
    backgroundColor: colors.accent,
  },
  modeText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textSecondary,
  },
  modeTextActive: {
    color: colors.accentText,
  },
  shutterOuter: {
    width: 76,
    height: 76,
    borderRadius: radius.full,
    borderWidth: 4,
    borderColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  shutterInner: {
    width: 60,
    height: 60,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterRecording: {
    width: 52,
    height: 52,
    backgroundColor: colors.danger,
  },
  previewActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-evenly',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    backgroundColor: colors.bgSecondary,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  actionLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  primaryAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
  },
  primaryLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accentText,
  },
  permissionWrap: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xxl,
  },
  permissionCard: {
    width: '100%',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.xl,
    padding: spacing.xxl,
    alignItems: 'center',
  },
  permissionIcon: {
    width: 52,
    height: 52,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.md,
  },
  permissionTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  permissionBody: {
    fontSize: 12,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xs,
    marginBottom: spacing.lg,
    lineHeight: 18,
  },
  primaryBtn: {
    backgroundColor: colors.accent,
    borderRadius: radius.full,
    paddingHorizontal: spacing.xxl,
    paddingVertical: spacing.md,
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accentText,
  },
  pressed: {
    opacity: 0.78,
  },
});
