import React, { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileArchive, ShieldCheck, X } from 'lucide-react';
import { formatBytes } from '../core/media/thumbnails';
import type { ImportRecord, MediaCategory } from '../core/storage/types';
import { commitArchiveImport, scanArchiveZip, type ScanResult } from '../features/import/archiveImporter';

interface ImportWizardModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (record: ImportRecord) => void;
}

export const ImportWizardModal: React.FC<ImportWizardModalProps> = ({ open, onClose, onImported }) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelRef = useRef(false);

  const [step, setStep] = useState<'select' | 'scanning' | 'preview' | 'importing' | 'done'>('select');
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [sourceLabel, setSourceLabel] = useState('Account export A');
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [categories, setCategories] = useState<Set<MediaCategory>>(new Set(['photo', 'video', 'audio']));
  const [progress, setProgress] = useState({ done: 0, total: 0, file: '' });
  const [result, setResult] = useState<ImportRecord | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const resetAndClose = () => {
    cancelRef.current = true;
    if (scan?._rawZip) delete scan._rawZip;
    setScan(null);
    setStep('select');
    setError(null);
    setResult(null);
    onClose();
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setStep('scanning');
    try {
      const res = await scanArchiveZip(file);
      setScan(res);
      setStep('preview');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to inspect archive');
      setStep('select');
    }
    e.target.value = '';
  };

  const toggleCategory = (cat: MediaCategory) => {
    setCategories((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };

  const startImport = async () => {
    if (!scan) return;
    cancelRef.current = false;
    setStep('importing');
    setError(null);
    try {
      const record = await commitArchiveImport({
        scan,
        sourceLabel,
        selectedCategories: categories,
        skipDuplicates,
        onProgress: (done, total, file) => setProgress({ done, total, file }),
        shouldCancel: () => cancelRef.current,
      });
      setResult(record);
      setStep('done');
      onImported(record);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed');
      setStep('preview');
    }
  };

  const selectedCount = scan
    ? scan.entries.filter((e) => categories.has(e.category) && (!skipDuplicates || !e.isDuplicate)).length
    : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm p-0 sm:p-4">
      <div className="w-full max-w-lg rounded-t-3xl sm:rounded-md bg-[#111111] border border-[#242424] shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#242424]">
          <h2 className="text-base font-semibold tracking-tight">Import account export archive</h2>
          <button
            type="button"
            onClick={resetAndClose}
            aria-label="Close import wizard"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded text-neutral-400 hover:bg-neutral-900 dark:hover:bg-white/5"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          {error && (
            <div className="rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {step === 'select' && (
            <div className="space-y-4">
              <div className="rounded-md border-2 border-dashed border-neutral-700 dark:border-[#242424] p-8 text-center">
                <FileArchive className="mx-auto h-10 w-10 text-[#FFFFFF] dark:text-[#FFFFFF]" />
                <h3 className="mt-3 text-sm font-semibold">Select an official export ZIP file</h3>
                <p className="mt-1.5 text-xs text-neutral-400 dark:text-[#8C8C8C] leading-relaxed">
                  Inspected and decrypted 100% locally in your browser. Nothing is uploaded to any server, and no external account login is ever requested.
                </p>
                <input
                  ref={inputRef}
                  type="file"
                  accept=".zip,application/zip"
                  onChange={handleFile}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  className="mt-5 min-h-[46px] px-6 rounded bg-[#1E1E1E] hover:bg-[#262626] text-white text-xs font-medium"
                >
                  Choose ZIP archive
                </button>
              </div>
              <div className="flex items-start gap-2.5 text-xs text-[#8C8C8C] leading-relaxed">
                <ShieldCheck className="h-4 w-4 shrink-0 text-[#FFFFFF] mt-0.5" />
                <span>
                  Automatic safety checks reject path traversal entries, executables, malformed archives, and decompression bombs. Missing sender or date fields are labeled Unknown rather than guessed.
                </span>
              </div>
            </div>
          )}

          {step === 'scanning' && (
            <div className="py-12 text-center space-y-3">
              <div className="mx-auto h-10 w-10 rounded-full border-2 border-[#FFFFFF] border-t-transparent animate-spin" />
              <p className="text-sm font-medium">Inspecting archive safely…</p>
              <p className="text-xs text-neutral-400 dark:text-[#8C8C8C]">
                Validating paths, parsing metadata, and computing SHA-256 hashes.
              </p>
            </div>
          )}

          {step === 'preview' && scan && (
            <div className="space-y-4">
              <div className="rounded-md bg-neutral-950 dark:bg-[#000000] p-4 border border-[#242424]">
                <p className="text-sm font-semibold truncate">{scan.archiveName}</p>
                <p className="mt-1 text-xs text-neutral-400 dark:text-[#8C8C8C] tabular-nums">
                  {formatBytes(scan.totalUncompressedBytes)} media · {scan.metadataFilesParsed} metadata files parsed
                </p>
                <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
                  <div><p className="text-neutral-400">Photos</p><p className="text-lg font-semibold">{scan.counts.photos}</p></div>
                  <div><p className="text-neutral-400">Videos</p><p className="text-lg font-semibold">{scan.counts.videos}</p></div>
                  <div><p className="text-neutral-400">Audio</p><p className="text-lg font-semibold">{scan.counts.audio}</p></div>
                  <div><p className="text-neutral-400">Duplicates</p><p className="text-lg font-semibold">{scan.counts.duplicates}</p></div>
                </div>
              </div>

              {scan.errors.length > 0 && (
                <div className="rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 p-3 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>
                    {scan.errors.length} unsafe or unreadable {scan.errors.length === 1 ? 'entry' : 'entries'} were automatically blocked and logged.
                  </span>
                </div>
              )}

              <div>
                <label htmlFor="imp-source" className="block text-xs font-medium text-[#8C8C8C] mb-1.5">
                  Source provenance label
                </label>
                <input
                  id="imp-source"
                  type="text"
                  value={sourceLabel}
                  onChange={(e) => setSourceLabel(e.target.value)}
                  placeholder="Account export A"
                  className="w-full min-h-[44px] rounded bg-neutral-950 dark:bg-[#000000] px-3.5 text-sm border border-[#242424] focus:outline-none focus:ring-2 focus:ring-[#FFFFFF]/45"
                />
              </div>

              <div>
                <span className="block text-xs font-medium text-[#8C8C8C] mb-2">
                  Include categories
                </span>
                <div className="grid grid-cols-3 gap-2">
                  {(['photo', 'video', 'audio'] as MediaCategory[]).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => toggleCategory(cat)}
                      className={`min-h-[42px] rounded text-xs font-medium capitalize border transition-colors ${
                        categories.has(cat)
                          ? 'bg-[#1E1E1E]/30 border-[#FFFFFF] text-[#FFFFFF] dark:text-[#FFFFFF]'
                          : 'border-[#242424] text-neutral-400'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-2.5 text-xs text-neutral-700 dark:text-neutral-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={skipDuplicates}
                  onChange={(e) => setSkipDuplicates(e.target.checked)}
                  className="h-4 w-4 accent-[#FFFFFF]"
                />
                <span>Skip exact SHA-256 duplicates already in Vault</span>
              </label>

              <button
                type="button"
                disabled={selectedCount === 0}
                onClick={startImport}
                className="w-full min-h-[48px] rounded bg-[#1E1E1E] hover:bg-[#262626] disabled:opacity-40 text-white text-sm font-medium"
              >
                Encrypt &amp; import {selectedCount} {selectedCount === 1 ? 'item' : 'items'}
              </button>
            </div>
          )}

          {step === 'importing' && (
            <div className="py-8 space-y-4">
              <div className="flex items-center justify-between text-xs tabular-nums">
                <span className="font-medium">Encrypting into local Vault…</span>
                <span>{progress.done} / {progress.total}</span>
              </div>
              <div className="h-2 rounded-full bg-neutral-900 dark:bg-[#000000] overflow-hidden">
                <div
                  className="h-full bg-[#1E1E1E] transition-all duration-200"
                  style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }}
                />
              </div>
              <p className="text-xs text-neutral-400 dark:text-[#8C8C8C] truncate font-mono">{progress.file}</p>
              <button
                type="button"
                onClick={() => { cancelRef.current = true; }}
                className="w-full min-h-[42px] rounded border border-[#242424] text-xs font-medium text-neutral-400 dark:text-neutral-700"
              >
                Cancel import
              </button>
            </div>
          )}

          {step === 'done' && result && (
            <div className="py-4 text-center space-y-4">
              <CheckCircle2 className="mx-auto h-12 w-12 text-[#FFFFFF] dark:text-[#FFFFFF]" />
              <div>
                <h3 className="text-base font-semibold">Import complete</h3>
                <p className="mt-1 text-xs text-neutral-400 dark:text-[#8C8C8C] tabular-nums">
                  {result.photoCount} photos · {result.videoCount} videos · {result.audioCount} audio · {formatBytes(result.totalBytes)} encrypted locally
                </p>
              </div>
              <button
                type="button"
                onClick={resetAndClose}
                className="w-full min-h-[48px] rounded bg-[#1E1E1E] hover:bg-[#262626] text-white text-sm font-medium"
              >
                View imported media
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
