/**
 * Live 1:1 WebRTC Call Manager for Cove Android (react-native-webrtc).
 * DTLS-SRTP encrypted peer-to-peer audio & video over the relay signalling socket.
 */
import {
  mediaDevices,
  MediaStream,
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
} from 'react-native-webrtc';
import { relayClient, SignalPayload } from './relay';
import { generateId, saveCall } from './storage';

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
  durationSec: number;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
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
  durationSec: 0,
  localStream: null,
  remoteStream: null,
  error: null,
};

type CallListener = (snapshot: ActiveCallSnapshot) => void;

class CoveWebRtcManager {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private pendingOffer: { type: string; sdp: string } | null = null;
  private pendingCandidates: Record<string, unknown>[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private snapshot: ActiveCallSnapshot = { ...IDLE_SNAPSHOT };
  private listeners = new Set<CallListener>();
  private callStartedAt = 0;

  subscribe(listener: CallListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(patch: Partial<ActiveCallSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const l of this.listeners) l(this.snapshot);
  }

  private async ensurePeerConnection(peerId: string, callId: string): Promise<RTCPeerConnection> {
    const { iceServers } = await relayClient.fetchIceServers();
    const pc = new RTCPeerConnection({ iceServers });

    (pc as unknown as { onicecandidate: (e: { candidate: RTCIceCandidate | null }) => void }).onicecandidate = (e) => {
      if (e.candidate) {
        relayClient.sendCallSignal(peerId, {
          type: 'call:ice',
          callId,
          candidate: e.candidate.toJSON() as Record<string, unknown>,
        });
      }
    };

    (pc as unknown as { ontrack: (e: { streams: MediaStream[] }) => void }).ontrack = (e) => {
      const stream = e.streams?.[0];
      if (stream) {
        this.remoteStream = stream;
        this.emit({ remoteStream: stream });
      }
    };

    (pc as unknown as { onconnectionstatechange: () => void }).onconnectionstatechange = () => {
      const state = (pc as unknown as { connectionState?: string }).connectionState;
      if (state === 'connected') {
        this.startDurationTimer();
        this.emit({ phase: 'connected' });
      } else if (state === 'disconnected' || state === 'failed') {
        this.finishCall('completed');
      }
    };

    this.pc = pc;
    return pc;
  }

  private async openLocalMedia(kind: 'audio' | 'video'): Promise<MediaStream> {
    const stream = (await mediaDevices.getUserMedia({
      audio: true,
      video: kind === 'video' ? { facingMode: 'user', width: 640, height: 480, frameRate: 24 } : false,
    })) as MediaStream;
    this.localStream = stream;
    this.emit({ localStream: stream });
    return stream;
  }

  async startOutgoingCall(params: {
    peerId: string;
    peerName: string;
    kind: 'audio' | 'video';
  }): Promise<void> {
    if (this.snapshot.phase !== 'idle') return;
    if (relayClient.connectionState !== 'connected') {
      throw new Error('Relay offline. Connect first to place a live call.');
    }

    const callId = await generateId('call');
    this.pendingCandidates = [];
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
      durationSec: 0,
      error: null,
    });

    try {
      const stream = await this.openLocalMedia(params.kind);
      const pc = await this.ensurePeerConnection(params.peerId, callId);
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      const offer = await pc.createOffer({});
      await pc.setLocalDescription(offer);
      relayClient.sendCallSignal(params.peerId, {
        type: 'call:offer',
        callId,
        callType: params.kind,
        sdp: { type: offer.type ?? 'offer', sdp: offer.sdp ?? '' },
      });
    } catch (err) {
      this.emit({ error: err instanceof Error ? err.message : 'Unable to start call' });
      await this.finishCall('declined');
    }
  }

  async handleIncomingSignal(fromDeviceId: string, peerName: string, signal: SignalPayload): Promise<void> {
    if (signal.type === 'call:offer') {
      if (this.snapshot.phase !== 'idle') {
        relayClient.sendCallSignal(fromDeviceId, { type: 'call:busy', callId: signal.callId });
        return;
      }
      this.pendingOffer = signal.sdp;
      this.pendingCandidates = [];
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
        durationSec: 0,
        error: null,
      });
      relayClient.sendCallSignal(fromDeviceId, { type: 'call:ringing', callId: signal.callId });
      return;
    }

    if (signal.callId !== this.snapshot.callId) return;

    if (signal.type === 'call:answer' && this.pc) {
      await this.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      await this.flushCandidates();
      this.emit({ phase: 'connecting' });
      return;
    }

    if (signal.type === 'call:ice') {
      if (this.pc && this.pc.remoteDescription) {
        await this.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      } else {
        this.pendingCandidates.push(signal.candidate);
      }
      return;
    }

    if (signal.type === 'call:decline' || signal.type === 'call:busy') {
      await this.finishCall('declined');
      return;
    }

    if (signal.type === 'call:hangup') {
      await this.finishCall(this.snapshot.durationSec > 0 ? 'completed' : 'missed');
    }
  }

  async acceptIncomingCall(): Promise<void> {
    const { peerId, callId, kind } = this.snapshot;
    if (!peerId || !callId || !this.pendingOffer) return;

    this.emit({ phase: 'connecting' });
    try {
      const stream = await this.openLocalMedia(kind);
      const pc = await this.ensurePeerConnection(peerId, callId);
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      await pc.setRemoteDescription(new RTCSessionDescription(this.pendingOffer));
      this.pendingOffer = null;
      await this.flushCandidates();

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      relayClient.sendCallSignal(peerId, {
        type: 'call:answer',
        callId,
        sdp: { type: answer.type ?? 'answer', sdp: answer.sdp ?? '' },
      });
    } catch (err) {
      this.emit({ error: err instanceof Error ? err.message : 'Unable to answer call' });
      await this.finishCall('missed');
    }
  }

  async declineOrHangup(): Promise<void> {
    const { peerId, callId, phase, durationSec } = this.snapshot;
    if (peerId && callId) {
      relayClient.sendCallSignal(peerId, {
        type: phase === 'ringing' ? 'call:decline' : 'call:hangup',
        callId,
      });
    }
    const status = phase === 'ringing' ? 'declined' : durationSec > 0 ? 'completed' : 'outgoing';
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

  private async finishCall(status: 'completed' | 'missed' | 'declined' | 'outgoing'): Promise<void> {
    const { callId, peerId, peerName, kind, direction, durationSec } = this.snapshot;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    this.remoteStream = null;
    this.pc?.close();
    this.pc = null;
    this.pendingOffer = null;
    this.pendingCandidates = [];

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

    this.emit({ ...IDLE_SNAPSHOT });
  }
}

export const webrtcCallManager = new CoveWebRtcManager();
