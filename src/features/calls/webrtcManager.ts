// Real WebRTC 1:1 audio/video call manager with DTLS-SRTP transport security,
// signalling via relay WebSocket, ICE restart recovery, and dual-consent call recording.

import type { CallType, SignalPayload } from '../../shared/protocol';
import { fetchIceServers, relaySocket, type AuthCreds } from '../../core/network/relayClient';

export type CallPhase = 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'connected' | 'reconnecting' | 'ended';

export type RecordingState = 'off' | 'requested_by_me' | 'requested_by_peer' | 'recording';

export interface ActiveCallSnapshot {
  callId: string;
  peerDeviceId: string;
  peerName: string;
  callType: CallType;
  direction: 'incoming' | 'outgoing';
  phase: CallPhase;
  micMuted: boolean;
  cameraOff: boolean;
  facingMode: 'user' | 'environment';
  startedAt: number | null;
  durationSec: number;
  hasTurn: boolean;
  recordingState: RecordingState;
  recordingDurationSec: number;
  error?: string;
}

export interface CallRecordingResult {
  bytes: ArrayBuffer;
  mimeType: string;
  callId: string;
  durationSec: number;
  startedAt: number;
  peerName: string;
}

export class WebRtcCallController {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private pendingOffer: RTCSessionDescriptionInit | null = null;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private timerHandle: number | null = null;
  private recTimerHandle: number | null = null;
  private recorder: MediaRecorder | null = null;
  private recChunks: Blob[] = [];
  private recStartedAt = 0;

  public state: ActiveCallSnapshot | null = null;
  private onStateChange: (s: ActiveCallSnapshot | null) => void;
  private onStreams: (local: MediaStream | null, remote: MediaStream | null) => void;
  private onRecordingComplete: (res: CallRecordingResult) => void;
  private onCallFinished: (finalState: ActiveCallSnapshot, outcome: 'completed' | 'missed' | 'declined' | 'busy' | 'failed') => void;

  constructor(callbacks: {
    onStateChange: (s: ActiveCallSnapshot | null) => void;
    onStreams: (local: MediaStream | null, remote: MediaStream | null) => void;
    onRecordingComplete: (res: CallRecordingResult) => void;
    onCallFinished: (finalState: ActiveCallSnapshot, outcome: 'completed' | 'missed' | 'declined' | 'busy' | 'failed') => void;
  }) {
    this.onStateChange = callbacks.onStateChange;
    this.onStreams = callbacks.onStreams;
    this.onRecordingComplete = callbacks.onRecordingComplete;
    this.onCallFinished = callbacks.onCallFinished;
  }

  private emit() {
    this.onStateChange(this.state ? { ...this.state } : null);
  }

  private startDurationTimer() {
    if (this.timerHandle) window.clearInterval(this.timerHandle);
    this.timerHandle = window.setInterval(() => {
      if (!this.state || !this.state.startedAt) return;
      this.state.durationSec = Math.floor((Date.now() - this.state.startedAt) / 1000);
      this.emit();
    }, 1000);
  }

  private async ensurePeerConnection(creds: AuthCreds, peerDeviceId: string, callId: string): Promise<RTCPeerConnection> {
    if (this.pc) return this.pc;
    const iceConfig = await fetchIceServers(creds);
    if (this.state) {
      this.state.hasTurn = iceConfig.hasTurn;
      this.emit();
    }
    const pc = new RTCPeerConnection({ iceServers: iceConfig.iceServers });
    this.pc = pc;
    this.remoteStream = new MediaStream();

    pc.ontrack = (ev) => {
      const target = this.remoteStream ?? new MediaStream();
      for (const track of ev.streams[0]?.getTracks() ?? [ev.track]) {
        if (!target.getTracks().some((t) => t.id === track.id)) {
          target.addTrack(track);
        }
      }
      this.remoteStream = target;
      this.onStreams(this.localStream, this.remoteStream);
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        relaySocket.sendSignal(peerDeviceId, {
          type: 'call:ice',
          callId,
          candidate: ev.candidate.toJSON(),
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (!this.state) return;
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        if (!this.state.startedAt) {
          this.state.startedAt = Date.now();
          this.startDurationTimer();
        }
        this.state.phase = 'connected';
        this.emit();
      } else if (st === 'disconnected') {
        this.state.phase = 'reconnecting';
        this.emit();
        try {
          pc.restartIce();
        } catch {
          // ignore
        }
      } else if (st === 'failed') {
        this.state.error = 'Connection lost across networks. Configure a TURN server for strict NAT traversal.';
        this.finishCall('failed', true);
      }
    };

    return pc;
  }

  private async acquireMedia(callType: CallType, facingMode: 'user' | 'environment'): Promise<MediaStream> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: callType === 'video' ? { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
    this.localStream = stream;
    this.onStreams(this.localStream, this.remoteStream);
    return stream;
  }

  async startOutgoingCall(params: {
    creds: AuthCreds;
    peerDeviceId: string;
    peerName: string;
    callType: CallType;
    callId: string;
  }): Promise<void> {
    if (this.state) return;
    this.state = {
      callId: params.callId,
      peerDeviceId: params.peerDeviceId,
      peerName: params.peerName,
      callType: params.callType,
      direction: 'outgoing',
      phase: 'outgoing',
      micMuted: false,
      cameraOff: params.callType === 'audio',
      facingMode: 'user',
      startedAt: null,
      durationSec: 0,
      hasTurn: false,
      recordingState: 'off',
      recordingDurationSec: 0,
    };
    this.emit();

    try {
      const stream = await this.acquireMedia(params.callType, 'user');
      const pc = await this.ensurePeerConnection(params.creds, params.peerDeviceId, params.callId);
      for (const track of stream.getTracks()) {
        pc.addTrack(track, stream);
      }
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      relaySocket.sendSignal(params.peerDeviceId, {
        type: 'call:offer',
        callId: params.callId,
        callType: params.callType,
        sdp: offer,
      });
    } catch (err) {
      if (this.state) {
        this.state.error = err instanceof Error ? err.message : 'Camera/microphone permission denied';
      }
      this.finishCall('failed', true);
    }
  }

  async acceptIncomingCall(creds: AuthCreds): Promise<void> {
    if (!this.state || !this.pendingOffer) return;
    const { callId, peerDeviceId, callType, facingMode } = this.state;
    this.state.phase = 'connecting';
    this.emit();

    try {
      const stream = await this.acquireMedia(callType, facingMode);
      const pc = await this.ensurePeerConnection(creds, peerDeviceId, callId);
      for (const track of stream.getTracks()) {
        pc.addTrack(track, stream);
      }
      await pc.setRemoteDescription(new RTCSessionDescription(this.pendingOffer));
      this.pendingOffer = null;
      for (const c of this.pendingCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => undefined);
      }
      this.pendingCandidates = [];

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      relaySocket.sendSignal(peerDeviceId, {
        type: 'call:answer',
        callId,
        sdp: answer,
      });
    } catch (err) {
      if (this.state) {
        this.state.error = err instanceof Error ? err.message : 'Failed to accept call';
      }
      this.finishCall('failed', true);
    }
  }

  declineIncomingCall(): void {
    if (!this.state) return;
    relaySocket.sendSignal(this.state.peerDeviceId, { type: 'call:decline', callId: this.state.callId });
    this.finishCall('declined', false);
  }

  hangup(): void {
    if (!this.state) return;
    const outcome = this.state.startedAt ? 'completed' : this.state.direction === 'outgoing' ? 'missed' : 'declined';
    this.finishCall(outcome, true);
  }

  toggleMic(): void {
    if (!this.state || !this.localStream) return;
    const next = !this.state.micMuted;
    for (const track of this.localStream.getAudioTracks()) track.enabled = !next;
    this.state.micMuted = next;
    this.emit();
  }

  toggleCamera(): void {
    if (!this.state || !this.localStream) return;
    const next = !this.state.cameraOff;
    for (const track of this.localStream.getVideoTracks()) track.enabled = !next;
    this.state.cameraOff = next;
    this.emit();
  }

  async switchCamera(): Promise<void> {
    if (!this.state || this.state.callType !== 'video' || !this.localStream || !this.pc) return;
    const nextMode = this.state.facingMode === 'user' ? 'environment' : 'user';
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: nextMode } });
      const newTrack = newStream.getVideoTracks()[0];
      if (!newTrack) return;
      const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) await sender.replaceTrack(newTrack);
      for (const old of this.localStream.getVideoTracks()) {
        old.stop();
        this.localStream.removeTrack(old);
      }
      this.localStream.addTrack(newTrack);
      this.state.facingMode = nextMode;
      this.onStreams(this.localStream, this.remoteStream);
      this.emit();
    } catch {
      // keep current camera
    }
  }

  // Dual-consent call recording
  requestRecording(myDeviceId: string): void {
    if (!this.state || this.state.phase !== 'connected' || this.state.recordingState !== 'off') return;
    this.state.recordingState = 'requested_by_me';
    this.emit();
    relaySocket.sendSignal(this.state.peerDeviceId, {
      type: 'call:recording_request',
      callId: this.state.callId,
      requestedBy: myDeviceId,
    });
  }

  respondRecordingConsent(myDeviceId: string, accepted: boolean): void {
    if (!this.state || this.state.recordingState !== 'requested_by_peer') return;
    relaySocket.sendSignal(this.state.peerDeviceId, {
      type: 'call:recording_consent',
      callId: this.state.callId,
      accepted,
      byDeviceId: myDeviceId,
    });
    if (accepted) {
      this.beginMediaRecorder();
    } else {
      this.state.recordingState = 'off';
      this.emit();
    }
  }

  stopRecording(myDeviceId: string, notifyPeer = true): void {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
    if (this.recTimerHandle) {
      window.clearInterval(this.recTimerHandle);
      this.recTimerHandle = null;
    }
    if (this.state && this.state.recordingState === 'recording') {
      this.state.recordingState = 'off';
      this.state.recordingDurationSec = 0;
      this.emit();
      if (notifyPeer) {
        relaySocket.sendSignal(this.state.peerDeviceId, {
          type: 'call:recording_stop',
          callId: this.state.callId,
          byDeviceId: myDeviceId,
        });
      }
    }
  }

  private beginMediaRecorder(): void {
    if (!this.state || this.state.recordingState === 'recording') return;
    try {
      const tracks: MediaStreamTrack[] = [];
      if (this.localStream) tracks.push(...this.localStream.getAudioTracks());
      if (this.remoteStream) tracks.push(...this.remoteStream.getAudioTracks());
      if (this.state.callType === 'video' && this.remoteStream?.getVideoTracks().length) {
        tracks.push(...this.remoteStream.getVideoTracks());
      } else if (this.state.callType === 'video' && this.localStream?.getVideoTracks().length) {
        tracks.push(...this.localStream.getVideoTracks());
      }
      if (tracks.length === 0) return;
      const combined = new MediaStream(tracks);
      const mimeType =
        this.state.callType === 'video'
          ? MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
            ? 'video/webm;codecs=vp8,opus'
            : 'video/webm'
          : MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
            ? 'audio/webm;codecs=opus'
            : 'audio/webm';

      this.recChunks = [];
      this.recStartedAt = Date.now();
      const recorder = new MediaRecorder(combined, { mimeType });
      this.recorder = recorder;
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) this.recChunks.push(ev.data);
      };
      recorder.onstop = async () => {
        if (this.recChunks.length === 0) return;
        const blob = new Blob(this.recChunks, { type: mimeType });
        const bytes = await blob.arrayBuffer();
        const durationSec = Math.max(1, Math.round((Date.now() - this.recStartedAt) / 1000));
        this.onRecordingComplete({
          bytes,
          mimeType: blob.type || mimeType,
          callId: this.state?.callId || 'call',
          durationSec,
          startedAt: this.recStartedAt,
          peerName: this.state?.peerName || 'Unknown',
        });
        this.recChunks = [];
      };
      recorder.start(1000);
      this.state.recordingState = 'recording';
      this.state.recordingDurationSec = 0;
      this.emit();
      this.recTimerHandle = window.setInterval(() => {
        if (!this.state) return;
        this.state.recordingDurationSec = Math.floor((Date.now() - this.recStartedAt) / 1000);
        this.emit();
      }, 1000);
    } catch {
      if (this.state) {
        this.state.recordingState = 'off';
        this.emit();
      }
    }
  }

  async handleSignal(fromDeviceId: string, peerName: string, signal: SignalPayload): Promise<void> {
    if (signal.type === 'call:offer') {
      if (this.state) {
        relaySocket.sendSignal(fromDeviceId, { type: 'call:busy', callId: signal.callId });
        return;
      }
      this.pendingOffer = signal.sdp;
      this.pendingCandidates = [];
      this.state = {
        callId: signal.callId,
        peerDeviceId: fromDeviceId,
        peerName,
        callType: signal.callType,
        direction: 'incoming',
        phase: 'incoming',
        micMuted: false,
        cameraOff: signal.callType === 'audio',
        facingMode: 'user',
        startedAt: null,
        durationSec: 0,
        hasTurn: false,
        recordingState: 'off',
        recordingDurationSec: 0,
      };
      this.emit();
      relaySocket.sendSignal(fromDeviceId, { type: 'call:ringing', callId: signal.callId });
      return;
    }

    if (!this.state || this.state.callId !== signal.callId) return;

    if (signal.type === 'call:answer' && this.pc) {
      await this.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp)).catch(() => undefined);
      for (const c of this.pendingCandidates) {
        await this.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => undefined);
      }
      this.pendingCandidates = [];
      this.state.phase = 'connecting';
      this.emit();
    } else if (signal.type === 'call:ice') {
      if (this.pc && this.pc.remoteDescription) {
        await this.pc.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => undefined);
      } else {
        this.pendingCandidates.push(signal.candidate);
      }
    } else if (signal.type === 'call:decline') {
      this.finishCall('declined', false);
    } else if (signal.type === 'call:busy') {
      this.finishCall('busy', false);
    } else if (signal.type === 'call:hangup') {
      this.finishCall(this.state.startedAt ? 'completed' : 'missed', false);
    } else if (signal.type === 'call:recording_request') {
      this.state.recordingState = 'requested_by_peer';
      this.emit();
    } else if (signal.type === 'call:recording_consent') {
      if (signal.accepted) {
        this.beginMediaRecorder();
      } else {
        this.state.recordingState = 'off';
        this.emit();
      }
    } else if (signal.type === 'call:recording_stop') {
      this.stopRecording(fromDeviceId, false);
    }
  }

  private finishCall(outcome: 'completed' | 'missed' | 'declined' | 'busy' | 'failed', notifyPeer: boolean): void {
    const snap = this.state ? { ...this.state } : null;
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
    if (this.timerHandle) {
      window.clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
    if (this.recTimerHandle) {
      window.clearInterval(this.recTimerHandle);
      this.recTimerHandle = null;
    }
    if (snap && notifyPeer) {
      relaySocket.sendSignal(snap.peerDeviceId, { type: 'call:hangup', callId: snap.callId });
    }
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    if (this.localStream) {
      for (const t of this.localStream.getTracks()) t.stop();
      this.localStream = null;
    }
    this.remoteStream = null;
    this.pendingOffer = null;
    this.pendingCandidates = [];
    this.onStreams(null, null);
    this.state = null;
    this.emit();
    if (snap) this.onCallFinished(snap, outcome);
  }
}
