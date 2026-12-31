import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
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
import { CallOverlay } from './src/components/CallOverlay';
import { relayClient } from './src/core/relay';
import {
  ensureRelaySession,
  persistPairedPeer,
  processIncomingEnvelope,
  recoverFromAuthError,
  syncPendingEnvelopes,
} from './src/core/session';
import { clearPeers, getPrimaryPeer, loadProfile, loadSettings, PairedPeer } from './src/core/storage';
import { ActiveCallSnapshot, webrtcCallManager } from './src/core/webrtc';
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

function CoveBottomTabBar({ state, navigation }: MaterialTopTabBarProps) {
  const insets = useSafeAreaInsets();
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
            <View style={[styles.activeRule, !focused && styles.inactiveRule]} />
          </Pressable>
        );
      })}
    </View>
  );
}

function CoveNavigator() {
  const peerRef = useRef<PairedPeer | null>(null);
  const [vaultRefresh, setVaultRefresh] = useState(0);
  const [chatRefresh, setChatRefresh] = useState(0);
  const [callsRefresh, setCallsRefresh] = useState(0);
  const [profileVersion, setProfileVersion] = useState(0);
  const [pendingSnap, setPendingSnap] = useState<{
    uri: string;
    kind: 'photo' | 'video';
  } | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCallSnapshot>({
    phase: 'idle',
    callId: null,
    peerId: null,
    peerName: 'Contact',
    kind: 'audio',
    direction: 'outgoing',
    muted: false,
    cameraOff: false,
    durationSec: 0,
    localStream: null,
    remoteStream: null,
    remoteStreamRev: 0,
    statusNote: null,
    error: null,
  });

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
    const unsubCall = webrtcCallManager.subscribe((snapshot) => {
      setActiveCall(snapshot);
      if (snapshot.phase === 'idle') {
        setCallsRefresh((n) => n + 1);
      }
    });

    const unsubRelay = relayClient.subscribe({
      onStateChange: (state) => {
        if (state === 'connected') {
          syncPendingEnvelopes().then((count) => {
            if (count > 0) {
              setChatRefresh((n) => n + 1);
              setVaultRefresh((n) => n + 1);
            }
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
        const saved = await processIncomingEnvelope(envelope).catch(() => null);
        if (saved) {
          setChatRefresh((n) => n + 1);
          if (saved.mediaId) setVaultRefresh((n) => n + 1);
        } else if (envelope.kind === 'receipt') {
          setChatRefresh((n) => n + 1);
        }
      },
      onCallSignal: (fromDeviceId, signal) => {
        const cached = peerRef.current;
        const name = cached && cached.deviceId === fromDeviceId ? cached.displayName : 'Contact';
        webrtcCallManager.handleIncomingSignal(fromDeviceId, name, signal).catch(() => {});
      },
    });

    return () => {
      unsubCall();
      unsubRelay();
    };
  }, []);

  return (
    <View style={styles.root}>
      <Tab.Navigator
        initialRouteName="Chat"
        tabBarPosition="bottom"
        tabBar={(props) => <CoveBottomTabBar {...props} />}
        screenOptions={{
          swipeEnabled: true,
          lazy: true,
          animationEnabled: true,
        }}
      >
        <Tab.Screen name="Calls">
          {() => <CallsScreen refreshToken={callsRefresh} />}
        </Tab.Screen>
        <Tab.Screen name="Snap">
          {({ navigation }) => (
            <SnapScreen
              onSavedToVault={() => setVaultRefresh((n) => n + 1)}
              onSendToChat={(uri, kind) => {
                setPendingSnap({ uri, kind });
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
              onConsumePendingSnap={() => setPendingSnap(null)}
              profileVersion={profileVersion}
              refreshToken={chatRefresh}
              onPeerChanged={(p) => {
                peerRef.current = p;
              }}
            />
          )}
        </Tab.Screen>
        <Tab.Screen name="Vault">
          {() => <VaultScreen refreshToken={vaultRefresh} />}
        </Tab.Screen>
        <Tab.Screen name="Profile">
          {() => (
            <ProfileScreen
              onProfileChanged={() => setProfileVersion((n) => n + 1)}
            />
          )}
        </Tab.Screen>
      </Tab.Navigator>

      <CallOverlay call={activeCall} />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" backgroundColor={colors.bgPrimary} />
      <NavigationContainer theme={CovePureBlackTheme}>
        <CoveNavigator />
      </NavigationContainer>
    </SafeAreaProvider>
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
    paddingTop: 6,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  iconBox: {
    width: 42,
    height: 28,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'transparent',
  },
  iconBoxActive: {
    backgroundColor: colors.cardElevated,
    borderColor: colors.borderStrong,
  },
  tabLabel: {
    fontSize: 10,
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  tabLabelActive: {
    color: colors.textPrimary,
    fontWeight: '700',
  },
  tabLabelInactive: {
    color: colors.textSecondary,
    fontWeight: '500',
  },
  activeRule: {
    width: 14,
    height: 1.5,
    backgroundColor: colors.accent,
  },
  inactiveRule: {
    backgroundColor: 'transparent',
  },
});
