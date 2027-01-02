import { useEffect, useState } from 'react';
import { isEncryptedVaultUri, resolveDecryptedMediaUri } from '../core/media';
import type { MediaKind } from '../core/storage';

/**
 * Resolves an encrypted `.cove` Vault file into a temporary cache URI for display/playback.
 * Plaintext legacy URIs pass straight through until migration completes.
 */
export function useDecryptedMediaUri(
  vaultUri: string | null | undefined,
  kind: MediaKind,
  mimeType?: string,
): { uri: string | null; failed: boolean } {
  const needsDecrypt = Boolean(vaultUri && isEncryptedVaultUri(vaultUri));
  const [uri, setUri] = useState<string | null>(needsDecrypt ? null : vaultUri ?? null);
  const [failed, setFailed] = useState(false);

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
    setUri(null);
    resolveDecryptedMediaUri(vaultUri, kind, mimeType)
      .then((resolved) => {
        if (active) setUri(resolved);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [vaultUri, kind, mimeType]);

  return { uri, failed };
}
