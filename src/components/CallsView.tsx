import React from 'react';
import { Disc, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Video } from 'lucide-react';
import { formatDuration, formatTimeShort } from '../core/media/thumbnails';
import type { CallRecord, PairedDevice } from '../core/storage/types';

interface CallsViewProps {
  calls: CallRecord[];
  activePeer: PairedDevice | null;
  onStartCall: (callType: 'audio' | 'video') => void;
  onOpenPairing: () => void;
}

export const CallsView: React.FC<CallsViewProps> = ({
  calls,
  activePeer,
  onStartCall,
  onOpenPairing,
}) => {
  return (
    <div className="flex flex-col h-full bg-[#000000] dark:bg-[#000000]">
      <div className="px-4 sm:px-6 py-4 border-b border-[#242424] bg-[#080808]/95 backdrop-blur-md flex items-center justify-between gap-3 shrink-0">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Calls</h1>
          <p className="text-xs text-neutral-400 dark:text-[#8C8C8C]">
            Direct WebRTC calls protected with DTLS-SRTP
          </p>
        </div>
        {activePeer ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onStartCall('audio')}
              className="min-h-[40px] px-3.5 rounded border border-[#242424] text-xs font-medium flex items-center gap-1.5 hover:bg-[#1A1A1A]"
            >
              <Phone className="h-3.5 w-3.5" />
              <span>Audio</span>
            </button>
            <button
              type="button"
              onClick={() => onStartCall('video')}
              className="min-h-[40px] px-3.5 rounded bg-[#1E1E1E] hover:bg-[#262626] text-white text-xs font-medium flex items-center gap-1.5"
            >
              <Video className="h-3.5 w-3.5" />
              <span>Video</span>
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onOpenPairing}
            className="min-h-[40px] px-3.5 rounded bg-[#1E1E1E] text-white text-xs font-medium"
          >
            Pair device
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        {calls.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 max-w-sm mx-auto">
            <Phone className="h-10 w-10 text-neutral-700 dark:text-neutral-700" />
            <h2 className="mt-3 text-sm font-semibold">No calls yet</h2>
            <p className="mt-1 text-xs text-neutral-400 dark:text-[#8C8C8C] leading-relaxed">
              {activePeer
                ? `Start a private audio or video call with ${activePeer.displayName}. Recordings only start if both sides explicitly consent.`
                : 'Pair your second device first to place encrypted audio and video calls.'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-neutral-800/70 dark:divide-[#242424] bg-[#111111]">
            {calls.map((c) => {
              const Icon =
                c.outcome === 'missed'
                  ? PhoneMissed
                  : c.direction === 'incoming'
                    ? PhoneIncoming
                    : PhoneOutgoing;
              const isMissed = c.outcome === 'missed' || c.outcome === 'declined';
              return (
                <li key={c.id} className="px-4 sm:px-6 py-4 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div
                      className={`h-10 w-10 rounded-full flex items-center justify-center shrink-0 ${
                        isMissed
                          ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400'
                          : 'bg-neutral-900 dark:bg-[#000000] text-neutral-400 dark:text-neutral-700'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <p className={`text-sm font-medium truncate ${isMissed ? 'text-rose-600 dark:text-rose-400' : ''}`}>
                        {c.peerName}
                      </p>
                      <p className="text-xs text-neutral-400 dark:text-[#8C8C8C] flex items-center gap-1.5 tabular-nums">
                        <span className="capitalize">{c.callType}</span>
                        <span>·</span>
                        <span className="capitalize">{c.outcome}</span>
                        {c.durationSec > 0 && (
                          <>
                            <span>·</span>
                            <span>{formatDuration(c.durationSec)}</span>
                          </>
                        )}
                        {c.recordingConsented && (
                          <>
                            <span>·</span>
                            <Disc className="h-3 w-3 text-rose-500 inline" />
                            <span>Recorded</span>
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-xs text-neutral-400 dark:text-[#8C8C8C] tabular-nums">
                      {new Date(c.startedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })} · {formatTimeShort(c.startedAt)}
                    </span>
                    {activePeer && (
                      <button
                        type="button"
                        onClick={() => onStartCall(c.callType)}
                        aria-label={`Call ${c.peerName}`}
                        className="min-h-[40px] min-w-[40px] rounded flex items-center justify-center hover:bg-neutral-900 dark:hover:bg-white/5 text-[#FFFFFF] dark:text-[#FFFFFF]"
                      >
                        {c.callType === 'video' ? <Video className="h-4 w-4" /> : <Phone className="h-4 w-4" />}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
};
