import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, InteractionManager, Keyboard, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { StatusBar } from 'expo-status-bar';
import * as Haptics from 'expo-haptics';
import * as Network from 'expo-network';
import * as ScreenCapture from 'expo-screen-capture';
import {
  DarkTheme,
  NavigationContainer,
  Theme,
} from '@react-navigation/native';
import {
  createMaterialTopTabNavigator,
  MaterialTopTabBarProps,
} from '@react-navigation/material-top-tabs';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import {
  Camera,
  Images,
  MessageCircle,
  Phone,
  User,
} from 'lucide-react-native';
import { AppLockGate } from './src/components/AppLockGate';
import { CallOverlayHost } from './src/components/CallOverlay';
import { coveAlert, CoveDialogHost } from './src/components/CoveDialog';
import { ScreenErrorBoundary } from './src/components/ScreenErrorBoundary';
import { logDiag } from './src/core/diagLog';
import { cleanupOrphanedTempFiles, pruneViewCache } from './src/core/media';
import {
  configureNotifications,
  showNewMessageNotification,
  subscribeNotificationResponses,
} from './src/core/notifications';
import { relayClient } from './src/core/relay';
import {
  decryptIncomingCallSignal,
  ensureRelaySession,
  migratePlaintextVaultFiles,
  persistPairedPeer,
  processIncomingEnvelope,
  recoverFromAuthError,
  resetSessionCryptoCaches,
  runMomentExpirySweep,
  sendEncryptedCallSignal,
  syncPendingEnvelopes,
  syncPushTokenToRelay,
} from './src/core/session';
import { clearPeers, getPrimaryPeer, loadProfile, loadSettings, PairedPeer } from './src/core/storage';
import { webrtcCallManager } from './src/core/webrtc';
import { CallsScreen } from './src/screens/CallsScreen';
import { ChatScreen } from './src/screens/ChatScreen';
import { ProfileScreen } from './src/screens/ProfileScreen';
import { SnapScreen } from './src/screens/SnapScreen';
import { VaultScreen } from './src/screens/VaultScreen';
import { colors, radius } from './src/theme/colors';

type TabParamList = {
  Calls: undefined;
  Snap: undefined;
  Chat: undefined;
  Vault: undefined;
  Profile: undefined;
};

const Tab = createMaterialTopTabNavigator<TabParamList>();

const CovePureBlackTheme: Theme = {
  ...DarkTheme,
  dark: true,
  colors: {
    ...DarkTheme.colors,
    primary: colors.accent,
    background: colors.bgPrimary,
    card: colors.bgSecondary,
    text: colors.textPrimary,
    border: colors.border,
    notification: colors.accent,
  },
};

const TAB_ICONS: Record<keyof TabParamList, typeof MessageCircle> = {
  Calls: Phone,
  Snap: Camera,
  Chat: MessageCircle,
  Vault: Images,
  Profile: User,
};

const CoveBottomTabBar = React.memo(function CoveBottomTabBar({
  state,
  navigation,
}: MaterialTopTabBarProps) {
  const insets = useSafeAreaInsets();
  const [kbOpen, setKbOpen] = useState(false);

  useEffect(() => {
    const showEv = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEv = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const s1 = Keyboard.addListener(showEv, () => setKbOpen(true));
    const s2 = Keyboard.addListener(hideEv, () => setKbOpen(false));
    return () => {
      s1.remove();
      s2.remove();
    };
  }, []);

  if (kbOpen) return null;
  const bottomPad = Math.max(insets.bottom, 8);

  return (
    <View style={[styles.tabBar, { paddingBottom: bottomPad }]}>
      {state.routes.map((route, index) => {
        const focused = state.index === index;
        const Icon = TAB_ICONS[route.name as keyof TabParamList] ?? MessageCircle;

        const onPress = () => {
          const event = navigation.emit({
            type: 'tabPress',
            target: route.key,
            canPreventDefault: true,
          });
          if (!focused && !event.defaultPrevented) {
            Haptics.selectionAsync().catch(() => {});
            navigation.navigate(route.name);
          }
        };

        return (
          <Pressable
            key={route.key}
            onPress={onPress}
            style={styles.tabItem}
            accessibilityRole="button"
            accessibilityState={focused ? { selected: true } : {}}
            accessibilityLabel={route.name}
          >
            <View style={[styles.iconBox, focused && styles.iconBoxActive]}>
              <Icon
                size={20}
                color={focused ? colors.textPrimary : colors.textSecondary}
                strokeWidth={focused ? 2.2 : 1.7}
              />
            </View>
            <Text style={[styles.tabLabel, focused ? styles.tabLabelActive : styles.tabLabelInactive]}>
              {route.name}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

const renderTabBar = (props: MaterialTopTabBarProps) => <CoveBottomTabBar {...props} />;

function CoveNavigator() {
  const peerRef = useRef<PairedPeer | null>(null);
  const [vaultRefresh, setVaultRefresh] = useState(0);
  const [chatRefresh, setChatRefresh] = useState(0);
  const [callsRefresh, setCallsRefresh] = useState(0);
  const [profileVersion, setProfileVersion] = useState(0);
  const [pendingSnap, setPendingSnap] = useState<{
    id: string;
    uri: string;
    kind: 'photo' | 'video';
    isMoment?: boolean;
    caption?: string;
  } | null>(null);
  const [jumpToMessageId, setJumpToMessageId] = useState<string | null>(null);
  const [chatSwipeLocked, setChatSwipeLocked] = useState(false);
  const [kbOpen, setKbOpen] = useState(false);

  useEffect(() => {
    const showEv = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEv = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const s1 = Keyboard.addListener(showEv, () => setKbOpen(true));
    const s2 = Keyboard.addListener(hideEv, () => setKbOpen(false));
    return () => {
      s1.remove();
      s2.remove();
    };
  }, []);

  const handleSavedToVault = useCallback(() => setVaultRefresh((n) => n + 1), []);
  const handleConsumePendingSnap = useCallback(() => setPendingSnap(null), []);
  const handleConsumeJumpMessage = useCallback(() => setJumpToMessageId(null), []);
  const handleProfileChanged = useCallback(() => setProfileVersion((n) => n + 1), []);
  const handleCallEnded = useCallback(() => setCallsRefresh((n) => n + 1), []);
  const handlePeerChanged = useCallback((p: PairedPeer | null) => {
    peerRef.current = p;
  }, []);
  const handleChatSwipeLockChange = useCallback((locked: boolean) => {
    setChatSwipeLocked(locked);
  }, []);

  useEffect(() => {
    configureNotifications().catch(() => {});
    webrtcCallManager.setSignalSender(sendEncryptedCallSignal);
    // Defer heavy disk maintenance until after first frame renders so launch is instant
    const task = InteractionManager.runAfterInteractions(() => {
      pruneViewCache().catch(() => {});
      cleanupOrphanedTempFiles().catch(() => {});
      runMomentExpirySweep().then((purged) => {
        if (purged) {
          setChatRefresh((n) => n + 1);
          setVaultRefresh((n) => n + 1);
        }
      });
      migratePlaintextVaultFiles().then((changed) => {
        if (changed) {
          setVaultRefresh((n) => n + 1);
          setChatRefresh((n) => n + 1);
        }
      });
    });
    const momentTimer = setInterval(() => {
      runMomentExpirySweep().then((purged) => {
        if (purged) {
          setChatRefresh((n) => n + 1);
          setVaultRefresh((n) => n + 1);
        }
      });
    }, 60_000);
    return () => {
      task.cancel();
      clearInterval(momentTimer);
    };
  }, []);

  useEffect(() => {
    (async () => {
      peerRef.current = await getPrimaryPeer().catch(() => null);
      try {
        const settings = await loadSettings();
        if (settings.screenshotProtection) {
          await ScreenCapture.preventScreenCaptureAsync();
        } else {
          await ScreenCapture.allowScreenCaptureAsync();
        }
      } catch {
        // Ignore on unsupported environments
      }
      await ensureRelaySession().catch(() => {});
    })();
  }, [profileVersion]);

  useEffect(() => {
    const netSub = Network.addNetworkStateListener((state) => {
      if (state.isConnected && state.isInternetReachable !== false) {
        if (!relayClient.isRegistered) {
          ensureRelaySession().catch(() => {});
        } else {
          relayClient.forceReconnect();
        }
      }
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        runMomentExpirySweep().then((purged) => {
          if (purged) {
            setChatRefresh((n) => n + 1);
            setVaultRefresh((n) => n + 1);
          }
        });
        if (!relayClient.isRegistered) {
          ensureRelaySession().catch(() => {});
        } else {
          relayClient.forceReconnect();
        }
        syncPendingEnvelopes().then((res) => {
          if (res.chatChanged) setChatRefresh((n) => n + 1);
          if (res.vaultChanged) setVaultRefresh((n) => n + 1);
          if (res.keyChanged) {
            coveAlert(
              'Security key changed',
              'Your contact’s encryption key changed. Verify the safety code before trusting new messages.',
            );
          }
        });
      }
    });

    const unsubRelay = relayClient.subscribe({
      onStateChange: (state) => {
        if (state === 'connected') {
          syncPushTokenToRelay().catch(() => {});
          syncPendingEnvelopes().then((res) => {
            if (res.chatChanged) setChatRefresh((n) => n + 1);
            if (res.vaultChanged) setVaultRefresh((n) => n + 1);
            if (res.keyChanged) {
              coveAlert(
                'Security key changed',
                'Your contact’s encryption key changed. Verify the safety code before continuing.',
              );
            }
          });
        }
      },
      onAuthError: () => {
        logDiag('warn', 'relay', 'auth_error_recover');
        recoverFromAuthError().catch(() => {});
      },
      onPeerPaired: async (remotePeer, conversationId) => {
        try {
          const profile = await loadProfile();
          const { peer: saved, keyChanged } = await persistPairedPeer(profile, remotePeer, conversationId);
          peerRef.current = saved;
          setChatRefresh((n) => n + 1);
          if (keyChanged) {
            coveAlert(
              'Security key changed',
              'Your contact’s encryption key changed. Re-verify safety number before sending messages.',
            );
          }
        } catch {
          coveAlert('Pairing error', 'Received invalid peer public keys.');
        }
      },
      onPeerRevoked: async (deviceId) => {
        if (peerRef.current?.deviceId === deviceId) {
          peerRef.current = null;
          resetSessionCryptoCaches();
          await clearPeers();
          setChatRefresh((n) => n + 1);
          coveAlert('Contact unpaired', 'Your paired contact disconnected this chat.');
        }
      },
      onEnvelope: async (envelope) => {
        const res = await processIncomingEnvelope(envelope).catch(() => ({
          chatChanged: false,
          vaultChanged: false,
          msg: undefined,
        }));
        if (res.chatChanged) setChatRefresh((n) => n + 1);
        if (res.vaultChanged) setVaultRefresh((n) => n + 1);
        if (res.msg && AppState.currentState !== 'active') {
          const s = await loadSettings().catch(() => null);
          const muted =
            Boolean(s?.muteMessagesUntil) &&
            (s!.muteMessagesUntil === -1 || s!.muteMessagesUntil > Date.now());
          if (!muted) {
            showNewMessageNotification(res.msg.id).catch(() => {});
          }
        }
      },
      onCallSignal: async (fromDeviceId, envelope) => {
        const verified = await decryptIncomingCallSignal(fromDeviceId, envelope);
        if (!verified) return;
        webrtcCallManager.handleIncomingSignal(fromDeviceId, verified.peerName, verified.signal).catch(() => {});
      },
    });

    const unsubNotif = subscribeNotificationResponses({
      onOpenChat: (msgId) => {
        if (msgId) setJumpToMessageId(msgId);
      },
      onAnswerCall: () => {
        webrtcCallManager.acceptIncomingCall().catch(() => {});
      },
      onDeclineCall: () => {
        webrtcCallManager.declineOrHangup().catch(() => {});
      },
    });

    const handleIncomingUrl = (url: string | null) => {
      if (!url || !url.startsWith('cove://share')) return;
      try {
        const qIdx = url.indexOf('?');
        if (qIdx < 0) return;
        const params = new URLSearchParams(url.slice(qIdx + 1));
        const sharedText = params.get('text');
        const sharedUri = params.get('uri');
        if (sharedUri) {
          const isVid = /\.(mp4|mov|mkv|webm)$/i.test(sharedUri);
          coveAlert('Send shared media?', 'Review this item before sending it encrypted to your contact.', [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Send to Chat',
              onPress: () => {
                setPendingSnap({
                  id: `share_${Date.now()}`,
                  uri: sharedUri,
                  kind: isVid ? 'video' : 'photo',
                  isMoment: false,
                  caption: sharedText || undefined,
                });
              },
            },
          ]);
        } else if (sharedText) {
          coveAlert('Share text into Cove?', sharedText.slice(0, 120), [
            { text: 'Cancel', style: 'cancel' },
            { text: 'OK' },
          ]);
        }
      } catch {}
    };
    Linking.getInitialURL().then(handleIncomingUrl).catch(() => {});
    const linkSub = Linking.addEventListener('url', (ev) => handleIncomingUrl(ev.url));

    return () => {
      netSub.remove();
      appStateSub.remove();
      linkSub.remove();
      unsubRelay();
      unsubNotif();
    };
  }, []);

  return (
    <AppLockGate versionToken={profileVersion}>
      <View style={styles.root}>
        <Tab.Navigator
          initialRouteName="Chat"
          tabBarPosition="bottom"
          tabBar={renderTabBar}
          screenOptions={{
            swipeEnabled: !kbOpen && !chatSwipeLocked,
            lazy: true,
            animationEnabled: false,
            sceneStyle: { backgroundColor: colors.bgPrimary },
          }}
        >
          <Tab.Screen name="Calls">
            {() => (
              <ScreenErrorBoundary screen="Calls">
                <CallsScreen refreshToken={callsRefresh} />
              </ScreenErrorBoundary>
            )}
          </Tab.Screen>
          <Tab.Screen name="Snap">
            {({ navigation }) => (
              <ScreenErrorBoundary screen="Snap">
                <SnapScreen
                  onSavedToVault={handleSavedToVault}
                  onSendToChat={(uri, kind, isMoment, caption) => {
                    setPendingSnap({ id: `${Date.now()}-${Math.random()}`, uri, kind, isMoment, caption });
                    setVaultRefresh((n) => n + 1);
                    navigation.navigate('Chat');
                  }}
                />
              </ScreenErrorBoundary>
            )}
          </Tab.Screen>
          <Tab.Screen name="Chat" options={{ swipeEnabled: !kbOpen && !chatSwipeLocked }}>
            {({ navigation }) => (
              <ScreenErrorBoundary screen="Chat">
                <ChatScreen
                  onOpenSnap={() => navigation.navigate('Snap')}
                  pendingSnap={pendingSnap}
                  onConsumePendingSnap={handleConsumePendingSnap}
                  jumpToMessageId={jumpToMessageId}
                  onConsumeJumpMessage={handleConsumeJumpMessage}
                  profileVersion={profileVersion}
                  refreshToken={chatRefresh}
                  onPeerChanged={handlePeerChanged}
                  onMediaChanged={handleSavedToVault}
                  onSwipeLockChange={handleChatSwipeLockChange}
                />
              </ScreenErrorBoundary>
            )}
          </Tab.Screen>
          <Tab.Screen name="Vault">
            {({ navigation }) => (
              <ScreenErrorBoundary screen="Vault">
                <VaultScreen
                  refreshToken={vaultRefresh}
                  onShowInChat={(msgId) => {
                    setJumpToMessageId(msgId);
                    navigation.navigate('Chat');
                  }}
                  onSendToChat={(uri, kind) => {
                    setPendingSnap({ id: `${Date.now()}-${Math.random()}`, uri, kind, isMoment: false });
                    navigation.navigate('Chat');
                  }}
                />
              </ScreenErrorBoundary>
            )}
          </Tab.Screen>
          <Tab.Screen name="Profile">
            {() => (
              <ScreenErrorBoundary screen="Profile">
                <ProfileScreen onProfileChanged={handleProfileChanged} />
              </ScreenErrorBoundary>
            )}
          </Tab.Screen>
        </Tab.Navigator>

        <CallOverlayHost onCallEnded={handleCallEnded} />
      </View>
    </AppLockGate>
  );
}

export default function App() {
  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <StatusBar style="light" backgroundColor={colors.bgPrimary} />
        <NavigationContainer theme={CovePureBlackTheme}>
          <CoveNavigator />
        </NavigationContainer>
        <CoveDialogHost />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: colors.bgSecondary,
    borderTopColor: colors.border,
    borderTopWidth: 1,
    paddingTop: 8,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  iconBox: {
    width: 48,
    height: 30,
    borderRadius: 15,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBoxActive: {
    backgroundColor: colors.cardElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  tabLabel: {
    fontSize: 10,
    letterSpacing: 0.3,
  },
  tabLabelActive: {
    color: colors.textPrimary,
    fontWeight: '700',
  },
  tabLabelInactive: {
    color: colors.textSecondary,
    fontWeight: '500',
  },
});
