# Private Messenger & Media Vault — Product Requirements and Build Specification

**Document type:** Product brief + technical build specification + coding-agent master prompt  
**Project status:** Proposed; implementation must be real and tested, not a UI mock  
**Initial platform:** Android  
**Primary use case:** A private one-to-one messenger for two people, with a Snapchat-inspired media experience and a local-first encrypted archive  
**Working name:** Choose a product name before release. Do not use Snapchat, WhatsApp, or their logos/branding in the app identity.

---

## 1. Product vision

Build a lightweight, fast, private, Android-first messenger for two people. It should combine the familiar direct-chat experience of a modern messenger with a rich personal media library inspired by the convenience of Snapchat Memories and chat media.

The app must be a **working communication product**, not a collection of placeholder screens. Both users should be able to install the app on separate phones, pair their accounts, exchange messages and media over the internet, make real audio/video calls, and browse their own local media archive.

The product is **local-first, not serverless**:

- Each phone stores its own chat database and media library locally in app-private storage.
- Local content remains available while the phone is offline.
- Content is encrypted on the device and end-to-end encrypted before it leaves the device.
- A small backend is still required for account pairing, offline message delivery, push notifications, call signalling, and temporary encrypted media transfer.
- The backend must not receive readable message text, readable media, voice-note content, or call recordings.
- Temporary server copies should be deleted after delivery/acknowledgement or their configured expiry. The phone remains the main archive.

**Important product truth:** Two phones cannot reliably exchange internet messages while one is offline without some delivery mechanism. A direct peer-to-peer connection can be used when both phones are online, but it cannot replace an offline queue. The server is therefore a minimal encrypted relay—not a cloud chat-history database.

## 2. Core product principles

1. **Real functionality first.** Do not label buttons as working unless their complete user flow is implemented and tested on two physical Android devices.
2. **Local-first storage.** Chat history, imported archives, saved media, favourites, recordings, and thumbnails belong in encrypted app-private storage on each device.
3. **End-to-end encryption (E2EE).** The sender's device encrypts content; only an authorised recipient device can decrypt it. The backend must not have content-decryption keys.
4. **No unnecessary features.** No public feed, algorithmic timeline, ads, tracking SDKs, public profiles, or unrelated social features in the initial release.
5. **Fast interaction.** Optimistic message sending, responsive swipe gestures, virtualised lists, thumbnail-first browsing, background transfer queues, and resumable uploads/downloads.
6. **Clear controls.** Users must understand whether media is local, pending, delivered, saved, favourited, imported, or temporarily cached.
7. **Honest privacy.** Do not promise that screenshots, external cameras, rooted devices, malware, or a recipient's deliberate copying can be made impossible. Explain protection boundaries in the privacy screen.
8. **No homemade cryptography.** Use a maintained, reviewed E2EE protocol and established cryptographic libraries. Do not invent a key exchange, cipher, or message protocol.

## 3. Users and initial scope

### Initial release

- Two private users, each using their own Android phone.
- One-to-one chat and one-to-one audio/video calls.
- Invite-code or QR-based pairing.
- Each user has their own local database and local media vault.
- Support a future path to additional contacts and group chats, but do not build group chat before the two-person experience is reliable.

### Account and pairing

- Create a local app identity and device key pair during first setup.
- Pair the second person using a short-lived QR code or invitation code.
- Show a verification QR code / safety fingerprint that both users can compare in person or through a trusted channel.
- Store each device's identity and session state securely.
- Provide a clear way to remove a paired device, revoke a lost device, and re-pair.
- Do not require access to the phone contacts list for the initial two-person setup.
- Do not ask for or store either user's Snapchat credentials.

## 4. Required features

### 4.1 One-to-one chat

Implement:

- Text messages with timestamps.
- Sent, delivered, and read states.
- Typing indicator, with a privacy setting to disable it.
- Online / last-seen indicator, optional and user-controlled.
- Reply to a message.
- **Swipe right on a message to reply** (with an accessible long-press alternative).
- Message reactions (a small, restrained set of emoji reactions).
- Copy text, select text, and forward within the private conversation where appropriate.
- Edit and delete controls with clear rules and visible edited/deleted state.
- Pin important messages in the conversation.
- Star/save individual messages.
- Search message text locally.
- Date separators and unread-message marker.
- Reliable delivery queue for intermittent networks.
- Retry failed sends without creating duplicate messages.
- Optional disappearing-message timer, explicitly selected by the sender and shown to both users.
- Message notifications that do not expose message text by default; offer a user-controlled preview setting.

### 4.2 Photos, videos, audio, and files

Support sending:

- Photos from the in-app camera.
- Photos selected from the Android photo picker.
- Videos captured in-app.
- Videos selected from the device picker.
- Voice notes recorded inside the chat.
- Audio files selected from the device.
- General files/documents as a basic messenger feature, with a visible file type and size.

Required transfer behaviour:

- Multi-select several media items and send them as one **batch / album**, not as a slow sequence of manual single-item sends.
- Show one batch progress view with per-item status, total progress, retry, cancel, and pause where supported.
- Upload/download in controlled parallel workers; do not overwhelm the phone or mobile network.
- Chunk large files, verify integrity, and resume after network loss or app restart.
- Preserve original quality by default where practical; offer an optional smaller/faster version for large videos.
- Show estimated size before sending and make file-size/duration limits configurable.
- Use a content hash to detect duplicate imports/transfers without treating different files as identical.
- Make send state clear: queued, encrypting, uploading, sent, delivered, failed, or cancelled.
- Keep a local encrypted copy after sending only according to the user's save setting.

### 4.3 Snaps (private media messages)

A Snap is a photo, video, or audio item sent as a media-first message.

- Support photos, videos, and audio Snaps.
- Do not impose Snapchat's short video-duration behaviour. Allow longer videos subject to configurable size, duration, available storage, and network limits.
- Offer optional view-once or expiry behaviour, but make the selected expiry visible to both people.
- Allow a recipient to save a Snap into the app's local vault when the sender's rules permit it.
- Allow a user to star/favourite a Snap.
- Show whether an item is a normal chat attachment, a Snap, an imported archive item, or an in-app recording.
- Do not claim that view-once content cannot be captured externally. Apply in-app screenshot protection where enabled and explain its limits.

### 4.4 Media Library / Vault

This is a major part of the product and must be designed as a first-class feature, not a secondary attachment screen.

Provide a fast, searchable local library with filters:

- All media.
- Photos.
- Videos.
- Audio.
- Voice notes.
- Call recordings.
- Saved items.
- Favourites / starred items.
- Sent by me.
- Received from friend.
- Imported from Snapchat archive.
- Date range / month / year.

Required interactions:

- Grid view with lightweight thumbnails.
- Full-screen photo viewer.
- Full-screen video player with seek, pause, resume, playback speed, and duration.
- Audio player with waveform or compact progress view where feasible.
- Swipe left/right to navigate between adjacent items.
- Filter and sort without rescanning the entire media directory on every interaction.
- Favourite/unfavourite toggle.
- Save/unsave toggle, kept separate from favourite.
- Starred messages and starred media should be discoverable in their respective filters.
- Search by available filename, sender, date, media type, and imported metadata.
- Display metadata only when it is actually available; never invent a sender or timestamp.
- Show storage usage and allow users to remove downloaded cache while retaining encrypted message metadata where intended.

### 4.5 In-app camera and recording

The user must be able to create media without leaving the app:

- Quick camera button from chat.
- Take photo, record video, switch front/back camera, flash control, timer, and camera permission handling.
- Record audio/voice note directly in chat.
- Preview, discard, retake, or send before publishing.
- Capture while browsing the app by opening the in-app camera overlay or capture screen.
- Allow users to create a new photo/video/audio item from the media viewer flow.
- Provide a clear recording indicator, timer, and microphone/camera state.

This means recording new content using the app's own camera/microphone. Do not silently record the phone screen, other apps, a call, or another participant. Call recording is a separate consent-controlled capability.

### 4.6 Audio and video calls

Implement real one-to-one calls using WebRTC or an equivalent maintained real-time communication stack.

- Start audio call from chat.
- Start video call from chat.
- Incoming-call screen with accept, decline, and busy states.
- Mute/unmute microphone.
- Camera on/off.
- Switch front/back camera.
- Speaker / earpiece / Bluetooth route where supported.
- Call duration and connection status.
- Reconnect handling when switching Wi-Fi/mobile data.
- Missed-call and call-history entries.
- Call quality adaptation for weak networks.
- STUN/TURN support so calls work across mobile networks and NATs.
- Clear microphone/camera permission prompts.
- Do not store live call media on the backend.

**Call security:** WebRTC normally protects its media transport with DTLS-SRTP. The implementation must verify the selected stack's security properties and must not send media over unencrypted RTP. For the initial one-to-one design, prefer direct peer media where possible and use a TURN relay only when needed. If any SFU or other media server is introduced later, reassess true end-to-end call encryption; do not assume transport encryption alone means the server cannot access media.

### 4.7 Recordings

Support:

- Voice-note recordings.
- Camera video recordings.
- Optional in-app one-to-one call recording only after **both participants explicitly consent**.
- A visible recording indicator for both participants for the entire call-recording period.
- A stop-recording control and a saved recording entry in the local encrypted Vault.
- Recording metadata: participants, start time, duration, and consent state, if available.
- No silent/background call recording, no operating-system call interception, and no recording of other apps.

### 4.8 Favourites and saved content

Keep these as distinct concepts:

- **Saved:** retained in the user's local Vault rather than being only a temporary or view-once item.
- **Favourite:** a personal quick-access marker.
- **Starred message:** a text or media message marked as important in the conversation.

A user can filter the media library by Saved and Favourites independently, and can combine filters (for example: Favourites + Videos + Received from friend).

### 4.9 Basic messenger features

Include only useful essentials:

- Profile name and avatar, editable locally and synchronised as minimal encrypted/profile data where possible.
- Chat mute/unmute.
- Block/unpair contact.
- Clear local conversation data with a clear warning.
- Export an encrypted local backup and restore it using a recovery key/passphrase.
- Storage manager showing database, media, thumbnails, cache, and pending transfer size.
- Network/transfer status.
- Privacy settings for read receipts, typing state, last seen, notification previews, screenshot blocking, and disappearing messages.
- Light and dark themes; use a clean, restrained interface.
- Accessibility labels, dynamic font sizing, and touch targets suitable for Android.

Do not build stories feeds, public discovery, location tracking, ads, analytics profiles, or contact scraping in the initial release.

---

## 5. Snapchat archive import

The user will later provide Snapchat's official account export ZIP file(s). The app must have an **offline import wizard** for those user-provided exports.

### Import requirements

1. Accept a ZIP file selected through Android's Storage Access Framework / document picker.
2. Inspect the archive safely before extraction: reject path traversal, malformed archives, unexpected executable files, and decompression bombs.
3. Never request a Snapchat username/password or log in to Snapchat.
4. Build an import adapter around the actual export structure found in the supplied ZIP. Do not assume a fixed file layout until a real sample is inspected.
5. Search for available media attachments and relevant JSON/HTML/CSV metadata files.
6. Preserve original files and source filenames; do not rewrite originals during import.
7. Compute SHA-256 hashes to identify exact duplicate media across exports.
8. Read sender, recipient, date, caption, and conversation identifiers only when the export actually contains them.
9. If a field is absent or ambiguous, mark it as unknown rather than guessing.
10. Show an import preview: number of photos, videos, audio files, metadata records, duplicates, unreadable files, and total estimated storage.
11. Let the user choose which items to import.
12. Encrypt imported files immediately into the app-private Vault; do not leave a plaintext extraction folder behind.
13. Save an import manifest so the same archive can be re-imported idempotently without duplicating all content.
14. Keep provenance labels such as “Imported from account export A” and “Imported from account export B”.
15. Support importing both users' own exports and merging them into one chronological local library.
16. Never promise that an export contains all historical media. Only import files and metadata actually present in the ZIP.

### Import data model

Each imported media record should support:

- Internal media ID.
- SHA-256 content hash.
- Original filename and archive path.
- Media type and MIME type.
- File size, dimensions, duration where available.
- Original timestamp and timezone where available.
- Sender/owner and recipient where reliable.
- Conversation/thread reference where reliable.
- Caption or text reference where present.
- Import source ID / archive ID.
- Local encrypted file path and encryption-key reference.
- Saved/favourite flags.
- Import status and error details.

---

## 6. UX / screen structure

Keep navigation simple and fast. Suggested bottom navigation:

1. **Chat** — the main one-to-one conversation.
2. **Vault** — all media and recordings, with filters.
3. **Calls** — call history and call actions.
4. **Settings** — privacy, storage, paired devices, import/export, and help.

### Chat screen

- Compact header with friend name, avatar, online state if enabled, and call buttons.
- Message list with text, photo/video/audio, Snap, file, reply, reaction, and status components.
- Composer with text input, attachment, in-app camera, voice-note record, and send.
- Swipe-to-reply gesture with haptic feedback where supported.
- Long-press context menu for reply, star, save, copy, delete, and details.
- Multi-select mode for messages/media where appropriate.
- Smooth scroll and preserved scroll position when opening a media item and returning.

### Vault screen

- Compact filter chips: All, Photos, Videos, Audio, Saved, Favourites, Recordings.
- Additional filters for sender, date, source, and type.
- Grid thumbnails loaded lazily.
- Viewer with swipe navigation and favourite/save controls.
- Never load full-resolution originals for every thumbnail cell.

### Import screen

- Select archive.
- Validate and scan.
- Preview counts and errors.
- Select import categories/items.
- Import progress with pause/cancel/resume where safe.
- Completion summary and “View imported media”.

### Visual direction

- Minimal and premium; content-first.
- Light and dark themes.
- Avoid unnecessary blur, heavy gradients, autoplaying media, and large animations.
- Use native-feeling Android gestures and transitions.
- Prioritise readability, responsiveness, and battery efficiency over decorative effects.

---

## 7. Technical architecture

### 7.1 Recommended implementation direction

**Android-first React Native + TypeScript using an Expo development build / prebuild workflow or a bare React Native project. Do not rely on Expo Go for the finished app.** The app needs native camera, encrypted database, secure-window, background transfer, audio/video, and Android storage integrations. Expo's documentation explains that development builds allow native libraries and native configuration beyond Expo Go.

If a required library is unstable or cannot provide the necessary controls, implement that module as a small native Android Kotlin module rather than faking the feature in JavaScript.

### 7.2 Suggested modules

- `app/` — navigation, screens, UI components, state.
- `features/chat/` — messages, replies, reactions, delivery state.
- `features/media/` — picker, camera, player, viewer, Vault filters.
- `features/calls/` — call lifecycle, permissions, WebRTC integration.
- `features/recording/` — audio/video capture and consent-based call recordings.
- `features/import/` — ZIP validation, archive adapters, metadata mapping, deduplication.
- `core/crypto/` — protocol adapter, key management, encrypt/decrypt service.
- `core/storage/` — encrypted database, file vault, migrations.
- `core/transfers/` — batch queue, chunks, retry, resume, checksum.
- `core/network/` — API client, WebSocket, push token registration.
- `backend/` — pairing, encrypted message relay, signalling, temporary media references.
- `shared/` — typed API contracts and common schemas.

Keep crypto and storage behind interfaces so libraries can be replaced after security review without rewriting the UI.

### 7.3 Local data storage

- Use SQLite for local structured records.
- Use SQLCipher (current Android package, not the deprecated `android-database-sqlcipher` package) or another reviewed encrypted SQLite solution.
- Use Android Keystore to protect the local database key and media-wrapping keys.
- Store media in the app's private internal files directory, not the public gallery or Downloads folder by default.
- Encrypt every media file before writing it to persistent storage.
- Use a fresh random data-encryption key per media object; wrap that key using a device-protected key hierarchy.
- Encrypt thumbnails and cached previews too; thumbnails are media and can be sensitive.
- Keep temporary plaintext buffers short-lived and clear temporary extraction files after import.
- Do not place encryption keys in AsyncStorage, plain preferences, source code, logs, or an unencrypted database.
- Exclude sensitive local data from Android cloud backup unless the user explicitly creates an encrypted backup.
- Provide migrations, integrity checks, and recovery handling.

### 7.4 End-to-end encryption

This is a release-blocking requirement, not a decorative lock icon.

- Use a maintained, reviewed E2EE protocol implementation suitable for the selected app architecture.
- Perform a technical and licensing review of the exact library before adoption.
- Do not implement custom cryptographic primitives or a homemade ratchet/key exchange.
- Encrypt text messages, attachments, voice notes, Snap media, and media metadata that does not need to remain public for routing.
- Use authenticated encryption and unique nonces according to the selected protocol/library's requirements.
- Verify device identity/fingerprints when pairing.
- Support key rotation and device revocation.
- Design a documented recovery strategy. Make it clear that losing all device keys and the recovery key can mean losing access to encrypted history.
- Server-side services must not possess content decryption keys.
- Avoid content previews in push payloads and server logs.
- Keep only the minimum metadata required for routing and delivery; document what metadata remains visible to the backend.

**Library caution:** Signal's public `libsignal` repository states that use outside Signal is unsupported and APIs may change. Do not blindly treat it as a supported drop-in SDK. Evaluate its support/licensing/maintenance implications or choose another maintained, reviewed protocol implementation. A written architecture decision record (ADR) must identify the selected E2EE implementation before production release.

### 7.5 Minimal backend / relay

A real internet messenger needs a backend even when its archive is local. The backend should be intentionally small.

Responsibilities:

- User/device registration and pairing.
- Public identity-key distribution and device revocation.
- WebSocket or equivalent live message delivery.
- Queue encrypted message envelopes while the recipient is offline.
- Delivery/read receipts as minimal protocol events.
- WebRTC call signalling (offer, answer, ICE candidates, call state).
- Push notification token registration and generic wake-up notifications.
- Temporary encrypted media upload/download authorisation.
- Abuse protection, rate limiting, authentication, and basic service health.

Backend must never store:

- Plaintext message bodies.
- Plaintext photos, videos, audio, voice notes, or call recordings.
- Media decryption keys.
- A permanent readable media gallery.

### 7.6 MongoDB usage

MongoDB may be used for the first backend version, but only for small control-plane and encrypted relay records, for example:

- User/device records and public keys.
- Pairing invitations and device registrations.
- Encrypted message envelopes awaiting delivery.
- Delivery receipts and minimal call/session metadata.
- Temporary upload references and expiry timestamps.

Do not place large image/video/audio blobs inside normal MongoDB documents. Put encrypted media blobs in a separate object-storage service (S3-compatible storage, a self-hosted MinIO instance, or another replaceable blob store). The backend should store only an opaque blob ID, ciphertext size, checksum, authorisation, and expiry metadata.

Use TTL indexes for temporary records, but do not promise second-perfect deletion: MongoDB TTL cleanup is performed by a background process. The application must also enforce expiry at read/delivery time and run explicit cleanup jobs. Configure short, documented retention windows and delete a queued ciphertext after recipient acknowledgement where appropriate.

The backend must be replaceable. Keep database access behind repository interfaces and do not couple UI screens directly to MongoDB documents.

### 7.7 Media transfer strategy

Preferred transfer order:

1. If both devices are online and a reliable direct connection is available, use a direct encrypted peer-to-peer transfer path where practical.
2. Otherwise, upload an already-encrypted media object to temporary object storage and send its encrypted reference through the message relay.
3. Recipient downloads, verifies the hash, decrypts locally, and stores the item in their encrypted Vault.
4. Server-side temporary ciphertext is deleted after delivery acknowledgement or expiry.

Implementation details:

- Use chunked/resumable transfer for large media.
- Use parallelism with a conservative configurable worker count.
- Prioritise small chat messages and interactive UI over background media uploads.
- Support retry with exponential backoff and jitter.
- Verify SHA-256 after transfer.
- Avoid duplicate upload when the same encrypted media object is retried.
- Use Android WorkManager or an appropriate platform scheduler for persistent background work where required; respect OS background limits and show a notification for long-running user-visible transfers.
- Offer Wi-Fi-only media download as a user setting.

### 7.8 Calls architecture

- Use a maintained React Native WebRTC binding or native Android WebRTC module.
- Use a separate signalling channel through the backend.
- Configure STUN and TURN servers; test with real cellular and Wi-Fi networks, not only two devices on the same LAN.
- Use short-lived TURN credentials.
- Do not rely on a public demo STUN/TURN endpoint for production.
- One-to-one calls first; group calls are out of scope for the first release.
- Handle audio focus, Bluetooth routing, camera lifecycle, app backgrounding, screen lock, permissions, and network changes.
- Call recordings must be generated from the app's own authorised call media pipeline only after both participants consent.

### 7.9 Notifications

- Use Firebase Cloud Messaging for Android push wake-up/notification delivery if selected.
- Push payloads should be generic and must not contain plaintext message text or media.
- Opening a notification should fetch the encrypted envelope and decrypt on the device.
- Add per-chat mute and notification-preview privacy settings.

---

## 8. Security and privacy requirements

### Data protection

- All network APIs use TLS.
- All message/media content is E2EE before server upload.
- All local structured data is encrypted at rest.
- All media files and thumbnails are encrypted at rest.
- Device keys are protected by Android Keystore where supported.
- Sensitive screens can use Android `FLAG_SECURE` to block normal screenshots and non-secure display capture while those screens are visible.
- Do not write message text, decrypted media, keys, or access tokens to logs or crash reports.
- Do not include advertising or third-party behavioural analytics SDKs.
- Minimise permissions and request them only when the user uses the corresponding feature.
- Network security configuration must reject cleartext traffic in release builds.
- Use certificate validation; do not disable TLS validation to make development easier in production.
- Apply secure authentication, rate limits, request validation, and abuse controls to the backend.

### Security limits that must be stated honestly

- Screenshot blocking is a mitigation, not a guarantee. A second phone can photograph the screen; rooted/compromised devices and malicious software may bypass app protections.
- When the recipient views content, the recipient's device necessarily has access to decrypted content in memory/display.
- If a user deliberately exports or copies content, the app cannot guarantee control over that external copy.
- End-to-end encryption protects content in transit and from the relay operator; it does not protect a phone that is already compromised or unlocked by an unauthorised person.
- A deleted message cannot be reliably recalled from screenshots, external backups, or copies already made by another participant.
- No app should claim “impossible to screenshot” or “accessible only inside the app under every circumstance”. The correct claim is that the app stores media in encrypted app-private storage and applies platform protections to reduce copying.

### Local backup and recovery

- Default: no plaintext cloud backup.
- Offer user-triggered encrypted backup to a chosen location.
- Backup archive should be encrypted with a key derived from a strong user passphrase or a generated recovery key using a reviewed KDF.
- Show a recovery warning and ask the user to store the recovery key safely.
- Test backup restore on a second device before release.

---

## 9. Performance requirements

- Use virtualised lists for chat and media grids.
- Use thumbnail files for list cells; load originals only in the viewer.
- Lazy-load media and release decoded bitmaps when off-screen.
- Use pagination/incremental database queries; do not load thousands of media records into JavaScript state at once.
- Index local database columns used for chat timeline, sender, media type, date, saved, and favourite filters.
- Avoid full database scans during ordinary scrolling.
- Use background workers for ZIP scanning, hashing, encryption, thumbnail creation, and transfers.
- Keep UI thread work minimal; do not perform video transcoding or large hashing operations on the UI thread.
- Optimistic local message rendering should appear immediately, with delivery state updated asynchronously.
- Batch media should use concurrent but bounded transfers and resumable chunks.
- Profile release builds on a mid-range Android phone, not only development mode.
- Measure cold launch, chat open, scroll frame rate, Vault first-page load, media viewer open, import throughput, and transfer recovery.

Initial engineering targets (validate on target devices; do not claim before measuring):

- Chat opens from the conversation list without a full-screen loading spinner when local data is available.
- Existing local messages and media remain browsable in airplane mode.
- Chat scrolling and Vault scrolling remain smooth with several thousand local records.
- A transfer interrupted by network loss can resume without restarting from zero.
- A batch of selected media is sent as one user action and displayed as one grouped transfer.

---

## 10. Data model (starting point)

Use typed schemas and migrations. The following is conceptual, not a mandate to store fields in plaintext.

### Local tables / collections

- `local_profile`: local user ID, display name, avatar reference, created time.
- `paired_devices`: peer/device IDs, public identity keys, verification state, revoked state.
- `conversations`: conversation ID, participants, created time, last activity.
- `messages`: message ID, conversation ID, sender device, type, encrypted payload reference, timestamps, delivery state, reply-to ID, edited/deleted flags.
- `message_reactions`: message ID, participant/device, reaction, timestamp.
- `message_stars`: message ID, local user ID, starred time.
- `media_items`: media ID, content hash, type, MIME, dimensions, duration, file size, encrypted local path, key reference, sender, created time, source, saved flag, favourite flag.
- `media_links`: media ID, message ID, relation type.
- `media_thumbnails`: media ID, encrypted thumbnail path, dimensions, generated state.
- `transfer_jobs`: transfer ID, direction, message/media ID, size, bytes completed, chunk state, retry state, error, timestamps.
- `calls`: call ID, direction, participants, type, start/end time, outcome, recording reference if any.
- `recording_consents`: call ID, participant ID, consent state, timestamp.
- `imports`: archive ID, filename, source account label, scan/import state, counts, manifest hash, timestamps.
- `import_errors`: archive ID, source entry, error category, details.
- `settings`: local privacy, notification, storage, and display preferences.

### Server-side records (ciphertext / minimum metadata)

- `users_devices`: account/device routing ID, public keys, push token, last-seen routing timestamp.
- `pairing_invites`: hashed short-lived invite code, expiry, state.
- `encrypted_envelopes`: recipient routing ID, sender routing ID, encrypted envelope bytes, created time, expiry, acknowledgement state.
- `media_objects`: opaque object ID, encrypted blob location, ciphertext size, checksum, expiry, authorisation metadata.
- `call_signals`: short-lived encrypted/signalling session data with expiry.
- `delivery_receipts`: minimum delivery acknowledgement metadata.

Do not use the server schema as a readable archive of messages.

---

## 11. Testing and definition of done

The product is not complete because the screens render. It is complete only after the following are tested on at least two physical Android devices.

### Account and pairing

- User A pairs with User B using invite/QR.
- Both verify the peer identity fingerprint.
- A revoked/lost device cannot continue receiving new messages.

### Messaging

- Text sends in both directions.
- Reply by swipe and long-press works.
- Delivered/read states update correctly.
- Reconnect after airplane mode delivers queued messages once, without duplicates.
- Typing/read/last-seen privacy controls work.

### Media and Snap

- Send photo, long video, audio, voice note, and file.
- Select and send multiple photos/videos as one batch.
- Interrupt upload/download and resume.
- Hash verification detects corrupted transfer.
- Save and favourite are independent and their filters work.
- Media remains viewable offline after local download.
- Long video playback seeks correctly.

### Vault and import

- Import a real user-provided Snapchat export ZIP.
- Import preview counts match files actually found.
- Duplicate import does not duplicate every item.
- Unsupported or incomplete metadata is labelled unknown.
- Imported media is encrypted in app-private storage.
- Photos/videos/audio filters, sender/date filters, Saved, Favourites, and search work.

### Calls and recording

- Audio and video calls work across separate Wi-Fi and mobile networks.
- TURN fallback works when direct connectivity fails.
- Camera/microphone mute and route controls work.
- Backgrounding and returning to a call are handled correctly.
- Call recording is impossible to start until both sides consent.
- Both sides see a recording indicator.
- Recording is stored encrypted locally.

### Privacy/security

- No plaintext messages or media appear in MongoDB/object storage.
- No encryption keys or plaintext appear in logs.
- Local database is encrypted.
- Media and thumbnails are encrypted at rest.
- Generic push notifications do not expose content.
- Sensitive screens apply screenshot protection where configured.
- App does not save media to the public gallery unless the user explicitly chooses an export action.
- Backup restore succeeds using the recovery key.

### Performance and reliability

- Test with thousands of imported media records.
- No unbounded memory growth when scrolling the Vault.
- Batch transfer does not freeze chat UI.
- Failed uploads can retry and resume.
- App survives process death/restart during a large import or transfer.
- Release build is profiled on a physical mid-range Android device.

---

## 12. Phased implementation plan

Do not attempt all features in one unverified coding pass. Build complete vertical slices that can be demonstrated between two phones.

### Phase 0 — Technical proof and architecture decisions

- Create Android-first project and development build.
- Validate camera, file picker, local database encryption, Android Keystore, and secure-window integration.
- Decide E2EE protocol/library after support, maintenance, licensing, and compatibility review.
- Prove WebRTC audio/video between two physical devices with STUN/TURN.
- Document architecture decisions and known limitations.

**Exit criteria:** The project builds on the target Android environment; a basic encrypted local record can be written/read; a real two-device call proof-of-concept works.

### Phase 1 — Pairing and real text chat

- Pair two devices.
- Implement E2EE text messages and encrypted offline queue.
- Implement WebSocket delivery, sent/delivered/read state, push wake-up.
- Implement local encrypted history, replies, swipe-to-reply, reactions, and stars.

**Exit criteria:** Two phones can exchange encrypted text while online and offline/online transitions work.

### Phase 2 — Media transfer and local Vault

- In-app photo/video/audio capture.
- Picker and multi-select.
- Batch/chunked encrypted transfer with retries.
- Encrypted local media store and thumbnails.
- Media Library filters, saved/favourites, full-screen viewer.

**Exit criteria:** Both phones can exchange a batch of photos/videos/audio, disconnect mid-transfer, resume, and view downloaded media offline.

### Phase 3 — Snapchat archive importer

- Obtain a real sample export supplied by the user.
- Inspect archive format and build adapters for the actual observed files.
- Implement safe extraction, manifest, duplicate detection, metadata mapping, preview, and encrypted import.

**Exit criteria:** A real export imports without guessing missing fields or creating uncontrolled duplicates.

### Phase 4 — Real audio/video calling

- Call screens, signalling, STUN/TURN, audio route controls, reconnection, call history.
- Verify security and test on cellular networks.

**Exit criteria:** Two physical phones can make reliable one-to-one audio/video calls on different networks.

### Phase 5 — Recording, backup, hardening, release

- Consent-based call recording.
- Encrypted backup and restore.
- Device revocation, security review, logging review, performance profiling.
- Release APK/AAB and install/update instructions.

**Exit criteria:** All definition-of-done tests pass; no fake or unimplemented controls remain.

---

## 13. Build constraints and non-goals

- Android first. Keep the code structured so iOS can be added later, but do not delay a working Android app for iOS parity.
- Initial use case is one-to-one chat. Do not start with groups, public profiles, stories feeds, or a social discovery system.
- No cloud-readable history.
- No server-side plaintext media processing.
- No custom cryptography.
- No automatic phone-gallery indexing without explicit permission and user action.
- No automatic Snapchat account scraping or credential collection.
- No silent call recording.
- No claim of absolute screenshot or copying prevention.
- Do not use MongoDB as a media blob store.
- Do not use Expo Go as the final runtime for native-only functionality.
- Do not mark a feature complete based on mocked data, simulated upload progress, placeholder call screens, or a local-only demo.

---

# 14. Master prompt for the coding agent

You are the lead mobile engineer, backend engineer, and QA owner for this project. Build the private local-first messenger described in this document as a real, testable Android application.

## Required working method

1. Inspect the existing repository and environment before changing files. Preserve existing working code and conventions.
2. Write a short implementation plan and an architecture decision record for the E2EE protocol, local encrypted database, media encryption, backend relay, and WebRTC stack.
3. Identify any library whose maintenance, licensing, React Native compatibility, or security status is uncertain. Do not silently select it. Explain the trade-off and choose a maintainable path.
4. Build in the phases defined above. Complete one vertical slice at a time.
5. Do not create fake buttons, hard-coded chat records, simulated calls, or pretend network functionality. A feature must be connected to its real service and tested before being marked complete.
6. Create typed API contracts shared by mobile and backend. Validate all inputs and server responses.
7. Keep encryption, database, media, networking, and UI in separate modules.
8. Add unit tests, integration tests, and a two-device manual test checklist as each phase is completed.
9. Use real physical Android devices for camera, microphone, notifications, background transfers, and calls. Simulators alone are insufficient.
10. Report build commands, files changed, tests run, test results, known limitations, and the next uncompleted milestone. Never claim a test passed unless it was actually run.

## Non-negotiable engineering rules

- Text, photos, videos, voice notes, Snap media, and attachments must be E2EE before leaving the sender's device.
- The backend and MongoDB must never receive plaintext message/media content or decryption keys.
- Local records use encrypted SQLite; local media and thumbnails are encrypted in app-private storage.
- Key material must be protected through Android Keystore or an equivalent platform secure store.
- Use a reviewed E2EE protocol; do not write custom cryptography.
- Use WebRTC or an equivalent maintained stack for real one-to-one calls. Include signalling and STUN/TURN. Test different networks.
- Use object storage for temporary encrypted media blobs; use MongoDB only for small metadata, device records, and encrypted message envelopes.
- Support multi-select batch media sending, bounded parallel transfer, integrity hashes, retry, and resume.
- Support offline local browsing and reliable queued delivery.
- Import only user-selected Snapchat export ZIP files. Inspect the real archive before implementing its parser. Never ask for Snapchat credentials.
- Separate Saved, Favourites, and Starred messages.
- Implement swipe-to-reply and accessible long-press reply.
- Call recording requires explicit consent from both participants and a visible indicator.
- Do not claim absolute protection against screenshots, external cameras, rooted devices, or compromised phones.

## First deliverable

Start with Phase 0 only. Create the project skeleton, confirm the target Android build environment, evaluate the necessary native modules, and produce the architecture decision records. Then implement and test:

1. A minimal two-device pairing proof-of-concept.
2. An encrypted local database proof-of-concept using an Android Keystore-protected key.
3. An encrypted local media-file proof-of-concept.
4. A real one-to-one WebRTC audio/video proof-of-concept with signalling and TURN fallback.

Do not build the full UI before these feasibility risks are validated. After Phase 0 passes, continue to Phase 1.

## Final delivery requirements

- Complete source code for mobile and backend.
- Reproducible setup and build instructions.
- Environment variable example with secrets omitted.
- Database schema and migrations.
- API documentation.
- Test suite and two-device test guide.
- Security/privacy architecture document.
- Android APK for direct testing and AAB if release signing is configured.
- List of implemented features, partially implemented features, and known limitations.

The goal is a small, fast, privacy-respecting messenger that genuinely works between two separate Android phones. Prioritise reliable messaging, safe media storage, fast batch transfer, and real calls over decorative extras.

---

## 15. Reference documentation

These are engineering references to verify during implementation. Re-check versions and compatibility before choosing dependencies.

- Expo development builds: https://docs.expo.dev/develop/development-builds/introduction/
- Android Keystore: https://developer.android.com/privacy-and-security/keystore
- Android cryptography guidance: https://developer.android.com/privacy-and-security/cryptography
- Android `FLAG_SECURE`: https://developer.android.com/security/fraud-prevention/activities
- SQLCipher for Android (current project): https://github.com/sqlcipher/sqlcipher-android
- SQLCipher legacy package deprecation notice: https://github.com/sqlcipher/android-database-sqlcipher
- WebRTC peer connections and signalling: https://webrtc.org/getting-started/peer-connections
- WebRTC TURN server: https://webrtc.org/getting-started/turn-server
- WebRTC security architecture (DTLS-SRTP): https://www.rfc-editor.org/rfc/rfc8827
- Android WorkManager: https://developer.android.com/develop/background-work/background-tasks/persistent
- MongoDB TTL indexes: https://www.mongodb.com/docs/manual/core/index-ttl/
- React Native performance: https://reactnative.dev/docs/performance
- React Native FlatList: https://reactnative.dev/docs/flatlist
- Shopify FlashList: https://shopify.github.io/flash-list/
- Signal libsignal support note: https://github.com/signalapp/libsignal

