import {useColorScheme} from 'react-native';

// Single source of design tokens. Components read colours through useTheme()
// so light and dark follow the system setting; nothing else hard-codes colour.

const light = {
  scheme: 'light',
  background: '#FFFFFF',
  surface: '#F6F7F8',
  border: '#E4E5E8',
  borderStrong: '#8C9099', // input and checkbox outlines (>= 3:1 non-text contrast)
  text: '#1B1C1F',
  muted: '#5E626A', // secondary text and placeholders (>= 4.5:1 on background and surface)
  sectionText: '#666A72',
  primary: '#2563EB',
  primaryText: '#FFFFFF',
  primarySoft: '#EEF3FE',
  link: '#1F5BD8',
  scrim: '#000000B3',
  onScrim: '#FFFFFF',
  icon: {blue: '#2F6BEA', green: '#1F8A55', purple: '#7C4DDB', orange: '#C25A12', grey: '#6E737C', red: '#C9372C'},
  onIcon: '#FFFFFF',
  status: {
    ok: {fg: '#1B6E44', bg: '#E8F5EE', dot: '#22A05E'},
    warn: {fg: '#8A5300', bg: '#FFF4E0', dot: '#E08A00'},
    error: {fg: '#B42318', bg: '#FDECEA', dot: '#D92D20'},
    neutral: {fg: '#4D5159', bg: '#F0F1F3', dot: '#8A8F98'},
    info: {fg: '#1D4FC4', bg: '#EAF1FE', dot: '#2563EB'},
  },
};

const dark = {
  scheme: 'dark',
  background: '#111214',
  surface: '#1B1C1F',
  border: '#2C2E32',
  borderStrong: '#6E727A',
  text: '#ECEDEF',
  muted: '#A1A5AD',
  sectionText: '#9A9EA6',
  primary: '#2F6BE0',
  primaryText: '#FFFFFF',
  primarySoft: '#1A2740',
  link: '#7AA7FF',
  scrim: '#000000B3',
  onScrim: '#FFFFFF',
  icon: {blue: '#3A74EC', green: '#238A57', purple: '#7E56D8', orange: '#C25A12', grey: '#5F646C', red: '#C9372C'},
  onIcon: '#FFFFFF',
  status: {
    ok: {fg: '#6FD49A', bg: '#16301F', dot: '#3CC274'},
    warn: {fg: '#F5BE5B', bg: '#36280F', dot: '#F0A522'},
    error: {fg: '#FF9C92', bg: '#3A1A18', dot: '#F0574A'},
    neutral: {fg: '#B9BDC4', bg: '#26282C', dot: '#80858E'},
    info: {fg: '#8DB4FF', bg: '#182640', dot: '#5B8DF5'},
  },
};

export const spacing = {xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, xxxl: 32};
export const radii = {sm: 6, md: 8, lg: 12, xl: 16, pill: 999};
// Body text >= 13, captions >= 12. React Native scales font size and line
// height together with the system font-size setting.
export const type = {
  largeTitle: {fontSize: 30, lineHeight: 36, fontWeight: '700', letterSpacing: -0.6},
  title: {fontSize: 20, lineHeight: 26, fontWeight: '600', letterSpacing: -0.3},
  headline: {fontSize: 17, lineHeight: 22, fontWeight: '600'},
  body: {fontSize: 16, lineHeight: 22},
  callout: {fontSize: 15, lineHeight: 21},
  footnote: {fontSize: 13, lineHeight: 19},
  caption: {fontSize: 12, lineHeight: 16},
};
export const touch = {min: 44, row: 52};

export const themes = {light, dark};

export function useTheme() {
  return useColorScheme() === 'dark' ? dark : light;
}

// WCAG 2.x relative luminance and contrast ratio for #RRGGBB colours.
function channel(v) {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
export function luminance(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(String(hex));
  if (!m) throw new Error(`Unsupported colour ${hex}`);
  const n = parseInt(m[1], 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}
export function contrastRatio(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// Legacy flat palette for screens not yet moved to useTheme(); removed once
// every component reads tokens through the hook.
export const theme = {
  background: light.background, surface: light.surface, border: light.border, text: light.text,
  muted: light.muted, blue: light.primary, blueSoft: light.primarySoft, green: light.status.ok.fg,
  greenSoft: light.status.ok.bg, amber: light.status.warn.fg, amberSoft: light.status.warn.bg, red: light.status.error.fg,
};
