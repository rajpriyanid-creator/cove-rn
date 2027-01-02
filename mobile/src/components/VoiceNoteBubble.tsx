import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Audio, AVPlaybackStatus } from 'expo-av';
import { Pause, Play } from 'lucide-react-native';
import { resolveDecryptedMediaUri } from '../core/media';
import { colors, radius, spacing } from '../theme/colors';

function formatMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Single-active-player coordination across all voice bubbles
let activePlayerId: string | null = null;
let activeStopFn: (() => void) | null = null;
let audioModeReady = false;
let nextPlayerSeq = 0;

export const VoiceNoteBubble = React.memo(function VoiceNoteBubble({
  uri,
  label,
  wide = false,
}: {
  uri: string;
  label?: string;
  wide?: boolean;
}) {
  const playerIdRef = useRef<string>(`vp_${++nextPlayerSeq}`);
  const soundRef = useRef<Audio.Sound | null>(null);
  const [playing, setPlaying] = useState(false);
  const [positionMs, setPositionMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [busy, setBusy] = useState(false);

  const stopLocallyRef = useRef<() => void>(() => {});
  stopLocallyRef.current = () => {
    setPlaying(false);
    soundRef.current?.pauseAsync().catch(() => {});
  };

  useEffect(() => {
    const pid = playerIdRef.current;
    return () => {
      if (activePlayerId === pid) {
        activePlayerId = null;
        activeStopFn = null;
      }
      const s = soundRef.current;
      soundRef.current = null;
      if (s) s.unloadAsync().catch(() => {});
    };
  }, [uri]);

  const onStatus = (status: AVPlaybackStatus) => {
    if (!status.isLoaded) return;
    setPositionMs(status.positionMillis ?? 0);
    setDurationMs(status.durationMillis ?? 0);
    setPlaying(status.isPlaying);
    if (status.didJustFinish) {
      setPlaying(false);
      setPositionMs(0);
      if (activePlayerId === playerIdRef.current) {
        activePlayerId = null;
        activeStopFn = null;
      }
      soundRef.current?.setPositionAsync(0).catch(() => {});
    }
  };

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (!audioModeReady) {
        await Audio.setAudioModeAsync({
          allowsRecordingIOS: false,
          playsInSilentModeIOS: true,
          shouldDuckAndroid: true,
        });
        audioModeReady = true;
      }

      if (playing) {
        await soundRef.current?.pauseAsync();
        if (activePlayerId === playerIdRef.current) {
          activePlayerId = null;
          activeStopFn = null;
        }
      } else {
        if (activePlayerId && activePlayerId !== playerIdRef.current && activeStopFn) {
          activeStopFn();
        }
        activePlayerId = playerIdRef.current;
        activeStopFn = () => stopLocallyRef.current();
        if (!soundRef.current) {
          const playableUri = await resolveDecryptedMediaUri(uri, 'audio', 'audio/m4a');
          const { sound } = await Audio.Sound.createAsync(
            { uri: playableUri },
            { shouldPlay: true },
            onStatus,
          );
          soundRef.current = sound;
        } else {
          await soundRef.current.playAsync();
        }
      }
    } catch {
      const dead = soundRef.current;
      soundRef.current = null;
      if (dead) dead.unloadAsync().catch(() => {});
      if (activePlayerId === playerIdRef.current) {
        activePlayerId = null;
        activeStopFn = null;
      }
      setPlaying(false);
    } finally {
      setBusy(false);
    }
  };

  const progress = durationMs > 0 ? Math.min(1, positionMs / durationMs) : 0;

  return (
    <View style={[styles.wrap, wide && styles.wrapWide]}>
      <Pressable
        onPress={toggle}
        style={({ pressed }) => [styles.playBtn, pressed && styles.pressed]}
        accessibilityLabel={playing ? 'Pause voice message' : 'Play voice message'}
      >
        {playing ? (
          <Pause size={15} color={colors.accentText} fill={colors.accentText} />
        ) : (
          <Play size={15} color={colors.accentText} fill={colors.accentText} />
        )}
      </Pressable>

      <View style={styles.trackArea}>
        <View style={styles.barTrack}>
          <View style={[styles.barFill, { width: `${Math.round(progress * 100)}%` }]} />
        </View>
        <Text style={styles.metaText} numberOfLines={1}>
          {durationMs > 0 ? formatMs(playing ? positionMs : durationMs) : label || 'Voice note'}
        </Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    width: 210,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xs,
  },
  wrapWide: {
    width: '100%',
    maxWidth: 320,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  playBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  trackArea: {
    flex: 1,
    gap: 5,
  },
  barTrack: {
    height: 4,
    borderRadius: radius.full,
    backgroundColor: colors.borderStrong,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    borderRadius: radius.full,
    backgroundColor: colors.accent,
  },
  metaText: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  pressed: {
    opacity: 0.78,
  },
});
