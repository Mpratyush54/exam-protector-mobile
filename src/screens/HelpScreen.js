import React from 'react';
import {ScrollView, StyleSheet} from 'react-native';
import {BatteryCharging, Camera, Eye, LogOut, MonitorSmartphone, RotateCcw, ScanLine, ShieldCheck, Smartphone, UserRound} from 'lucide-react-native';
import {LargeTitle, Row, Section} from '../components/ui';
import {spacing, useTheme} from '../theme';

// Plain-language guidance. Keep it accurate: images are captured silently at
// random times and invigilators can see them; leaving the app ends sharing.
export default function HelpScreen() {
  const t = useTheme();
  return <ScrollView contentContainerStyle={s.content}>
    <LargeTitle title="Help" subtitle="How to set up your phone and what to expect during the exam."/>
    <Section title="Placing your phone">
      <Row multiline icon={MonitorSmartphone} iconColor={t.icon.blue} title="Behind you, to one side" detail="Put the phone about 45° behind you and to the side, so it can see you, your desk and your screen."/>
      <Row multiline icon={Smartphone} iconColor={t.icon.purple} title="Landscape and steady" detail="Turn the phone sideways and lean it on something stable so it does not slip during the exam."/>
      <Row multiline icon={BatteryCharging} iconColor={t.icon.green} title="Plugged in" detail="Keep the phone charging. The screen stays on while sharing, which uses battery."/>
    </Section>
    <Section title="What is captured">
      <Row multiline icon={Camera} iconColor={t.icon.blue} title="Camera images only" detail="While your exam runs, the phone takes camera images silently at random times, a few seconds apart. No audio or movement data is collected."/>
      <Row multiline icon={Eye} iconColor={t.icon.orange} title="Who sees them" detail="Images are sent to your exam server, where your invigilators can see them."/>
      <Row multiline icon={ShieldCheck} iconColor={t.icon.grey} title="Before the exam starts" detail="Nothing is captured until you pair and your invigilator starts the exam."/>
    </Section>
    <Section title="If you leave the app">
      <Row multiline icon={LogOut} iconColor={t.icon.red} title="Sharing ends" detail="Switching to another app, locking the phone or turning off the screen stops sharing straight away."/>
      <Row multiline icon={RotateCcw} iconColor={t.icon.orange} title="You will need a new code" detail="To share again, ask your invigilator for a new pairing code and pair from the Pair tab."/>
    </Section>
    <Section title="Pairing">
      <Row multiline icon={ScanLine} iconColor={t.icon.blue} title="Scan or type the code" detail="Scan the QR code on your invigilator's screen, or enter the server address, session ID and code by hand. Codes expire after five minutes and work once."/>
    </Section>
    <Section title="Need help?">
      <Row multiline icon={UserRound} iconColor={t.icon.green} title="Contact your invigilator" detail="If anything looks wrong, or the app shows a problem it cannot fix, tell your invigilator straight away."/>
    </Section>
  </ScrollView>;
}

const s = StyleSheet.create({
  content: {paddingHorizontal: spacing.xl, paddingBottom: spacing.xxxl, maxWidth: 620, width: '100%', alignSelf: 'center'},
});
