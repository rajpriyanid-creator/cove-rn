/**
 * Screen-level React Error Boundary (Part 4).
 * Prevents a single screen error from crashing the whole app and logs only an
 * anonymized error name + screen tag to the redacted diagnostic ring buffer.
 */
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AlertTriangle } from 'lucide-react-native';
import { logDiag } from '../core/diagLog';
import { colors, radius, spacing } from '../theme/colors';

interface Props {
  screen: string;
  children: React.ReactNode;
}

interface State {
  hasError: boolean;
}

export class ScreenErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error): void {
    // Log only screen name & error class — never message text, keys, or stack payloads
    logDiag('error', this.props.screen, error?.name || 'RenderError');
  }

  private handleReset = () => {
    this.setState({ hasError: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <View style={styles.wrap}>
          <View style={styles.card}>
            <AlertTriangle size={28} color={colors.warning} />
            <Text style={styles.title}>{this.props.screen} hit a snag</Text>
            <Text style={styles.sub}>
              Your encrypted chats and Vault items are safe. Tap below to reload this screen.
            </Text>
            <Pressable onPress={this.handleReset} style={styles.btn}>
              <Text style={styles.btnText}>Reload {this.props.screen}</Text>
            </Pressable>
          </View>
        </View>
      );
    }
    return this.props.children;
  }
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xxl,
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
  title: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'center',
  },
  sub: {
    fontSize: 12.5,
    color: colors.textSecondary,
    textAlign: 'center',
    lineHeight: 18,
  },
  btn: {
    backgroundColor: colors.accent,
    borderRadius: radius.full,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    marginTop: spacing.xs,
  },
  btnText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accentText,
  },
});
