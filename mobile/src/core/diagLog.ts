/**
 * Redaction-safe local diagnostic log (Part 4).
 * STRICT INVARIANT: Never stores message text, keys, tokens, URLs, or file contents.
 * Only timestamp, level, component tag, and short sanitized error/event code.
 */
import * as FileSystem from 'expo-file-system';

export type DiagLevel = 'info' | 'warn' | 'error';

interface DiagEntry {
  t: string;
  lvl: DiagLevel;
  tag: string;
  code: string;
}

const MAX_ENTRIES = 200;
const LOG_FILE = `${FileSystem.documentDirectory ?? ''}cove_diag.log`;
const buffer: DiagEntry[] = [];
let loaded = false;

function sanitizeCode(raw: string): string {
  // Strip hex/base64 secrets, URLs, tokens, and keep only short alphanumeric event codes
  return raw
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[A-Za-z0-9+/=_-]{24,}/g, '[redacted]')
    .replace(/[^A-Za-z0-9_.:/\- ]/g, ' ')
    .trim()
    .slice(0, 80);
}

async function ensureLoaded(): Promise<void> {
  if (loaded || !FileSystem.documentDirectory) return;
  loaded = true;
  try {
    const info = await FileSystem.getInfoAsync(LOG_FILE);
    if (!info.exists) return;
    const raw = await FileSystem.readAsStringAsync(LOG_FILE);
    const lines = raw.split('\n').filter(Boolean).slice(-MAX_ENTRIES);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as DiagEntry;
        if (entry?.t && entry?.tag && entry?.code) buffer.push(entry);
      } catch {}
    }
  } catch {}
}

let flushTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleFlush(): void {
  if (!FileSystem.documentDirectory || flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const text = buffer.slice(-MAX_ENTRIES).map((e) => JSON.stringify(e)).join('\n');
    FileSystem.writeAsStringAsync(LOG_FILE, text).catch(() => {});
  }, 800);
}

export function logDiag(lvl: DiagLevel, tag: string, code: string): void {
  const entry: DiagEntry = {
    t: new Date().toISOString(),
    lvl,
    tag: sanitizeCode(tag).slice(0, 24) || 'app',
    code: sanitizeCode(code) || 'event',
  };
  buffer.push(entry);
  if (buffer.length > MAX_ENTRIES) buffer.splice(0, buffer.length - MAX_ENTRIES);
  scheduleFlush();
}

export async function exportDiagnosticLogText(): Promise<string> {
  await ensureLoaded();
  const header = `Cove Diagnostic Log (redacted — no messages, keys, tokens, or files)\nGenerated: ${new Date().toISOString()}\nEntries: ${buffer.length}\n---\n`;
  if (buffer.length === 0) return `${header}(empty)\n`;
  return header + buffer.map((e) => `${e.t} [${e.lvl.toUpperCase()}] ${e.tag}: ${e.code}`).join('\n');
}

export async function clearDiagnosticLog(): Promise<void> {
  buffer.length = 0;
  if (FileSystem.documentDirectory) {
    await FileSystem.deleteAsync(LOG_FILE, { idempotent: true }).catch(() => {});
  }
}
