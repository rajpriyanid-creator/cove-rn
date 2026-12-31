import React, { useState } from 'react';
import { Lock, ShieldCheck } from 'lucide-react';

const AVATAR_COLORS = [
  '#1E1E1E',
  '#FFFFFF',
  '#2E2E2E',
  '#262626',
  '#262626',
  '#3A3A3A',
];

interface OnboardingViewProps {
  onCreateIdentity: (displayName: string, avatarColor: string) => Promise<void>;
  error?: string | null;
}

export const OnboardingView: React.FC<OnboardingViewProps> = ({ onCreateIdentity, error }) => {
  const [name, setName] = useState('');
  const [color, setColor] = useState(AVATAR_COLORS[0]);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      await onCreateIdentity(trimmed, color);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-[#000000] text-[#111111] dark:bg-[#000000] dark:text-[#FFFFFF] flex items-center justify-center p-6">
      <div className="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
        {/* Left editorial panel */}
        <div
          className="lg:col-span-6 flex flex-col justify-between rounded-md p-8 lg:p-10 text-white border border-[#FFFFFF]/25"
          style={{ background: 'linear-gradient(155deg, #080808 0%, #111111 48%, #1E1E1E 100%)' }}
        >
          <div>
            <div className="flex items-center gap-2.5 text-sm font-semibold tracking-tight text-white/95">
              <div className="flex h-8 w-8 items-center justify-center rounded bg-white/15">
                <Lock className="h-4 w-4" />
              </div>
              <span>Cove</span>
            </div>
            <h1 className="mt-8 text-3xl lg:text-4xl font-semibold tracking-tight leading-tight [text-wrap:balance]">
              A quiet, private room built for two.
            </h1>
            <p className="mt-4 text-sm lg:text-base leading-relaxed text-white/80">
              End-to-end encrypted messages, local-first media vault, direct audio and video calls,
              and offline archive import. Your history stays on your device, never in a cloud gallery.
            </p>
          </div>
          <div className="mt-10 pt-6 border-t border-white/15 flex flex-col gap-3 text-xs text-white/85">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              <span>ECDH P-256 + AES-256-GCM encrypted before leaving your device</span>
            </div>
            <div className="text-white/70">
              No phone number, contacts permission, ads, or third-party tracking.
            </div>
          </div>
        </div>

        {/* Right setup form */}
        <form
          onSubmit={handleSubmit}
          className="lg:col-span-6 flex flex-col justify-between rounded-md bg-[#111111] p-8 lg:p-10 border border-[#242424]"
        >
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Create local identity</h2>
            <p className="mt-2 text-sm text-[#8C8C8C]">
              Choose a display name for this device. Keys are generated locally and never leave unencrypted.
            </p>

            <div className="mt-8 flex items-center gap-4">
              <div
                className="flex h-16 w-16 shrink-0 items-center justify-center rounded-md text-xl font-semibold text-white transition-colors"
                style={{ backgroundColor: color }}
                aria-hidden="true"
              >
                {(name.trim() || 'C').slice(0, 1).toUpperCase()}
              </div>
              <div className="flex-1 min-w-0">
                <label htmlFor="cove-display-name" className="block text-xs font-medium text-[#8C8C8C] mb-1.5">
                  Display name
                </label>
                <input
                  id="cove-display-name"
                  type="text"
                  required
                  maxLength={32}
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Enter your name"
                  className="w-full min-h-[44px] rounded bg-neutral-950 dark:bg-[#000000] px-3.5 text-sm border border-[#242424] focus:outline-none focus:ring-2 focus:ring-[#FFFFFF]/45"
                />
              </div>
            </div>

            <div className="mt-6">
              <span className="block text-xs font-medium text-[#8C8C8C] mb-2.5">
                Avatar accent
              </span>
              <div className="flex items-center gap-2.5">
                {AVATAR_COLORS.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => setColor(hex)}
                    aria-label={`Select color ${hex}`}
                    className={`min-h-[44px] min-w-[44px] rounded flex items-center justify-center transition-transform active:scale-95 ${
                      color === hex ? 'ring-2 ring-offset-2 ring-[#FFFFFF] dark:ring-offset-[#111111]' : ''
                    }`}
                  >
                    <span className="h-8 w-8 rounded-lg block" style={{ backgroundColor: hex }} />
                  </button>
                ))}
              </div>
            </div>

            {error && (
              <div className="mt-5 rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                {error}
              </div>
            )}
          </div>

          <div className="mt-8">
            <button
              type="submit"
              disabled={!name.trim() || submitting}
              className="w-full min-h-[48px] rounded bg-[#1E1E1E] hover:bg-[#262626] disabled:opacity-50 text-white text-sm font-medium transition-colors"
            >
              {submitting ? 'Generating keys…' : 'Create device keys'}
            </button>
            <p className="mt-3 text-center text-xs text-neutral-400 dark:text-[#8C8C8C]">
              After setup, pair your second device using a short-lived invite code or QR.
            </p>
          </div>
        </form>
      </div>
    </div>
  );
};
