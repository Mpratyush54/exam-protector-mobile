import React from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {Activity, Camera, CameraOff, Clock, CloudCheck, GraduationCap, Mic, RefreshCw, Server} from 'lucide-react-native';
import NetworkStatus from '../components/NetworkStatus';
import {Button, Chip, LargeTitle, Notice, Row, Section} from '../components/ui';
import {radii, spacing, type, useTheme} from '../theme';

export const CAMERA_CHIPS = {
  stored: ['ok', 'Sharing'], starting: ['info', 'Starting…'], waiting: ['neutral', 'Off for now'],
  reconnecting: ['warn', 'Reconnecting…'], unavailable: ['warn', 'Not sent'], error: ['error', 'Camera error'],
};
export const CONNECTION_CHIPS = {connected: ['ok', 'Connected'], reconnecting: ['warn', 'Reconnecting…'], error: ['error', 'Connection error']};
export const EXAM_CHIPS = {waiting: ['neutral', 'Waiting to start'], in_progress: ['ok', 'In progress'], paused: ['warn', 'Paused'], ended: ['neutral', 'Ended']};

const pad = n => String(n).padStart(2, '0');
export const clock = d => (d ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : null);

function chipRow(t, {icon, color, title, chip, label}) {
  const [tone, text] = chip;
  return <Row icon={icon} iconColor={color} title={title} accessibilityLabel={`${label || title}, ${text}`} accessory={<Chip tone={tone} label={text}/>}/>;
}

function headline({paired, exam, snapshot, connection}) {
  if (!paired) return exam === 'ended' ? ['Exam ended', 'Sharing has stopped. You can close the app.'] : ['Not paired', 'Pair this phone from the Pair tab to start sharing.'];
  if (connection === 'error' || snapshot.state === 'error') return ['Needs attention', 'Sharing is having trouble. It keeps retrying; if this continues, tell your invigilator.'];
  if (connection === 'reconnecting' || snapshot.state === 'reconnecting') return ['Reconnecting', 'The exam server cannot be reached right now. Keep this app open; sharing retries automatically.'];
  if (exam === 'paused') return ['Exam paused', 'Camera sharing is off until your invigilator resumes the exam.'];
  if (exam === 'in_progress') return ['Sharing', 'Keep this app open with the screen on. Leaving the app or turning off the screen ends sharing.'];
  return ['Waiting for exam', 'Keep this app open with the screen on. Sharing starts when your invigilator starts the exam.'];
}

export default function StatusScreen(props) {
  const t = useTheme();
  const {paired, remote = true, snapshot, connection, exam, lastStoredAt, error, preview, cameraType, onChangeCamera, onStop,
    frameState, audioState, sensors = {}, address, devPreview, onGoToPair} = props;
  const [title, subtitle] = headline({paired, exam, snapshot, connection});
  const cameraChip = !paired ? ['neutral', 'Off'] : remote ? (!snapshot.captureAllowed && snapshot.state === 'waiting' ? CAMERA_CHIPS.waiting : CAMERA_CHIPS[snapshot.state] || CAMERA_CHIPS.starting)
    : frameState === 'live' ? ['ok', 'Sending'] : frameState === 'unavailable' ? ['error', 'Unavailable'] : ['info', 'Starting…'];
  const receipt = !paired ? ['neutral', 'None'] : snapshot.state === 'stored' ? ['ok', 'Received'] : snapshot.state === 'unavailable' ? ['warn', 'Not confirmed'] : lastStoredAt ? ['ok', 'Received'] : ['neutral', 'None yet'];
  return <ScrollView contentContainerStyle={s.content}>
    <LargeTitle title={title} subtitle={subtitle} live/>
    {paired && remote && !!snapshot.message && <Notice tone={snapshot.state === 'error' ? 'error' : 'warn'}>{snapshot.message}</Notice>}
    {!!error && <Notice tone={paired ? 'warn' : exam === 'ended' ? 'neutral' : 'error'} role="alert">{error}</Notice>}
    {!paired && exam !== 'ended' && <Button style={{marginTop: spacing.lg}} variant="secondary" label="Go to Pair" onPress={onGoToPair}/>}

    <Section title="Sharing">
      {chipRow(t, {icon: Camera, color: t.icon.blue, title: remote ? 'Camera' : 'Camera frames', chip: cameraChip})}
      {chipRow(t, {icon: Server, color: t.icon.green, title: 'Connection', chip: paired ? CONNECTION_CHIPS[connection] || CONNECTION_CHIPS.connected : ['neutral', 'Not paired']})}
      {remote && <Row icon={Clock} iconColor={t.icon.orange} title="Last snapshot" value={clock(lastStoredAt) || 'None yet'} accessibilityLabel={`Last snapshot, ${clock(lastStoredAt) || 'none yet'}`}/>}
      {remote && chipRow(t, {icon: CloudCheck, color: t.icon.grey, title: 'Server receipt', chip: receipt})}
      {!remote && chipRow(t, {icon: Mic, color: t.icon.red, title: 'Microphone', chip: audioState === 'live' ? ['ok', 'Live'] : audioState === 'connecting' ? ['info', 'Connecting…'] : audioState === 'unavailable' ? ['error', 'Unavailable'] : ['neutral', 'Off']})}
      {!remote && chipRow(t, {icon: Activity, color: t.icon.purple, title: 'Movement data', chip: sensors.accelerometer === 'live' && sensors.gyroscope === 'live' ? ['ok', 'Sending'] : Object.values(sensors).includes('unavailable') ? ['warn', 'Partly unavailable'] : ['info', 'Starting…']})}
      {paired && <NetworkStatus/>}
    </Section>

    {remote && (paired || exam === 'ended') && <Section title="Exam">
      {chipRow(t, {icon: GraduationCap, color: t.icon.purple, title: 'Exam state', chip: EXAM_CHIPS[exam] || EXAM_CHIPS.waiting})}
    </Section>}

    {paired && <Section title="Camera view">
      <View style={[s.preview, {backgroundColor: t.surface, borderColor: t.border}]}>
        {preview || <View style={s.previewEmpty}><CameraOff size={28} color={t.muted}/><Text style={[type.footnote, {color: t.muted}]}>Camera sharing is off</Text></View>}
        <View style={[s.previewLabel, {backgroundColor: t.scrim}]}><Text style={[type.caption, {color: t.onScrim}]}>{cameraType === 'front' ? 'Front camera · room view' : 'Rear camera · desk view'}</Text></View>
      </View>
      <View style={{height: spacing.sm}}/>
      <Row icon={RefreshCw} iconColor={t.icon.grey} title="Change camera view" chevron onPress={onChangeCamera} accessibilityHint="Asks for confirmation before switching cameras"/>
    </Section>}

    {!!address && paired && <Text style={[type.caption, {color: t.muted, textAlign: 'center', marginTop: spacing.lg}]} numberOfLines={2}>{address}</Text>}
    {paired && <Button style={{marginTop: spacing.xxl}} variant="destructive" label="Stop sharing" onPress={onStop} accessibilityHint="Asks for confirmation, then ends sharing"/>}
    {devPreview}
  </ScrollView>;
}

const s = StyleSheet.create({
  content: {paddingHorizontal: spacing.xl, paddingBottom: spacing.xxxl, maxWidth: 620, width: '100%', alignSelf: 'center'},
  preview: {height: 220, borderRadius: radii.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth},
  previewEmpty: {flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm},
  previewLabel: {position: 'absolute', left: spacing.md, bottom: spacing.md, borderRadius: radii.sm, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs},
});
