import React, {useEffect, useRef, useState} from 'react';
import {ActivityIndicator, BackHandler, NativeModules, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions} from 'react-native';
import Svg, {Circle, Rect, Path, Text as SvgText} from 'react-native-svg';
import {BatteryCharging, MonitorSmartphone, Ruler, Smartphone, ArrowUpFromLine, X} from 'lucide-react-native';
import RNFS from 'react-native-fs';
import LivePreview from '../components/LivePreview';
import CameraStream from '../components/CameraView';
import {Button, Chip, Notice, Row} from '../components/ui';
import {STEP_TITLES, VIDEO_STEPS, attemptsLeft, canStart, checkGuidance, liveVideoReady, startBlocker, stepChip, stepMessage} from '../services/PrecheckSession';
import {radii, spacing, touch, type, useTheme} from '../theme';

// One full-screen guided pre-exam check. The server owns the state and the
// verdict; this screen tells the server when the student starts and finishes,
// shows what the camera sees, and (placement) sends one still. The turn
// estimate on the room scan is on-device guidance only, never evidence.
// The instruction text is the server's (checkGuidance); GUIDES only sets timing.

export const GUIDES = {
  room_scan: {minSeconds: 20, targetSeconds: 25, ring: true},
  desk_sweep: {minSeconds: 10, targetSeconds: 15, ring: true},
  ear_check: {
    prompts: ['Turn your head to the left and hold.', 'Now turn your head to the right and hold.'],
    promptSeconds: 4,
  },
  placement: {},
};

const PLACEMENT_TIPS = [
  {icon: Ruler, title: 'About 1 to 1.5 m away'},
  {icon: MonitorSmartphone, title: '45° behind you, to one side'},
  {icon: ArrowUpFromLine, title: 'Above shoulder height'},
  {icon: Smartphone, title: 'Landscape (sideways)'},
  {icon: BatteryCharging, title: 'Plugged in to charge'},
];

/** A silent JPEG (≤ 300 KB) for the placement check: from live video, else a snapshot. */
export async function captureStill({live, camera}) {
  if (live && NativeModules.PhoneMedia?.captureStill) {
    const still = await NativeModules.PhoneMedia.captureStill();
    if (!still?.base64) throw new Error('The photo could not be taken.');
    return still.base64;
  }
  if (!camera || !NativeModules.EvidenceImage?.prepareImage) throw new Error('The camera is not ready yet. Wait a moment and try again.');
  let original;
  let prepared;
  try {
    const shot = await camera.capture({});
    original = shot?.uri ? String(shot.uri).replace('file://', '') : null;
    if (!original) throw new Error('The photo could not be taken.');
    prepared = (await NativeModules.EvidenceImage.prepareImage(original))?.path;
    if (!prepared) throw new Error('The photo could not be prepared.');
    const stat = await RNFS.stat(prepared);
    if (Number(stat.size) > 300000) throw new Error('The photo is too large. Try again.');
    return await RNFS.readFile(prepared, 'base64');
  } finally {
    for (const file of [original, prepared].filter(Boolean)) RNFS.unlink(file).catch(() => {});
  }
}

/**
 * Which camera the check shows (#17): the live preview only once live video is
 * live. While it is requested or unavailable the snapshot camera stays mounted,
 * so retrying live video never unmounts it and 'Take photo' works in fallback.
 * (_goLive waits CAMERA_HANDOFF_MS after 'live' for this view to release the camera.)
 */
export function checkCamera(media) {
  return media?.mode === 'live' ? 'live' : 'snapshot';
}

function ProgressRing({progress, label, sublabel}) {
  const t = useTheme();
  const size = 132;
  const r = 56;
  const c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(1, progress));
  return <View accessible accessibilityRole="progressbar" accessibilityLabel={`Progress, ${label}`} accessibilityValue={{min: 0, max: 100, now: Math.round(p * 100)}} style={[s.ring, {backgroundColor: t.scrim}]}>
    <Svg width={size} height={size} style={StyleSheet.absoluteFill}>
      <Circle cx={size / 2} cy={size / 2} r={r} stroke="#FFFFFF40" strokeWidth={8} fill="none"/>
      <Circle cx={size / 2} cy={size / 2} r={r} stroke={t.status.ok.dot} strokeWidth={8} fill="none" strokeLinecap="round"
        strokeDasharray={`${c} ${c}`} strokeDashoffset={c * (1 - p)} transform={`rotate(-90 ${size / 2} ${size / 2})`}/>
    </Svg>
    <Text maxFontSizeMultiplier={1.3} style={[type.title, {color: t.onScrim}]}>{label}</Text>
    {!!sublabel && <Text maxFontSizeMultiplier={1.2} style={[type.caption, {color: t.onScrim}]}>{sublabel}</Text>}
  </View>;
}

/** Where the candidate, keyboard and laptop screen should appear (landscape frame). */
export function PlacementOutline() {
  // Each outline is drawn twice (dark, then white dashes) so it shows on light and dark scenes.
  const shapes = [
    ['circle', {cx: 50, cy: 34, r: 9}],
    ['path', {d: 'M30 72 Q32 50 50 47 Q68 50 70 72'}],
    ['rect', {x: 88, y: 18, width: 46, height: 30, rx: 2}],
    ['path', {d: 'M84 66 L138 66 L132 54 L90 54 Z'}],
  ];
  const draw = (stroke, width, dash, key) => shapes.map(([kind, props], i) => {
    const k = `${key}${i}`;
    const common = {stroke, strokeWidth: width, strokeDasharray: dash, fill: 'none', ...props};
    return kind === 'circle' ? <Circle key={k} {...common}/> : kind === 'rect' ? <Rect key={k} {...common}/> : <Path key={k} {...common}/>;
  });
  const label = (x, y, text) => <SvgText key={text} x={x} y={y} fill="#FFFFFF" stroke="#000000" strokeWidth={0.4} fontSize={6} fontWeight="bold" textAnchor="middle">{text}</SvgText>;
  return <Svg viewBox="0 0 160 90" preserveAspectRatio="xMidYMid meet" style={StyleSheet.absoluteFill} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    {draw('#00000099', 2.6, undefined, 'shadow')}
    {draw('#FFFFFF', 1.2, '3 2', 'line')}
    {label(50, 80, 'You')}
    {label(111, 35, 'Screen')}
    {label(111, 74, 'Keyboard')}
  </Svg>;
}

export default function PrecheckScreen({stepName, step, notice, media, precheck, onClose, insets = {}}) {
  const t = useTheme();
  const {width, height} = useWindowDimensions();
  const landscape = width > height;
  const guide = GUIDES[stepName] || GUIDES.room_scan;
  const text = checkGuidance(stepName, step);
  const [phase, setPhase] = useState('idle'); // idle | starting | running | sending
  const [error, setError] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [coverage, setCoverage] = useState(null);
  const [waitedForVideo, setWaitedForVideo] = useState(false);
  const cameraRef = useRef(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const live = media?.mode === 'live';
  const liveConnected = liveVideoReady(media);
  const mediaStarting = media?.mode === 'requesting' || (live && media.state !== 'connected');
  // The video checks need live video (their evidence is the video window);
  // placement may fall back to a snapshot photo after a short wait.
  useEffect(() => { const id = setTimeout(() => setWaitedForVideo(true), 10000); return () => clearTimeout(id); }, []);
  const videoSettled = !mediaStarting || waitedForVideo;
  const blocker = startBlocker(stepName, media);
  const videoStep = VIDEO_STEPS.includes(stepName);

  // Android back: leave the check (it stays in progress on the server and can be restarted).
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { if (phase !== 'sending') onClose(); return true; });
    return () => sub.remove();
  }, [phase, onClose]);

  // Timer and (room scan) turn estimate while running.
  useEffect(() => {
    if (phase !== 'running') return undefined;
    const began = Date.now();
    const motion = stepName === 'room_scan' ? NativeModules.RoomScanMotion : null;
    let sensor = false;
    motion?.start?.().then(r => { sensor = !!r?.available; }).catch(() => {});
    const id = setInterval(() => {
      if (!mounted.current) return;
      setElapsed(Math.floor((Date.now() - began) / 1000));
      if (sensor) motion.read().then(r => { if (mounted.current && r?.available) setCoverage(Number(r.coverage) || 0); }).catch(() => {});
    }, 500);
    return () => { clearInterval(id); motion?.stop?.(); };
  }, [phase, stepName]);

  const state = step?.state || 'pending';
  const showResult = phase === 'idle' && ['submitted', 'passed', 'needs_review'].includes(state)
    || (phase === 'idle' && state === 'failed');
  const startable = canStart(step);

  async function begin() {
    setError('');
    setPhase('starting');
    const result = await precheck.start(stepName);
    if (!mounted.current) return;
    if (!result.ok) { setPhase('idle'); setError(result.message); return; }
    setElapsed(0); setCoverage(null);
    setPhase('running');
  }

  async function finish() {
    setError('');
    setPhase('sending');
    let stillBase64;
    if (stepName === 'placement') {
      try { stillBase64 = await captureStill({live: liveConnected, camera: cameraRef.current?.getCameraRef()?.current}); } catch (e) {
        if (!mounted.current) return;
        setPhase('running'); setError(e?.message || 'The photo could not be taken. Try again.'); return;
      }
    }
    const result = await precheck.complete(stepName, {stillBase64});
    if (!mounted.current) return;
    if (!result.ok) { setPhase(result.conflict ? 'idle' : 'running'); setError(result.message); return; }
    setPhase('idle');
  }

  // ---- what to show
  const prompts = guide.prompts;
  const promptIndex = prompts ? Math.min(prompts.length - 1, Math.floor(elapsed / guide.promptSeconds)) : 0;
  const minSeconds = prompts ? prompts.length * guide.promptSeconds : guide.minSeconds || 0;
  // Live video lost during a video check: its window would hold no video, so it cannot be finished.
  const videoLost = videoStep && phase === 'running' && !liveConnected;
  const canFinish = phase === 'running' && !videoLost && (elapsed >= minSeconds || (coverage !== null && coverage >= 340));
  const remaining = Math.max(0, minSeconds - elapsed);
  const sensorProgress = coverage !== null && coverage > 0;
  const ringProgress = sensorProgress ? coverage / 360 : elapsed / (guide.targetSeconds || 20);
  const ringLabel = sensorProgress ? `${Math.round(coverage)}°` : `${elapsed} s`;

  const videoLine = liveConnected ? ['ok', 'Live video on'] : live && media.stalled ? ['warn', 'Camera stopped: restarting…']
    : mediaStarting && (videoStep || !waitedForVideo) ? ['info', 'Starting live video…'] : ['warn', stepName === 'placement' ? 'Live video unavailable: photo only' : 'Live video unavailable'];
  const chip = phase === 'running' || phase === 'sending' ? ['info', phase === 'sending' ? 'Sending…' : 'In progress'] : stepChip(step);
  const message = stepMessage(step, notice);

  // 'Starting live video…' is on the video line; the snapshot camera stays mounted meanwhile.
  const camera = checkCamera(media) === 'live' ? <LivePreview/> : <CameraStream ref={cameraRef} isActive cameraType="back"/>;

  const overlay = phase === 'running' && guide.ring
    ? <View style={s.overlayCenter} pointerEvents="none"><ProgressRing progress={ringProgress} label={ringLabel} sublabel={sensorProgress ? 'turned (estimate)' : 'elapsed'}/></View>
    : phase === 'running' && prompts
      ? <View style={s.overlayBottom} pointerEvents="none"><View style={[s.prompt, {backgroundColor: t.scrim}]}>
        <Text accessibilityLiveRegion="assertive" style={[type.headline, {color: t.onScrim, textAlign: 'center'}]}>{`${promptIndex + 1} of ${prompts.length}: ${prompts[promptIndex]}`}</Text>
      </View></View>
      : stepName === 'placement' && !showResult ? <PlacementOutline/> : null;

  let action;
  if (showResult) {
    action = <>
      {state === 'submitted' && <View style={s.checking} accessibilityLiveRegion="polite"><ActivityIndicator color={t.primary}/><Text style={[type.headline, {color: t.text}]}>Checking…</Text></View>}
      {state === 'passed' && <Notice tone="ok" role="alert">Done. This check passed.</Notice>}
      {(state === 'needs_review' || state === 'failed') && <Notice tone={state === 'failed' && startable ? 'error' : 'warn'} role="alert">{message || 'Your invigilator will review this check.'}</Notice>}
      {state === 'failed' && startable
        ? <Button style={s.primary} label={`Try again (${attemptsLeft(step)} ${attemptsLeft(step) === 1 ? 'try' : 'tries'} left)`} onPress={begin}/>
        : null}
      <Button style={s.secondary} variant="secondary" label="Back to checks" onPress={onClose}/>
      {state === 'submitted' && <Text style={[type.footnote, {color: t.muted, marginTop: spacing.sm}]}>You can go back; the result also appears in the list.</Text>}
    </>;
  } else if (phase === 'running' || phase === 'sending') {
    const label = stepName === 'placement' ? 'Take photo' : canFinish ? 'Done' : videoLost ? 'Waiting for live video' : `Keep going (${remaining} s)`;
    action = <>
      <Button style={s.primary} label={label} disabled={stepName !== 'placement' && !canFinish} loading={phase === 'sending'} onPress={finish}
        accessibilityHint={stepName === 'placement' ? 'Takes a photo silently and sends it for checking' : 'Finishes this check and sends it for checking'}/>
      <Button style={s.secondary} variant="ghost" label="Cancel" disabled={phase === 'sending'} onPress={() => { setPhase('idle'); setError(''); }}/>
    </>;
  } else {
    action = <>
      <Button style={s.primary} label={state === 'in_progress' ? 'Start again' : 'Start'} disabled={!startable || !!blocker || !videoSettled} loading={phase === 'starting'} onPress={begin}
        accessibilityHint="Tells the exam server this check is starting"/>
      {!startable && <Text style={[type.footnote, {color: t.muted, marginTop: spacing.sm}]}>This check cannot be started from the phone right now.</Text>}
      {startable && !!blocker && <Text accessibilityLiveRegion="polite" style={[type.footnote, {color: t.muted, marginTop: spacing.sm}]}>{blocker}</Text>}
    </>;
  }

  // Instructions scroll (large fonts, landscape); the actions stay pinned and reachable.
  const panel = <View style={landscape ? s.panelLandscape : s.panel}><ScrollView style={s.scroll} contentContainerStyle={s.panelContent}>
    <Text accessibilityLiveRegion="polite" style={[type.title, {color: t.text}]}>{text.instruction}</Text>
    {!!text.detail && <Text style={[type.callout, {color: t.muted, marginTop: spacing.sm}]}>{text.detail}</Text>}
    {videoLost && <Notice tone="warn" role="alert">Live video stopped, so this check cannot be finished yet. Keep the app open; it reconnects automatically. You can cancel and start again.</Notice>}
    {!!notice && !showResult && <Notice tone="warn" role="alert">{message}</Notice>}
    {stepName === 'placement' && phase === 'idle' && !showResult && <View style={{marginTop: spacing.sm}}>
      {PLACEMENT_TIPS.map(tip => <Row key={tip.title} icon={tip.icon} iconColor={t.icon.blue} title={tip.title}/>)}
      {!landscape && <Notice tone="info">Turn the phone sideways (landscape) before taking the photo.</Notice>}
    </View>}
    {!!error && <Notice tone="error" role="alert">{error}</Notice>}
  </ScrollView><View style={[s.actions, {borderTopColor: t.border}]}>{action}</View></View>;

  return <View style={[s.root, {backgroundColor: t.background, paddingTop: insets.top || 0, paddingBottom: insets.bottom || 0, paddingLeft: insets.left || 0, paddingRight: insets.right || 0}]}>
    <View style={s.header}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back to checks" disabled={phase === 'sending'} onPress={onClose} hitSlop={8} style={s.close}>
        <X size={24} color={t.text}/>
      </Pressable>
      <Text accessibilityRole="header" numberOfLines={1} style={[type.headline, {color: t.text, flex: 1}]}>{STEP_TITLES[stepName] || 'Check'}</Text>
      <Chip tone={chip[0]} label={chip[1]}/>
    </View>
    <View style={[s.body, landscape && s.bodyLandscape]}>
      <View style={[landscape ? s.cameraLandscape : s.camera, {backgroundColor: t.camera, borderColor: t.border}]}>
        {camera}
        {overlay}
        <View style={[s.videoLine, {backgroundColor: t.scrim}]} accessible accessibilityLabel={videoLine[1]}>
          <View style={[s.dot, {backgroundColor: t.status[videoLine[0]].dot}]}/>
          <Text maxFontSizeMultiplier={1.4} style={[type.caption, {color: t.onScrim}]}>{videoLine[1]}</Text>
        </View>
      </View>
      {panel}
    </View>
  </View>;
}

const s = StyleSheet.create({
  root: {flex: 1},
  header: {flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.lg, minHeight: touch.row},
  close: {width: touch.min, height: touch.min, alignItems: 'center', justifyContent: 'center', marginLeft: -spacing.sm},
  body: {flex: 1},
  bodyLandscape: {flexDirection: 'row'},
  camera: {flex: 1, minHeight: 220, marginHorizontal: spacing.lg, borderRadius: radii.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth},
  cameraLandscape: {flex: 1, marginLeft: spacing.lg, marginBottom: spacing.sm, borderRadius: radii.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth},
  panel: {maxHeight: '60%'},
  panelLandscape: {width: '42%', maxWidth: 520},
  scroll: {flexGrow: 0, flexShrink: 1},
  panelContent: {paddingHorizontal: spacing.xl, paddingTop: spacing.lg, paddingBottom: spacing.md},
  actions: {paddingHorizontal: spacing.xl, paddingTop: spacing.sm, paddingBottom: spacing.md, borderTopWidth: StyleSheet.hairlineWidth},
  overlayCenter: {...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center'},
  overlayBottom: {...StyleSheet.absoluteFillObject, justifyContent: 'flex-end', padding: spacing.lg, paddingBottom: 48},
  prompt: {borderRadius: radii.lg, padding: spacing.lg},
  ring: {width: 132, height: 132, borderRadius: 66, alignItems: 'center', justifyContent: 'center'},
  videoLine: {position: 'absolute', left: spacing.md, bottom: spacing.md, flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: radii.sm, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs},
  dot: {width: 8, height: 8, borderRadius: 4},
  checking: {flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: touch.row},
  primary: {minHeight: 56},
  secondary: {marginTop: spacing.sm},
});
