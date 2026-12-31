import React, { useEffect, useRef } from 'react';
import {
  Disc,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  ShieldCheck,
  Square,
  Video,
  VideoOff,
} from 'lucide-react';
import type { ActiveCallSnapshot } from '../features/calls/webrtcManager';
import { formatDuration } from '../core/media/thumbnails';

interface CallOverlayProps {
  call: ActiveCallSnapshot | null;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  onAccept: () => void;
  onDecline: () => void;
  onHangup: () => void;
  onToggleMic: () => void;
  onToggleCamera: () => void;
  onSwitchCamera: () => void;
  onRequestRecording: () => void;
  onRespondConsent: (accepted: boolean) => void;
  onStopRecording: () => void;
}

export const CallOverlay: React.FC<CallOverlayProps> = ({
  call,
  localStream,
  remoteStream,
  onAccept,
  onDecline,
  onHangup,
  onToggleMic,
  onToggleCamera,
  onSwitchCamera,
  onRequestRecording,
  onRespondConsent,
  onStopRecording,
}) => {
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    if (localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream, call?.callType, call?.phase]);

  useEffect(() => {
    if (remoteVideoRef.current && remoteStream) {
      remoteVideoRef.current.srcObject = remoteStream;
    }
    if (remoteAudioRef.current && remoteStream) {
      remoteAudioRef.current.srcObject = remoteStream;
    }
  }, [remoteStream, call?.callType, call?.phase]);

  if (!call) return null;

  const isVideo = call.callType === 'video';
  const phaseLabel =
    call.phase === 'incoming'
      ? `Incoming ${isVideo ? 'video' : 'audio'} call`
      : call.phase === 'outgoing'
        ? 'Calling…'
        : call.phase === 'connecting'
          ? 'Connecting encrypted media…'
          : call.phase === 'reconnecting'
            ? 'Reconnecting…'
            : formatDuration(call.durationSec);

  return (
    <div className="fixed inset-0 z-50 bg-[#000000] text-white flex flex-col">
      <audio ref={remoteAudioRef} autoPlay playsInline />

      {/* Top status bar */}
      <div className="flex items-center justify-between px-5 py-4 pt-safe z-10 bg-gradient-to-b from-black/70 to-transparent">
        <div className="flex items-center gap-2 text-xs text-white/80">
          <ShieldCheck className="h-4 w-4 text-[#FFFFFF]" />
          <span>DTLS-SRTP encrypted {call.hasTurn ? '· TURN ready' : '· Direct / STUN'}</span>
        </div>

        {call.recordingState === 'recording' && (
          <div className="flex items-center gap-2 rounded-full bg-rose-600 px-3 py-1 text-xs font-medium tabular-nums">
            <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
            <span>Recording {formatDuration(call.recordingDurationSec)}</span>
          </div>
        )}
      </div>

      {/* Center media stage */}
      <div className="relative flex-1 flex items-center justify-center overflow-hidden">
        {isVideo && remoteStream ? (
          <video ref={remoteVideoRef} autoPlay playsInline className="h-full w-full object-cover" />
        ) : (
          <div className="flex flex-col items-center gap-4 text-center px-6">
            <div className="flex h-24 w-24 items-center justify-center rounded-md bg-[#1E1E1E] text-3xl font-semibold">
              {call.peerName.slice(0, 1).toUpperCase()}
            </div>
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">{call.peerName}</h2>
              <p className="mt-1 text-sm text-white/70 tabular-nums">{phaseLabel}</p>
            </div>
            {call.error && (
              <p className="mt-2 max-w-sm rounded bg-rose-950/60 border border-rose-800 px-4 py-2 text-xs text-rose-200">
                {call.error}
              </p>
            )}
          </div>
        )}

        {isVideo && call.phase !== 'incoming' && (
          <div className="absolute top-4 right-5 rounded-md overflow-hidden bg-black/50 border border-white/15 w-28 h-40 shadow-xl">
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              className={`h-full w-full object-cover ${call.facingMode === 'user' ? 'scale-x-[-1]' : ''} ${call.cameraOff ? 'opacity-0' : ''}`}
            />
          </div>
        )}

        {isVideo && remoteStream && (
          <div className="absolute bottom-4 left-5 rounded bg-black/50 backdrop-blur px-3 py-1.5 text-xs tabular-nums">
            {call.peerName} · {phaseLabel}
          </div>
        )}
      </div>

      {/* Dual-consent recording banners */}
      {call.recordingState === 'requested_by_me' && (
        <div className="mx-5 mb-3 rounded-md bg-amber-500/20 border border-amber-400/40 px-4 py-3 text-xs text-amber-100 text-center">
          Waiting for {call.peerName} to explicitly approve call recording…
        </div>
      )}

      {call.recordingState === 'requested_by_peer' && (
        <div className="mx-5 mb-3 rounded-md bg-[#111111] border border-amber-400/50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-xs text-white/90">
            <strong>{call.peerName}</strong> requested permission to record this call. Recording only starts if both of you agree.
          </p>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onRespondConsent(false)}
              className="min-h-[40px] px-4 rounded bg-white/10 hover:bg-white/20 text-xs font-medium"
            >
              Decline
            </button>
            <button
              type="button"
              onClick={() => onRespondConsent(true)}
              className="min-h-[40px] px-4 rounded bg-rose-600 hover:bg-rose-500 text-xs font-medium"
            >
              Allow recording
            </button>
          </div>
        </div>
      )}

      {/* Action controls */}
      <div className="px-6 py-6 pb-safe bg-gradient-to-t from-black/80 to-transparent">
        {call.phase === 'incoming' ? (
          <div className="flex items-center justify-center gap-10">
            <button
              type="button"
              onClick={onDecline}
              className="flex flex-col items-center gap-2"
            >
              <span className="h-16 w-16 rounded-full bg-rose-600 hover:bg-rose-500 flex items-center justify-center">
                <PhoneOff className="h-7 w-7" />
              </span>
              <span className="text-xs text-white/80">Decline</span>
            </button>
            <button
              type="button"
              onClick={onAccept}
              className="flex flex-col items-center gap-2"
            >
              <span className="h-16 w-16 rounded-full bg-[#1E1E1E] hover:bg-[#262626] flex items-center justify-center">
                <Phone className="h-7 w-7" />
              </span>
              <span className="text-xs text-white/80">Accept</span>
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-center gap-3 max-w-lg mx-auto">
            <button
              type="button"
              onClick={onToggleMic}
              aria-label={call.micMuted ? 'Unmute microphone' : 'Mute microphone'}
              className={`h-13 w-13 rounded-full flex items-center justify-center transition-colors ${
                call.micMuted ? 'bg-white text-black' : 'bg-white/15 hover:bg-white/25'
              }`}
            >
              {call.micMuted ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
            </button>

            {isVideo && (
              <>
                <button
                  type="button"
                  onClick={onToggleCamera}
                  aria-label={call.cameraOff ? 'Turn camera on' : 'Turn camera off'}
                  className={`h-13 w-13 rounded-full flex items-center justify-center transition-colors ${
                    call.cameraOff ? 'bg-white text-black' : 'bg-white/15 hover:bg-white/25'
                  }`}
                >
                  {call.cameraOff ? <VideoOff className="h-5 w-5" /> : <Video className="h-5 w-5" />}
                </button>
                <button
                  type="button"
                  onClick={onSwitchCamera}
                  aria-label="Switch camera"
                  className="h-13 w-13 rounded-full bg-white/15 hover:bg-white/25 flex items-center justify-center"
                >
                  <RefreshCw className="h-5 w-5" />
                </button>
              </>
            )}

            {call.phase === 'connected' && (
              call.recordingState === 'recording' ? (
                <button
                  type="button"
                  onClick={onStopRecording}
                  aria-label="Stop recording"
                  className="h-13 px-4 rounded-full bg-rose-600/90 hover:bg-rose-500 flex items-center gap-1.5 text-xs font-medium"
                >
                  <Square className="h-4 w-4 fill-current" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onRequestRecording}
                  disabled={call.recordingState === 'requested_by_me'}
                  aria-label="Request dual-consent recording"
                  className="h-13 px-4 rounded-full bg-white/15 hover:bg-white/25 disabled:opacity-50 flex items-center gap-1.5 text-xs font-medium"
                >
                  <Disc className="h-4 w-4" />
                  <span>Record</span>
                </button>
              )
            )}

            <button
              type="button"
              onClick={onHangup}
              aria-label="End call"
              className="h-13 px-6 rounded-full bg-rose-600 hover:bg-rose-500 flex items-center justify-center gap-2 text-xs font-medium"
            >
              <PhoneOff className="h-5 w-5" />
              <span>End</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
