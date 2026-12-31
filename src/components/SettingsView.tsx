import React, { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Download,
  FileArchive,
  HardDrive,
  Lock,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import { runCryptoSelfTest } from '../core/crypto/e2ee';
import { usePWAInstall } from '../core/hooks/usePwa';
import { formatBytes } from '../core/media/thumbnails';
import { checkRelayHealth } from '../core/network/relayClient';
import type { AppSettings, ImportRecord, LocalProfile, PairedDevice } from '../core/storage/types';
import { vaultDb } from '../core/storage/vaultDb';

interface SettingsViewProps {
  profile: LocalProfile;
  activePeer: PairedDevice | null;
  settings: AppSettings;
  imports: ImportRecord[];
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onUpdateProfileName: (name: string) => void;
  onOpenPairing: () => void;
  onOpenImport: () => void;
  onDataChanged: () => void;
}

const ToggleRow: React.FC<{
  title: string;
  description: string;
  checked: boolean;
  onChange: (val: boolean) => void;
}> = ({ title, description, checked, onChange }) => (
  <div className="flex items-center justify-between gap-4 py-3.5">
    <div className="min-w-0">
      <p className="text-sm font-medium">{title}</p>
      <p className="text-xs text-neutral-400 dark:text-[#8C8C8C] leading-relaxed">{description}</p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative h-7 w-12 rounded-full transition-colors shrink-0 ${
        checked ? 'bg-[#1E1E1E]' : 'bg-neutral-700 dark:bg-neutral-700'
      }`}
    >
      <span
        className={`absolute top-1 left-1 h-5 w-5 rounded-full bg-white transition-transform ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
      />
    </button>
  </div>
);

export const SettingsView: React.FC<SettingsViewProps> = ({
  profile,
  activePeer,
  settings,
  imports,
  onUpdateSettings,
  onUpdateProfileName,
  onOpenPairing,
  onOpenImport,
  onDataChanged,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [nameDraft, setNameDraft] = useState(profile.displayName);
  const [storage, setStorage] = useState({
    messagesCount: 0,
    messagesBytes: 0,
    mediaCount: 0,
    mediaBytes: 0,
    thumbCount: 0,
    thumbBytes: 0,
    transfersBytes: 0,
    callsCount: 0,
    importsCount: 0,
  });

  // Backup state
  const [backupPass, setBackupPass] = useState('');
  const [backupIncludeMedia, setBackupIncludeMedia] = useState(true);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);

  // Diagnostics state
  const [diagRunning, setDiagRunning] = useState(false);
  const [diagResults, setDiagResults] = useState<Array<{ label: string; ok: boolean; detail: string }>>([]);

  const refreshStorage = () => {
    vaultDb.getStorageUsage().then(setStorage).catch(() => undefined);
  };

  useEffect(() => {
    refreshStorage();
  }, []);

  const handleExportBackup = async () => {
    if (backupPass.trim().length < 6) {
      setBackupMsg('Please choose a passphrase of at least 6 characters.');
      return;
    }
    setBackupBusy(true);
    setBackupMsg(null);
    try {
      const json = await vaultDb.exportEncryptedBackup(backupPass, backupIncludeMedia);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cove-backup-${new Date().toISOString().slice(0, 10)}.covebackup`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setBackupMsg('Encrypted backup downloaded. Store your passphrase safely — it cannot be recovered.');
      setBackupPass('');
    } catch (err) {
      setBackupMsg(err instanceof Error ? err.message : 'Backup export failed');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleRestoreBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (backupPass.trim().length < 6) {
      setBackupMsg('Enter your backup passphrase above before selecting the restore file.');
      return;
    }
    setBackupBusy(true);
    setBackupMsg(null);
    try {
      const text = await file.text();
      const res = await vaultDb.restoreEncryptedBackup(text, backupPass);
      setBackupMsg(`Restored ${res.restoredMessages} messages, ${res.restoredMedia} media items, and ${res.restoredCalls} calls.`);
      setBackupPass('');
      refreshStorage();
      onDataChanged();
    } catch {
      setBackupMsg('Restore failed — check that your passphrase matches this backup.');
    } finally {
      setBackupBusy(false);
    }
  };

  const runDiagnostics = async () => {
    setDiagRunning(true);
    const out: Array<{ label: string; ok: boolean; detail: string }> = [];
    try {
      const c = await runCryptoSelfTest();
      out.push({ label: 'E2EE key agreement & encryption', ok: c.ok, detail: `${c.details} (${c.durationMs}ms)` });
    } catch (err) {
      out.push({ label: 'E2EE key agreement & encryption', ok: false, detail: String(err) });
    }
    try {
      const s = await vaultDb.runStorageSelfTest();
      out.push({ label: 'Encrypted local Vault at-rest', ok: s.ok, detail: `Verified ciphertext storage (${s.durationMs}ms)` });
    } catch (err) {
      out.push({ label: 'Encrypted local Vault at-rest', ok: false, detail: String(err) });
    }
    try {
      const h = await checkRelayHealth();
      out.push({ label: 'Zero-knowledge relay server', ok: h.ok, detail: `Reachable (${new Date(h.serverTime).toLocaleTimeString()})` });
    } catch (err) {
      out.push({ label: 'Zero-knowledge relay server', ok: false, detail: err instanceof Error ? err.message : 'Unreachable' });
    }
    setDiagResults(out);
    setDiagRunning(false);
  };

  return (
    <div className="flex flex-col h-full bg-[#000000] dark:bg-[#000000]">
      <div className="px-4 sm:px-6 py-4 border-b border-[#242424] bg-[#080808]/95 backdrop-blur-md flex items-center justify-between shrink-0">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Profile &amp; Privacy</h1>
          <p className="text-xs text-neutral-400 dark:text-[#8C8C8C]">
            Identity, paired devices, encryption, storage, and backups
          </p>
        </div>
        <span className="px-2.5 py-1 rounded border border-[#242424] bg-[#111111] text-[10px] font-mono uppercase tracking-wider text-[#8C8C8C]">
          OLED Black
        </span>
      </div>

      <div className="flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="max-w-3xl mx-auto space-y-6 pb-8">
          {/* Install app banner (when installable PWA) */}
          {!isInstalled && (isInstallable || isIOS) && (
            <section className="rounded-md bg-[#1E1E1E] text-white p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold">Install Cove on this device</h2>
                <p className="text-xs text-white/80 mt-0.5">
                  {isIOS
                    ? 'Tap Share in Safari, then choose Add to Home Screen.'
                    : 'Run full-screen with faster local Vault access and offline support.'}
                </p>
              </div>
              {isInstallable && (
                <button
                  type="button"
                  onClick={install}
                  className="min-h-[42px] px-4 rounded bg-white text-[#FFFFFF] text-xs font-semibold shrink-0"
                >
                  Install app
                </button>
              )}
            </section>
          )}

          {/* Profile & Pairing */}
          <section className="rounded-md bg-[#111111] border border-[#242424] p-5 space-y-4">
            <h2 className="text-sm font-semibold">Identity &amp; paired device</h2>
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <div
                className="h-12 w-12 rounded-md flex items-center justify-center text-white text-lg font-semibold shrink-0"
                style={{ backgroundColor: profile.avatarColor }}
              >
                {profile.displayName.slice(0, 1).toUpperCase()}
              </div>
              <div className="flex-1 flex gap-2">
                <input
                  type="text"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  className="flex-1 min-h-[42px] rounded bg-neutral-950 dark:bg-[#000000] px-3 text-sm border border-[#242424] focus:outline-none focus:ring-2 focus:ring-[#FFFFFF]/45"
                />
                <button
                  type="button"
                  onClick={() => nameDraft.trim() && onUpdateProfileName(nameDraft.trim())}
                  className="min-h-[42px] px-4 rounded bg-[#1E1E1E] text-white text-xs font-medium"
                >
                  Save
                </button>
              </div>
            </div>
            <div className="text-xs text-neutral-400 dark:text-[#8C8C8C]">
              <span>Device fingerprint: </span>
              <span className="font-mono tabular-nums text-neutral-200 dark:text-neutral-800">{profile.publicKeys.fingerprint}</span>
            </div>
            <div className="pt-3 border-t border-[#242424] flex items-center justify-between gap-3">
              <div className="text-xs">
                <p className="font-medium text-neutral-200 dark:text-neutral-800">
                  {activePeer ? `Paired with ${activePeer.displayName}` : 'No paired device yet'}
                </p>
                <p className="text-neutral-400 dark:text-[#8C8C8C]">
                  {activePeer
                    ? activePeer.verified
                      ? 'Safety number verified'
                      : 'Compare safety number to verify identity'
                    : 'Share a short-lived code or QR to link two phones'}
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenPairing}
                className="min-h-[40px] px-4 rounded border border-[#242424] text-xs font-medium hover:bg-[#1A1A1A] shrink-0"
              >
                {activePeer ? 'Manage' : 'Pair'}
              </button>
            </div>
          </section>

          {/* Privacy Controls */}
          <section className="rounded-md bg-[#111111] border border-[#242424] p-5 divide-y divide-[#242424]">
            <h2 className="text-sm font-semibold pb-2 flex items-center gap-2">
              <Shield className="h-4 w-4 text-[#FFFFFF] dark:text-[#FFFFFF]" />
              <span>Privacy controls</span>
            </h2>
            <ToggleRow
              title="Read receipts"
              description="Let your partner see when you have read their messages."
              checked={settings.readReceipts}
              onChange={(v) => onUpdateSettings({ readReceipts: v })}
            />
            <ToggleRow
              title="Typing indicator"
              description="Broadcast typing state while composing messages."
              checked={settings.typingIndicator}
              onChange={(v) => onUpdateSettings({ typingIndicator: v })}
            />
            <ToggleRow
              title="Online & last seen"
              description="Display presence availability inside the chat header."
              checked={settings.shareOnlineStatus}
              onChange={(v) => onUpdateSettings({ shareOnlineStatus: v })}
            />
            <ToggleRow
              title="Notification message previews"
              description="Off by default so lock-screen alerts do not expose text."
              checked={settings.notificationPreviews}
              onChange={(v) => onUpdateSettings({ notificationPreviews: v })}
            />
            <ToggleRow
              title="Save sent media locally"
              description="Keep an encrypted Vault copy of media you send."
              checked={settings.saveSentMediaLocally}
              onChange={(v) => onUpdateSettings({ saveSentMediaLocally: v })}
            />
            <ToggleRow
              title="Mute chat notifications"
              description="Silence alerts without disconnecting message delivery."
              checked={settings.chatMuted}
              onChange={(v) => onUpdateSettings({ chatMuted: v })}
            />
          </section>

          {/* Storage & Archive Imports */}
          <section className="rounded-md bg-[#111111] border border-[#242424] p-5 space-y-4">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <HardDrive className="h-4 w-4 text-[#FFFFFF] dark:text-[#FFFFFF]" />
              <span>Local storage &amp; archive imports</span>
            </h2>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
              <div className="rounded bg-neutral-950 dark:bg-[#000000] p-3">
                <p className="text-neutral-400">Messages</p>
                <p className="mt-1 text-base font-semibold">{storage.messagesCount}</p>
                <p className="text-[11px] text-neutral-400">{formatBytes(storage.messagesBytes)}</p>
              </div>
              <div className="rounded bg-neutral-950 dark:bg-[#000000] p-3">
                <p className="text-neutral-400">Encrypted media</p>
                <p className="mt-1 text-base font-semibold">{storage.mediaCount}</p>
                <p className="text-[11px] text-neutral-400">{formatBytes(storage.mediaBytes)}</p>
              </div>
              <div className="rounded bg-neutral-950 dark:bg-[#000000] p-3">
                <p className="text-neutral-400">Thumbnails</p>
                <p className="mt-1 text-base font-semibold">{storage.thumbCount}</p>
                <p className="text-[11px] text-neutral-400">{formatBytes(storage.thumbBytes)}</p>
              </div>
              <div className="rounded bg-neutral-950 dark:bg-[#000000] p-3">
                <p className="text-neutral-400">Archive imports</p>
                <p className="mt-1 text-base font-semibold">{imports.length}</p>
                <p className="text-[11px] text-neutral-400">{storage.callsCount} calls</p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={onOpenImport}
                className="min-h-[40px] px-3.5 rounded bg-[#1E1E1E] text-white text-xs font-medium flex items-center gap-1.5"
              >
                <FileArchive className="h-3.5 w-3.5" />
                <span>Import export ZIP</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  const freed = await vaultDb.clearNonSavedCache();
                  setBackupMsg(`Cleared ${formatBytes(freed)} of unsaved cached media.`);
                  refreshStorage();
                  onDataChanged();
                }}
                className="min-h-[40px] px-3.5 rounded border border-[#242424] text-xs font-medium hover:bg-[#1A1A1A]"
              >
                Clear unsaved cache
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (!window.confirm('Clear all local chat messages and call history? Saved Vault media will remain.')) return;
                  await vaultDb.clearLocalConversationData();
                  refreshStorage();
                  onDataChanged();
                }}
                className="min-h-[40px] px-3.5 rounded text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 text-xs font-medium flex items-center gap-1.5 hover:bg-rose-50 dark:hover:bg-rose-950/30"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Clear chat history</span>
              </button>
            </div>
          </section>

          {/* Encrypted Local Backup */}
          <section className="rounded-md bg-[#111111] border border-[#242424] p-5 space-y-3">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Lock className="h-4 w-4 text-[#FFFFFF] dark:text-[#FFFFFF]" />
              <span>Encrypted backup &amp; restore</span>
            </h2>
            <p className="text-xs text-neutral-400 dark:text-[#8C8C8C] leading-relaxed">
              Protected with PBKDF2-SHA256 (310,000 iterations) and AES-256-GCM. No plaintext cloud backup is ever performed automatically.
            </p>
            <input
              type="password"
              value={backupPass}
              onChange={(e) => setBackupPass(e.target.value)}
              placeholder="Backup passphrase (6+ characters)"
              className="w-full min-h-[42px] rounded bg-neutral-950 dark:bg-[#000000] px-3.5 text-sm border border-[#242424] focus:outline-none focus:ring-2 focus:ring-[#FFFFFF]/45"
            />
            <label className="flex items-center gap-2 text-xs text-[#8C8C8C] cursor-pointer">
              <input
                type="checkbox"
                checked={backupIncludeMedia}
                onChange={(e) => setBackupIncludeMedia(e.target.checked)}
                className="accent-[#FFFFFF]"
              />
              <span>Include locally stored media blobs (up to 15 MB per item)</span>
            </label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={backupBusy}
                onClick={handleExportBackup}
                className="min-h-[40px] px-4 rounded bg-[#1E1E1E] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Export encrypted backup</span>
              </button>
              <label className="min-h-[40px] px-4 rounded border border-[#242424] text-xs font-medium flex items-center gap-1.5 cursor-pointer hover:bg-[#1A1A1A]">
                <Upload className="h-3.5 w-3.5" />
                <span>Restore backup file</span>
                <input type="file" accept=".covebackup,.json" className="hidden" onChange={handleRestoreBackup} />
              </label>
            </div>
            {backupMsg && <p className="text-xs text-[#FFFFFF] dark:text-[#FFFFFF]">{backupMsg}</p>}
          </section>

          {/* Self-Test Diagnostics */}
          <section className="rounded-md bg-[#111111] border border-[#242424] p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <Activity className="h-4 w-4 text-[#FFFFFF] dark:text-[#FFFFFF]" />
                <span>Verification self-test</span>
              </h2>
              <button
                type="button"
                disabled={diagRunning}
                onClick={runDiagnostics}
                className="min-h-[38px] px-3.5 rounded border border-[#242424] text-xs font-medium hover:bg-[#1A1A1A]"
              >
                {diagRunning ? 'Testing…' : 'Run checks'}
              </button>
            </div>
            {diagResults.length > 0 && (
              <ul className="space-y-2 text-xs">
                {diagResults.map((r) => (
                  <li key={r.label} className="flex items-start gap-2 rounded bg-neutral-950 dark:bg-[#000000] p-3">
                    <CheckCircle2 className={`h-4 w-4 shrink-0 mt-0.5 ${r.ok ? 'text-[#FFFFFF]' : 'text-rose-500'}`} />
                    <div>
                      <p className="font-medium">{r.label}</p>
                      <p className="text-neutral-400 dark:text-[#8C8C8C]">{r.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Honest Privacy Limits */}
          <section className="rounded-md bg-[#111111] border border-[#242424] p-5 space-y-2 text-xs text-[#8C8C8C] leading-relaxed">
            <h2 className="text-sm font-semibold text-white">Honest privacy boundaries</h2>
            <p>
              End-to-end encryption protects message text, media, voice notes, and backups in transit and on the relay server. The server only sees routing device IDs, public identity keys, timestamps, and opaque ciphertext sizes.
            </p>
            <p>
              Screenshot blocking cannot be guaranteed against external cameras, rooted/compromised devices, or browser screen capture. View-once Snaps minimize casual saving, not physical copying. If you lose both your device keys and your backup passphrase, encrypted history cannot be recovered.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
};
