# Cove — Architecture Decision Records (ADR) & Android Roadmap

## ADR-01: End-to-End Encryption Protocol
- **Decision:** Standard **Web Crypto API** primitives: ECDH (`P-256`) for key agreement, `HKDF-SHA256` for conversation key derivation, `ECDSA (P-256, SHA-256)` for sender-signed envelopes, and `AES-256-GCM` with fresh 96-bit random IV per message/object.
- **Media encryption:** Each media attachment and thumbnail is encrypted with a fresh random 256-bit Data Encryption Key (DEK); the DEK and IV are delivered strictly inside the E2EE message envelope.
- **Rationale:** Avoids homemade cryptography and avoids adopting `signalapp/libsignal` directly (which notes external usage is unsupported). Native Android port can wrap the same interface (`core/crypto/`) with a reviewed Double Ratchet library (e.g., `libsignal` fork under audit, `olm`/`vodozemac`, or MLS).

## ADR-02: Local-First Encrypted Storage
- **Web/PWA Runtime (implemented):** IndexedDB (`cove_vault_v1`) holding non-extractable `CryptoKey` objects for device identity and the vault master key. Every media blob and thumbnail is AES-256-GCM encrypted at rest before persistence.
- **Native Android Target:** Replace `core/storage/vaultDb.ts` with `sqlcipher-android` (current maintained package, never the deprecated `android-database-sqlcipher`) with keys wrapped in Android Keystore, plus `FLAG_SECURE` on sensitive viewer activities.

## ADR-03: Zero-Knowledge Relay Backend
- **Decision:** Minimal Express + WebSocket (`ws`) relay storing only:
  - Routing device IDs, public identity keys, and SHA-256-hashed bearer tokens.
  - Short-lived single-use hashed pairing codes (15-min TTL).
  - Encrypted message envelopes awaiting delivery (TTL + deleted immediately on ACK).
  - Temporary chunked encrypted media blobs on disk (`data/relay_blobs/`, strict `path.resolve` + `path.sep` confinement, SHA-256 verification, TTL sweep, deleted on recipient ACK).
  - Ephemeral WebRTC signalling messages (offer, answer, ICE candidates, recording consent).
- **Never stored on server:** plaintext message text, plaintext media, voice notes, call recordings, decryption keys, or a readable media gallery.
- **Production Scaling Path:** Swap the local JSON/filesystem adapter in `server.ts` behind repository interfaces with MongoDB (TTL indexes on control-plane records only, never media blobs) + S3/MinIO object storage.

## ADR-04: Real-Time Calls & Dual-Consent Recording
- **Decision:** Direct 1:1 WebRTC (`RTCPeerConnection`) protected by DTLS-SRTP. Signalling travels over the authenticated WebSocket relay.
- **NAT Traversal:** `GET /api/ice-servers` supports short-lived HMAC-SHA1 TURN credentials (`TURN_URL` + `TURN_SECRET` env vars) for cellular/symmetric-NAT calls.
- **Call Recording:** Disabled by default; impossible to start until the peer explicitly sends `call:recording_consent { accepted: true }`. Both participants see a persistent recording indicator and timer; output is encrypted locally into the Vault.

## ADR-05: Offline Archive Import (Snapchat Exports)
- **Decision:** 100% client-side offline ZIP inspection and import using `fflate`.
- **Safety Controls:** Rejects path traversal (`../`, absolute paths), executables/scripts, oversized entries, and high-ratio decompression bombs. Computes SHA-256 content hashes for exact deduplication and idempotent re-imports. Marks missing sender/date metadata honestly as `Unknown`.

## Honest Security Boundaries
- E2EE protects content in transit and from the relay operator; it does **not** protect an unlocked or compromised device.
- Screenshot blocking (including Android `FLAG_SECURE`) cannot stop an external camera photographing the screen.
- Losing both the device keys and the PBKDF2-protected backup passphrase means losing access to encrypted history.
- Web/PWA builds cannot directly compile native Android APKs/AABs or access Android WorkManager; use this verified full-stack protocol & React UI logic as the shared core when migrating to an Expo Development Build / Bare React Native Android project.
