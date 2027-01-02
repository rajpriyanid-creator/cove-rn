/**
 * Cove Profile & Settings (Phase 4):
 * - E2EE-synced display name & avatar
 * - Per-phone chat wallpaper selector (presets + custom gallery photo)
 * - App Lock (Fingerprint/Biometric + salted PBKDF2 PIN + lock timeout)
 * - Last seen privacy toggle (synced to relay)
 * - Clear chats & Unpair with explicit Vault/queue disclosures + offline E2EE revoke
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
import * as ScreenCapture from 'expo-screen-capture';
import * as Haptics from 'expo-haptics';
import {
  CheckCircle2,
  Database,
  Fingerprint,
  HardDrive,
  Lock,
  Palette,
  Server,
  Shield,
  Trash2,
  User,
} from 'lucide-react-native';
import { coveAlert } from '../components/CoveDialog';
import { exportDiagnosticLogText } from '../core/diagLog';
import {
  createEncryptedBackupToFolder,
  deleteAllDataPermanently,
  restoreFromEncryptedBackup,
} from '../core/backup';
import { generatePinSaltHex, hashPinWithSalt } from '../core/crypto';
import { compressPhotoForSend, persistMediaToVault } from '../core/media';
import { normalizeServerUrl, relayClient, RelayConnectionState } from '../core/relay';
import {
  ensureRelaySession,
  resetSessionCryptoCaches,
  sendProfileSync,
  sendUnpairRevoke,
} from '../core/session';
import {
  AppSettings,
  clearAllMessages,
  clearPeers,
  generateId,
  getPrimaryPeer,
  getStorageSecurityStatus,
  loadProfile,
  loadSettings,
  LocalProfile,
  PairedPeer,
  saveAppLockPinMeta,
  saveProfileField,
  saveSetting,
  StorageSecurityStatus,
  vacuumDatabase,
} from '../core/storage';
import { colors, radius, spacing } from '../theme/colors';

const WALLPAPER_PRESETS = [
  { key: '', label: 'Pure Black', swatch: '#000000' },
  { key: 'obsidian', label: 'Obsidian', swatch: '#101218' },
  { key: 'midnight', label: 'Midnight', swatch: '#0B1628' },
  { key: 'forest', label: 'Forest', swatch: '#0C1A14' },
];

const TIMEOUT_OPTIONS = [
  { sec: 0, label: 'Instant' },
  { sec: 60, label: '1m' },
  { sec: 300, label: '5m' },
  { sec: 900, label: '15m' },
];

interface ProfileScreenProps {
  onProfileChanged?: () => void;
}

export function ProfileScreen({ onProfileChanged }: ProfileScreenProps) {
  const insets = useSafeAreaInsets();
  const isFocused = useIsFocused();
  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [peer, setPeer] = useState<PairedPeer | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [relayState, setRelayState] = useState<RelayConnectionState>(relayClient.connectionState);
  const [settings, setSettings] = useState<AppSettings>({
    screenshotProtection: true,
    readReceipts: true,
    typingIndicator: true,
    showLastSeen: true,
    appLockEnabled: false,
    appLockTimeoutSec: 60,
    appLockBiometric: true,
    chatWallpaper: '',
    muteMessagesUntil: 0,
    muteCallsUntil: 0,
  });
  const [secStatus, setSecStatus] = useState<StorageSecurityStatus | null>(null);
  const [healthStatus, setHealthStatus] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  const [pinModalVisible, setPinModalVisible] = useState(false);
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');

  const [backupModalMode, setBackupModalMode] = useState<'save' | 'restore' | null>(null);
  const [backupPass, setBackupPass] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [pickNewBackupFolder, setPickNewBackupFolder] = useState(false);

  const [wipeModalVisible, setWipeModalVisible] = useState(false);
  const [wipeConfirmText, setWipeConfirmText] = useState('');
  const [wipeAlsoBackup, setWipeAlsoBackup] = useState(false);
  const [wipeBusy, setWipeBusy] = useState(false);

  const load = useCallback(async () => {
    const [p, s, sec, primary] = await Promise.all([
      loadProfile(),
      loadSettings(),
      getStorageSecurityStatus(),
      getPrimaryPeer(),
    ]);
    setProfile(p);
    setPeer(primary);
    setDisplayName(p.displayName);
    setServerUrl(p.serverUrl);
    setSettings(s);
    setSecStatus(sec);
  }, []);

  useEffect(() => {
    if (isFocused) load();
  }, [isFocused, load]);

  useEffect(() => {
    const unsub = relayClient.subscribe({
      onStateChange: (st) => setRelayState(st),
    });
    return unsub;
  }, []);

  const handleSaveProfile = async () => {
    const cleanName = displayName.trim() || 'You';
    const cleanUrl = normalizeServerUrl(serverUrl);
    setConnecting(true);
    try {
      await saveProfileField('displayName', cleanName);
      if (cleanUrl) {
        const updated = await ensureRelaySession(cleanUrl);
        setProfile(updated);
        setHealthStatus('Connected');
      } else {
        setHealthStatus('Saved locally');
      }
      if (peer) {
        sendProfileSync(peer, cleanName).catch(() => {});
      }
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      await load();
      onProfileChanged?.();
    } catch (err) {
      setHealthStatus(err instanceof Error ? err.message : 'Connection failed');
    } finally {
      setConnecting(false);
    }
  };

  const handlePickAvatar = async () => {
    if (!peer) {
      coveAlert('Pair first', 'Pair with your contact to share your encrypted profile photo.');
      return;
    }
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) return;
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.72,
      });
      if (res.canceled || !res.assets[0]) return;
      const compressed = await compressPhotoForSend(res.assets[0].uri);
      const id = await generateId('avatar');
      const stored = await persistMediaToVault(compressed, id, 'photo', 'image/jpeg');
      await sendProfileSync(peer, displayName.trim() || 'You', stored.uri);
      coveAlert('Updated', 'Your encrypted profile photo was sent to your contact.');
    } catch (err) {
      coveAlert('Avatar error', err instanceof Error ? err.message : 'Could not update avatar.');
    }
  };

  const handlePickWallpaperPhoto = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) return;
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.75,
      });
      if (res.canceled || !res.assets[0]) return;
      const compressed = await compressPhotoForSend(res.assets[0].uri);
      const wpId = await generateId('wallpaper');
      const stored = await persistMediaToVault(compressed, wpId, 'photo', 'image/jpeg');
      await handleToggle('chatWallpaper', stored.uri);
    } catch (err) {
      coveAlert('Wallpaper error', err instanceof Error ? err.message : 'Could not set wallpaper.');
    }
  };

  const handleTestRelay = async () => {
    const cleanUrl = normalizeServerUrl(serverUrl);
    if (!cleanUrl) {
      coveAlert('Enter server URL', 'Enter your Cove server URL first.');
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
    if (key === 'appLockEnabled' && value === true) {
      setNewPin('');
      setConfirmPin('');
      setPinModalVisible(true);
      return;
    }
    setSettings((prev) => ({ ...prev, [key]: value }));
    await saveSetting(key, value);

    if (key === 'screenshotProtection') {
      if (value) await ScreenCapture.preventScreenCaptureAsync();
      else await ScreenCapture.allowScreenCaptureAsync();
    }
    if (key === 'showLastSeen') {
      await relayClient.updatePresencePrivacy(Boolean(value)).catch(() => {});
    }
    if (key === 'appLockEnabled' && value === false) {
      await saveAppLockPinMeta(null);
    }
    onProfileChanged?.();
  };

  const handleSavePin = async () => {
    if (!/^\d{4,6}$/.test(newPin.trim())) {
      coveAlert('Invalid PIN', 'Enter a 4 to 6 digit numeric PIN.');
      return;
    }
    if (newPin.trim() !== confirmPin.trim()) {
      coveAlert('PIN mismatch', 'Both PIN entries must match.');
      return;
    }
    const saltHex = await generatePinSaltHex();
    const hashHex = hashPinWithSalt(newPin.trim(), saltHex);
    await saveAppLockPinMeta({ saltHex, hashHex });
    await saveSetting('appLockEnabled', true);
    setSettings((prev) => ({ ...prev, appLockEnabled: true }));
    setPinModalVisible(false);
    setNewPin('');
    setConfirmPin('');
    onProfileChanged?.();
    coveAlert('App Lock enabled', 'Cove will lock automatically and hide previews in the app switcher.');
  };

  const handleRunBackupAction = async () => {
    const pass = backupPass.trim();
    if (pass.length < 6) {
      coveAlert('Passphrase too short', 'Use at least 6 characters to encrypt your backup.');
      return;
    }
    setBackupBusy(true);
    try {
      if (backupModalMode === 'save') {
        const res = await createEncryptedBackupToFolder(pass, pickNewBackupFolder);
        setBackupModalMode(null);
        setBackupPass('');
        coveAlert(
          'Encrypted backup saved',
          `Saved ${res.messageCount} messages and ${res.mediaCount} Vault items (${(res.sizeBytes / 1024).toFixed(0)} KB). Survives uninstall & works on any phone with your passphrase.`,
        );
      } else if (backupModalMode === 'restore') {
        const res = await restoreFromEncryptedBackup(pass);
        setBackupModalMode(null);
        setBackupPass('');
        await ensureRelaySession().catch(() => {});
        await load();
        onProfileChanged?.();
        coveAlert(
          'Restore complete',
          `Restored ${res.peerCount} contact(s), ${res.messageCount} messages, and ${res.mediaCount} Vault items.`,
        );
      }
    } catch (err) {
      coveAlert('Backup error', err instanceof Error ? err.message : 'Operation failed');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleConfirmWipeAll = async () => {
    if (wipeConfirmText.trim().toUpperCase() !== 'DELETE') {
      coveAlert('Type DELETE', 'Type DELETE in all caps to permanently erase all data.');
      return;
    }
    setWipeBusy(true);
    try {
      await deleteAllDataPermanently(wipeAlsoBackup);
      setWipeModalVisible(false);
      setWipeConfirmText('');
      setWipeAlsoBackup(false);
      await load();
      onProfileChanged?.();
      coveAlert(
        'All data deleted',
        wipeAlsoBackup
          ? 'Local data, keys, Vault media, and your saved backup file were permanently wiped.'
          : 'Local data, keys, and Vault media were permanently wiped. Your external backup file (if any) was kept.',
      );
    } catch (err) {
      coveAlert('Wipe error', err instanceof Error ? err.message : 'Could not wipe all data');
    } finally {
      setWipeBusy(false);
    }
  };

  const handleOpenNuclearWipe = () => {
    coveAlert(
      'CAUTION: Delete all data?',
      'This permanently deletes your identity keys, paired contact, ALL messages, ALL Vault photos/videos/voice notes, call history, and settings. This cannot be undone unless you have an encrypted backup.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Continue',
          style: 'destructive',
          onPress: () => {
            setWipeConfirmText('');
            setWipeAlsoBackup(false);
            setWipeModalVisible(true);
          },
        },
      ],
    );
  };

  const handleCompactDb = async () => {
    await vacuumDatabase();
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    await load();
    coveAlert('Done', 'Storage optimized.');
  };

  const handleClearMessages = () => {
    coveAlert(
      'Clear chats',
      'Deletes all messages and unsent queued actions from THIS device only. Saved Vault media stays intact.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear chats',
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
    coveAlert(
      'Unpair contact',
      'Removes your contact from this device, deletes queued messages and relay media for this pair, and notifies your contact (even if offline). Existing local Vault items remain on this phone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unpair',
          style: 'destructive',
          onPress: async () => {
            if (peer) {
              await sendUnpairRevoke(peer).catch(() => {});
              await relayClient.revokePairing(peer.deviceId).catch(() => {});
            }
            resetSessionCryptoCaches();
            await clearPeers();
            await load();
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
          <Text style={styles.title}>Profile</Text>
          <Text style={styles.subtitle}>Identity, lock, look &amp; privacy</Text>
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
          <Text style={styles.label}>Display name (synced E2EE)</Text>
          <TextInput
            value={displayName}
            onChangeText={setDisplayName}
            placeholder="Your name"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
          />
          <Pressable onPress={handlePickAvatar} style={styles.secondaryBtn}>
            <Text style={styles.secondaryBtnText}>CHANGE PROFILE PHOTO</Text>
          </Pressable>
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
            <Lock size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>APP LOCK</Text>
          </View>
          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text style={styles.toggleTitle}>Fingerprint / PIN lock</Text>
              <Text style={styles.toggleSub}>Hides content in app switcher while locked.</Text>
            </View>
            <Switch
              value={settings.appLockEnabled}
              onValueChange={(v) => handleToggle('appLockEnabled', v)}
              trackColor={{ false: colors.border, true: colors.borderStrong }}
              thumbColor={settings.appLockEnabled ? colors.accent : colors.textSecondary}
            />
          </View>
          {settings.appLockEnabled && (
            <>
              <View style={styles.divider} />
              <View style={styles.toggleRow}>
                <View style={styles.toggleText}>
                  <Text style={styles.toggleTitle}>Allow fingerprint</Text>
                  <Text style={styles.toggleSub}>Use biometric unlock before PIN.</Text>
                </View>
                <Switch
                  value={settings.appLockBiometric}
                  onValueChange={(v) => handleToggle('appLockBiometric', v)}
                  trackColor={{ false: colors.border, true: colors.borderStrong }}
                  thumbColor={settings.appLockBiometric ? colors.accent : colors.textSecondary}
                />
              </View>
              <Text style={styles.label}>Lock timeout</Text>
              <View style={styles.chipRow}>
                {TIMEOUT_OPTIONS.map((opt) => (
                  <Pressable
                    key={opt.sec}
                    onPress={() => handleToggle('appLockTimeoutSec', opt.sec)}
                    style={[
                      styles.optChip,
                      settings.appLockTimeoutSec === opt.sec && styles.optChipActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.optChipText,
                        settings.appLockTimeoutSec === opt.sec && styles.optChipTextActive,
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <Pressable
                onPress={() => {
                  setNewPin('');
                  setConfirmPin('');
                  setPinModalVisible(true);
                }}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>CHANGE PIN</Text>
              </Pressable>
            </>
          )}
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Palette size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>CHAT WALLPAPER</Text>
          </View>
          <View style={styles.chipRow}>
            {WALLPAPER_PRESETS.map((wp) => (
              <Pressable
                key={wp.key || 'black'}
                onPress={() => handleToggle('chatWallpaper', wp.key)}
                style={[
                  styles.wpSwatchWrap,
                  settings.chatWallpaper === wp.key && styles.optChipActive,
                ]}
              >
                <View style={[styles.wpSwatch, { backgroundColor: wp.swatch }]} />
                <Text
                  style={[
                    styles.optChipText,
                    settings.chatWallpaper === wp.key && styles.optChipTextActive,
                  ]}
                >
                  {wp.label}
                </Text>
              </Pressable>
            ))}
          </View>
          <Pressable onPress={handlePickWallpaperPhoto} style={styles.secondaryBtn}>
            <Text style={styles.secondaryBtnText}>CHOOSE PHOTO WALLPAPER</Text>
          </Pressable>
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
            <Pressable onPress={handleTestRelay} style={[styles.secondaryBtn, styles.flexBtn]}>
              <Text style={styles.secondaryBtnText}>TEST</Text>
            </Pressable>
            <Pressable
              onPress={handleSaveProfile}
              disabled={connecting}
              style={[styles.primaryBtn, styles.flexBtn]}
            >
              <Text style={styles.primaryBtnText}>{connecting ? 'SAVING...' : 'SAVE & CONNECT'}</Text>
            </Pressable>
          </View>
          {healthStatus ? (
            <View style={styles.healthRow}>
              <CheckCircle2 size={14} color={colors.textPrimary} />
              <Text style={styles.healthText}>{healthStatus}</Text>
            </View>
          ) : null}
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Shield size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>NOTIFICATION MUTE</Text>
          </View>
          <Text style={styles.toggleSub}>
            Mute message alerts separately. Calls still ring unless muted below.
          </Text>
          <Text style={[styles.label, { marginTop: spacing.sm }]}>Messages</Text>
          <View style={styles.chipRow}>
            {[
              { label: 'Off', val: 0 },
              { label: '1h', val: Date.now() + 3600_000 },
              { label: '8h', val: Date.now() + 8 * 3600_000 },
              { label: 'Always', val: -1 },
            ].map((opt) => {
              const active =
                opt.val === 0
                  ? settings.muteMessagesUntil === 0 || (settings.muteMessagesUntil > 0 && settings.muteMessagesUntil < Date.now())
                  : opt.val === -1
                    ? settings.muteMessagesUntil === -1
                    : settings.muteMessagesUntil > Date.now() &&
                      Math.abs(settings.muteMessagesUntil - opt.val) < 1800_000;
              return (
                <Pressable
                  key={`mm-${opt.label}`}
                  onPress={() => handleToggle('muteMessagesUntil', opt.val)}
                  style={[styles.optChip, active && styles.optChipActive]}
                >
                  <Text style={[styles.optChipText, active && styles.optChipTextActive]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={[styles.label, { marginTop: spacing.sm }]}>Calls</Text>
          <View style={styles.chipRow}>
            {[
              { label: 'Off', val: 0 },
              { label: '1h', val: Date.now() + 3600_000 },
              { label: '8h', val: Date.now() + 8 * 3600_000 },
              { label: 'Always', val: -1 },
            ].map((opt) => {
              const active =
                opt.val === 0
                  ? settings.muteCallsUntil === 0 || (settings.muteCallsUntil > 0 && settings.muteCallsUntil < Date.now())
                  : opt.val === -1
                    ? settings.muteCallsUntil === -1
                    : settings.muteCallsUntil > Date.now() &&
                      Math.abs(settings.muteCallsUntil - opt.val) < 1800_000;
              return (
                <Pressable
                  key={`mc-${opt.label}`}
                  onPress={() => handleToggle('muteCallsUntil', opt.val)}
                  style={[styles.optChip, active && styles.optChipActive]}
                >
                  <Text style={[styles.optChipText, active && styles.optChipTextActive]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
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
              <Text style={styles.toggleSub}>Show when messages have been opened on screen.</Text>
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
          <View style={styles.divider} />
          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text style={styles.toggleTitle}>Last seen</Text>
              <Text style={styles.toggleSub}>Show your contact when you were last online.</Text>
            </View>
            <Switch
              value={settings.showLastSeen}
              onValueChange={(v) => handleToggle('showLastSeen', v)}
              trackColor={{ false: colors.border, true: colors.borderStrong }}
              thumbColor={settings.showLastSeen ? colors.accent : colors.textSecondary}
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
          <Pressable onPress={handleCompactDb} style={styles.secondaryBtn}>
            <Text style={styles.secondaryBtnText}>OPTIMIZE STORAGE</Text>
          </Pressable>
          <Pressable
            onPress={async () => {
              try {
                const text = await exportDiagnosticLogText();
                await Share.share({ title: 'Cove Diagnostic Log', message: text });
              } catch (err) {
                coveAlert('Export failed', err instanceof Error ? err.message : 'Could not export log.');
              }
            }}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>EXPORT DIAGNOSTIC LOG</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <HardDrive size={16} color={colors.textPrimary} />
            <Text style={styles.cardTitle}>PORTABLE ENCRYPTED BACKUP</Text>
          </View>
          <Text style={styles.toggleSub}>
            Saves an AES-256-GCM (.covevault) file locked with your passphrase to a folder you choose. Survives app uninstall and works on any new phone — no other app can read it.
          </Text>
          <View style={styles.btnRow}>
            <Pressable
              onPress={() => {
                setPickNewBackupFolder(false);
                setBackupPass('');
                setBackupModalMode('save');
              }}
              style={[styles.primaryBtn, styles.flexBtn]}
            >
              <Text style={styles.primaryBtnText}>SAVE BACKUP</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setBackupPass('');
                setBackupModalMode('restore');
              }}
              style={[styles.secondaryBtn, styles.flexBtn]}
            >
              <Text style={styles.secondaryBtnText}>RESTORE</Text>
            </Pressable>
          </View>
          <Pressable
            onPress={() => {
              setPickNewBackupFolder(true);
              setBackupPass('');
              setBackupModalMode('save');
            }}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>CHANGE BACKUP FOLDER</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Trash2 size={16} color={colors.danger} />
            <Text style={[styles.cardTitle, { color: colors.danger }]}>DATA CONTROLS</Text>
          </View>
          <View style={styles.btnRow}>
            <Pressable onPress={handleClearMessages} style={[styles.dangerBtn, styles.flexBtn]}>
              <Text style={styles.dangerBtnText}>CLEAR CHATS</Text>
            </Pressable>
            <Pressable onPress={handleUnpair} style={[styles.dangerBtn, styles.flexBtn]}>
              <Text style={styles.dangerBtnText}>UNPAIR</Text>
            </Pressable>
          </View>
          <Pressable onPress={handleOpenNuclearWipe} style={styles.dangerBtn}>
            <Text style={styles.dangerBtnText}>DELETE ALL DATA PERMANENTLY</Text>
          </Pressable>
        </View>
      </ScrollView>

      <Modal visible={backupModalMode !== null} transparent animationType="fade" onRequestClose={() => setBackupModalMode(null)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              {backupModalMode === 'save' ? 'Encrypt & Save Backup' : 'Restore Encrypted Backup'}
            </Text>
            <Text style={styles.toggleSub}>
              {backupModalMode === 'save'
                ? 'Choose a strong passphrase (6+ chars). Without it, even you cannot open the backup file.'
                : 'Enter the passphrase used when creating your .covevault file, then pick it.'}
            </Text>
            <TextInput
              value={backupPass}
              onChangeText={setBackupPass}
              placeholder="Backup passphrase"
              placeholderTextColor={colors.textMuted}
              secureTextEntry
              autoCapitalize="none"
              style={styles.input}
            />
            <View style={styles.btnRow}>
              <Pressable onPress={() => setBackupModalMode(null)} style={[styles.secondaryBtn, styles.flexBtn]}>
                <Text style={styles.secondaryBtnText}>CANCEL</Text>
              </Pressable>
              <Pressable onPress={handleRunBackupAction} disabled={backupBusy} style={[styles.primaryBtn, styles.flexBtn]}>
                <Text style={styles.primaryBtnText}>
                  {backupBusy ? 'WORKING...' : backupModalMode === 'save' ? 'SAVE' : 'PICK & RESTORE'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={wipeModalVisible} transparent animationType="fade" onRequestClose={() => setWipeModalVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={[styles.modalTitle, { color: colors.danger }]}>Confirm Permanent Delete</Text>
            <Text style={styles.toggleSub}>
              Type DELETE below to erase all keys, chats, Vault files, calls, and settings from this device forever.
            </Text>
            <View style={styles.toggleRow}>
              <View style={styles.toggleText}>
                <Text style={styles.toggleTitle}>Also delete saved backup file</Text>
                <Text style={styles.toggleSub}>Leave off to keep your .covevault file for restoring later.</Text>
              </View>
              <Switch
                value={wipeAlsoBackup}
                onValueChange={setWipeAlsoBackup}
                trackColor={{ false: colors.border, true: colors.danger }}
                thumbColor={colors.textPrimary}
              />
            </View>
            <TextInput
              value={wipeConfirmText}
              onChangeText={setWipeConfirmText}
              placeholder="Type DELETE"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="characters"
              style={styles.input}
            />
            <View style={styles.btnRow}>
              <Pressable onPress={() => setWipeModalVisible(false)} style={[styles.secondaryBtn, styles.flexBtn]}>
                <Text style={styles.secondaryBtnText}>CANCEL</Text>
              </Pressable>
              <Pressable onPress={handleConfirmWipeAll} disabled={wipeBusy} style={[styles.dangerBtn, styles.flexBtn]}>
                <Text style={styles.dangerBtnText}>{wipeBusy ? 'DELETING...' : 'WIPE ALL'}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={pinModalVisible} transparent animationType="fade" onRequestClose={() => setPinModalVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Set App Lock PIN</Text>
            <Text style={styles.toggleSub}>4–6 digits, stored as a salted slow hash in Android Keystore.</Text>
            <TextInput
              value={newPin}
              onChangeText={setNewPin}
              placeholder="New PIN"
              placeholderTextColor={colors.textMuted}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={6}
              style={styles.input}
            />
            <TextInput
              value={confirmPin}
              onChangeText={setConfirmPin}
              placeholder="Confirm PIN"
              placeholderTextColor={colors.textMuted}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={6}
              style={styles.input}
            />
            <View style={styles.btnRow}>
              <Pressable onPress={() => setPinModalVisible(false)} style={[styles.secondaryBtn, styles.flexBtn]}>
                <Text style={styles.secondaryBtnText}>CANCEL</Text>
              </Pressable>
              <Pressable onPress={handleSavePin} style={[styles.primaryBtn, styles.flexBtn]}>
                <Text style={styles.primaryBtnText}>SAVE PIN</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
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
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.full,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
  },
  statusPillText: {
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textPrimary,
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
    borderRadius: radius.lg,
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
    letterSpacing: 1,
    color: colors.textPrimary,
  },
  label: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 4,
  },
  input: {
    minHeight: 44,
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
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  fpText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: 0.8,
    fontVariant: ['tabular-nums'],
    flex: 1,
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
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.accentText,
  },
  secondaryBtn: {
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.full,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  secondaryBtnText: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textPrimary,
  },
  dangerBtn: {
    backgroundColor: colors.bgPrimary,
    borderWidth: 1,
    borderColor: colors.danger,
    borderRadius: radius.full,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  dangerBtnText: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.danger,
  },
  healthRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 4,
  },
  healthText: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  toggleText: {
    flex: 1,
  },
  toggleTitle: {
    fontSize: 14,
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
    marginVertical: 4,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginVertical: 4,
  },
  optChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  optChipActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  optChipText: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  optChipTextActive: {
    color: colors.accentText,
  },
  wpSwatchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 6,
    borderRadius: radius.full,
    backgroundColor: colors.bgSecondary,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  wpSwatch: {
    width: 14,
    height: 14,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.borderStrong,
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
    borderRadius: radius.md,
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
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  modalCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.xl,
    padding: spacing.xl,
    gap: spacing.md,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
  },
});
