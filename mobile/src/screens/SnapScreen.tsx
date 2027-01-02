import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Pressable,
  StyleSheet,
  Text,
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
  Flashlight,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Square,
} from 'lucide-react-native';
import { persistMediaToVault } from '../core/media';
import { generateId, saveMediaItem } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

interface SnapScreenProps {
  onSavedToVault?: () => void;
  onSendToChat?: (uri: string, kind: 'photo' | 'video') => void;
}

function RecordedVideoPreview({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = true;
    p.play();
  });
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
  const cameraRef = useRef<CameraView | null>(null);
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const busyRef = useRef(false);
  const [camPerm, requestCamPerm] = useCameraPermissions();
  const [micPerm, requestMicPerm] = useMicrophonePermissions();
  const [facing, setFacing] = useState<CameraType>('back');
  const [flash, setFlash] = useState<FlashMode>('off');
  const [mode, setMode] = useState<'picture' | 'video'>('picture');
  const [isRecording, setIsRecording] = useState(false);
  const [recSec, setRecSec] = useState(0);
  const [camReady, setCamReady] = useState(false);
  const [captured, setCaptured] = useState<{ uri: string; kind: 'photo' | 'video' } | null>(null);

  useEffect(() => {
    if (!isFocused) {
      setCamReady(false);
    }
  }, [isFocused]);

  useEffect(() => {
    if (!isFocused && isRecording) {
      cameraRef.current?.stopRecording();
      setIsRecording(false);
    }
  }, [isFocused, isRecording]);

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
    return (
      <View style={[styles.permissionWrap, { paddingTop: insets.top }]}>
        <View style={styles.permissionCard}>
          <View style={styles.permissionIcon}>
            <Camera size={24} color={colors.textPrimary} />
          </View>
          <Text style={styles.permissionTitle}>Camera access needed</Text>
          <Text style={styles.permissionBody}>
            Allow camera access to capture private photos and videos directly inside Cove.
          </Text>
          <Pressable
            onPress={requestCamPerm}
            style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.primaryBtnText}>Enable Camera</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const toggleFacing = () => {
    if (isRecording) return;
    Haptics.selectionAsync().catch(() => {});
    setFacing((prev) => (prev === 'back' ? 'front' : 'back'));
  };

  const toggleFlash = () => {
    Haptics.selectionAsync().catch(() => {});
    setFlash((prev) => (prev === 'off' ? 'on' : 'off'));
  };

  const handleCapture = async () => {
    if (!cameraRef.current) return;
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});

    if (mode === 'picture') {
      try {
        const photo = await cameraRef.current.takePictureAsync({ quality: 0.72 });
        if (photo?.uri) setCaptured({ uri: photo.uri, kind: 'photo' });
      } catch (err) {
        Alert.alert('Camera error', err instanceof Error ? err.message : 'Could not take photo.');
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
        Alert.alert('Microphone needed', 'Allow microphone access to record video with audio.');
        return;
      }
    }

    try {
      setIsRecording(true);
      const video = await cameraRef.current.recordAsync({ maxDuration: 30 });
      setIsRecording(false);
      if (video?.uri) setCaptured({ uri: video.uri, kind: 'video' });
    } catch (err) {
      setIsRecording(false);
      Alert.alert('Recording error', err instanceof Error ? err.message : 'Could not record video.');
    }
  };

  const persistCapture = async (saved: boolean, direction: 'local' | 'sent') => {
    if (!captured) return null;
    const id = await generateId('media');
    const mimeType = captured.kind === 'photo' ? 'image/jpeg' : 'video/mp4';
    const stored = await persistMediaToVault(captured.uri, id, captured.kind, mimeType);
    await saveMediaItem({
      id,
      kind: captured.kind,
      uri: stored.uri,
      title: `Snap ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      mimeType,
      sizeBytes: stored.sizeBytes,
      saved,
      favourite: false,
      source: 'snap',
      direction,
      encrypted: stored.encrypted,
      createdAt: Date.now(),
    });
    return { uri: stored.uri, kind: captured.kind };
  };

  const handleSave = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const res = await persistCapture(true, 'local');
      if (!res) return;
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setCaptured(null);
      onSavedToVault?.();
      Alert.alert('Saved', 'Added to your Vault.');
    } catch (err) {
      Alert.alert('Save failed', err instanceof Error ? err.message : 'Could not save capture.');
    } finally {
      busyRef.current = false;
    }
  };

  const handleSend = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const res = await persistCapture(false, 'sent');
      if (!res) return;
      setCaptured(null);
      onSendToChat?.(res.uri, res.kind);
    } catch (err) {
      Alert.alert('Send failed', err instanceof Error ? err.message : 'Could not prepare capture.');
    } finally {
      busyRef.current = false;
    }
  };

  if (captured) {
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        <View style={styles.previewWrap}>
          {captured.kind === 'photo' ? (
            <Image source={{ uri: captured.uri }} style={styles.previewMedia} resizeMode="cover" />
          ) : (
            <RecordedVideoPreview uri={captured.uri} />
          )}
        </View>

        <View style={[styles.previewActions, { paddingBottom: Math.max(insets.bottom, spacing.lg) }]}>
          <Pressable
            onPress={() => setCaptured(null)}
            style={({ pressed }) => [styles.secondaryAction, pressed && styles.pressed]}
          >
            <RotateCcw size={17} color={colors.textPrimary} />
            <Text style={styles.secondaryLabel}>Retake</Text>
          </Pressable>
          <Pressable
            onPress={handleSave}
            style={({ pressed }) => [styles.secondaryAction, pressed && styles.pressed]}
          >
            <Save size={17} color={colors.textPrimary} />
            <Text style={styles.secondaryLabel}>Vault</Text>
          </Pressable>
          <Pressable
            onPress={handleSend}
            style={({ pressed }) => [styles.primaryAction, pressed && styles.pressed]}
          >
            <Send size={17} color={colors.accentText} />
            <Text style={styles.primaryLabel}>Send</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* Unmount CameraView when leaving Snap tab so WebRTC video calls can acquire the camera */}
      {isFocused ? (
        <>
          <CameraView
            ref={cameraRef}
            style={StyleSheet.absoluteFill}
            facing={facing}
            flash={flash}
            enableTorch={mode === 'video' && flash === 'on'}
            mode={mode}
            onCameraReady={() => setCamReady(true)}
          />
          {!camReady && (
            <View style={styles.cameraPaused}>
              <ActivityIndicator size="small" color={colors.accent} />
            </View>
          )}
        </>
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
            onPress={() => setMode('picture')}
            style={[styles.modeBtn, mode === 'picture' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeText, mode === 'picture' && styles.modeTextActive]}>PHOTO</Text>
          </Pressable>
          <Pressable
            disabled={isRecording}
            onPress={() => setMode('video')}
            style={[styles.modeBtn, mode === 'video' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeText, mode === 'video' && styles.modeTextActive]}>VIDEO</Text>
          </Pressable>
        </View>

        <Pressable
          onPress={handleCapture}
          style={({ pressed }) => [styles.shutterOuter, pressed && styles.pressed]}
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
  },
  permissionWrap: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  permissionCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.xxl,
    alignItems: 'center',
  },
  permissionIcon: {
    width: 54,
    height: 54,
    borderRadius: radius.sm,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.lg,
  },
  permissionTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  permissionBody: {
    fontSize: 12,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xs,
    marginBottom: spacing.xl,
    lineHeight: 18,
  },
  primaryBtn: {
    backgroundColor: colors.accent,
    borderRadius: radius.full,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  primaryBtnText: {
    color: colors.accentText,
    fontWeight: '700',
    fontSize: 13,
    letterSpacing: 0.2,
  },
  topControls: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.glass,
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
    color: colors.textPrimary,
    fontWeight: '700',
    letterSpacing: 0.8,
    fontVariant: ['tabular-nums'],
  },
  topBtns: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  roundBtn: {
    width: 42,
    height: 42,
    borderRadius: radius.full,
    backgroundColor: colors.glass,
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
    opacity: 0.4,
  },
  bottomControls: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    gap: spacing.lg,
  },
  modeSwitcher: {
    flexDirection: 'row',
    backgroundColor: colors.glass,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    padding: 3,
    gap: 2,
  },
  modeBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: 7,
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
    borderWidth: 3,
    borderColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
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
    backgroundColor: colors.danger,
  },
  previewWrap: {
    flex: 1,
    margin: spacing.lg,
    borderRadius: radius.md,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.card,
  },
  previewMedia: {
    width: '100%',
    height: '100%',
  },
  previewActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  secondaryAction: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingVertical: spacing.md,
  },
  primaryAction: {
    flex: 1.2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.accent,
    borderRadius: radius.full,
    paddingVertical: spacing.md,
  },
  secondaryLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  primaryLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accentText,
  },
  pressed: {
    opacity: 0.78,
  },
});
