# Cove — Two-Device Verification Checklist

Use two separate browsers/phones (or two isolated tabs: `/` and `/?profile=b`) against the running relay server.

## Phase 0 — Feasibility & Cryptography
- [ ] Run **Settings → Verification self-test → Run checks** and confirm E2EE, encrypted Vault storage, and relay health all pass.
- [ ] Open browser DevTools → Application → IndexedDB → `cove_vault_v1` → `media_blobs` and confirm stored blobs are opaque AES-GCM ciphertext.
- [ ] Inspect `data/relay_state.json` on the server after sending messages and confirm zero plaintext message text exists.

## Phase 1 — Pairing & Real E2EE Chat
- [ ] Create local identity on Device A and Device B.
- [ ] Generate a 6-character pairing code / QR on Device A and accept it on Device B.
- [ ] Confirm both devices show the identical 6-block Safety Number and mark as verified.
- [ ] Exchange messages in both directions; verify sent → delivered → read ticks update live.
- [ ] Test swipe-right-to-reply on mobile touch and context menu Reply/React/Star/Pin/Edit/Delete on desktop.
- [ ] Turn Device B offline (DevTools → Offline), send messages from Device A, bring Device B back online, and confirm queued messages arrive once without duplicates.
- [ ] Verify disappearing message timer removes expired messages locally.
- [ ] Test Unpair & Revoke; confirm revoked device can no longer deliver envelopes.

## Phase 2 — Media, Snaps, Voice Notes & Vault
- [ ] Capture a photo and a video using the in-app camera; send as Chat, Snap (view-once), and Save to Vault.
- [ ] Record a voice note directly in chat and play it back inside the Vault viewer.
- [ ] Multi-select 3+ photos/videos and send as a single batch; observe live batch progress tray and cancel control.
- [ ] Filter Vault by combinable chips (e.g., `Favourites` + `Videos` + `Received`), month dropdown, and search query.
- [ ] Toggle `Saved` and `Favourite` independently and verify filters reflect them separately.
- [ ] Turn offline and confirm already-cached Vault media and thumbnails still decrypt and view.

## Phase 3 — Offline Archive Import
- [ ] Select a ZIP archive containing photos, videos, JSON/HTML metadata, and a duplicate file.
- [ ] Verify preview counts match files found and unsafe entries (e.g., `../evil.txt` or `.exe`) are blocked.
- [ ] Commit import with a provenance label (e.g., `Account export A`) and confirm missing metadata reads `Unknown`.
- [ ] Re-import the same ZIP with "Skip exact SHA-256 duplicates" checked and verify duplicates are skipped.

## Phase 4 & 5 — Calls, Consent Recording & Backup
- [ ] Place an audio call and a video call between Device A and Device B; test mute, camera toggle, and hangup.
- [ ] Request call recording from Device A; verify recording does **not** begin until Device B clicks "Allow recording".
- [ ] Confirm both devices show the persistent red recording timer and saved recording appears encrypted in the Vault.
- [ ] Export an encrypted `.covebackup` file using a passphrase, clear local history, and restore it with the same passphrase.
