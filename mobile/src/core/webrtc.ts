/**
 * Production 1:1 WebRTC Call Manager for Cove Android (Phase 2).
 * - E2EE signed signaling (zero plaintext SDP/ICE)
 * - Ringing vibration + incoming/missed call notifications
 * - ICE restart on transient Wi-Fi <-> 4G drops
 * - Deterministic glare tie-break (lexicographically lower deviceId wins)
 * - Minimize support (Android Back minimizes instead of hanging up)
 * - Removed dead local TURN override code (TURN lives strictly on Render)
 */
import { PermissionsAndroid, Platform } from 'react-native';
import {
  mediaDevices,
  MediaStream,
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
} from 'react-native-webrtc';
import {
  dismissIncomingCallNotification,
  showIncomingCallNotification,
  showMissedCallNotification,
  startRingVibration,
  stopRingVibration,
} from './notifications';
import { IceCandidatePayload, relayClient, SignalPayload } from './relay';
import { generateId, loadProfile, loadSettings, saveCall } from './storage';

export type ActiveCallPhase = 'idle' | 'calling' | 'ringing' | 'connecting' | 'connected' | 'ended';

export interface ActiveCallSnapshot {
  phase: ActiveCallPhase;
  callId: string | null;
  peerId: string | null;
  peerName: string;
  kind: 'audio' | 'video';
  direction: 'incoming' | 'outgoing';
  muted: boolean;
  cameraOff: boolean;
  speakerOn: boolean;
  minimized: boolean;
  durationSec: number;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  remoteStreamRev: number;
  statusNote: string | null;
  error: string | null;
}

const IDLE_SNAPSHOT: ActiveCallSnapshot = {
  phase: 'idle',
  callId: null,
  peerId: null,
  peerName: 'Contact',
  kind: 'audio',
  direction: 'outgoing',
  muted: false,
  cameraOff: false,
  speakerOn: false,
  minimized: false,
  durationSec: 0,
  localStream: null,
  remoteStream: null,
  remoteStreamRev: 0,
  statusNote: null,
  error: null,
};

type CallListener = (snapshot: ActiveCallSnapshot) => void;
type SignalSender = (peerId: string, signal: SignalPayload) => Promise<boolean>;

async function requestCallPermissions(kind: 'audio' | 'video'): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  const perms: string[] = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
  if (kind === 'video') perms.push(PermissionsAndroid.PERMISSIONS.CAMERA);
  if (typeof Platform.Version === 'number' && Platform.Version >= 31) {
    perms.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT);
  }
  const results = await PermissionsAndroid.requestMultiple(
    perms as Parameters<typeof PermissionsAndroid.requestMultiple>[0],
  );
  const micOk = results[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] === PermissionsAndroid.RESULTS.GRANTED;
  const camOk =
    kind !== 'video' ||
    results[PermissionsAndroid.PERMISSIONS.CAMERA] === PermissionsAndroid.RESULTS.GRANTED;
  return micOk && camOk;
}

class CoveWebRtcManager {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private pendingOffer: { type: string; sdp: string } | null = null;
  private pendingCandidates: IceCandidatePayload[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private ringTimeout: ReturnType<typeof setTimeout> | null = null;
  private endResetTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshot: ActiveCallSnapshot = { ...IDLE_SNAPSHOT };
  private listeners = new Set<CallListener>();
  private callStartedAt = 0;
  private generation = 0;
  private streamRev = 0;
  private iceRestartAttempted = false;
  private signalSender: SignalSender | null = null;

  setSignalSender(sender: SignalSender): void {
    this.signalSender = sender;
  }

  private async sendSignal(peerId: string, signal: SignalPayload): Promise<boolean> {
    if (!this.signalSender) return false;
    try {
      return await this.signalSender(peerId, signal);
    } catch {
      return false;
    }
  }

  subscribe(listener: CallListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setMinimized(minimized: boolean): void {
    if (this.snapshot.phase === 'idle') return;
    this.emit({ minimized });
  }

  toggleSpeaker(): void {
    // Speaker routing state (native AudioManager hook can be paired with InCallManager)
    this.emit({ speakerOn: !this.snapshot.speakerOn });
  }

  private emit(patch: Partial<ActiveCallSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const l of this.listeners) l(this.snapshot);
  }

  private clearAllTimers(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    if (this.ringTimeout) {
      clearTimeout(this.ringTimeout);
      this.ringTimeout = null;
    }
    if (this.endResetTimer) {
      clearTimeout(this.endResetTimer);
      this.endResetTimer = null;
    }
  }

  private isStale(gen: number, callId: string): boolean {
    return gen !== this.generation || this.snapshot.callId !== callId || this.snapshot.phase === 'idle';
  }

  private async attemptIceRestart(peerId: string, callId: string, gen: number): Promise<void> {
    if (!this.pc || this.iceRestartAttempted || this.isStale(gen, callId)) return;
    this.iceRestartAttempted = true;
    try {
      const offer = await this.pc.createOffer({ iceRestart: true });
      if (this.isStale(gen, callId)) return;
      await this.pc.setLocalDescription(offer);
      await this.sendSignal(peerId, {
        type: 'call:offer',
        callId,
        callType: this.snapshot.kind,
        sdp: { type: offer.type ?? 'offer', sdp: offer.sdp ?? '' },
      });
    } catch {
      // Fallback to disconnect timeout
    }
  }

  private async ensurePeerConnection(peerId: string, callId: string, gen: number): Promise<RTCPeerConnection> {
    const { iceServers, hasTurn } = await relayClient.fetchIceServers();
    if (this.isStale(gen, callId)) {
      throw new Error('Call cancelled');
    }
    const pc = new RTCPeerConnection({ iceServers });

    (pc as unknown as { onicecandidate: (e: { candidate: RTCIceCandidate | null }) => void }).onicecandidate = (e) => {
      const cand = e.candidate;
      if (!cand || !cand.candidate) return;
      this.sendSignal(peerId, {
        type: 'call:ice',
        callId,
        candidate: {
          candidate: cand.candidate,
          sdpMid: cand.sdpMid ?? null,
          sdpMLineIndex: cand.sdpMLineIndex ?? null,
        },
      });
    };

    (pc as unknown as { ontrack: (e: { track?: MediaStreamTrack; streams?: MediaStream[] }) => void }).ontrack = (e) => {
      const incoming = e.streams?.[0];
      if (incoming) {
        this.remoteStream = incoming;
      } else if (e.track) {
        if (!this.remoteStream) {
          this.remoteStream = new MediaStream();
        }
        this.remoteStream.addTrack(e.track);
      }
      this.streamRev += 1;
      this.emit({ remoteStream: this.remoteStream, remoteStreamRev: this.streamRev });
    };

    const handleTransportState = (state: string | undefined, source: 'ice' | 'conn') => {
      if (this.isStale(gen, callId)) return;
      if (state === 'connected' || state === 'completed') {
        this.iceRestartAttempted = false;
        if (this.disconnectTimer) {
          clearTimeout(this.disconnectTimer);
          this.disconnectTimer = null;
        }
        if (this.ringTimeout) {
          clearTimeout(this.ringTimeout);
          this.ringTimeout = null;
        }
        this.startDurationTimer();
        this.emit({ phase: 'connected', statusNote: null });
      } else if (state === 'disconnected') {
        this.emit({ statusNote: 'Reconnecting...' });
        this.attemptIceRestart(peerId, callId, gen).catch(() => {});
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => {
            if (!this.isStale(gen, callId)) {
              this.sendSignal(peerId, { type: 'call:hangup', callId });
              this.finishCall(this.snapshot.durationSec > 0 ? 'completed' : 'missed', 'Connection lost');
            }
          }, 18000);
        }
      } else if (state === 'failed') {
        const msg =
          source === 'ice' && !hasTurn
            ? 'Direct connection blocked by carrier NAT'
            : 'Call connection failed';
        this.sendSignal(peerId, { type: 'call:hangup', callId });
        this.finishCall(this.snapshot.durationSec > 0 ? 'completed' : 'missed', msg);
      }
    };

    (pc as unknown as { oniceconnectionstatechange: () => void }).oniceconnectionstatechange = () => {
      const state = (pc as unknown as { iceConnectionState?: string }).iceConnectionState;
      handleTransportState(state, 'ice');
    };

    (pc as unknown as { onconnectionstatechange: () => void }).onconnectionstatechange = () => {
      const state = (pc as unknown as { connectionState?: string }).connectionState;
      handleTransportState(state, 'conn');
    };

    this.pc = pc;
    return pc;
  }

  private async openLocalMedia(kind: 'audio' | 'video', gen: number, callId: string): Promise<MediaStream> {
    const granted = await requestCallPermissions(kind);
    if (!granted) {
      throw new Error(kind === 'video' ? 'Camera and microphone permissions required' : 'Microphone permission required');
    }
    if (this.isStale(gen, callId)) {
      throw new Error('Call cancelled');
    }
    const stream = (await mediaDevices.getUserMedia({
      audio: true,
      video: kind === 'video' ? { facingMode: 'user', width: 640, height: 480, frameRate: 24 } : false,
    })) as MediaStream;
    if (this.isStale(gen, callId)) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('Call cancelled');
    }
    this.localStream = stream;
    this.emit({ localStream: stream });
    return stream;
  }

  async startOutgoingCall(params: {
    peerId: string;
    peerName: string;
    kind: 'audio' | 'video';
  }): Promise<void> {
    if (this.snapshot.phase !== 'idle') {
      this.setMinimized(false);
      return;
    }
    if (relayClient.connectionState !== 'connected') {
      throw new Error('Offline — wait for server connection before calling.');
    }

    const gen = ++this.generation;
    const callId = await generateId('call');
    this.clearAllTimers();
    this.pendingCandidates = [];
    this.iceRestartAttempted = false;
    this.callStartedAt = Date.now();
    this.emit({
      phase: 'calling',
      callId,
      peerId: params.peerId,
      peerName: params.peerName,
      kind: params.kind,
      direction: 'outgoing',
      muted: false,
      cameraOff: params.kind === 'audio',
      speakerOn: params.kind === 'video',
      minimized: false,
      durationSec: 0,
      statusNote: 'Starting...',
      error: null,
    });

    this.ringTimeout = setTimeout(() => {
      if (!this.isStale(gen, callId) && this.snapshot.phase !== 'connected') {
        this.sendSignal(params.peerId, { type: 'call:hangup', callId });
        this.finishCall('missed', 'No answer');
      }
    }, 45000);

    try {
      const stream = await this.openLocalMedia(params.kind, gen, callId);
      const pc = await this.ensurePeerConnection(params.peerId, callId, gen);
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      const offer = await pc.createOffer({});
      if (this.isStale(gen, callId)) return;
      await pc.setLocalDescription(offer);

      const sent = await this.sendSignal(params.peerId, {
        type: 'call:offer',
        callId,
        callType: params.kind,
        sdp: { type: offer.type ?? 'offer', sdp: offer.sdp ?? '' },
      });
      if (!sent) {
        throw new Error('Could not reach server to place encrypted call');
      }
      this.emit({ statusNote: null });
    } catch (err) {
      if (gen !== this.generation) return;
      await this.finishCall('declined', err instanceof Error ? err.message : 'Unable to start call');
    }
  }

  async handleIncomingSignal(fromDeviceId: string, peerName: string, signal: SignalPayload): Promise<void> {
    if (signal.type === 'call:offer') {
      // Handle ICE restart offer for active call with same callId
      if (
        this.snapshot.phase === 'connected' &&
        this.snapshot.callId === signal.callId &&
        this.snapshot.peerId === fromDeviceId &&
        this.pc
      ) {
        try {
          await this.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          await this.sendSignal(fromDeviceId, {
            type: 'call:answer',
            callId: signal.callId,
            sdp: { type: answer.type ?? 'answer', sdp: answer.sdp ?? '' },
          });
        } catch {}
        return;
      }

      // 2.3 Deterministic glare tie-break when both phones call simultaneously
      if (this.snapshot.phase === 'calling' && this.snapshot.peerId === fromDeviceId) {
        const myProfile = await loadProfile();
        if (myProfile.deviceId < fromDeviceId) {
          // Lower deviceId keeps its outgoing offer; ignore incoming glare
          return;
        }
        // Higher deviceId yields its outgoing attempt and accepts peer's offer
        await this.cleanupMediaOnly();
      } else if (this.snapshot.phase !== 'idle') {
        if (this.snapshot.peerId === fromDeviceId) {
          this.sendSignal(fromDeviceId, { type: 'call:busy', callId: signal.callId });
        }
        return;
      }

      const incomingGen = ++this.generation;
      this.clearAllTimers();
      this.pendingOffer = signal.sdp;
      this.pendingCandidates = [];
      this.iceRestartAttempted = false;
      this.callStartedAt = Date.now();
      this.emit({
        phase: 'ringing',
        callId: signal.callId,
        peerId: fromDeviceId,
        peerName,
        kind: signal.callType,
        direction: 'incoming',
        muted: false,
        cameraOff: signal.callType === 'audio',
        speakerOn: signal.callType === 'video',
        minimized: false,
        durationSec: 0,
        statusNote: null,
        error: null,
      });

      const settings = await loadSettings().catch(() => null);
      const callsMuted =
        Boolean(settings?.muteCallsUntil) &&
        (settings!.muteCallsUntil === -1 || settings!.muteCallsUntil > Date.now());
      if (!callsMuted) {
        startRingVibration();
        showIncomingCallNotification(signal.callId, signal.callType).catch(() => {});
      }

      this.ringTimeout = setTimeout(() => {
        if (!this.isStale(incomingGen, signal.callId) && this.snapshot.phase === 'ringing') {
          showMissedCallNotification(signal.callType).catch(() => {});
          this.finishCall('missed', 'Missed call');
        }
      }, 45000);
      this.sendSignal(fromDeviceId, { type: 'call:ringing', callId: signal.callId });
      return;
    }

    if (signal.callId !== this.snapshot.callId || fromDeviceId !== this.snapshot.peerId) return;

    if (signal.type === 'call:ringing' && this.snapshot.direction === 'outgoing') {
      this.emit({ phase: 'ringing', statusNote: 'Ringing...' });
      return;
    }

    if (
      signal.type === 'call:answer' &&
      this.pc &&
      (this.snapshot.phase === 'calling' ||
        this.snapshot.phase === 'ringing' ||
        (this.snapshot.phase === 'connected' && this.iceRestartAttempted))
    ) {
      try {
        await this.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
        await this.flushCandidates();
        if (this.snapshot.phase !== 'connected') {
          this.emit({ phase: 'connecting', statusNote: 'Connecting media...' });
        }
      } catch {
        this.sendSignal(fromDeviceId, { type: 'call:hangup', callId: signal.callId });
        await this.finishCall('missed', 'Failed to negotiate media');
      }
      return;
    }

    if (signal.type === 'call:ice') {
      const cand = signal.candidate;
      if (!cand || typeof cand.candidate !== 'string' || !cand.candidate) return;
      if (this.pc && this.pc.remoteDescription) {
        await this.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
      } else if (this.pendingCandidates.length < 128) {
        this.pendingCandidates.push(cand);
      }
      return;
    }

    if (signal.type === 'call:decline' || signal.type === 'call:busy') {
      await this.finishCall('declined', signal.type === 'call:busy' ? 'Contact is busy' : 'Call declined');
      return;
    }

    if (signal.type === 'call:hangup') {
      const wasUnansweredIncoming =
        this.snapshot.direction === 'incoming' && this.snapshot.durationSec === 0;
      if (wasUnansweredIncoming) {
        showMissedCallNotification(this.snapshot.kind).catch(() => {});
      }
      await this.finishCall(
        this.snapshot.durationSec > 0 ? 'completed' : 'missed',
        wasUnansweredIncoming ? 'Missed call' : 'Call ended',
      );
    }
  }

  async acceptIncomingCall(): Promise<void> {
    const { peerId, callId, kind } = this.snapshot;
    if (!peerId || !callId || !this.pendingOffer) return;

    stopRingVibration();
    dismissIncomingCallNotification().catch(() => {});

    const gen = this.generation;
    const offer = this.pendingOffer;
    this.pendingOffer = null;
    this.emit({ phase: 'connecting', minimized: false, statusNote: 'Connecting...' });

    try {
      const stream = await this.openLocalMedia(kind, gen, callId);
      const pc = await this.ensurePeerConnection(peerId, callId, gen);
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      await this.flushCandidates();

      const answer = await pc.createAnswer();
      if (this.isStale(gen, callId)) return;
      await pc.setLocalDescription(answer);

      const sent = await this.sendSignal(peerId, {
        type: 'call:answer',
        callId,
        sdp: { type: answer.type ?? 'answer', sdp: answer.sdp ?? '' },
      });
      if (!sent) {
        throw new Error('Could not reach server to answer encrypted call');
      }
    } catch (err) {
      if (gen !== this.generation) return;
      this.sendSignal(peerId, { type: 'call:hangup', callId });
      await this.finishCall('missed', err instanceof Error ? err.message : 'Unable to answer call');
    }
  }

  async declineOrHangup(): Promise<void> {
    const { peerId, callId, phase, durationSec, direction } = this.snapshot;
    if (peerId && callId && phase !== 'ended') {
      this.sendSignal(peerId, {
        type: phase === 'ringing' && direction === 'incoming' ? 'call:decline' : 'call:hangup',
        callId,
      });
    }
    const status =
      phase === 'ringing' && direction === 'incoming'
        ? 'declined'
        : durationSec > 0
          ? 'completed'
          : direction === 'incoming'
            ? 'missed'
            : 'outgoing';
    await this.finishCall(status);
  }

  toggleMute(): void {
    const next = !this.snapshot.muted;
    this.localStream?.getAudioTracks().forEach((t) => {
      t.enabled = !next;
    });
    this.emit({ muted: next });
  }

  toggleCamera(): void {
    if (this.snapshot.kind !== 'video') return;
    const next = !this.snapshot.cameraOff;
    this.localStream?.getVideoTracks().forEach((t) => {
      t.enabled = !next;
    });
    this.emit({ cameraOff: next });
  }

  flipCamera(): void {
    const videoTrack = this.localStream?.getVideoTracks()?.[0] as
      | (MediaStreamTrack & { _switchCamera?: () => void })
      | undefined;
    videoTrack?._switchCamera?.();
  }

  private async flushCandidates(): Promise<void> {
    if (!this.pc) return;
    const queue = [...this.pendingCandidates];
    this.pendingCandidates = [];
    for (const c of queue) {
      await this.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
    }
  }

  private startDurationTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.emit({ durationSec: this.snapshot.durationSec + 1 });
    }, 1000);
  }

  private async cleanupMediaOnly(): Promise<void> {
    this.clearAllTimers();
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    this.remoteStream = null;
    try {
      this.pc?.close();
    } catch {}
    this.pc = null;
    this.pendingOffer = null;
    this.pendingCandidates = [];
  }

  private async finishCall(
    status: 'completed' | 'missed' | 'declined' | 'outgoing',
    errorMsg?: string,
  ): Promise<void> {
    const { callId, peerId, peerName, kind, direction, durationSec } = this.snapshot;
    this.generation += 1;
    stopRingVibration();
    dismissIncomingCallNotification().catch(() => {});
    await this.cleanupMediaOnly();

    if (callId && peerId) {
      await saveCall({
        id: callId,
        peerId,
        peerName,
        kind,
        direction,
        status,
        durationSec,
        createdAt: this.callStartedAt || Date.now(),
      }).catch(() => {});
    }

    if (errorMsg) {
      this.emit({
        phase: 'ended',
        localStream: null,
        remoteStream: null,
        minimized: false,
        error: errorMsg,
        statusNote: null,
      });
      this.endResetTimer = setTimeout(() => {
        this.emit({ ...IDLE_SNAPSHOT });
      }, 2200);
    } else {
      this.emit({ ...IDLE_SNAPSHOT });
    }
  }
}

export const webrtcCallManager = new CoveWebRtcManager();
