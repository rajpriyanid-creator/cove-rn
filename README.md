# Cove — Private Mobile Messenger (React Native / Expo SDK 52)

Standalone Android mobile app with:
- **Real E2EE (`@noble/curves` + `@noble/ciphers` + `@noble/hashes`):** NIST P-256 ECDH, ECDSA-SHA256 signatures, HKDF-SHA256, and AES-256-GCM envelopes (keys stored exclusively in Android Keystore).
- **Live 1:1 WebRTC Calls (`react-native-webrtc`):** DTLS-SRTP audio & video with full-screen OLED call overlay.
- **Encrypted Local Storage:** SQLCipher AES-256 (`expo-sqlite`) + `FLAG_SECURE` screen capture blocking.
- **Swipeable Bottom Tabs:** Native Android horizontal swipe gestures (`Calls ⇄ Snap ⇄ Chat ⇄ Vault ⇄ Profile`).
- **Auto-Registration & Inline Server Setup:** Connects and registers automatically with zero manual token steps.

## 1. Deploy Free Relay (`relay/`)

See [`relay/README.md`](relay/README.md) — 1-click free deploy on Render (`rootDir: relay`).

## 2. Build APK (GitHub Actions)

Push changes under `mobile/` (or trigger **Actions → Build Cove React Native APK**) and download **`Cove-ReactNative-OLED-APK`** (`app-release.apk`, single-ABI `arm64-v8a`).
