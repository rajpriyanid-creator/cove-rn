/**
 * Feature #3: App Lock gate (Fingerprint / Biometric + salted PBKDF2-SHA256 PIN).
 * - Hides app content behind an opaque pure-black shield in Android app switcher whenever locked/inactive.
 * - Attempt limit (5 tries -> 30s lockout).
 * - Configurable lock timeout (Immediate / 1m / 5m / 15m).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import * as LocalAuthentication from 'expo-local-authentication';
import * as Haptics from 'expo-haptics';
import { Fingerprint, Lock } from 'lucide-react-native';
import { constantTimeEqualHex, hashPinWithSalt } from '../core/crypto';
import { wipeViewCache } from '../core/media';
import { loadAppLockPinMeta, loadSettings } from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 30 * 1000;

export function AppLockGate({
  versionToken = 0,
  children,
}: {
  versionToken?: number;
  children: React.ReactNode;
}) {
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [biometricEnabled, setBiometricEnabled] = useState(true);
  const [timeoutSec, setTimeoutSec] = useState(60);
  const [locked, setLocked] = useState(false);
  const [privacyShield, setPrivacyShield] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [lockoutUntil, setLockoutUntil] = useState(0);
  const backgroundedAtRef = useRef<number | null>(null);
  const hasInitialCheckRef = useRef(false);

  const tryBiometric = useCallback(async () => {
    try {
      const hasHw = await LocalAuthentication.hasHardwareAsync();
      const enrolled = await LocalAuthentication.isEnrolledAsync();
      if (!hasHw || !enrolled) return;
      const res = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Unlock Cove',
        fallbackLabel: 'Use PIN',
        disableDeviceFallback: true,
      });
      if (res.success) {
        setLocked(false);
        setError(null);
        setAttempts(0);
        setPinInput('');
      }
    } catch {
      // Fall back to PIN entry
    }
  }, []);

  useEffect(() => {
    (async () => {
      const s = await loadSettings();
      setEnabled(s.appLockEnabled);
      setBiometricEnabled(s.appLockBiometric);
      setTimeoutSec(s.appLockTimeoutSec);
      if (!hasInitialCheckRef.current) {
        hasInitialCheckRef.current = true;
        if (s.appLockEnabled) {
          setLocked(true);
          wipeViewCache().catch(() => {});
          if (s.appLockBiometric) tryBiometric();
        }
        setReady(true);
      } else if (!s.appLockEnabled) {
        setLocked(false);
        setPrivacyShield(false);
      }
    })();
  }, [versionToken, tryBiometric]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (!enabled) {
        setPrivacyShield(false);
        return;
      }
      if (next === 'inactive' || next === 'background') {
        setPrivacyShield(true);
        if (backgroundedAtRef.current === null) {
          backgroundedAtRef.current = Date.now();
        }
      } else if (next === 'active') {
        setPrivacyShield(false);
        const bgAt = backgroundedAtRef.current;
        backgroundedAtRef.current = null;
        if (bgAt !== null) {
          const elapsedSec = (Date.now() - bgAt) / 1000;
          if (timeoutSec === 0 || elapsedSec >= timeoutSec) {
            setLocked(true);
            wipeViewCache().catch(() => {});
            setPinInput('');
            if (biometricEnabled) tryBiometric();
          }
        }
      }
    });
    return () => sub.remove();
  }, [enabled, timeoutSec, biometricEnabled, tryBiometric]);

  const handleVerifyPin = async () => {
    const now = Date.now();
    if (lockoutUntil > now) {
      const left = Math.ceil((lockoutUntil - now) / 1000);
      setError(`Too many tries. Wait ${left}s.`);
      return;
    }
    const meta = await loadAppLockPinMeta();
    if (!meta) {
      setLocked(false);
      return;
    }
    const candidate = hashPinWithSalt(pinInput.trim(), meta.saltHex);
    if (constantTimeEqualHex(candidate, meta.hashHex)) {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setLocked(false);
      setPinInput('');
      setAttempts(0);
      setError(null);
      return;
    }
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
    const nextAttempts = attempts + 1;
    setAttempts(nextAttempts);
    setPinInput('');
    if (nextAttempts >= MAX_ATTEMPTS) {
      setLockoutUntil(now + LOCKOUT_MS);
      setAttempts(0);
      setError('Too many wrong PINs. Locked for 30s.');
    } else {
      setError(`Wrong PIN (${MAX_ATTEMPTS - nextAttempts} left).`);
    }
  };

  if (!ready) {
    return <View style={styles.root} />;
  }

  return (
    <View style={styles.root}>
      {children}
      {(locked || privacyShield) && (
        <View style={styles.shield}>
          <View style={styles.card}>
            <View style={styles.iconCircle}>
              <Lock size={26} color={colors.textPrimary} />
            </View>
            <Text style={styles.title}>Cove is locked</Text>
            {locked && (
              <>
                <Text style={styles.sub}>Enter your PIN or use fingerprint to continue.</Text>
                <TextInput
                  value={pinInput}
                  onChangeText={setPinInput}
                  placeholder="Enter PIN"
                  placeholderTextColor={colors.textMuted}
                  keyboardType="number-pad"
                  secureTextEntry
                  maxLength={6}
                  onSubmitEditing={handleVerifyPin}
                  style={styles.pinInput}
                />
                {error ? <Text style={styles.err}>{error}</Text> : null}
                <Pressable
                  onPress={handleVerifyPin}
                  style={({ pressed }) => [styles.unlockBtn, pressed && styles.pressed]}
                >
                  <Text style={styles.unlockText}>Unlock</Text>
                </Pressable>
                {biometricEnabled && (
                  <Pressable
                    onPress={tryBiometric}
                    style={({ pressed }) => [styles.bioBtn, pressed && styles.pressed]}
                  >
                    <Fingerprint size={18} color={colors.textPrimary} />
                    <Text style={styles.bioText}>Use Fingerprint</Text>
                  </Pressable>
                )}
              </>
            )}
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  shield: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.bgPrimary,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xxl,
    zIndex: 999,
  },
  card: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.xl,
    padding: spacing.xxl,
    alignItems: 'center',
    gap: spacing.md,
  },
  iconCircle: {
    width: 60,
    height: 60,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  sub: {
    fontSize: 12,
    color: colors.textSecondary,
    textAlign: 'center',
    lineHeight: 18,
  },
  pinInput: {
    width: '100%',
    height: 48,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: spacing.lg,
    color: colors.textPrimary,
    fontSize: 18,
    textAlign: 'center',
    letterSpacing: 6,
  },
  err: {
    fontSize: 12,
    color: colors.danger,
  },
  unlockBtn: {
    width: '100%',
    backgroundColor: colors.accent,
    borderRadius: radius.full,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  unlockText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accentText,
  },
  bioBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  bioText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  pressed: {
    opacity: 0.78,
  },
});
