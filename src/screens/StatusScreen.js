import React from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {Armchair, Camera, CameraOff, Clock, CloudCheck, Ear, GraduationCap, Link2, RotateCw, Server, SquareDashed, Video} from 'lucide-react-native';
import NetworkStatus from '../components/NetworkStatus';
import {Button, Chip, LargeTitle, Notice, Row, Section} from '../components/ui';
import {RESCAN_PROMPT, RESCAN_TITLE, STEP_TITLES, canStart, stepChip, stepMessage} from '../services/PrecheckSession';
import {radii, spacing, type, useTheme} from '../theme';

export const CAMERA_CHIPS = {
  stored: ['ok', 'Sharing'], starting: ['info', 'Starting…'], waiting: ['neutral', 'Off for now'],
  reconnecting: ['warn', 'Reconnecting…'], unavailable: ['warn', 'Not sent'], error: ['error', 'Camera error'],
};
// Live video (PhoneMediaSession status) replaces the snapshot chip while it runs.
export const LIVE_CHIPS = {connecting: ['info', 'Starting live video…'], reconnecting: ['warn', 'Reconnecting…']};
export function liveChip(media) {
  if (!media || media.mode !== 'live') return null;
  if (media.state === 'connected') return ['ok', media.cameraMode === 'dual' ? 'Live — dual' : 'Live — back camera'];
  return LIVE_CHIPS[media.state] || LIVE_CHIPS.connecting;
}
export function previewLabel(cameraType, media) {
  if (media?.mode === 'live') return media.camera === 'front' ? 'Live · front camera' : media.cameraMode === 'dual' ? 'Live · back camera (front also shared)' : 'Live · back camera';
  return cameraType === 'front' ? 'Front camera · room view' : 'Rear camera · desk view';
}
export const CONNECTION_CHIPS = {connected: ['ok', 'Connected'], reconnecting: ['warn', 'Reconnecting…'], error: ['error', 'Connection error']};
export const EXAM_CHIPS = {waiting: ['neutral', 'Waiting to start'], in_progress: ['ok', 'In progress'], paused: ['warn', 'Paused'], ended: ['neutral', 'Ended']};

const pad = n => String(n).padStart(2, '0');
export const clock = d => (d ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : null);

function chipRow(t, {icon, color, title, chip, label}) {
  const [tone, text] = chip;
  return <Row icon={icon} iconColor={color} title={title} accessibilityLabel={`${label || title}, ${text}`} accessory={<Chip tone={tone} label={text}/>}/>;
}

const CHECK_ICONS = {pair_phone: Link2, room_scan: RotateCw, desk_sweep: Armchair, ear_check: Ear, placement: SquareDashed};
const CHECK_COLORS = {pair_phone: 'green', room_scan: 'blue', desk_sweep: 'orange', ear_check: 'purple', placement: 'red'};

/** "Before the exam": the phone's pre-exam checks, shown while the exam has not started. */
export function ChecksSection({checks, onOpenCheck}) {
  const t = useTheme();
  if (!checks || checks.supported !== true || !checks.steps.length) return null;
  const footer = checks.ready ? 'All checks are done. Your invigilator starts the exam.'
    : 'Checks are recorded. Your invigilator sees the results and may ask you to redo one.';
  return <Section title="Before the exam" collapsible={false} footer={footer}>
    {checks.steps.map(step => {
      const [tone, label] = step.step === 'pair_phone' && step.state !== 'passed' ? ['info', 'Automatic'] : stepChip(step);
      const title = STEP_TITLES[step.step] || step.step;
      const notice = checks.notices?.[step.step] || '';
      const detail = step.step === 'pair_phone' ? 'Done automatically when live video works.' : stepMessage(step, notice) || (canStart(step) ? 'Tap to start' : '');
      const openable = step.step !== 'pair_phone' && !!onOpenCheck;
      return <Row key={step.step} multiline={!!detail} icon={CHECK_ICONS[step.step] || SquareDashed} iconColor={t.icon[CHECK_COLORS[step.step] || 'grey']}
        title={title} detail={detail} accessory={<Chip tone={tone} label={label}/>} chevron={openable}
        onPress={openable ? () => onOpenCheck(step.step) : undefined}
        accessibilityLabel={`${title}, ${label}${detail ? `. ${detail}` : ''}`} accessibilityHint={openable ? 'Opens the guided check' : undefined}/>;
    })}
    {!!checks.error && <Notice tone="warn">{checks.error}</Notice>}
  </Section>;
}

/**
 * In the exam, after a long laptop outage (#13): the room scan and placement are
 * required again and the paper stays locked until they pass. Live video is
 * already on, so each check opens straight away.
 */
export function RescanSection({steps, onOpenCheck}) {
  const t = useTheme();
  if (!steps?.length) return null;
  return <Section title={RESCAN_TITLE} collapsible={false} footer="Live video stays on while you do them. Your invigilator sees the results.">
    <Notice tone="warn" role="alert">{RESCAN_PROMPT}</Notice>
    {steps.map(step => {
      const [tone, label] = stepChip(step);
      const title = STEP_TITLES[step.step] || step.step;
      // The server's message explains why (laptop offline); no "your invigilator asked" notice here.
      const detail = stepMessage(step) || (canStart(step) ? 'Tap to start' : '');
      return <Row key={step.step} multiline={!!detail} icon={CHECK_ICONS[step.step] || SquareDashed} iconColor={t.icon[CHECK_COLORS[step.step] || 'grey']}
        title={title} detail={detail} accessory={<Chip tone={tone} label={label}/>} chevron={!!onOpenCheck}
        onPress={onOpenCheck ? () => onOpenCheck(step.step) : undefined}
        accessibilityLabel={`${title}, ${label}${detail ? `. ${detail}` : ''}`} accessibilityHint={onOpenCheck ? 'Opens the guided check' : undefined}/>;
    })}
  </Section>;
}

function headline({paired, exam, snapshot, connection, live, checksPending, rescanPending}) {
  if (!paired) return exam === 'ended' ? ['Exam ended', 'Sharing has stopped. You can close the app.'] : ['Not paired', 'Pair this phone from the Pair tab to start sharing.'];
  if (connection === 'error' || snapshot.state === 'error') return ['Needs attention', 'Sharing is having trouble. It keeps retrying; if this continues, tell your invigilator.'];
  if (connection === 'reconnecting' || snapshot.state === 'reconnecting') return ['Reconnecting', 'The exam server cannot be reached right now. Keep this app open; sharing retries automatically.'];
  if (exam === 'in_progress' && rescanPending) return [RESCAN_TITLE, 'Your laptop was offline for a while. Do the checks below to continue your exam.'];
  if (exam === 'paused') return ['Exam paused', 'Camera sharing is off until your invigilator resumes the exam.'];
  if (exam === 'in_progress' && live) return ['Sharing live video', 'Invigilators can see this phone’s camera live. Keep this app open with the screen on; leaving the app or turning off the screen ends sharing.'];
  if (exam === 'waiting' && checksPending) return ['Before your exam', 'Do the checks below. Keep this app open with the screen on.'];
  if (exam === 'in_progress') return ['Sharing', 'Keep this app open with the screen on. Leaving the app or turning off the screen ends sharing.'];
  return ['Waiting for exam', 'Keep this app open with the screen on. Sharing starts when your invigilator starts the exam.'];
}

export default function StatusScreen(props) {
  const t = useTheme();
  const {paired, snapshot, connection, exam, lastStoredAt, error, preview, cameraType, onStop,
    address, devPreview, onGoToPair, media, checks, onOpenCheck, permissionNotice, rescan, onWithdraw} = props;
  const live = paired && media?.mode === 'live';
  const showChecks = paired && exam === 'waiting' && checks?.supported === true && checks.steps.length > 0;
  const [title, subtitle] = headline({paired, exam, snapshot, connection, live, checksPending: showChecks && !checks.ready, rescanPending: paired && exam === 'in_progress' && rescan?.length > 0});
  const cameraChip = !paired ? ['neutral', 'Off'] : live ? liveChip(media) : !snapshot.captureAllowed && snapshot.state === 'waiting' ? CAMERA_CHIPS.waiting : CAMERA_CHIPS[snapshot.state] || CAMERA_CHIPS.starting;
  const receipt = !paired ? ['neutral', 'None'] : snapshot.state === 'stored' ? ['ok', 'Received'] : snapshot.state === 'unavailable' ? ['warn', 'Not confirmed'] : lastStoredAt ? ['ok', 'Received'] : ['neutral', 'None yet'];
  return <ScrollView contentContainerStyle={s.content}>
    <LargeTitle title={title} subtitle={subtitle} live/>
    {paired && !!snapshot.message && <Notice tone={snapshot.state === 'error' ? 'error' : 'warn'}>{snapshot.message}</Notice>}
    {!!error && <Notice tone={paired ? 'warn' : exam === 'ended' ? 'neutral' : 'error'} role="alert">{error}</Notice>}
    {paired && !!permissionNotice && <Notice tone="info">{permissionNotice}</Notice>}
    {!paired && exam !== 'ended' && <Button style={{marginTop: spacing.lg}} variant="secondary" label="Go to Pair" onPress={onGoToPair}/>}
    {showChecks && <ChecksSection checks={checks} onOpenCheck={onOpenCheck}/>}
    {paired && exam === 'in_progress' && <RescanSection steps={rescan} onOpenCheck={onOpenCheck}/>}

    <Section title="Sharing">
      {chipRow(t, {icon: Camera, color: t.icon.blue, title: 'Camera', chip: cameraChip})}
      {chipRow(t, {icon: Server, color: t.icon.green, title: 'Connection', chip: paired ? CONNECTION_CHIPS[connection] || CONNECTION_CHIPS.connected : ['neutral', 'Not paired']})}
      {live ? <Row icon={Video} iconColor={t.icon.red} title="Live video" value={media.state === 'connected' ? 'On' : 'Starting'} accessibilityLabel={`Live video, ${media.state === 'connected' ? 'on' : 'starting'}`}/> : <>
        <Row icon={Clock} iconColor={t.icon.orange} title="Last snapshot" value={clock(lastStoredAt) || 'None yet'} accessibilityLabel={`Last snapshot, ${clock(lastStoredAt) || 'none yet'}`}/>
        {chipRow(t, {icon: CloudCheck, color: t.icon.grey, title: 'Server receipt', chip: receipt})}
      </>}
      {paired && <NetworkStatus/>}
    </Section>

    {(paired || exam === 'ended') && <Section title="Exam">
      {chipRow(t, {icon: GraduationCap, color: t.icon.purple, title: 'Exam state', chip: EXAM_CHIPS[exam] || EXAM_CHIPS.waiting})}
    </Section>}

    {paired && <Section title="Camera view">
      <View style={[s.preview, {backgroundColor: t.surface, borderColor: t.border}]}>
        {preview || <View style={s.previewEmpty}><CameraOff size={28} color={t.muted}/><Text style={[type.footnote, {color: t.muted}]}>Camera sharing is off</Text></View>}
        <View style={[s.previewLabel, {backgroundColor: t.scrim}]}><Text style={[type.caption, {color: t.onScrim}]}>{previewLabel(cameraType, media)}</Text></View>
      </View>
      <View style={{height: spacing.sm}}/>
    </Section>}

    {!!address && paired && <Text style={[type.caption, {color: t.muted, textAlign: 'center', marginTop: spacing.lg}]} numberOfLines={2}>{address}</Text>}
    {paired && <Button style={{marginTop: spacing.xxl}} variant="destructive" label="Stop sharing" onPress={onStop} accessibilityHint="Asks for confirmation, then ends sharing"/>}
    {paired && !!onWithdraw && <Button style={{marginTop: spacing.sm}} variant="ghost" label="Withdraw consent" onPress={onWithdraw} accessibilityHint="Asks for confirmation, then stops the camera and tells the exam server you withdrew your consent"/>}
    {devPreview}
  </ScrollView>;
}

const s = StyleSheet.create({
  content: {paddingHorizontal: spacing.xl, paddingBottom: spacing.xxxl, maxWidth: 620, width: '100%', alignSelf: 'center'},
  preview: {height: 220, borderRadius: radii.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth},
  previewEmpty: {flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm},
  previewLabel: {position: 'absolute', left: spacing.md, bottom: spacing.md, borderRadius: radii.sm, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs},
});
