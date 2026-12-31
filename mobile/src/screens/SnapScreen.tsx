import React, { useRef, useState } from 'react';
import {
  Alert,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CameraType, CameraView, FlashMode, useCameraPermissions } from 'expo-camera';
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
  Video,
} from 'lucide-react-native';
import { generateId, saveMediaItem } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

interface SnapScreenProps {
  onSavedToVault?: () => void;
  onSendToChat?: (uri: string, kind: 'photo' | 'video') => void;
}

export function SnapScreen({ onSavedToVault, onSendToChat }: SnapScreenProps) {
  const insets = useSafeAreaInsets();
  const cameraRef = useRef<CameraView | null>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [facing, setFacing] = useState<CameraType>('back');
  const [flash, setFlash] = useState<FlashMode>('off');
  const [mode, setMode] = useState<'picture' | 'video'>('picture');
  const [isRecording, setIsRecording] = useState(false);
  const [captured, setCaptured] = useState<{ uri: string; kind: 'photo' | 'video' } | null>(null);

  if (!permission) {
    return <View style={styles.container} />;
  }

  if (!permission.granted) {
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
            onPress={requestPermission}
            style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.primaryBtnText}>Enable Camera</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const toggleFacing = () => {
    Haptics.selectionAsync();
    setFacing((prev) => (prev === 'back' ? 'front' : 'back'));
  };

  const toggleFlash = () => {
    Haptics.selectionAsync();
    setFlash((prev) => (prev === 'off' ? 'on' : 'off'));
  };

  const handleCapture = async () => {
    if (!cameraRef.current) return;
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    if (mode === 'picture') {
      const photo = await cameraRef.current.takePictureAsync({ quality: 0.85 });
      if (photo?.uri) {
        setCaptured({ uri: photo.uri, kind: 'photo' });
      }
      return;
    }

    if (isRecording) {
      cameraRef.current.stopRecording();
      setIsRecording(false);
      return;
    }

    try {
      setIsRecording(true);
      const video = await cameraRef.current.recordAsync({ maxDuration: 60 });
      setIsRecording(false);
      if (video?.uri) {
        setCaptured({ uri: video.uri, kind: 'video' });
      }
    } catch {
      setIsRecording(false);
    }
  };

  const handleSave = async () => {
    if (!captured) return;
    await saveMediaItem({
      id: await generateId('media'),
      kind: captured.kind,
      uri: captured.uri,
      title: `Snap ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      mimeType: captured.kind === 'photo' ? 'image/jpeg' : 'video/mp4',
      sizeBytes: 0,
      saved: true,
      favourite: false,
      source: 'snap',
      createdAt: Date.now(),
    });
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setCaptured(null);
    onSavedToVault?.();
    Alert.alert('Saved to Vault', 'Your capture is stored locally inside the encrypted Vault index.');
  };

  const handleSend = async () => {
    if (!captured) return;
    await saveMediaItem({
      id: await generateId('media'),
      kind: captured.kind,
      uri: captured.uri,
      title: `Chat Snap ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      mimeType: captured.kind === 'photo' ? 'image/jpeg' : 'video/mp4',
      sizeBytes: 0,
      saved: false,
      favourite: false,
      source: 'snap',
      createdAt: Date.now(),
    });
    const current = captured;
    setCaptured(null);
    onSendToChat?.(current.uri, current.kind);
  };

  if (captured) {
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        <View style={styles.previewWrap}>
          {captured.kind === 'photo' ? (
            <Image source={{ uri: captured.uri }} style={styles.previewMedia} resizeMode="cover" />
          ) : (
            <View style={styles.videoPreviewPlaceholder}>
              <Video size={38} color={colors.textPrimary} />
              <Text style={styles.videoPreviewText}>Video recorded</Text>
              <Text style={styles.videoUriText} numberOfLines={1}>
                {captured.uri}
              </Text>
            </View>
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
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing={facing}
        flash={flash}
        mode={mode}
      />

      <View style={[styles.topControls, { paddingTop: insets.top + spacing.sm }]}>
        <View style={styles.badge}>
          <Lock size={11} color={colors.textPrimary} />
          <Text style={styles.badgeText}>PRIVATE CAMERA</Text>
        </View>
        <View style={styles.topBtns}>
          <Pressable onPress={toggleFlash} style={[styles.roundBtn, flash === 'on' && styles.roundBtnActive]}>
            <Flashlight
              size={17}
              color={flash === 'on' ? colors.accentText : colors.textPrimary}
            />
          </Pressable>
          <Pressable onPress={toggleFacing} style={styles.roundBtn}>
            <RefreshCw size={17} color={colors.textPrimary} />
          </Pressable>
        </View>
      </View>

      <View style={[styles.bottomControls, { paddingBottom: spacing.xl }]}>
        <View style={styles.modeSwitcher}>
          <Pressable
            onPress={() => setMode('picture')}
            style={[styles.modeBtn, mode === 'picture' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeText, mode === 'picture' && styles.modeTextActive]}>
              PHOTO
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setMode('video')}
            style={[styles.modeBtn, mode === 'video' && styles.modeBtnActive]}
          >
            <Text style={[styles.modeText, mode === 'video' && styles.modeTextActive]}>
              VIDEO
            </Text>
          </Pressable>
        </View>

        <Pressable
          onPress={handleCapture}
          style={({ pressed }) => [styles.shutterOuter, pressed && styles.pressed]}
          accessibilityLabel={mode === 'picture' ? 'Take photo' : 'Record video'}
        >
          <View
            style={[
              styles.shutterInner,
              isRecording && styles.shutterRecording,
            ]}
          >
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
    borderRadius: radius.sm,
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
    borderRadius: radius.sm,
  },
  badgeText: {
    fontSize: 10,
    color: colors.textPrimary,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  topBtns: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  roundBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.sm,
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
    borderRadius: radius.sm,
    padding: 3,
    gap: 2,
  },
  modeBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: 6,
    borderRadius: radius.xs,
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
  videoPreviewPlaceholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.sm,
  },
  videoPreviewText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  videoUriText: {
    fontSize: 11,
    color: colors.textSecondary,
    maxWidth: '90%',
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
    borderRadius: radius.sm,
    paddingVertical: spacing.md,
  },
  primaryAction: {
    flex: 1.2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.accent,
    borderRadius: radius.sm,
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
