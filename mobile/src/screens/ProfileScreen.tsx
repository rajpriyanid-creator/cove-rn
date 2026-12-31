import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ScreenCapture from 'expo-screen-capture';
import * as Haptics from 'expo-haptics';
import {
  CheckCircle2,
  Database,
  Fingerprint,
  Lock,
  Server,
  Shield,
  Trash2,
  User,
} from 'lucide-react-native';
import { normalizeServerUrl, relayClient } from '../core/relay';
import {
  AppSettings,
  clearAllMessages,
  clearPeers,
  getStorageSecurityStatus,
  loadProfile,
  loadSettings,
  LocalProfile,
  saveProfileField,
  saveSetting,
  StorageSecurityStatus,
  vacuumDatabase,
} from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

interface ProfileScreenProps {
  onProfileChanged?: () => void;
}

export function ProfileScreen({ onProfileChanged }: ProfileScreenProps) {
  const insets = useSafeAreaInsets();
  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [settings, setSettings] = useState<AppSettings>({
    screenshotProtection: true,
    readReceipts: true,
    typingIndicator: true,
  });
  const [secStatus, setSecStatus] = useState<StorageSecurityStatus | null>(null);
  const [healthStatus, setHealthStatus] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [p, s, sec] = await Promise.all([
      loadProfile(),
      loadSettings(),
      getStorageSecurityStatus(),
    ]);
    setProfile(p);
    setDisplayName(p.displayName);
    setServerUrl(p.serverUrl);
    setSettings(s);
    setSecStatus(sec);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleSaveProfile = async () => {
    const cleanName = displayName.trim() || 'You';
    const cleanUrl = normalizeServerUrl(serverUrl);
    await saveProfileField('displayName', cleanName);
    await saveProfileField('serverUrl', cleanUrl);
    setDisplayName(cleanName);
    setServerUrl(cleanUrl);
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    await load();
    onProfileChanged?.();
    Alert.alert('Saved', 'Profile and relay settings updated.');
  };

  const handleTestRelay = async () => {
    const cleanUrl = normalizeServerUrl(serverUrl);
    if (!cleanUrl) {
      Alert.alert('Enter relay URL', 'Enter your Cove relay server URL first.');
      return;
    }
    try {
      setHealthStatus('Checking...');
      relayClient.configure({
        serverUrl: cleanUrl,
        authToken: profile?.authToken ?? '',
        deviceId: profile?.deviceId ?? '',
      });
      const res = await relayClient.checkHealth();
      setHealthStatus(res.ok ? 'Relay reachable (OK)' : 'Unexpected response');
    } catch (err) {
      setHealthStatus(err instanceof Error ? err.message : 'Connection failed');
    }
  };

  const handleToggle = async <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    await Haptics.selectionAsync();
    setSettings((prev) => ({ ...prev, [key]: value }));
    await saveSetting(key, value);

    if (key === 'screenshotProtection') {
      if (value) {
        await ScreenCapture.preventScreenCaptureAsync();
      } else {
        await ScreenCapture.allowScreenCaptureAsync();
      }
    }
  };

  const handleCompactDb = async () => {
    await vacuumDatabase();
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    await load();
    Alert.alert('Optimized', 'Encrypted database compacted and cleared pages overwritten.');
  };

  const handleClearMessages = () => {
    Alert.alert(
      'Clear chat history',
      'Delete all locally stored messages? With secure_delete enabled, freed pages are overwritten immediately.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear',
          style: 'destructive',
          onPress: async () => {
            await clearAllMessages();
            await load();
            onProfileChanged?.();
          },
        },
      ],
    );
  };

  const handleUnpair = () => {
    Alert.alert(
      'Remove paired contact',
      'Disconnect your current paired contact from this device?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: async () => {
            await clearPeers();
            onProfileChanged?.();
          },
        },
      ],
    );
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>Profile & Privacy</Text>
          <Text style={styles.subtitle}>Identity, encrypted storage, and controls</Text>
        </View>
        <View style={styles.modeTag}>
          <Text style={styles.modeTagText}>OLED</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Database size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>LOCAL STORAGE & ENCRYPTION</Text>
          </View>
          <View style={styles.statGrid}>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>ENGINE</Text>
              <Text style={styles.statValue}>
                {secStatus?.cipherActive ? 'SQLCipher' : 'SQLite + Keystore'}
              </Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>MASTER KEY</Text>
              <Text style={styles.statValue}>
                {secStatus?.keyInKeystore ? '256-bit Keystore' : 'Pending'}
              </Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>MESSAGES</Text>
              <Text style={styles.statValue}>{secStatus?.messageCount ?? 0}</Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>VAULT INDEX</Text>
              <Text style={styles.statValue}>{secStatus?.mediaCount ?? 0}</Text>
            </View>
          </View>
          <Text style={styles.cryptoLine}>
            {secStatus?.cipherVersion ?? 'Initializing...'} · secure_delete ON · allowBackup OFF
          </Text>
          <Pressable
            onPress={handleCompactDb}
            style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryBtnText}>COMPACT &amp; WIPE FREE PAGES</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <User size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>IDENTITY</Text>
          </View>
          <Text style={styles.label}>Display name</Text>
          <TextInput
            value={displayName}
            onChangeText={setDisplayName}
            placeholder="Your name"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
          />
          <View style={styles.fpBox}>
            <Fingerprint size={15} color={colors.textPrimary} />
            <Text style={styles.fpText}>{profile?.fingerprint ?? 'Loading...'}</Text>
          </View>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Server size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>ZERO-KNOWLEDGE RELAY</Text>
          </View>
          <Text style={styles.label}>Server URL</Text>
          <TextInput
            value={serverUrl}
            onChangeText={setServerUrl}
            placeholder="https://your-cove-relay.example"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.input}
          />
          <View style={styles.btnRow}>
            <Pressable
              onPress={handleTestRelay}
              style={({ pressed }) => [styles.secondaryBtn, styles.flexBtn, pressed && styles.pressed]}
            >
              <Text style={styles.secondaryBtnText}>TEST</Text>
            </Pressable>
            <Pressable
              onPress={handleSaveProfile}
              style={({ pressed }) => [styles.primaryBtn, styles.flexBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>SAVE</Text>
            </Pressable>
          </View>
          {healthStatus && (
            <View style={styles.healthRow}>
              <CheckCircle2 size={13} color={colors.textPrimary} />
              <Text style={styles.healthText}>{healthStatus}</Text>
            </View>
          )}
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Shield size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>PRIVACY CONTROLS</Text>
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text style={styles.toggleTitle}>Block screenshots (FLAG_SECURE)</Text>
              <Text style={styles.toggleSub}>Prevents OS screenshots and app-switcher previews.</Text>
            </View>
            <Switch
              value={settings.screenshotProtection}
              onValueChange={(v) => handleToggle('screenshotProtection', v)}
              trackColor={{ false: colors.border, true: colors.borderStrong }}
              thumbColor={settings.screenshotProtection ? colors.accent : colors.textSecondary}
            />
          </View>

          <View style={styles.divider} />

          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text style={styles.toggleTitle}>Read receipts</Text>
              <Text style={styles.toggleSub}>Share when messages have been opened.</Text>
            </View>
            <Switch
              value={settings.readReceipts}
              onValueChange={(v) => handleToggle('readReceipts', v)}
              trackColor={{ false: colors.border, true: colors.borderStrong }}
              thumbColor={settings.readReceipts ? colors.accent : colors.textSecondary}
            />
          </View>

          <View style={styles.divider} />

          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text style={styles.toggleTitle}>Typing indicator</Text>
              <Text style={styles.toggleSub}>Share when you are actively composing.</Text>
            </View>
            <Switch
              value={settings.typingIndicator}
              onValueChange={(v) => handleToggle('typingIndicator', v)}
              trackColor={{ false: colors.border, true: colors.borderStrong }}
              thumbColor={settings.typingIndicator ? colors.accent : colors.textSecondary}
            />
          </View>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Trash2 size={16} color={colors.danger} />
            <Text style={styles.cardTitle}>LOCAL DATA</Text>
          </View>
          <View style={styles.btnRow}>
            <Pressable
              onPress={handleClearMessages}
              style={({ pressed }) => [styles.dangerBtn, pressed && styles.pressed]}
            >
              <Text style={styles.dangerBtnText}>CLEAR CHATS</Text>
            </Pressable>
            <Pressable
              onPress={handleUnpair}
              style={({ pressed }) => [styles.dangerBtn, pressed && styles.pressed]}
            >
              <Text style={styles.dangerBtnText}>UNPAIR PEER</Text>
            </Pressable>
          </View>
        </View>

        <View style={styles.noteCard}>
          <View style={styles.cardHeader}>
            <Lock size={13} color={colors.textPrimary} />
            <Text style={styles.noteTitle}>HONEST SECURITY BOUNDARIES</Text>
          </View>
          <Text style={styles.noteBody}>
            Android APK builds generated with `expo prebuild` compile SQLCipher AES-256 directly into the app (`useSQLCipher: true`). Its 256-bit key lives only in Android Keystore. For full live network E2EE parity with the web app, attach a reviewed native ECDH/ECDSA/AES-256-GCM module before public release.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: -0.4,
  },
  subtitle: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 2,
  },
  modeTag: {
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.card,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.xs,
  },
  modeTagText: {
    fontSize: 9,
    fontWeight: '700',
    color: colors.textSecondary,
    letterSpacing: 1,
  },
  content: {
    padding: spacing.lg,
    gap: spacing.md,
    paddingBottom: spacing.xxl,
  },
  card: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: 2,
  },
  cardTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: colors.textPrimary,
  },
  statGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  statBox: {
    width: '48%',
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    padding: spacing.md,
  },
  statLabel: {
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textSecondary,
  },
  statValue: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  cryptoLine: {
    fontSize: 11,
    color: colors.textSecondary,
    lineHeight: 16,
  },
  label: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  input: {
    height: 42,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    color: colors.textPrimary,
    fontSize: 13,
  },
  fpBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginTop: 2,
  },
  fpText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textPrimary,
    letterSpacing: 0.6,
    flex: 1,
    fontVariant: ['tabular-nums'],
  },
  btnRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: 4,
  },
  flexBtn: {
    flex: 1,
  },
  primaryBtn: {
    backgroundColor: colors.accent,
    borderRadius: radius.sm,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  primaryBtnText: {
    color: colors.accentText,
    fontWeight: '700',
    fontSize: 12,
    letterSpacing: 0.8,
  },
  secondaryBtn: {
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  secondaryBtnText: {
    color: colors.textPrimary,
    fontWeight: '700',
    fontSize: 11,
    letterSpacing: 0.7,
  },
  dangerBtn: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: 'rgba(220, 38, 38, 0.45)',
    borderRadius: radius.sm,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  dangerBtnText: {
    color: colors.danger,
    fontWeight: '700',
    fontSize: 11,
    letterSpacing: 0.7,
  },
  healthRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  healthText: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    paddingVertical: 4,
  },
  toggleText: {
    flex: 1,
  },
  toggleTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  toggleSub: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 2,
    lineHeight: 16,
  },
  divider: {
    height: 1,
    backgroundColor: colors.border,
  },
  noteCard: {
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.lg,
    gap: 4,
  },
  noteTitle: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: colors.textPrimary,
  },
  noteBody: {
    fontSize: 11,
    color: colors.textSecondary,
    lineHeight: 17,
  },
  pressed: {
    opacity: 0.76,
  },
});
