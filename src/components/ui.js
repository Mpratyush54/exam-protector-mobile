import React, {useState} from 'react';
import {ActivityIndicator, Pressable, StyleSheet, Text, View} from 'react-native';
import {ChevronDown, ChevronRight} from 'lucide-react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {radii, spacing, touch, type, useTheme} from '../theme';

// Grouped-list building blocks: large title, collapsible section, row with a
// small coloured icon tile, status chip, buttons and notices.

export function LargeTitle({title, subtitle, leading, live}) {
  const t = useTheme();
  return <View style={s.titleBlock}>
    <View style={s.titleRow}>{leading}<Text accessibilityRole="header" accessibilityLiveRegion={live ? 'polite' : undefined} style={[type.largeTitle, {color: t.text, flexShrink: 1}]}>{title}</Text></View>
    {!!subtitle && <Text style={[type.callout, {color: t.muted, marginTop: spacing.sm}]}>{subtitle}</Text>}
  </View>;
}

export function AppMark({icon: Icon, size = 36}) {
  const t = useTheme();
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[s.mark, {width: size, height: size, backgroundColor: t.surface, borderColor: t.border}]}>
    <Icon size={size * 0.55} color={t.text}/>
  </View>;
}

export function Section({title, children, collapsible = true, initiallyOpen = true, footer}) {
  const t = useTheme();
  const [open, setOpen] = useState(initiallyOpen);
  const Chevron = open ? ChevronDown : ChevronRight;
  const header = <View style={s.sectionHeaderInner}>
    {collapsible && <Chevron size={18} color={t.sectionText}/>}
    <Text style={[type.callout, {color: t.sectionText, fontWeight: '500'}]}>{title}</Text>
  </View>;
  return <View style={s.section}>
    {collapsible
      ? <Pressable accessibilityRole="button" accessibilityLabel={`${title} section`} accessibilityState={{expanded: open}} onPress={() => setOpen(!open)} style={s.sectionHeader} hitSlop={4}>{header}</Pressable>
      : <View accessibilityRole="header" style={s.sectionHeader}>{header}</View>}
    {open && children}
    {open && !!footer && <Text style={[type.footnote, {color: t.muted, marginTop: spacing.xs, paddingHorizontal: spacing.xs}]}>{footer}</Text>}
  </View>;
}

export function IconTile({icon: Icon, color}) {
  const t = useTheme();
  return <View style={[s.tile, {backgroundColor: color}]}><Icon size={15} color={t.onIcon} strokeWidth={2.4}/></View>;
}

export function Row({icon, iconColor, title, detail, value, accessory, onPress, chevron, accessibilityLabel, accessibilityHint, multiline}) {
  const t = useTheme();
  const body = <>
    {!!icon && <IconTile icon={icon} color={iconColor || t.icon.grey}/>}
    <View style={s.rowBody}>
      <Text style={[type.body, {color: t.text}]}>{title}</Text>
      {!!detail && <Text style={[type.footnote, {color: t.muted, marginTop: 2}]}>{detail}</Text>}
    </View>
    {!!value && <Text style={[type.callout, {color: t.muted, flexShrink: 1, textAlign: 'right', maxWidth: '55%'}]}>{value}</Text>}
    {accessory}
    {chevron && <ChevronRight size={18} color={t.muted}/>}
  </>;
  const style = [s.row, multiline && {alignItems: 'flex-start'}];
  if (!onPress) return <View accessible accessibilityLabel={accessibilityLabel} style={style}>{body}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel || title} accessibilityHint={accessibilityHint} onPress={onPress} style={({pressed}) => [style, pressed && {backgroundColor: t.surface}]}>{body}</Pressable>;
}

export const TONE_LABEL = {ok: 'OK', warn: 'Attention', error: 'Problem', neutral: '', info: ''};

export function Chip({tone = 'neutral', label}) {
  const t = useTheme();
  const c = t.status[tone] || t.status.neutral;
  return <View style={[s.chip, {backgroundColor: c.bg}]}>
    <View style={[s.chipDot, {backgroundColor: c.dot}]}/>
    <Text style={[type.footnote, {color: c.fg, fontWeight: '500', flexShrink: 1}]}>{label}</Text>
  </View>;
}

export function Button({label, onPress, variant = 'primary', icon: Icon, disabled, loading, accessibilityLabel, accessibilityHint, style}) {
  const t = useTheme();
  const v = {
    primary: {bg: t.primary, fg: t.primaryText, border: t.primary},
    secondary: {bg: t.background, fg: t.text, border: t.border},
    destructive: {bg: t.background, fg: t.status.error.fg, border: t.status.error.dot},
    ghost: {bg: 'transparent', fg: t.link, border: 'transparent'},
  }[variant];
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel || label} accessibilityHint={accessibilityHint} accessibilityState={{disabled: !!disabled, busy: !!loading}} disabled={disabled || loading} onPress={onPress}
    style={({pressed}) => [s.button, {backgroundColor: v.bg, borderColor: v.border}, pressed && {opacity: 0.85}, disabled && {opacity: 0.45}, style]}>
    {loading ? <ActivityIndicator color={v.fg}/> : <>
      {!!Icon && <Icon size={18} color={v.fg}/>}
      <Text style={[type.callout, {color: v.fg, fontWeight: '600', textAlign: 'center', flexShrink: 1}]}>{label}</Text>
    </>}
  </Pressable>;
}

export function Notice({tone = 'warn', children, role}) {
  const t = useTheme();
  const c = t.status[tone];
  return <View accessibilityRole={role} accessibilityLiveRegion="polite" style={[s.notice, {backgroundColor: c.bg}]}>
    <Text style={[type.footnote, {color: c.fg}]}>{children}</Text>
  </View>;
}

export function Divider() {
  const t = useTheme();
  return <View style={{height: StyleSheet.hairlineWidth, backgroundColor: t.border}}/>;
}

export function TabBar({tabs, active, onChange}) {
  const t = useTheme();
  // The app draws edge to edge: the tab bar extends under the navigation bar
  // and pads its content clear of it (and of side cutouts in landscape).
  const insets = useSafeAreaInsets();
  return <View accessibilityRole="tablist" style={[s.tabBar, {backgroundColor: t.background, borderTopColor: t.border, paddingBottom: 8 + insets.bottom, paddingLeft: insets.left, paddingRight: insets.right}]}>
    {tabs.map(tab => {
      const selected = tab.key === active;
      const color = selected ? t.text : t.muted;
      const Icon = tab.icon;
      return <Pressable key={tab.key} accessibilityRole="tab" accessibilityLabel={tab.dot ? `${tab.label}, needs attention` : tab.label} accessibilityState={{selected}} onPress={() => onChange(tab.key)} style={s.tab}>
        <View>
          <Icon size={23} color={color} strokeWidth={selected ? 2.4 : 1.8}/>
          {tab.dot && <View style={[s.tabDot, {backgroundColor: t.primary, borderColor: t.background}]}/>}
        </View>
        <Text maxFontSizeMultiplier={1.4} numberOfLines={1} style={[type.caption, {color, fontWeight: selected ? '600' : '500', marginTop: 3}]}>{tab.label}</Text>
      </Pressable>;
    })}
  </View>;
}

const s = StyleSheet.create({
  titleBlock: {paddingTop: spacing.xxl, paddingBottom: spacing.lg},
  titleRow: {flexDirection: 'row', alignItems: 'center', gap: spacing.md},
  mark: {borderRadius: radii.md + 2, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center'},
  section: {marginTop: spacing.lg},
  sectionHeader: {minHeight: touch.min, justifyContent: 'center'},
  sectionHeaderInner: {flexDirection: 'row', alignItems: 'center', gap: spacing.md},
  tile: {width: 28, height: 28, borderRadius: 7, alignItems: 'center', justifyContent: 'center'},
  row: {minHeight: touch.row, paddingVertical: spacing.md, flexDirection: 'row', alignItems: 'center', gap: spacing.md, borderRadius: radii.md},
  rowBody: {flex: 1, minWidth: 0},
  chip: {flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 4, borderRadius: radii.pill, flexShrink: 1, maxWidth: '60%'},
  chipDot: {width: 7, height: 7, borderRadius: 4},
  button: {minHeight: 50, borderRadius: radii.md, borderWidth: 1, paddingHorizontal: spacing.lg, paddingVertical: spacing.md, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm},
  notice: {padding: spacing.md, borderRadius: radii.md, marginTop: spacing.md},
  tabBar: {flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 6, paddingBottom: 8},
  tab: {flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 52},
  tabDot: {position: 'absolute', top: -3, right: -5, width: 10, height: 10, borderRadius: 5, borderWidth: 2},
});
