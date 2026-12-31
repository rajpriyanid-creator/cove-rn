import React, { useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, RotateCcw, Send, Shield, Timer, Video, X } from 'lucide-react';
import { formatDuration } from '../core/media/thumbnails';

interface CameraOverlayProps {
  open: boolean;
  embedded?: boolean;
  onClose?: () => void;
  onCaptureComplete: (payload: {
    blob: Blob;
    filename: string;
    mimeType: string;
    mode: 'chat' | 'snap' | 'vault';
    viewOnce: boolean;
  }) => void;
}

export const CameraOverlay: React.FC<CameraOverlayProps> = ({ open, embedded = false, onClose, onCaptureComplete }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  const [facing, setFacing] = useState<'user' | 'environment'>('environment');
  const [captureKind, setCaptureKind] = useState<'photo' | 'video'>('photo');
  const [timerSec, setTimerSec] = useState<0 | 3 | 10>(0);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [recording, setRecording] = useState(false);
  const [recDuration, setRecDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewMime, setPreviewMime] = useState('image/jpeg');
  const [viewOnce, setViewOnce] = useState(false);

  const stopStream = () => {
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) t.stop();
      streamRef.current = null;
    }
  };

  useEffect(() => {
    if (!open) {
      stopStream();
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewBlob(null);
      setPreviewUrl(null);
      setRecording(false);
      setCountdown(null);
      return;
    }

    let cancelled = false;
    setError(null);
    navigator.mediaDevices
      .getUserMedia({
        video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: captureKind === 'video',
      })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Camera permission denied or unavailable.');
      });

    return () => {
      cancelled = true;
      stopStream();
    };
  }, [open, facing, captureKind]);

  useEffect(() => {
    if (!recording) {
      setRecDuration(0);
      return;
    }
    const id = window.setInterval(() => setRecDuration((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [recording]);

  if (!open) return null;

  const snapPhoto = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (facing === 'user') {
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        setPreviewBlob(blob);
        setPreviewUrl(url);
        setPreviewMime('image/jpeg');
      },
      'image/jpeg',
      0.92
    );
  };

  const toggleVideoRecording = () => {
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      setRecording(false);
      return;
    }
    const stream = streamRef.current;
    if (!stream) return;
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
      ? 'video/webm;codecs=vp8,opus'
      : 'video/webm';
    chunksRef.current = [];
    const rec = new MediaRecorder(stream, { mimeType });
    recorderRef.current = rec;
    rec.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunksRef.current.push(ev.data);
    };
    rec.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mimeType });
      const url = URL.createObjectURL(blob);
      setPreviewBlob(blob);
      setPreviewUrl(url);
      setPreviewMime(blob.type || 'video/webm');
    };
    rec.start(500);
    setRecording(true);
  };

  const triggerShutter = () => {
    if (recording) {
      toggleVideoRecording();
      return;
    }
    if (timerSec === 0) {
      if (captureKind === 'photo') snapPhoto();
      else toggleVideoRecording();
      return;
    }
    setCountdown(timerSec);
    let left = timerSec;
    const iv = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        window.clearInterval(iv);
        setCountdown(null);
        if (captureKind === 'photo') snapPhoto();
        else toggleVideoRecording();
      } else {
        setCountdown(left);
      }
    }, 1000);
  };

  const retake = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewBlob(null);
    setPreviewUrl(null);
  };

  const sendCaptured = (mode: 'chat' | 'snap' | 'vault') => {
    if (!previewBlob) return;
    const ext = previewMime.includes('video') ? 'webm' : 'jpg';
    const filename = `cove_${captureKind}_${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
    onCaptureComplete({
      blob: previewBlob,
      filename,
      mimeType: previewMime,
      mode,
      viewOnce: mode === 'snap' ? viewOnce : false,
    });
    retake();
    if (!embedded) onClose?.();
  };

  return (
    <div
      className={
        embedded
          ? 'relative h-full w-full bg-[#000000] text-white flex flex-col overflow-hidden'
          : 'fixed inset-0 z-50 bg-[#000000] text-white flex flex-col'
      }
    >
      {/* Top controls */}
      <div className="flex items-center justify-between px-4 py-3 pt-safe bg-gradient-to-b from-[#080808]/90 via-[#080808]/45 to-transparent z-10">
        {embedded ? (
          <div className="min-h-[44px] flex items-center gap-2 px-1">
            <span className="text-sm font-semibold tracking-tight text-white">Snap</span>
          </div>
        ) : (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close camera"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-[#111111]/75 border border-[#242424] hover:bg-[#1E1E1E]/60 backdrop-blur-md"
          >
            <X className="h-5 w-5" />
          </button>
        )}

        {recording ? (
          <div className="flex items-center gap-2 rounded-full bg-rose-600/90 px-3 py-1.5 text-xs font-medium tabular-nums">
            <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
            <span>Recording {formatDuration(recDuration)}</span>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setTimerSec((t) => (t === 0 ? 3 : t === 3 ? 10 : 0))}
            className="min-h-[40px] px-3 rounded-full bg-white/10 hover:bg-white/20 flex items-center gap-1.5 text-xs font-medium"
          >
            <Timer className="h-4 w-4" />
            <span>{timerSec === 0 ? 'Timer off' : `${timerSec}s`}</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setFacing((f) => (f === 'user' ? 'environment' : 'user'))}
          aria-label="Switch camera"
          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
        >
          <RefreshCw className="h-5 w-5" />
        </button>
      </div>

      {/* Viewport */}
      <div className="relative flex-1 flex items-center justify-center overflow-hidden bg-black">
        {error ? (
          <div className="p-6 text-center max-w-sm">
            <p className="text-sm text-rose-300">{error}</p>
            <p className="mt-2 text-xs text-white/60">
              You can also attach photos or videos directly from your device using the attachment button.
            </p>
          </div>
        ) : previewUrl ? (
          previewMime.startsWith('video/') ? (
            <video src={previewUrl} controls autoPlay playsInline className="max-h-full max-w-full object-contain" />
          ) : (
            <img src={previewUrl} alt="Captured preview" className="max-h-full max-w-full object-contain" />
          )
        ) : (
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            className={`h-full w-full object-cover ${facing === 'user' ? 'scale-x-[-1]' : ''}`}
          />
        )}

        {countdown !== null && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/30">
            <span className="text-7xl font-semibold tabular-nums">{countdown}</span>
          </div>
        )}
      </div>

      {/* Bottom controls */}
      <div className="px-5 py-5 pb-safe bg-gradient-to-t from-[#080808]/95 via-[#080808]/65 to-transparent">
        {previewBlob ? (
          <div className="space-y-3 max-w-lg mx-auto">
            <div className="flex items-center justify-between text-xs text-[#8C8C8C]">
              <button
                type="button"
                onClick={() => setViewOnce((v) => !v)}
                className={`min-h-[38px] px-3 rounded flex items-center gap-1.5 border transition-colors ${
                  viewOnce
                    ? 'bg-[#1E1E1E]/60 border-[#FFFFFF] text-white'
                    : 'bg-[#111111]/80 border-[#242424] text-[#8C8C8C]'
                }`}
              >
                <Shield className="h-3.5 w-3.5" />
                <span>{viewOnce ? 'View-once Snap enabled' : 'Keep in Vault permitted'}</span>
              </button>
              <button
                type="button"
                onClick={retake}
                className="min-h-[38px] px-3 rounded flex items-center gap-1.5 text-white hover:bg-white/10"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Retake</span>
              </button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => sendCaptured('vault')}
                className="min-h-[46px] rounded bg-[#111111]/90 border border-[#242424] hover:border-[#FFFFFF]/60 text-white text-xs font-medium transition-colors"
              >
                Save to Vault
              </button>
              <button
                type="button"
                onClick={() => sendCaptured('snap')}
                className="min-h-[46px] rounded bg-[#1E1E1E] hover:bg-[#2B2B2B] border border-[#FFFFFF]/40 text-white text-xs font-semibold transition-colors"
              >
                Send Snap
              </button>
              <button
                type="button"
                onClick={() => sendCaptured('chat')}
                className="min-h-[46px] rounded mono-btn text-black text-xs font-semibold flex items-center justify-center gap-1.5 transition-all"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Send chat</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-4">
            <div className="flex items-center gap-1 p-1 rounded bg-[#111111]/85 border border-[#242424] backdrop-blur-md">
              <button
                type="button"
                onClick={() => setCaptureKind('photo')}
                disabled={recording}
                className={`min-h-[36px] px-4 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors ${
                  captureKind === 'photo' ? 'bg-[#1E1E1E] text-white' : 'text-[#8C8C8C] hover:text-white'
                }`}
              >
                <Camera className="h-3.5 w-3.5" />
                <span>Photo</span>
              </button>
              <button
                type="button"
                onClick={() => setCaptureKind('video')}
                disabled={recording}
                className={`min-h-[36px] px-4 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors ${
                  captureKind === 'video' ? 'bg-[#1E1E1E] text-white' : 'text-[#8C8C8C] hover:text-white'
                }`}
              >
                <Video className="h-3.5 w-3.5" />
                <span>Video</span>
              </button>
            </div>

            <button
              type="button"
              onClick={triggerShutter}
              aria-label={captureKind === 'photo' ? 'Take photo' : recording ? 'Stop recording' : 'Start recording'}
              className="h-18 w-18 rounded-full border-4 border-[#FFFFFF] flex items-center justify-center transition-transform active:scale-95"
            >
              <span
                className={`transition-all ${
                  recording
                    ? 'h-7 w-7 rounded-md bg-rose-500'
                    : captureKind === 'video'
                      ? 'h-12 w-12 rounded-full bg-rose-500'
                      : 'h-12 w-12 rounded-full bg-white'
                }`}
              />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
