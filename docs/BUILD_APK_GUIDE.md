# How to Get a Real Installable Android APK for Cove (Free)

This AI Studio workspace runs Linux with Node.js only — it does **not** include Java JDK, Gradle, or the Android SDK, so it cannot compile or attach a binary `.apk` file directly inside the chat.

Below are three free ways to get a real, working Android app on your phone:

## Option 1 — Instant Install on Android (Zero Build Needed)
1. Publish/deploy this app from AI Studio to get your HTTPS URL.
2. Open that URL in **Chrome on Android**.
3. Tap **Install App** inside **Settings** (or Chrome menu `⋮` → **Add to Home screen / Install app**).
4. Cove installs full-screen with its own icon, encrypted local Vault, offline support, camera, voice notes, and WebRTC calling.

## Option 2 — Build a Real `.apk` with PWABuilder (Fastest, Free, No Coding)
1. Publish/deploy this app to get your public `https://...` URL.
2. Visit **https://www.pwabuilder.com** and paste your app URL.
3. Click **Package for stores → Android → Generate Package**.
4. Download the `.zip` containing your signed **`.apk`** and install it on both phones.

## Option 3 — Build via GitHub Actions (Included in This Repo, Free)
This repo includes `capacitor.config.json` and `.github/workflows/build-android-apk.yml`:
1. Push this repo to a free GitHub repository.
2. In your GitHub repo settings → **Secrets and variables → Actions → Variables**, add `COVE_SERVER_URL` set to your published HTTPS URL (required so the app connects to your live WebSocket relay backend for messaging, pairing, and calls).
3. Open the **Actions** tab → **Build Android APK** → **Run workflow**.
4. When it finishes (~3 minutes), download **`Cove-Android-APK`** containing `app-debug.apk`.
5. Transfer and install `app-debug.apk` on both Android phones.

> **Important:** An Android APK alone only wraps the client UI. Both phones still need a reachable HTTPS backend URL (`COVE_SERVER_URL`) for pairing codes, encrypted offline message queuing, temporary blob transfer, and WebRTC call signalling.
