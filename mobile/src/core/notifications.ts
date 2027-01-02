/**
 * Notification & incoming-call alerting manager (Phase 2.1 & 2.2).
 *
 * Security invariants:
 * - Zero message text, sender name, keys, or media ever enter notification payloads.
 * - While locked or backgrounded, notifications show generic "New message" / "Missed call".
 * - Gracefully degrades if Firebase google-services.json is not yet attached.
 */
import * as Notifications from 'expo-notifications';
import { Platform, Vibration } from 'react-native';

export const CHANNEL_MESSAGES = 'cove_messages';
export const CHANNEL_CALLS = 'cove_calls';
export const CHANNEL_MISSED = 'cove_missed_calls';
export const CATEGORY_INCOMING_CALL = 'cove_incoming_call';
export const ACTION_ANSWER = 'COVE_ANSWER_CALL';
export const ACTION_DECLINE = 'COVE_DECLINE_CALL';

const RING_VIBRATION_PATTERN = [0, 700, 600, 700, 600];

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

let configured = false;

export async function configureNotifications(): Promise<void> {
  if (configured) return;
  configured = true;
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(CHANNEL_MESSAGES, {
        name: 'Messages',
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 180, 120, 180],
        lightColor: '#FFFFFF',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
      });
      await Notifications.setNotificationChannelAsync(CHANNEL_CALLS, {
        name: 'Incoming calls',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: RING_VIBRATION_PATTERN,
        sound: 'default',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
        enableVibrate: true,
      });
      await Notifications.setNotificationChannelAsync(CHANNEL_MISSED, {
        name: 'Missed calls',
        importance: Notifications.AndroidImportance.DEFAULT,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
      });
    }

    await Notifications.setNotificationCategoryAsync(CATEGORY_INCOMING_CALL, [
      {
        identifier: ACTION_ANSWER,
        buttonTitle: 'Answer',
        options: { opensAppToForeground: true },
      },
      {
        identifier: ACTION_DECLINE,
        buttonTitle: 'Decline',
        options: { isDestructive: true, opensAppToForeground: false },
      },
    ]);
  } catch {
    // Ignore on unsupported simulators/environments
  }
}

export async function requestNotificationPermission(): Promise<boolean> {
  try {
    const existing = await Notifications.getPermissionsAsync();
    if (existing.granted) return true;
    const req = await Notifications.requestPermissionsAsync();
    return req.granted;
  } catch {
    return false;
  }
}

/**
 * Fetches native FCM device token when google-services.json is configured.
 * Returns null cleanly if Firebase is not yet wired up.
 */
export async function fetchNativeFcmToken(): Promise<string | null> {
  try {
    const granted = await requestNotificationPermission();
    if (!granted) return null;
    const res = await Notifications.getDevicePushTokenAsync();
    return typeof res?.data === 'string' && res.data.length > 0 ? res.data : null;
  } catch {
    return null;
  }
}

export function startRingVibration(): void {
  try {
    Vibration.vibrate(RING_VIBRATION_PATTERN, true);
  } catch {}
}

export function stopRingVibration(): void {
  try {
    Vibration.cancel();
  } catch {}
}

/**
 * Content-free generic notification for new encrypted message.
 * Only attaches opaque messageId for jump-to-message on tap (zero content).
 */
export async function showNewMessageNotification(messageId?: string): Promise<void> {
  try {
    await configureNotifications();
    await Notifications.scheduleNotificationAsync({
      content: {
        title: 'Cove',
        body: 'New message',
        data: { route: 'Chat', unreadJump: true, ...(messageId ? { messageId } : {}) },
        sound: 'default',
      },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL_MESSAGES } : null,
    });
  } catch {}
}

let activeCallNotifId: string | null = null;

export async function showIncomingCallNotification(callId: string, kind: 'audio' | 'video'): Promise<void> {
  try {
    await configureNotifications();
    await dismissIncomingCallNotification();
    activeCallNotifId = await Notifications.scheduleNotificationAsync({
      content: {
        title: 'Cove',
        body: `Incoming ${kind === 'video' ? 'video' : 'audio'} call`,
        categoryIdentifier: CATEGORY_INCOMING_CALL,
        data: { route: 'Call', callId, kind },
        sound: 'default',
        sticky: true,
        priority: Notifications.AndroidNotificationPriority.MAX,
      },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL_CALLS } : null,
    });
  } catch {}
}

export async function dismissIncomingCallNotification(): Promise<void> {
  if (!activeCallNotifId) return;
  const id = activeCallNotifId;
  activeCallNotifId = null;
  try {
    await Notifications.dismissNotificationAsync(id);
  } catch {}
}

export async function showMissedCallNotification(kind: 'audio' | 'video'): Promise<void> {
  try {
    await configureNotifications();
    await Notifications.scheduleNotificationAsync({
      content: {
        title: 'Cove',
        body: `Missed ${kind === 'video' ? 'video' : 'audio'} call`,
        data: { route: 'Calls' },
      },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL_MISSED } : null,
    });
  } catch {}
}

export function subscribeNotificationResponses(handlers: {
  onOpenChat?: (messageId?: string) => void;
  onOpenCalls?: () => void;
  onAnswerCall?: () => void;
  onDeclineCall?: () => void;
}): () => void {
  const sub = Notifications.addNotificationResponseReceivedListener((response) => {
    const actionId = response.actionIdentifier;
    const data = response.notification.request.content.data as
      | { route?: string; messageId?: string }
      | undefined;
    if (actionId === ACTION_ANSWER) {
      handlers.onAnswerCall?.();
      return;
    }
    if (actionId === ACTION_DECLINE) {
      handlers.onDeclineCall?.();
      return;
    }
    if (data?.route === 'Calls') {
      handlers.onOpenCalls?.();
    } else if (data?.route === 'Chat' || data?.route === 'Call') {
      handlers.onOpenChat?.(typeof data?.messageId === 'string' ? data.messageId : undefined);
    }
  });
  return () => sub.remove();
}
