import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ActivityIndicator, AppState, BackHandler, NativeModules, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions} from 'react-native';
import Svg, {Circle, Rect, Path, Text as SvgText} from 'react-native-svg';
import {BatteryCharging, MonitorSmartphone, Ruler, Smartphone, ArrowUpFromLine, X} from 'lucide-react-native';
import RNFS from 'react-native-fs';
import LivePreview from '../components/LivePreview';
import CameraStream from '../components/CameraView';
import {Button, Chip, Notice, Row} from '../components/ui';
import {STEP_TITLES, VIDEO_HELP_AFTER_MS, VIDEO_STEPS, attemptsLeft, canStart, checkGuidance, liveVideoIssue, liveVideoReady, startBlocker, stepChip, stepMessage} from '../services/PrecheckSession';
import {CheckCoach} from '../services/CheckGuide';
import {createVoice} from '../services/Voice';
import {radii, spacing, touch, type, useTheme} from '../theme';

// One full-screen guided pre-exam check. The server owns the state and the
// verdict; this screen tells the server when the student starts, finishes or
// leaves the step (cancel), shows what the camera sees, and (placement) sends
// one still. The video checks are guided by voice, beeps and vibration as well
// as text (CheckGuide), since the student cannot always see the screen; the ear
// check finishes on its own. The room scan's gyroscope turn estimate guides the
// student and is sent as a hint in `notes`; the server judges the video.
// The instruction text is the server's (checkGuidance).

export const GUIDES = {
  room_scan: {targetSeconds: 25, ring: true},
  desk_sweep: {targetSeconds: 15, ring: true},
  ear_check: {},
  placement: {},
};
let sharedVoice = null;
const defaultVoice = () => sharedVoice || (sharedVoice = createVoice(NativeModules.CheckVoice || null));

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

export default function PrecheckScreen({stepName, step, notice, media, precheck, onClose, onRetryVideo, insets = {}, voice = defaultVoice()}) {
  const t = useTheme();
  const {width, height} = useWindowDimensions();
  const landscape = width > height;
  const guide = GUIDES[stepName] || GUIDES.room_scan;
  const text = checkGuidance(stepName, step);
  const [phase, setPhase] = useState('idle'); // idle | starting | running | sending
  const [error, setError] = useState('');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [coach, setCoach] = useState(null); // CheckCoach state while a video check runs
  const [waitedForVideo, setWaitedForVideo] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [videoWaitFrom, setVideoWaitFrom] = useState(Date.now());
  const [audio, setAudio] = useState(null); // {tts, quiet} once the speech engine answered
  const cameraRef = useRef(null);
  const coachRef = useRef(null);
  const mounted = useRef(true);
  // The phase as of the latest change (state updates are batched; leave/cancel must see it at once).
  const phaseRef = useRef(phase);
  const go = next => { phaseRef.current = next; setPhase(next); };
  // Bumped by every Start and every cancel: a start answered after the student left is cancelled.
  const runRef = useRef(0);
  const videoStep = VIDEO_STEPS.includes(stepName);

  // Leaving the screen in the middle of a step (unmount: Back, the exam started,
  // unpaired) cancels it on the server, so a retry gets a fresh evidence window.
  useEffect(() => () => {
    mounted.current = false;
    voice.stop();
    if (phaseRef.current === 'running') precheck.cancel(stepName);
  }, [precheck, stepName, voice]);
  // Warm up the speech engine for the video checks (it takes a moment to start).
  useEffect(() => {
    if (!videoStep) return;
    voice.prepare().then(r => { if (mounted.current) setAudio(r); });
  }, [videoStep, voice]);

  const live = media?.mode === 'live';
  const liveConnected = liveVideoReady(media);
  const mediaStarting = media?.mode === 'requesting' || (live && media.state !== 'connected');
  // The video checks need live video (their evidence is the video window);
  // placement may fall back to a snapshot photo after a short wait.
  useEffect(() => { const id = setTimeout(() => setWaitedForVideo(true), 10000); return () => clearTimeout(id); }, []);
  const videoSettled = !mediaStarting || waitedForVideo;
  const issue = videoStep ? liveVideoIssue(media, now) : {kind: ''};
  const blocker = startBlocker(stepName, media, now);
  // While a video check waits for live video: tick, so the settle time and the help offer appear on time.
  const waiting = videoStep && phase === 'idle' && !!issue.kind;
  useEffect(() => {
    if (!waiting) return undefined;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [waiting]);
  useEffect(() => { if (!waiting) setVideoWaitFrom(Date.now()); }, [waiting]);
  const offerHelp = waiting && issue.kind !== 'settling' && now - videoWaitFrom >= VIDEO_HELP_AFTER_MS;
  const retryVideo = () => { setVideoWaitFrom(Date.now()); setNow(Date.now()); onRetryVideo?.(); };

  function cancelRunning() {
    voice.stop();
    runRef.current++;
    if (phaseRef.current === 'running') precheck.cancel(stepName);
    // 'starting': begin() cancels once the start is answered (runRef changed).
  }
  const leave = useCallback(() => { cancelRunning(); onClose(); }, [onClose]); // eslint-disable-line react-hooks/exhaustive-deps

  // Android back: leave the check (a step in progress is cancelled on the server and can be started again).
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { if (phase !== 'sending') leave(); return true; });
    return () => sub.remove();
  }, [phase, leave]);
  // The app went to the background mid-step: its video window has a gap, so the step is cancelled.
  useEffect(() => {
    const sub = AppState.addEventListener('change', next => {
      if (next !== 'background' || phaseRef.current !== 'running') return;
      cancelRunning();
      go('idle');
      setError('The check stopped because the app was not on screen. Start it again.');
    });
    return () => sub.remove();
  }, [stepName]); // eslint-disable-line react-hooks/exhaustive-deps

  // Timer, guidance (voice, beeps, text) and (room scan) the gyroscope turn estimate while running.
  // One run from Start to the end: a failed send (back to 'running') continues it, it does not restart.
  const inRun = phase === 'running' || phase === 'sending';
  useEffect(() => {
    if (!inRun) return undefined;
    const began = Date.now();
    const motion = stepName === 'room_scan' ? NativeModules.RoomScanMotion : null;
    const coachNow = videoStep ? new CheckCoach(stepName) : null;
    coachRef.current = coachNow;
    let sensor = null; // null: starting, false: no gyroscope, true: readings
    if (motion?.start) motion.start().then(r => { sensor = !!r?.available; }).catch(() => { sensor = false; });
    else sensor = false;
    let reading = null;
    const tick = () => {
      if (!mounted.current || phaseRef.current === 'sending') return;
      const ms = Date.now() - began;
      setElapsedMs(ms);
      if (!coachNow) return;
      if (sensor) motion.read().then(r => { reading = r?.available ? {available: true, coverage: Number(r.coverage) || 0, yaw: Number(r.yaw)} : {available: false}; }).catch(() => { reading = {available: false}; });
      const cues = coachNow.update(ms, sensor === false ? {available: false} : reading);
      for (const cue of cues) voice.play(cue);
      setCoach(coachNow.state());
    };
    tick();
    const id = setInterval(tick, 250);
    return () => { clearInterval(id); motion?.stop?.(); };
  }, [inRun, stepName, videoStep, voice]);

  const state = step?.state || 'pending';
  const showResult = phase === 'idle' && ['submitted', 'passed', 'needs_review'].includes(state)
    || (phase === 'idle' && state === 'failed');
  const startable = canStart(step);

  async function begin() {
    setError('');
    go('starting');
    const run = ++runRef.current;
    const result = await precheck.start(stepName);
    // Left (Back, Cancel, background, screen closed) while the start was in flight: close the window it opened.
    if (!mounted.current || run !== runRef.current) { if (result.ok) precheck.cancel(stepName); return; }
    if (!result.ok) { go('idle'); setError(result.message); return; }
    setElapsedMs(0); setCoach(null);
    go('running');
  }

  async function finish() {
    setError('');
    go('sending');
    voice.stop();
    let stillBase64;
    if (stepName === 'placement') {
      try { stillBase64 = await captureStill({live: liveConnected, camera: cameraRef.current?.getCameraRef()?.current}); } catch (e) {
        if (!mounted.current) return;
        go('running'); setError(e?.message || 'The photo could not be taken. Try again.'); return;
      }
    }
    const notes = videoStep && coachRef.current ? coachRef.current.notes({voice: !!audio?.tts}) : undefined;
    const result = await precheck.complete(stepName, {stillBase64, notes});
    if (!mounted.current) return;
    if (!result.ok) { go(result.conflict ? 'idle' : 'running'); setError(result.message); return; }
    go('idle');
  }

  // ---- what to show
  const elapsed = Math.floor(elapsedMs / 1000);
  // Live video lost during a video check: its window would hold no video, so it cannot be finished.
  const videoLost = videoStep && phase === 'running' && !liveConnected;
  const canFinish = phase === 'running' && !videoLost && (!videoStep || !!coach?.canFinish);
  const remaining = coachRef.current && phase === 'running' ? coachRef.current.remainingSeconds() : 0;
  const coverage = coach?.coverage ?? null;
  const sensorProgress = coverage !== null && coverage > 0;
  const ringProgress = sensorProgress ? coverage / 360 : elapsed / (guide.targetSeconds || 20);
  const ringLabel = sensorProgress ? `${Math.round(coverage)}°` : `${elapsed} s`;

  // The ear check ends on its own: the student is turning their head, not looking at the screen.
  const autoFinished = useRef(false);
  useEffect(() => { if (phase === 'starting') autoFinished.current = false; }, [phase]);
  useEffect(() => {
    if (stepName !== 'ear_check' || phase !== 'running' || !coach?.ended || !canFinish || autoFinished.current) return;
    autoFinished.current = true;
    finish();
  }, [stepName, phase, coach?.ended, canFinish]); // eslint-disable-line react-hooks/exhaustive-deps

  const videoLine = liveConnected ? ['ok', 'Live video on'] : live && media.stalled ? ['warn', 'Camera stopped: restarting…']
    : mediaStarting && (videoStep || !waitedForVideo) ? ['info', 'Starting live video…'] : ['warn', stepName === 'placement' ? 'Live video unavailable: photo only' : 'Live video unavailable'];
  const chip = phase === 'running' || phase === 'sending' ? ['info', phase === 'sending' ? 'Sending…' : 'In progress'] : stepChip(step);
  const message = stepMessage(step, notice);

  // 'Starting live video…' is on the video line; the snapshot camera stays mounted meanwhile.
  const camera = checkCamera(media) === 'live' ? <LivePreview/> : <CameraStream ref={cameraRef} isActive cameraType="back"/>;

  const promptLine = phase === 'running' && coach?.text
    ? <View style={s.overlayBottom} pointerEvents="none"><View style={[s.prompt, {backgroundColor: coach.fast ? t.status.error.dot : t.scrim}]}>
      <Text accessibilityLiveRegion="assertive" style={[type.headline, {color: t.onScrim, textAlign: 'center'}]}>{coach.text}</Text>
    </View></View> : null;
  const overlay = phase === 'running' && guide.ring
    ? <><View style={s.overlayCenter} pointerEvents="none"><ProgressRing progress={ringProgress} label={ringLabel} sublabel={sensorProgress ? 'turned (estimate)' : 'elapsed'}/></View>{promptLine}</>
    : phase === 'running' && videoStep ? promptLine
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
    const label = stepName === 'placement' ? 'Take photo' : canFinish ? 'Done' : videoLost ? 'Waiting for live video'
      : stepName === 'ear_check' ? 'Follow the spoken prompts…' : remaining > 0 ? `Keep going (${remaining} s)` : 'Keep going';
    action = <>
      <Button style={s.primary} label={label} disabled={stepName !== 'placement' && !canFinish} loading={phase === 'sending'} onPress={finish}
        accessibilityHint={stepName === 'placement' ? 'Takes a photo silently and sends it for checking' : 'Finishes this check and sends it for checking'}/>
      <Button style={s.secondary} variant="ghost" label="Cancel" disabled={phase === 'sending'} onPress={() => { cancelRunning(); go('idle'); setError(''); }}
        accessibilityHint="Stops this check; you can start it again"/>
    </>;
  } else {
    action = <>
      <Button style={s.primary} label={state === 'in_progress' ? 'Start again' : 'Start'} disabled={!startable || !!blocker || !videoSettled} loading={phase === 'starting'} onPress={begin}
        accessibilityHint="Tells the exam server this check is starting"/>
      {!startable && <Text style={[type.footnote, {color: t.muted, marginTop: spacing.sm}]}>This check cannot be started from the phone right now.</Text>}
      {startable && !!blocker && !offerHelp && <Text accessibilityLiveRegion="polite" style={[type.footnote, {color: t.muted, marginTop: spacing.sm}]}>{blocker}</Text>}
      {startable && offerHelp && <>
        <Notice tone="warn" role="alert">{`${issue.message} Ask your invigilator for help, or try again.`}</Notice>
        <Button style={s.secondary} variant="secondary" label="Try live video again" onPress={retryVideo} accessibilityHint="Asks the exam server for live video again now"/>
      </>}
    </>;
  }

  // Instructions scroll (large fonts, landscape); the actions stay pinned and reachable.
  const panel = <View style={landscape ? s.panelLandscape : s.panel}><ScrollView style={s.scroll} contentContainerStyle={s.panelContent}>
    <Text accessibilityLiveRegion="polite" style={[type.title, {color: t.text}]}>{text.instruction}</Text>
    {!!text.detail && <Text style={[type.callout, {color: t.muted, marginTop: spacing.sm}]}>{text.detail}</Text>}
    {videoStep && !showResult && <Text style={[type.footnote, {color: t.muted, marginTop: spacing.sm}]}>{
      audio && !audio.tts ? 'Spoken prompts are not available on this phone: follow the beeps, the vibration and the text on screen.'
        : 'The phone speaks each step and beeps, so you can follow it without looking at the screen.'}</Text>}
    {videoStep && audio?.quiet && !showResult && <Notice tone="info">Turn up the phone’s media volume to hear the spoken prompts.</Notice>}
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
      <Pressable accessibilityRole="button" accessibilityLabel="Back to checks" disabled={phase === 'sending'} onPress={leave} hitSlop={8} style={s.close}>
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
