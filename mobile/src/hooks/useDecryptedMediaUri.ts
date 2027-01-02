import { useCallback, useEffect, useState } from 'react';
import {
  getCachedDecryptedUri,
  isEncryptedVaultUri,
  resolveDecryptedMediaUri,
  thumbnailUriFor,
} from '../core/media';
import type { MediaKind } from '../core/storage';

/**
 * Resolves an encrypted `.cove` Vault file into a temporary cache URI.
 * - Uses instant memory-cache initial value (zero spinner flash!)
 * - Supports preferThumb for fast Chat/Vault lists
 * - Exposes retry() so failed loads are never permanently stuck on "Media removed"
 */
export function useDecryptedMediaUri(
  vaultUri: string | null | undefined,
  kind: MediaKind,
  mimeType?: string,
  preferThumb = false,
): { uri: string | null; failed: boolean; retry: () => void } {
  const initial =
    (preferThumb && vaultUri ? getCachedDecryptedUri(thumbnailUriFor(vaultUri)) : null) ??
    getCachedDecryptedUri(vaultUri);

  const [uri, setUri] = useState<string | null>(initial);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const retry = useCallback(() => {
    setFailed(false);
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    setFailed(false);
    if (!vaultUri) {
      setUri(null);
      return;
    }
    if (!isEncryptedVaultUri(vaultUri)) {
      setUri(vaultUri);
      return;
    }
    const warm =
      (preferThumb ? getCachedDecryptedUri(thumbnailUriFor(vaultUri)) : null) ??
      getCachedDecryptedUri(vaultUri);
    if (warm) setUri(warm);

    resolveDecryptedMediaUri(vaultUri, kind, mimeType, preferThumb)
      .then((resolved) => {
        if (active) {
          setFailed(false);
          setUri(resolved);
        }
      })
      .catch(() => {
        if (active && !warm) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [vaultUri, kind, mimeType, preferThumb, attempt]);

  return { uri, failed, retry };
}
