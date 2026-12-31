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
  Server,
  Shield,
  Trash2,
  User,
} from 'lucide-react-native';
import { normalizeServerUrl, relayClient, RelayConnectionState } from '../core/relay';
import { ensureRelaySession } from '../core/session';
import {
  AppSettings,
  clearAllMessages,
  clearPeers,
  getPrimaryPeer,
  getStorageSecurityStatus,
  loadProfile,
  loadSettings,
  loadTurnCredentials,
  LocalProfile,
  PairedPeer,
  saveProfileField,
  saveSetting,
  saveTurnCredentials,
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
  const [peer, setPeer] = useState<PairedPeer | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [relayState, setRelayState] = useState<RelayConnectionState>(relayClient.connectionState);
  const [settings, setSettings] = useState<AppSettings>({
    screenshotProtection: true,
    readReceipts: true,
    typingIndicator: true,
  });
  const [secStatus, setSecStatus] = useState<StorageSecurityStatus | null>(null);
  const [healthStatus, setHealthStatus] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [turnUsername, setTurnUsername] = useState('');
  const [turnCredential, setTurnCredential] = useState('');
  const [turnSavedNote, setTurnSavedNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [p, s, sec, primary, turn] = await Promise.all([
      loadProfile(),
      loadSettings(),
      getStorageSecurityStatus(),
      getPrimaryPeer(),
      loadTurnCredentials(),
    ]);
    setProfile(p);
    setPeer(primary);
    setDisplayName(p.displayName);
    setServerUrl(p.serverUrl);
    setSettings(s);
    setSecStatus(sec);
    setTurnUsername(turn.username);
    setTurnCredential(turn.credential);
  }, []);

  useEffect(() => {
    load();
    const unsub = relayClient.subscribe({
      onStateChange: setRelayState,
    });
    return unsub;
  }, [load]);

  const handleSaveTurn = async () => {
    await saveTurnCredentials(turnUsername, turnCredential);
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    setTurnSavedNote(
      turnUsername.trim() && turnCredential.trim()
        ? 'Saved securely on this device'
        : 'Cleared (using server defaults)',
    );
  };

  const handleSaveProfile = async () => {
    const cleanName = displayName.trim() || 'You';
    const cleanUrl = normalizeServerUrl(serverUrl);
    await saveProfileField('displayName', cleanName);
    setDisplayName(cleanName);
    setServerUrl(cleanUrl);
    setConnecting(true);
    setHealthStatus(null);
    try {
      await ensureRelaySession(cleanUrl);
      if (cleanUrl) {
        setHealthStatus(
          relayClient.connectionState === 'connected'
            ? 'Connected'
            : 'Registered · connecting...',
        );
      }
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await load();
      onProfileChanged?.();
    } catch (err) {
      setHealthStatus(err instanceof Error ? err.message : 'Connection failed');
    } finally {
      setConnecting(false);
    }
  };

  const handleTestRelay = async () => {
    const cleanUrl = normalizeServerUrl(serverUrl);
    if (!cleanUrl) {
      Alert.alert('Enter server URL', 'Enter your Cove server URL first.');
      return;
    }
    try {
      setHealthStatus('Checking...');
      const resp = await fetch(`${cleanUrl}/api/health`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const res = (await resp.json()) as { ok?: boolean };
      setHealthStatus(res.ok ? 'Reachable' : 'Unexpected response');
    } catch (err) {
      setHealthStatus(err instanceof Error ? err.message : 'Unreachable');
    }
  };

  const handleToggle = async <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    await Haptics.selectionAsync().catch(() => {});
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
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    await load();
    Alert.alert('Done', 'Storage optimized.');
  };

  const handleClearMessages = () => {
    Alert.alert('Clear chats', 'Delete all messages from this device?', [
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
    ]);
  };

  const handleUnpair = () => {
    Alert.alert('Unpair contact', 'Remove your paired contact from this device?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Unpair',
        style: 'destructive',
        onPress: async () => {
          if (peer) {
            await relayClient.revokePairing(peer.deviceId).catch(() => {});
          }
          await clearPeers();
          await load();
          onProfileChanged?.();
        },
      },
    ]);
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>Profile</Text>
          <Text style={styles.subtitle}>Identity, connection &amp; privacy</Text>
        </View>
        <View style={styles.statusPill}>
          <View
            style={[
              styles.dot,
              {
                backgroundColor:
                  relayState === 'connected'
                    ? colors.success
                    : relayState === 'connecting'
                      ? colors.warning
                      : colors.textMuted,
              },
            ]}
          />
          <Text style={styles.statusPillText}>
            {relayState === 'connected' ? 'ONLINE' : relayState === 'connecting' ? 'SYNCING' : 'OFFLINE'}
          </Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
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
          <Text style={styles.label}>Safety fingerprint</Text>
          <View style={styles.fpBox}>
            <Fingerprint size={15} color={colors.textPrimary} />
            <Text style={styles.fpText}>{profile?.fingerprint ?? 'Initializing...'}</Text>
          </View>
          {peer?.safetyNumber ? (
            <>
              <Text style={styles.label}>Paired safety number</Text>
              <View style={styles.fpBox}>
                <Shield size={15} color={colors.textPrimary} />
                <Text style={styles.fpText}>{peer.safetyNumber}</Text>
              </View>
            </>
          ) : null}
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Server size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>SERVER CONNECTION</Text>
          </View>
          <Text style={styles.label}>Server URL</Text>
          <TextInput
            value={serverUrl}
            onChangeText={setServerUrl}
            placeholder="https://cove-rn.onrender.com"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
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
              disabled={connecting}
              style={({ pressed }) => [styles.primaryBtn, styles.flexBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>
                {connecting ? 'CONNECTING...' : 'SAVE & CONNECT'}
              </Text>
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
            <Server size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>CALL RELAY (4G / 5G)</Text>
          </View>
          <Text style={styles.label}>TURN Username (optional — extra relay alongside server)</Text>
          <TextInput
            value={turnUsername}
            onChangeText={setTurnUsername}
            placeholder="Paste Metered username"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.input}
          />
          <Text style={styles.label}>TURN Credential / Password</Text>
          <TextInput
            value={turnCredential}
            onChangeText={setTurnCredential}
            placeholder="Paste Metered password"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            style={styles.input}
          />
          <Pressable
            onPress={handleSaveTurn}
            style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryBtnText}>SAVE CALL CREDENTIALS</Text>
          </Pressable>
          {turnSavedNote && (
            <View style={styles.healthRow}>
              <CheckCircle2 size={13} color={colors.textPrimary} />
              <Text style={styles.healthText}>{turnSavedNote}</Text>
            </View>
          )}
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Shield size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>PRIVACY</Text>
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text style={styles.toggleTitle}>Block screenshots</Text>
              <Text style={styles.toggleSub}>Hides content from screenshots and app switcher.</Text>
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
              <Text style={styles.toggleSub}>Show when messages have been opened.</Text>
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
              <Text style={styles.toggleSub}>Show when you are typing.</Text>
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
            <Database size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>ENCRYPTED STORAGE</Text>
          </View>
          <View style={styles.statGrid}>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>ENCRYPTION</Text>
              <Text style={styles.statValue}>
                {secStatus?.cipherActive ? 'AES-256 Active' : secStatus?.cipherVersion ?? 'Checking...'}
              </Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>KEYS</Text>
              <Text style={styles.statValue}>
                {secStatus?.keyInKeystore ? 'Android Keystore' : 'Ready'}
              </Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>MESSAGES</Text>
              <Text style={styles.statValue}>{secStatus?.messageCount ?? 0}</Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statLabel}>VAULT</Text>
              <Text style={styles.statValue}>{secStatus?.mediaCount ?? 0}</Text>
            </View>
          </View>
          <Pressable
            onPress={handleCompactDb}
            style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryBtnText}>OPTIMIZE STORAGE</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Trash2 size={16} color={colors.danger} />
            <Text style={styles.cardTitle}>DATA CONTROLS</Text>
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
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.card,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.full,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
  },
  statusPillText: {
    fontSize: 9,
    fontWeight: '700',
    color: colors.textSecondary,
    letterSpacing: 0.8,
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
    flexBasis: '47%',
    flexGrow: 1,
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
  label: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  input: {
    height: 44,
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingHorizontal: spacing.lg,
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
    borderRadius: radius.full,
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
    borderRadius: radius.full,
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
    borderColor: 'rgba(239, 68, 68, 0.45)',
    borderRadius: radius.full,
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
  pressed: {
    opacity: 0.76,
  },
});
