# Cove — Mobile (React Native / Expo SDK 52)

Standalone Android mobile app built with **Expo SDK 52 + React Native 0.76**, pure OLED black UI, **SQLCipher AES-256** (`expo-sqlite`) keyed via **Android Keystore** (`expo-secure-store`), `FLAG_SECURE` screen capture blocking, and ProGuard/R8 shrinking.

## Build APK (Lowest Data — GitHub Actions)

Workflow: [`.github/workflows/build-react-native-apk.yml`](.github/workflows/build-react-native-apk.yml)

1. Push changes under `mobile/` (or trigger **Run workflow** manually in **Actions → Build Cove React Native APK**).
2. Download artifact **`Cove-ReactNative-OLED-APK`** (`app-release.apk`, single-ABI `arm64-v8a`).

See [`docs/REACT_NATIVE_APK_GUIDE.md`](docs/REACT_NATIVE_APK_GUIDE.md) for local/EAS build options and security boundaries.

## Local Development

```bash
cd mobile
npm install --legacy-peer-deps
npx expo prebuild --platform android --clean
npx expo run:android
```
