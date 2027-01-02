import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Keyboard, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { StatusBar } from 'expo-status-bar';
import * as Haptics from 'expo-haptics';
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
import { CallOverlayHost } from './src/components/CallOverlay';
import { relayClient } from './src/core/relay';
import {
  ensureRelaySession,
  persistPairedPeer,
  processIncomingEnvelope,
  recoverFromAuthError,
  syncPendingEnvelopes,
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
  } | null>(null);

  const handleSavedToVault = useCallback(() => setVaultRefresh((n) => n + 1), []);
  const handleConsumePendingSnap = useCallback(() => setPendingSnap(null), []);
  const handleProfileChanged = useCallback(() => setProfileVersion((n) => n + 1), []);
  const handleCallEnded = useCallback(() => setCallsRefresh((n) => n + 1), []);
  const handlePeerChanged = useCallback((p: PairedPeer | null) => {
    peerRef.current = p;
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
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        relayClient.forceReconnect();
        syncPendingEnvelopes().then((res) => {
          if (res.chatChanged) setChatRefresh((n) => n + 1);
          if (res.vaultChanged) setVaultRefresh((n) => n + 1);
        });
      }
    });

    const unsubRelay = relayClient.subscribe({
      onStateChange: (state) => {
        if (state === 'connected') {
          syncPendingEnvelopes().then((res) => {
            if (res.chatChanged) setChatRefresh((n) => n + 1);
            if (res.vaultChanged) setVaultRefresh((n) => n + 1);
          });
        }
      },
      onAuthError: () => {
        recoverFromAuthError().catch(() => {});
      },
      onPeerPaired: async (remotePeer, conversationId) => {
        const profile = await loadProfile();
        const saved = await persistPairedPeer(profile, remotePeer, conversationId);
        peerRef.current = saved;
        setChatRefresh((n) => n + 1);
      },
      onPeerRevoked: async (deviceId) => {
        if (peerRef.current?.deviceId === deviceId) {
          peerRef.current = null;
          await clearPeers();
          setChatRefresh((n) => n + 1);
        }
      },
      onEnvelope: async (envelope) => {
        const res = await processIncomingEnvelope(envelope).catch(() => ({
          chatChanged: false,
          vaultChanged: false,
        }));
        if (res.chatChanged) setChatRefresh((n) => n + 1);
        if (res.vaultChanged) setVaultRefresh((n) => n + 1);
      },
      onCallSignal: (fromDeviceId, signal) => {
        const cached = peerRef.current;
        const name = cached && cached.deviceId === fromDeviceId ? cached.displayName : 'Contact';
        webrtcCallManager.handleIncomingSignal(fromDeviceId, name, signal).catch(() => {});
      },
    });

    return () => {
      appStateSub.remove();
      unsubRelay();
    };
  }, []);

  return (
    <View style={styles.root}>
      <Tab.Navigator
        initialRouteName="Chat"
        tabBarPosition="bottom"
        tabBar={renderTabBar}
        screenOptions={{
          swipeEnabled: true,
          lazy: true,
          animationEnabled: false,
        }}
      >
        <Tab.Screen name="Calls">
          {() => <CallsScreen refreshToken={callsRefresh} />}
        </Tab.Screen>
        <Tab.Screen name="Snap">
          {({ navigation }) => (
            <SnapScreen
              onSavedToVault={handleSavedToVault}
              onSendToChat={(uri, kind) => {
                setPendingSnap({ id: `${Date.now()}-${Math.random()}`, uri, kind });
                setVaultRefresh((n) => n + 1);
                navigation.navigate('Chat');
              }}
            />
          )}
        </Tab.Screen>
        <Tab.Screen name="Chat">
          {({ navigation }) => (
            <ChatScreen
              onOpenSnap={() => navigation.navigate('Snap')}
              pendingSnap={pendingSnap}
              onConsumePendingSnap={handleConsumePendingSnap}
              profileVersion={profileVersion}
              refreshToken={chatRefresh}
              onPeerChanged={handlePeerChanged}
              onMediaChanged={handleSavedToVault}
            />
          )}
        </Tab.Screen>
        <Tab.Screen name="Vault">
          {() => <VaultScreen refreshToken={vaultRefresh} />}
        </Tab.Screen>
        <Tab.Screen name="Profile">
          {() => <ProfileScreen onProfileChanged={handleProfileChanged} />}
        </Tab.Screen>
      </Tab.Navigator>

      <CallOverlayHost onCallEnded={handleCallEnded} />
    </View>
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
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBoxActive: {
    backgroundColor: colors.cardElevated,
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
