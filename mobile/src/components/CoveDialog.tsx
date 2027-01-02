/**
 * Pure-black OLED replacement for white Android system Alert.alert dialogs.
 * API mirrors Alert.alert(title, message, buttons) for drop-in use everywhere.
 */
import React, { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radius, spacing } from '../theme/colors';

export interface CoveDialogButton {
  text: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
}

interface DialogPayload {
  title: string;
  message?: string;
  buttons: CoveDialogButton[];
}

type Listener = (payload: DialogPayload | null) => void;
let listener: Listener | null = null;

export function coveAlert(
  title: string,
  message?: string,
  buttons?: CoveDialogButton[],
): void {
  const normalized: CoveDialogButton[] =
    buttons && buttons.length > 0 ? buttons : [{ text: 'OK', style: 'default' }];
  if (listener) {
    listener({ title, message, buttons: normalized });
  }
}

export function CoveDialogHost() {
  const [payload, setPayload] = useState<DialogPayload | null>(null);

  useEffect(() => {
    listener = setPayload;
    return () => {
      if (listener === setPayload) listener = null;
    };
  }, []);

  if (!payload) return null;
  const dismiss = () => setPayload(null);

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={dismiss}>
      <Pressable style={styles.backdrop} onPress={dismiss}>
        <Pressable style={styles.card} onPress={() => {}}>
          <Text style={styles.title}>{payload.title}</Text>
          {payload.message ? <Text style={styles.message}>{payload.message}</Text> : null}
          <View style={styles.btnCol}>
            {payload.buttons.map((btn, i) => {
              const isDestructive = btn.style === 'destructive';
              const isCancel = btn.style === 'cancel';
              return (
                <Pressable
                  key={`${btn.text}-${i}`}
                  onPress={() => {
                    dismiss();
                    btn.onPress?.();
                  }}
                  style={({ pressed }) => [
                    styles.btn,
                    isDestructive
                      ? styles.btnDestructive
                      : isCancel
                        ? styles.btnCancel
                        : styles.btnPrimary,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text
                    style={[
                      styles.btnText,
                      isDestructive
                        ? styles.textDestructive
                        : isCancel
                          ? styles.textCancel
                          : styles.textPrimary,
                    ]}
                  >
                    {btn.text}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.78)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  card: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: '#141414',
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.xl,
    padding: spacing.xl,
    gap: spacing.md,
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  message: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 19,
  },
  btnCol: {
    gap: spacing.xs + 2,
    marginTop: spacing.xs,
  },
  btn: {
    width: '100%',
    paddingVertical: spacing.md,
    borderRadius: radius.full,
    alignItems: 'center',
    borderWidth: 1,
  },
  btnPrimary: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  btnCancel: {
    backgroundColor: colors.bgSecondary,
    borderColor: colors.borderStrong,
  },
  btnDestructive: {
    backgroundColor: 'rgba(220,38,38,0.14)',
    borderColor: colors.danger,
  },
  btnText: {
    fontSize: 13,
    fontWeight: '700',
  },
  textPrimary: {
    color: colors.accentText,
  },
  textCancel: {
    color: colors.textPrimary,
  },
  textDestructive: {
    color: colors.danger,
  },
  pressed: {
    opacity: 0.78,
  },
});
