import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as ScreenCapture from 'expo-screen-capture';
import {
  DarkTheme,
  NavigationContainer,
  Theme,
} from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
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
import { loadSettings } from './src/core/storage';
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

const Tab = createBottomTabNavigator<TabParamList>();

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

function TabIcon({
  Icon,
  focused,
}: {
  Icon: typeof MessageCircle;
  focused: boolean;
}) {
  return (
    <View style={[styles.iconBox, focused && styles.iconBoxActive]}>
      <Icon
        size={20}
        color={focused ? colors.textPrimary : colors.textSecondary}
        strokeWidth={focused ? 2.2 : 1.7}
      />
    </View>
  );
}

function CoveNavigator() {
  const insets = useSafeAreaInsets();
  const [vaultRefresh, setVaultRefresh] = useState(0);
  const [profileVersion, setProfileVersion] = useState(0);
  const [pendingSnap, setPendingSnap] = useState<{
    uri: string;
    kind: 'photo' | 'video';
  } | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const settings = await loadSettings();
        if (settings.screenshotProtection) {
          await ScreenCapture.preventScreenCaptureAsync();
        } else {
          await ScreenCapture.allowScreenCaptureAsync();
        }
      } catch {
        // Ignore on unsupported simulators
      }
    })();
  }, []);

  const bottomPad = Math.max(insets.bottom, 8);

  return (
    <Tab.Navigator
      initialRouteName="Chat"
      screenOptions={{
        headerShown: false,
        animation: 'none',
        tabBarStyle: {
          backgroundColor: colors.bgSecondary,
          borderTopColor: colors.border,
          borderTopWidth: 1,
          height: 60 + bottomPad,
          paddingTop: 5,
          paddingBottom: bottomPad,
        },
        tabBarActiveTintColor: colors.textPrimary,
        tabBarInactiveTintColor: colors.textSecondary,
        tabBarLabel: ({ focused, children }) => (
          <View style={styles.labelWrap}>
            <Text
              style={[
                styles.tabLabel,
                focused ? styles.tabLabelActive : styles.tabLabelInactive,
              ]}
            >
              {children}
            </Text>
            {focused && <View style={styles.activeRule} />}
          </View>
        ),
      }}
    >
      <Tab.Screen
        name="Calls"
        component={CallsScreen}
        options={{
          tabBarIcon: ({ focused }) => <TabIcon Icon={Phone} focused={focused} />,
        }}
      />
      <Tab.Screen
        name="Snap"
        options={{
          tabBarIcon: ({ focused }) => <TabIcon Icon={Camera} focused={focused} />,
        }}
      >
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
      <Tab.Screen
        name="Chat"
        options={{
          tabBarIcon: ({ focused }) => (
            <TabIcon Icon={MessageCircle} focused={focused} />
          ),
        }}
      >
        {({ navigation }) => (
          <ChatScreen
            onOpenSnap={() => navigation.navigate('Snap')}
            pendingSnap={pendingSnap}
            onConsumePendingSnap={() => setPendingSnap(null)}
            profileVersion={profileVersion}
          />
        )}
      </Tab.Screen>
      <Tab.Screen
        name="Vault"
        options={{
          tabBarIcon: ({ focused }) => <TabIcon Icon={Images} focused={focused} />,
        }}
      >
        {() => <VaultScreen refreshToken={vaultRefresh} />}
      </Tab.Screen>
      <Tab.Screen
        name="Profile"
        options={{
          tabBarIcon: ({ focused }) => <TabIcon Icon={User} focused={focused} />,
        }}
      >
        {() => (
          <ProfileScreen
            onProfileChanged={() => setProfileVersion((n) => n + 1)}
          />
        )}
      </Tab.Screen>
    </Tab.Navigator>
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
  labelWrap: {
    alignItems: 'center',
    gap: 3,
    marginTop: 1,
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
});
