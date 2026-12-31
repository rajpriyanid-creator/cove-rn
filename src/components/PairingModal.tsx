import React, { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { QrCodeView } from './QrCodeView';
import { computePairSafetyCode } from '../core/crypto/e2ee';
import type { LocalProfile, PairedDevice } from '../core/storage/types';

interface PairingModalProps {
  open: boolean;
  onClose: () => void;
  profile: LocalProfile;
  activePeer: PairedDevice | null;
  onCreateInvite: () => Promise<{ code: string; expiresAt: number }>;
  onAcceptInvite: (code: string) => Promise<void>;
  onVerifyPeer: (deviceId: string) => Promise<void>;
  onRevokePeer: (deviceId: string) => Promise<void>;
}

export const PairingModal: React.FC<PairingModalProps> = ({
  open,
  onClose,
  profile,
  activePeer,
  onCreateInvite,
  onAcceptInvite,
  onVerifyPeer,
  onRevokePeer,
}) => {
  const [tab, setTab] = useState<'invite' | 'enter' | 'verify'>(activePeer ? 'verify' : 'invite');
  const [inviteCode, setInviteCode] = useState('');
  const [inviteExpiry, setInviteExpiry] = useState<number | null>(null);
  const [enteredCode, setEnteredCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [safetyCode, setSafetyCode] = useState('');

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (activePeer) {
      setTab('verify');
      computePairSafetyCode(profile.publicKeys, activePeer.publicKeys).then(setSafetyCode);
    } else {
      setTab('invite');
    }
  }, [open, activePeer, profile.publicKeys]);

  // Support pre-filled ?pair=CODE query parameter when opening invite link
  useEffect(() => {
    if (!open) return;
    const params = new URLSearchParams(window.location.search);
    const codeParam = params.get('pair');
    if (codeParam && !activePeer) {
      setEnteredCode(codeParam.toUpperCase());
      setTab('enter');
    }
  }, [open, activePeer]);

  if (!open) return null;

  const generateCode = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await onCreateInvite();
      setInviteCode(res.code);
      setInviteExpiry(res.expiresAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create invite');
    } finally {
      setLoading(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = enteredCode.trim().toUpperCase();
    if (cleaned.length < 6) return;
    setLoading(true);
    setError(null);
    try {
      await onAcceptInvite(cleaned);
      setEnteredCode('');
      setTab('verify');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not pair with code');
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = async () => {
    if (!inviteCode) return;
    await navigator.clipboard.writeText(inviteCode).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const inviteUrl = inviteCode ? `${window.location.origin}/?profile=b&pair=${inviteCode}` : '';

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm p-0 sm:p-4">
      <div className="w-full max-w-md rounded-t-3xl sm:rounded-md bg-[#111111] border border-[#242424] shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#242424]">
          <h2 className="text-base font-semibold tracking-tight">Device pairing &amp; safety</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close pairing dialog"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded text-neutral-400 hover:bg-neutral-900 dark:hover:bg-white/5"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="px-5 pt-4">
          <div className="grid grid-cols-3 gap-1 p-1 rounded bg-neutral-900 dark:bg-[#000000]">
            <button
              type="button"
              onClick={() => setTab('invite')}
              className={`min-h-[38px] rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                tab === 'invite' ? 'bg-white dark:bg-[#1E1E1E] text-white shadow-sm' : 'text-[#8C8C8C]'
              }`}
            >
              Share code
            </button>
            <button
              type="button"
              onClick={() => setTab('enter')}
              className={`min-h-[38px] rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                tab === 'enter' ? 'bg-white dark:bg-[#1E1E1E] text-white shadow-sm' : 'text-[#8C8C8C]'
              }`}
            >
              Enter code
            </button>
            <button
              type="button"
              disabled={!activePeer}
              onClick={() => setTab('verify')}
              className={`min-h-[38px] rounded-lg text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-40 ${
                tab === 'verify' ? 'bg-white dark:bg-[#1E1E1E] text-white shadow-sm' : 'text-[#8C8C8C]'
              }`}
            >
              Safety code
            </button>
          </div>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          {error && (
            <div className="rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {tab === 'invite' && (
            <div className="space-y-4 text-center">
              <p className="text-xs text-[#8C8C8C] leading-relaxed">
                Generate a single-use code (expires in 15 minutes). Scan on your partner’s phone or share the code directly.
              </p>

              {inviteCode ? (
                <>
                  <QrCodeView value={`${window.location.origin}/?pair=${inviteCode}`} size={184} label="Pairing QR code" />
                  <div className="flex items-center justify-center gap-2">
                    <span className="font-mono text-2xl font-medium tracking-[0.22em] tabular-nums select-all">
                      {inviteCode}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopy}
                      className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded bg-neutral-900 dark:bg-[#000000] hover:bg-neutral-800 dark:hover:bg-white/10"
                      aria-label="Copy pairing code"
                    >
                      {copied ? <Check className="h-4 w-4 text-[#FFFFFF]" /> : <Copy className="h-4 w-4" />}
                    </button>
                  </div>
                  <p className="text-xs text-neutral-400 dark:text-[#8C8C8C] tabular-nums">
                    Expires at {inviteExpiry ? new Date(inviteExpiry).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
                  </p>
                  <div className="pt-2 flex flex-col gap-2">
                    <a
                      href={inviteUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] rounded border border-[#242424] text-xs font-medium hover:bg-[#1A1A1A]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>Open second device tab to test pairing</span>
                    </a>
                    <button
                      type="button"
                      onClick={generateCode}
                      disabled={loading}
                      className="inline-flex items-center justify-center gap-1.5 min-h-[40px] text-xs text-neutral-400 hover:text-white dark:hover:text-white"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                      <span>Generate new code</span>
                    </button>
                  </div>
                </>
              ) : (
                <button
                  type="button"
                  onClick={generateCode}
                  disabled={loading}
                  className="w-full min-h-[48px] rounded bg-[#1E1E1E] hover:bg-[#262626] disabled:opacity-50 text-white text-sm font-medium transition-colors"
                >
                  {loading ? 'Generating…' : 'Create invite code'}
                </button>
              )}
            </div>
          )}

          {tab === 'enter' && (
            <form onSubmit={handleJoin} className="space-y-4">
              <p className="text-xs text-[#8C8C8C] leading-relaxed">
                Enter the 6-character invite code shown on your partner’s device. Both devices will exchange public identity keys through the relay.
              </p>
              <input
                type="text"
                value={enteredCode}
                onChange={(e) => setEnteredCode(e.target.value.toUpperCase().slice(0, 10))}
                placeholder="ABC123"
                className="w-full min-h-[52px] rounded bg-neutral-950 dark:bg-[#000000] border border-[#242424] text-center font-mono text-xl tracking-[0.25em] uppercase focus:outline-none focus:ring-2 focus:ring-[#FFFFFF]/45"
              />
              <button
                type="submit"
                disabled={enteredCode.trim().length < 6 || loading}
                className="w-full min-h-[48px] rounded bg-[#1E1E1E] hover:bg-[#262626] disabled:opacity-50 text-white text-sm font-medium transition-colors"
              >
                {loading ? 'Pairing…' : 'Pair device'}
              </button>
            </form>
          )}

          {tab === 'verify' && activePeer && (
            <div className="space-y-4 text-center">
              <p className="text-xs text-[#8C8C8C] leading-relaxed">
                Compare this safety number with <strong className="text-white">{activePeer.displayName}</strong> in person or over a trusted voice call to confirm no relay tampered with your keys.
              </p>
              {safetyCode && <QrCodeView value={`cove-verify:${safetyCode.replace(/\s+/g, '')}`} size={160} label="Safety verification QR" />}
              <div className="rounded bg-neutral-950 dark:bg-[#000000] border border-[#242424] py-3 px-4 font-mono text-sm tracking-wider tabular-nums">
                {safetyCode || 'Computing…'}
              </div>
              <div className="flex flex-col gap-2 pt-1">
                {activePeer.verified ? (
                  <div className="inline-flex items-center justify-center gap-2 min-h-[44px] rounded bg-[#1A1A1A] dark:bg-[#1E1E1E]/35 text-[#FFFFFF] dark:text-[#FFFFFF] text-xs font-medium">
                    <ShieldCheck className="h-4 w-4" />
                    <span>Identity verified</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => onVerifyPeer(activePeer.deviceId)}
                    className="w-full min-h-[46px] rounded bg-[#1E1E1E] hover:bg-[#262626] text-white text-sm font-medium"
                  >
                    Mark as verified
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onRevokePeer(activePeer.deviceId)}
                  className="w-full min-h-[42px] rounded text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                >
                  Unpair &amp; revoke device
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
