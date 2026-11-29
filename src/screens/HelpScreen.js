import React from 'react';
import {ScrollView, StyleSheet} from 'react-native';
import {Archive, Armchair, BatteryCharging, BellRing, HandHelping, Move, CalendarClock, Camera, Compass, Ear, Eye, LogOut, MonitorSmartphone, RotateCcw, RotateCw, ScanLine, ShieldCheck, Smartphone, SquareDashed, UserRound, Video} from 'lucide-react-native';
import {LargeTitle, Row, Section} from '../components/ui';
import {spacing, useTheme} from '../theme';

// Plain-language guidance. Keep it accurate and consistent with the consent the
// exam server publishes (phone.live_video.v3, phone.snapshot.v1) and shows on the
// Pair screen: live video (back camera, and front camera at the same time or in
// short random views) or silent random snapshots; invigilators see them live; what
// is recorded is the room scan, desk check, ear check and placement, a short clip
// that starts at a flag (never before it) and the frame that raised the flag;
// retention one year for an exam with a flag that was not cleared, about 90 days
// otherwise (defaults); leaving ends sharing, as does the notification shade held
// down for more than 15 seconds (LeaveDetector.BLUR_GRACE_MS, PairScreen LEAVING)
// or about 30 seconds away in any 2 minutes (LeaveDetector.AWAY_BUDGET_MS, #14).
export default function HelpScreen() {
  const t = useTheme();
  return <ScrollView contentContainerStyle={s.content}>
    <LargeTitle title="Help" subtitle="How to set up your phone and what to expect during the exam."/>
    <Section title="Before your exam">
      <Row multiline icon={RotateCw} iconColor={t.icon.blue} title="Room scan" detail="Slowly turn the phone all the way around the room, including under your desk, so the room can be seen."/>
      <Row multiline icon={Armchair} iconColor={t.icon.orange} title="Desk and floor" detail="Show your whole desk and the floor around it, for about 10 to 15 seconds."/>
      <Row multiline icon={Ear} iconColor={t.icon.purple} title="Ear check" detail="Hold the phone at your side and turn your head left, then right, so both ears can be seen."/>
      <Row multiline icon={SquareDashed} iconColor={t.icon.red} title="Phone placement" detail="Place the phone where it sees you, your hands and your laptop screen, then take one photo. It is checked automatically."/>
      <Row multiline icon={Archive} iconColor={t.icon.grey} title="Checks are recorded" detail="Live video is on while you do each check. The room scan, desk and floor check, ear check and phone placement are recorded on video and kept as evidence: by default for one year after the exam closes if your exam has a flag that was not cleared, otherwise for about 90 days."/>
      <Row multiline icon={RotateCcw} iconColor={t.icon.green} title="You may be asked to redo a check" detail="Invigilators see the results and may ask you to redo a check. You have up to three tries; after that your invigilator reviews it."/>
    </Section>
    <Section title="Placing your phone">
      <Row multiline icon={MonitorSmartphone} iconColor={t.icon.blue} title="Behind you, to one side" detail="Put the phone about 45° behind you and to the side, so it can see you, your desk and your screen."/>
      <Row multiline icon={Smartphone} iconColor={t.icon.purple} title="Landscape and steady" detail="Turn the phone sideways and lean it on something stable so it does not slip during the exam."/>
      <Row multiline icon={BatteryCharging} iconColor={t.icon.green} title="Plugged in" detail="Keep the phone charging. The screen stays on while sharing, which uses battery."/>
    </Section>
    <Section title="What is captured">
      <Row multiline icon={Video} iconColor={t.icon.red} title="Live video" detail="While your exam runs, the phone streams live video from its back camera, and from its front camera too: on phones that can use both cameras at once, both are shared all the time; on other phones the front camera is shown for a few seconds at random times. The back camera shows your desk and laptop; the front camera shows the room and you, and invigilators may look through it at random moments. No audio is collected."/>
      <Row multiline icon={Compass} iconColor={t.icon.purple} title="Phone sensors" detail="While your exam runs, the phone also uses its motion, orientation, proximity, light and magnetic sensors. Every second it sends a few numbers: how much it moved, how far it turned since the exam started, whether something is close to the screen, a rough light level and how much the magnetic field changed. Invigilators see if the phone was moved, held to your ear, covered or near another device; a person always checks before anything is decided. The sensor readings themselves, your location and sound are never sent. The recent numbers are deleted when your exam session ends. Sensors stop when the exam is paused or ends."/>
      <Row multiline icon={Camera} iconColor={t.icon.blue} title="Snapshots if live video is off" detail="If your exam does not use live video, or it cannot connect, the phone takes camera images silently at random times, a few seconds apart, instead."/>
      <Row multiline icon={Eye} iconColor={t.icon.orange} title="Who sees them" detail="Video and images are sent to your exam server, where your invigilators can see them live."/>
      <Row multiline icon={Archive} iconColor={t.icon.purple} title="What is kept" detail="Live video is not recorded, except for the checks before the exam and when an automatic check flags a moment: then the phone's camera is recorded in a short clip (usually 30 seconds, at most 2 minutes) that starts at the flag. Nothing before the flag is recorded. The camera frame that raised the flag is also kept as a still photo. Snapshots, when used instead of live video, are stored with your exam."/>
      <Row multiline icon={Move} iconColor={t.icon.blue} title="Phone placement reference" detail="When an invigilator accepts where your phone is placed, a small grey picture of what each camera sees is kept to notice if the phone is moved later. It is encrypted, never shown to anyone, and deleted when your exam session ends or the exam closes."/>
      <Row multiline icon={HandHelping} iconColor={t.icon.red} title="Withdrawing your consent" detail="You can withdraw your consent at any time from the Status tab. The camera stops straight away and your invigilator is told; your exam may not be able to continue without it."/>
      <Row multiline icon={CalendarClock} iconColor={t.icon.green} title="How long it is kept" detail="By default, recordings, stills and snapshots of an exam with a flag that was not cleared are kept for one year after the exam closes; the rest are deleted about 90 days after the exam closes. Your institution may set other periods, and may keep evidence longer for an appeal or a legal reason."/>
      <Row multiline icon={ShieldCheck} iconColor={t.icon.grey} title="Before the exam starts" detail="Nothing is captured or streamed until you pair. Before the exam, live video is on only while you do a pre-exam check; after that, sharing starts when your invigilator starts the exam."/>
    </Section>
    <Section title="If you leave the app">
      <Row multiline icon={LogOut} iconColor={t.icon.red} title="Sharing ends" detail="Switching to another app, using split screen or a pop-up window, locking the phone or turning off the screen stops live video and snapshots straight away."/>
      <Row multiline icon={BellRing} iconColor={t.icon.orange} title="Notifications and other windows" detail="Pulling down notifications for more than 15 seconds stops sharing, as does any other window or app kept in front of Phone Proctor for that long. A quick look at a notification is fine, but short looks add up: about 30 seconds away in any 2 minutes also stops sharing."/>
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
