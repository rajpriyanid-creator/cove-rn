/**
 * Sleek Curved Pure-OLED Black & White Design System for Cove React Native.
 * Zero blue, zero gradients, smooth modern radii, subtle hairline borders.
 */
export const colors = {
  bgPrimary: '#000000',
  bgSecondary: '#0A0A0A',
  card: '#141414',
  cardElevated: '#1F1F1F',
  accent: '#FFFFFF',
  accentText: '#000000',
  textPrimary: '#FFFFFF',
  textSecondary: '#949494',
  textMuted: '#636363',
  border: '#262626',
  borderStrong: '#3D3D3D',
  danger: '#EF4444',
  success: '#22C55E',
  warning: '#EAB308',
  overlay: 'rgba(0, 0, 0, 0.84)',
  glass: 'rgba(12, 12, 12, 0.88)',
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
 * Smooth, cohesive curved corners inspired by modern OLED messengers.
 */
export const radius = {
  none: 0,
  xs: 6,
  sm: 12,
  md: 18,
  lg: 22,
  xl: 28,
  full: 999,
} as const;
