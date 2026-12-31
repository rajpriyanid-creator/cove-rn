/**
 * Pure OLED Black & White Sharp Design System for Cove React Native.
 * Zero blue, zero gradients, architectural hairline borders, crisp corners.
 */
export const colors = {
  bgPrimary: '#000000',
  bgSecondary: '#080808',
  card: '#111111',
  cardElevated: '#1A1A1A',
  accent: '#FFFFFF',
  accentText: '#000000',
  textPrimary: '#FFFFFF',
  textSecondary: '#8C8C8C',
  textMuted: '#5C5C5C',
  border: '#242424',
  borderStrong: '#3A3A3A',
  danger: '#DC2626',
  success: '#22C55E',
  warning: '#EAB308',
  overlay: 'rgba(0, 0, 0, 0.82)',
  glass: 'rgba(8, 8, 8, 0.90)',
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
} as const;

/**
 * Intentionally sharp architectural corner radii.
 * Reserve `full` strictly for circular camera shutter and status dots.
 */
export const radius = {
  none: 0,
  xs: 2,
  sm: 4,
  md: 6,
  lg: 8,
  xl: 10,
  full: 999,
} as const;
