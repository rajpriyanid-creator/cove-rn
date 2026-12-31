import React, { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { RTCView } from 'react-native-webrtc';
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  Video,
  VideoOff,
} from 'lucide-react-native';
import { ActiveCallSnapshot, webrtcCallManager } from '../core/webrtc';
import { colors, radius, spacing } from '../theme/colors';

function formatTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const IDLE_CALL: ActiveCallSnapshot = {
  phase: 'idle',
  callId: null,
  peerId: null,
  peerName: 'Contact',
  kind: 'audio',
  direction: 'outgoing',
  muted: false,
  cameraOff: false,
  durationSec: 0,
  localStream: null,
  remoteStream: null,
  remoteStreamRev: 0,
  statusNote: null,
  error: null,
};

/**
 * Isolated call host so 1s call timer ticks NEVER re-render the tab navigator.
 */
export function CallOverlayHost({ onCallEnded }: { onCallEnded?: () => void }) {
  const [call, setCall] = useState<ActiveCallSnapshot>(IDLE_CALL);

  useEffect(() => {
    let prevPhase = 'idle';
    return webrtcCallManager.subscribe((snapshot) => {
      setCall(snapshot);
      if (prevPhase !== 'idle' && snapshot.phase === 'idle') {
        onCallEnded?.();
      }
      prevPhase = snapshot.phase;
    });
  }, [onCallEnded]);

  return <CallOverlay call={call} />;
}

export function CallOverlay({ call }: { call: ActiveCallSnapshot }) {
  const insets = useSafeAreaInsets();
  if (call.phase === 'idle') return null;

  const isVideo = call.kind === 'video';
  const statusLabel =
    call.phase === 'ended'
      ? call.error || 'Call ended'
      : call.statusNote
        ? call.statusNote
        : call.phase === 'ringing'
          ? call.direction === 'incoming'
            ? `Incoming ${isVideo ? 'video' : 'audio'} call`
            : 'Ringing...'
          : call.phase === 'calling'
            ? 'Calling...'
            : call.phase === 'connecting'
              ? 'Connecting...'
              : formatTimer(call.durationSec);

  return (
    <Modal
      visible
      animationType="fade"
      statusBarTranslucent
      transparent={false}
      onRequestClose={() => webrtcCallManager.declineOrHangup()}
    >
      <View
        style={[
          styles.container,
          {
            paddingTop: insets.top + spacing.lg,
            paddingBottom: Math.max(insets.bottom, spacing.xl),
          },
        ]}
      >
        {isVideo && call.remoteStream ? (
          <RTCView
            key={`remote-${call.remoteStreamRev}`}
            streamURL={call.remoteStream.toURL()}
            style={StyleSheet.absoluteFill}
            objectFit="cover"
          />
        ) : null}

        {isVideo && call.localStream && !call.cameraOff ? (
          <View style={[styles.localPreview, { bottom: Math.max(insets.bottom, spacing.xl) + 96 }]}>
            <RTCView
              streamURL={call.localStream.toURL()}
              style={StyleSheet.absoluteFill}
              objectFit="cover"
              mirror
              zOrder={1}
            />
          </View>
        ) : null}

        <View style={styles.topMeta}>
          <Text style={styles.peerName}>{call.peerName}</Text>
          <Text style={[styles.statusText, call.phase === 'ended' && call.error && styles.errorText]}>
            {statusLabel}
          </Text>
        </View>

        {call.phase !== 'ended' && (
          <View style={styles.controls}>
            {call.phase === 'ringing' && call.direction === 'incoming' ? (
              <>
                <Pressable
                  onPress={() => webrtcCallManager.declineOrHangup()}
                  style={({ pressed }) => [styles.endBtn, pressed && styles.pressed]}
                  accessibilityLabel="Decline call"
                >
                  <PhoneOff size={24} color={colors.textPrimary} />
                </Pressable>
                <Pressable
                  onPress={() => webrtcCallManager.acceptIncomingCall()}
                  style={({ pressed }) => [styles.acceptBtn, pressed && styles.pressed]}
                  accessibilityLabel="Accept call"
                >
                  <Phone size={24} color={colors.accentText} />
                </Pressable>
              </>
            ) : (
              <>
                <Pressable
                  onPress={() => webrtcCallManager.toggleMute()}
                  style={({ pressed }) => [
                    styles.ctrlBtn,
                    call.muted && styles.ctrlActive,
                    pressed && styles.pressed,
                  ]}
                  accessibilityLabel="Toggle mute"
                >
                  {call.muted ? (
                    <MicOff size={22} color={colors.accentText} />
                  ) : (
                    <Mic size={22} color={colors.textPrimary} />
                  )}
                </Pressable>

                {isVideo && (
                  <>
                    <Pressable
                      onPress={() => webrtcCallManager.toggleCamera()}
                      style={({ pressed }) => [
                        styles.ctrlBtn,
                        call.cameraOff && styles.ctrlActive,
                        pressed && styles.pressed,
                      ]}
                      accessibilityLabel="Toggle camera"
                    >
                      {call.cameraOff ? (
                        <VideoOff size={22} color={colors.accentText} />
                      ) : (
                        <Video size={22} color={colors.textPrimary} />
                      )}
                    </Pressable>
                    <Pressable
                      onPress={() => webrtcCallManager.flipCamera()}
                      style={({ pressed }) => [styles.ctrlBtn, pressed && styles.pressed]}
                      accessibilityLabel="Switch camera"
                    >
                      <RefreshCw size={20} color={colors.textPrimary} />
                    </Pressable>
                  </>
                )}

                <Pressable
                  onPress={() => webrtcCallManager.declineOrHangup()}
                  style={({ pressed }) => [styles.endBtn, pressed && styles.pressed]}
                  accessibilityLabel="End call"
                >
                  <PhoneOff size={24} color={colors.textPrimary} />
                </Pressable>
              </>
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
    justifyContent: 'space-between',
    paddingHorizontal: spacing.xl,
  },
  topMeta: {
    alignItems: 'center',
    marginTop: spacing.xxl,
    backgroundColor: colors.overlay,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.lg,
    alignSelf: 'center',
    maxWidth: '88%',
  },
  peerName: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: -0.5,
  },
  statusText: {
    fontSize: 13,
    color: colors.textSecondary,
    marginTop: 6,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
  errorText: {
    color: colors.danger,
  },
  localPreview: {
    position: 'absolute',
    right: spacing.lg,
    width: 96,
    height: 136,
    borderRadius: radius.md,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.card,
  },
  controls: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: spacing.lg,
    marginBottom: spacing.lg,
  },
  ctrlBtn: {
    width: 58,
    height: 58,
    borderRadius: radius.full,
    backgroundColor: colors.cardElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctrlActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  endBtn: {
    width: 66,
    height: 66,
    borderRadius: radius.full,
    backgroundColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
  },
  acceptBtn: {
    width: 66,
    height: 66,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.78,
  },
});
