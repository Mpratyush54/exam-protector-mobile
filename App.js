import React, {useCallback, useEffect, useRef, useState} from 'react';
import {LOCAL_TEST_NETWORK} from './src/config/localNetwork';
import {Alert, AppState, BackHandler, Linking, NativeEventEmitter, StatusBar, StyleSheet, View, Text, PermissionsAndroid, Platform, NativeModules} from 'react-native';
import {Activity, CircleHelp, QrCode} from 'lucide-react-native';
import PairScreen from './src/screens/PairScreen';
import StatusScreen from './src/screens/StatusScreen';
import HelpScreen from './src/screens/HelpScreen';
import ScannerScreen from './src/screens/ScannerScreen';
import CameraStream from './src/components/CameraView';
import LivePreview from './src/components/LivePreview';
import NetInfo from '@react-native-community/netinfo';
import {SafeAreaProvider, useSafeAreaInsets} from 'react-native-safe-area-context';
import {Button, TabBar} from './src/components/ui';
import PhoneSession, {normalizeApiBase, pairPhone, unpairPhone} from './src/services/PhoneSession';
import {CHECK_RETRY_MS, MEDIA_OFF, PhoneMediaSession} from './src/services/PhoneMediaSession';
import {PhoneSensorSession} from './src/services/PhoneSensorSession';
import {CHECKS_IDLE, IN_EXAM_POLL_MS, POLL_MS, PrecheckSession, liveVideoReady, pairPhoneAction, rescanDue} from './src/services/PrecheckSession';
import {LEFT_SPLIT_SCREEN, LeaveDetector} from './src/services/LeaveDetector';
import {WITHDRAWN, submitConsent, withdrawConsent} from './src/services/Consent';
import PrecheckScreen from './src/screens/PrecheckScreen';
import {parsePairingUri} from './src/services/pairingUri';
import {pairingPermissionResult, pairingPermissions} from './src/services/Permissions';
import {backPressAction} from './src/services/BackPress';
import {spacing, type, useTheme} from './src/theme';

const LEFT_APP = 'Sharing stopped because you left the app or turned off the screen. Ask your invigilator for a new pairing code to continue.';
const INITIAL_SNAPSHOT = {state: 'waiting', captureAllowed: false, connection: 'connected'};
const SCAN_PERMISSION = 'Camera access is needed to scan the QR code. Allow camera access for Phone Proctor in Android Settings, or enter the code manually.';
const SPLIT_SCREEN_PAIR = 'Close split screen or the pop-up window and open Phone Proctor full screen, then pair again.';
/** The snapshot fallback always uses the back camera (the room and desk view); there is no switch. */
const SNAPSHOT_CAMERA = 'back';
/** pair_phone: wait this long after live video connects (the server sees the camera track), then complete it. */
const PAIR_PHONE_DELAY_MS = 3000;
/** A failed pair_phone is retried once per live connection, after this long. */
const PAIR_PHONE_RETRY_MS = 15000;
/** Unpairing waits at most this long for a check left open to be cancelled first (the credential dies with the unpair). */
const CANCEL_BEFORE_UNPAIR_MS = 2000;
const WindowStateModule = Platform.OS === 'android' ? NativeModules.WindowState : null;
const inMultiWindow = () => (WindowStateModule?.isInMultiWindowMode ? WindowStateModule.isInMultiWindowMode().then(Boolean).catch(() => false) : Promise.resolve(false));

// Live video (LiveKit) through the native PhoneMedia module; snapshots are the fallback.
function createMediaSession() {
  const native = Platform.OS === 'android' ? NativeModules.PhoneMedia : null;
  return new PhoneMediaSession({
    native, fetch: (...args) => fetch(...args), development: LOCAL_TEST_NETWORK,
    subscribe: handler => {
      const sub = new NativeEventEmitter(native).addListener('PhoneMediaEvent', handler);
      return () => sub.remove();
    },
  });
}

// Phone lockdown mode: sensor telemetry through the native PhoneSensors module (Android).
// Without it (iOS builds until a CoreMotion module exists) the session still reports, so the
// server sees a phone without sensors rather than silence.
function createSensorSession() {
  return new PhoneSensorSession({native: NativeModules.PhoneSensors || null, fetch: (...args) => fetch(...args)});
}

// Development-only live video self-test (never in release: __DEV__ is folded to
// false and the require below is dropped from the bundle).
const MediaSelfTest = __DEV__ ? require('./src/screens/MediaSelfTestScreen').default : null;
const SELF_TEST_LINK = 'phoneproctor://media-self-test';

// Development-only status previews for reviewing the Status tab without a
// server. __DEV__ is constant-folded to false in release, so none of this ships.
const DEV_PREVIEWS = __DEV__ ? [
  null,
  {name: 'Waiting', paired: true, connection: 'connected', exam: 'waiting', snapshot: {state: 'waiting', captureAllowed: false, message: 'Waiting for your invigilator to start the exam. Camera sharing is off.'}},
  {name: 'Sharing', paired: true, connection: 'connected', exam: 'in_progress', stored: true, snapshot: {state: 'stored', captureAllowed: true}},
  {name: 'Live video', paired: true, connection: 'connected', exam: 'in_progress', snapshot: {state: 'live', captureAllowed: true}, media: {mode: 'live', state: 'connected', cameraMode: 'back-only-switching', camera: 'back'}},
  {name: 'Reconnecting', paired: true, connection: 'reconnecting', exam: 'in_progress', stored: true, snapshot: {state: 'reconnecting', captureAllowed: true, message: 'The exam server cannot be reached. Retrying…'}},
  {name: 'Paused', paired: true, connection: 'connected', exam: 'paused', stored: true, snapshot: {state: 'waiting', captureAllowed: false, message: 'Your exam is paused. Camera sharing is off.'}},
  {name: 'Ended', paired: false, exam: 'ended', stored: true, error: 'Your exam session has ended. Camera sharing has stopped.', snapshot: {state: 'waiting', captureAllowed: false}},
] : [null];

function pairingFailure(e) {
  if (e?.name === 'AbortError') return 'Pairing timed out. Your code may have been used; ask your invigilator for a new code and try again.';
  if (e instanceof TypeError || /network request failed/i.test(e?.message || '')) return 'Could not reach the exam server. Check the server address and your internet connection, then try again.';
  return e?.message || 'Connection could not start.';
}

export default function App() {
  return <SafeAreaProvider><PhoneProctor/></SafeAreaProvider>;
}

function PhoneProctor() {
  const [state, setState] = useState('idle');
  const [error, setError] = useState('');
  const [address, setAddress] = useState('');
  const [snapshot,setSnapshot]=useState(INITIAL_SNAPSHOT);
  const [exam, setExam] = useState('waiting');
  const [lastStoredAt, setLastStoredAt] = useState(null);
  const [tab, setTab] = useState('pair');
  const [scanning, setScanning] = useState(false);
  const [prefill, setPrefill] = useState(null);
  const [manualRequest, setManualRequest] = useState(0);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [media, setMedia] = useState(MEDIA_OFF);
  const [selfTest, setSelfTest] = useState(null);
  const [checks, setChecks] = useState(CHECKS_IDLE);
  const [openCheck, setOpenCheck] = useState(null);
  const [permissionNotice, setPermissionNotice] = useState('');
  // Consent (#123): set while paired but not sharing because the server has no
  // recorded consent (not recorded yet, refused, changed notice, guardian
  // consent missing, or withdrawn). {message, reload, guardian, withdrawn, retryWithdraw, sending}
  const [consentIssue, setConsentIssue] = useState(null);
  // The notices the student last agreed to on this pairing (for a withdrawal).
  const consentRef = useRef(null);
  const mediaRef = useRef(null);
  if (!mediaRef.current) mediaRef.current = createMediaSession();
  const sensorsRef = useRef(null);
  if (!sensorsRef.current) sensorsRef.current = createSensorSession();
  const precheckRef = useRef(null);
  if (!precheckRef.current) precheckRef.current = new PrecheckSession({fetch: (...args) => fetch(...args)});
  // True while a pre-exam check is on screen: its live video must keep running in READY.
  const checkOpenRef = useRef(false);
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const cameraRef = useRef(null);
  const credentialRef = useRef(null);
  const apiBaseRef = useRef('');
  const pairingController=useRef(null);
  const permissionFlow = useRef(false);
  // True while one of the app's own dialogs is open: it takes window focus, which is not leaving the app.
  const dialogOpen = useRef(false);
  const leaveRef = useRef(null);
  if (!leaveRef.current) leaveRef.current = new LeaveDetector({
    active: () => currentState.current === 'connected',
    expected: () => permissionFlow.current || dialogOpen.current,
    onLeave: reason => stop('disconnected', reason),
  });
  // pair_phone: live connections seen, and the one on which a failed pairing was last retried.
  const [liveConnections, setLiveConnections] = useState(0);
  const pairRetriedOn = useRef(-1);
  const generation = useRef(0);
  const onConsentRefusedRef = useRef(null);
  const mounted = useRef(true);
  const currentState = useRef(state);
  currentState.current = state;
  const active = state === 'connected';
  useEffect(() => { NativeModules.ScreenAwake?.setAwake(active); return () => NativeModules.ScreenAwake?.setAwake(false); }, [active]);

  function stop(next = 'disconnected', reason = '') {
    generation.current++;
    const credential = credentialRef.current;
    credentialRef.current = null;
    pairingController.current?.abort();
    PhoneSession.stop();
    // A check left open is cancelled on the server with this credential before it is unpaired.
    const leaving = precheckRef.current.stop();
    leaveRef.current?.reset();
    checkOpenRef.current = false;
    consentRef.current = null;
    mediaRef.current.stop('stopped');
    // The pairing is over: its telemetry queue, sequence and baseline go with it.
    sensorsRef.current.reset();
    // Best effort (2 s timeout): tell the server this phone stopped sharing
    // before the credential is forgotten. Older servers answer 404.
    if (credential) {
      const apiBase = apiBaseRef.current;
      Promise.race([leaving, new Promise(resolve => setTimeout(resolve, CANCEL_BEFORE_UNPAIR_MS))]).finally(() => unpairPhone(apiBase, credential));
    }
    if (mounted.current) { setState(next); setError(reason); setSnapshot(INITIAL_SNAPSHOT); setOpenCheck(null); setPermissionNotice(''); setConsentIssue(null); }
  }
  // Paired, but nothing may be captured until consent is recorded (#123): stop the
  // camera, live video, snapshots and checks now and show the notice again. The
  // credential is kept so the student can agree again without a new code.
  function pauseForConsent(issue) {
    if (!credentialRef.current) return;
    PhoneSession.stop();
    precheckRef.current.stop();
    mediaRef.current.stop('consent');
    sensorsRef.current.stop('consent');
    leaveRef.current?.reset();
    checkOpenRef.current = false;
    if (!mounted.current) return;
    setOpenCheck(null); setSnapshot(INITIAL_SNAPSHOT); setConsentIssue(issue); setState('consent'); setScanning(false); setTab('pair');
  }
  const onConsentRefused = refusal => {
    if (currentState.current !== 'connected') return;
    pauseForConsent({message: refusal.message || '', reload: refusal.kind === 'consent', guardian: refusal.kind === 'guardian'});
  };
  /** Records the consent; true when capture may start ('recorded', or 'unsupported' on an older server). */
  async function recordAnswer(consent) {
    if (!consent) return true; // older server: built-in copy, nothing to record
    const result = await submitConsent({apiBase: apiBaseRef.current, credential: credentialRef.current, notices: consent.notices, answeredAt: consent.answeredAt, fetch: (...args) => fetch(...args)});
    if (result.status === 'recorded' || result.status === 'unsupported') { consentRef.current = result.status === 'recorded' ? {notices: consent.notices} : null; return true; }
    pauseForConsent({message: result.message, reload: result.status === 'mismatch' || result.status === 'retired', guardian: result.status === 'guardian'});
    return false;
  }
  // From the Pair screen in the consent state: the student agreed again.
  async function consentAgain(consent) {
    if (currentState.current !== 'consent' || !credentialRef.current) return;
    const attempt = generation.current;
    setConsentIssue(v => ({...(v || {}), sending: true}));
    const ok = await recordAnswer(consent);
    if (attempt !== generation.current || !ok) return;
    if (AppState.currentState === 'background') { stop('disconnected', LEFT_APP); return; }
    if (await inMultiWindow()) { stop('disconnected', LEFT_SPLIT_SCREEN); return; }
    if (attempt !== generation.current) return;
    setConsentIssue(null); setState('connected');
  }
  // Withdraw (#123): the camera, live video and snapshots stop on the phone first;
  // then granted:false is posted and the server evicts the LiveKit participant.
  async function withdraw() {
    const answered = consentRef.current;
    pauseForConsent({message: WITHDRAWN, withdrawn: true, reload: true});
    if (!answered) return;
    const attempt = generation.current;
    const result = await withdrawConsent({apiBase: apiBaseRef.current, credential: credentialRef.current, notices: answered.notices, answeredAt: Date.now(), fetch: (...args) => fetch(...args)});
    if (attempt !== generation.current || !mounted.current) return;
    if (result.status === 'failed') { consentRef.current = answered; setConsentIssue({message: result.message, withdrawn: true, reload: true, retryWithdraw: true}); }
    else consentRef.current = null;
  }
  async function leaveIfBackgrounded() {
    // camera-kit requests the camera permission itself if it is missing when
    // the preview mounts; that system dialog also backgrounds the activity.
    if (Platform.OS === 'android') {
      try { if (!(await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA))) return; } catch (_) { /* treat as a real background */ }
    }
    if (AppState.currentState === 'background' && currentState.current === 'connected') stop('disconnected', LEFT_APP);
  }
  useEffect(() => {
    mounted.current = true; // also after a Fast Refresh re-runs this effect
    mediaRef.current.onChange = next => { if (mounted.current) setMedia(next); };
    precheckRef.current.onChange = next => { if (mounted.current) setChecks(next); };
    mediaRef.current.onConsent = refusal => onConsentRefusedRef.current?.(refusal);
    precheckRef.current.onConsent = refusal => onConsentRefusedRef.current?.(refusal);
    const sub = AppState.addEventListener('change', next => {
      // Permission dialogs move the activity to the background; they are part
      // of pairing, not the student leaving. Only a real background after
      // pairing ends sharing ('inactive' is transient).
      if (next === 'active' && currentState.current === 'connected') inMultiWindow().then(multi => leaveRef.current.multiWindow(multi));
      if (next !== 'background' || permissionFlow.current) return;
      if (currentState.current === 'connected') leaveIfBackgrounded();
    });
    // Android: window focus. Another window in front (a pop-up app, a bubble,
    // the notification shade) for longer than the grace period ends sharing.
    const blur = AppState.addEventListener('blur', () => leaveRef.current.focus(false));
    const focus = AppState.addEventListener('focus', () => leaveRef.current.focus(true));
    // Split screen or a pop-up window ends sharing straight away.
    const windowSub = WindowStateModule ? new NativeEventEmitter(WindowStateModule).addListener('WindowStateEvent', event => leaveRef.current.multiWindow(!!event?.multiWindow)) : null;
    return () => { mounted.current = false; sub.remove(); blur.remove(); focus.remove(); windowSub?.remove(); stop(); };
  }, []);
  // Network back after an outage (#17): live video that gave up on a network error
  // is retried on the next status round trip instead of after the 60 s back-off.
  useEffect(() => {
    let wasOnline = true;
    return NetInfo.addEventListener(net => {
      const online = net?.isConnected !== false && net?.isInternetReachable !== false;
      if (online && !wasOnline) mediaRef.current.networkRestored();
      wasOnline = online;
    });
  }, []);
  // Android Back (#17): while paired it never leaves the app (leaving stops sharing
  // and unpairs). Registered once at mount: the check and scanner screens add
  // their handlers later, so theirs run first.
  const onBackRef = useRef(() => false);
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => onBackRef.current());
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!active || !credentialRef.current) return undefined;
    PhoneSession.start({apiBase:apiBaseRef.current,credential:credentialRef.current,media:mediaRef.current,sensors:sensorsRef.current,cameraFacing:SNAPSHOT_CAMERA,cameraRef:{get current(){return cameraRef.current?.getCameraRef()?.current;}},onStatus:status=>{if(mounted.current){setSnapshot(status);if(status.exam)setExam(status.exam);if(status.state==='stored')setLastStoredAt(new Date());}},onTerminal:reason=>stop('disconnected',reason),keepMedia:()=>checkOpenRef.current,onConsent:refusal=>onConsentRefusedRef.current?.(refusal)});
    return ()=>PhoneSession.stop();
  }, [active]);

  // Checks: polled while paired, before the exam and during it (#13): after a
  // long laptop outage the server requires the room scan and placement again
  // in the exam (a re-scan) and keeps the paper locked until they pass.
  const rescan = active && exam === 'in_progress' ? rescanDue(checks) : [];
  const rescanNeeded = rescan.length > 0;
  const pollMs = exam === 'waiting' || rescanNeeded || openCheck ? POLL_MS : IN_EXAM_POLL_MS;
  useEffect(() => {
    if (active && exam !== 'ended' && credentialRef.current) precheckRef.current.watch({apiBase: apiBaseRef.current, credential: credentialRef.current, pollMs});
    else { precheckRef.current.stop(); setOpenCheck(null); }
  }, [active, exam, pollMs]);
  // The exam started while a pre-exam check was on screen: close it (every check has passed).
  const examBefore = useRef(exam);
  useEffect(() => {
    if (examBefore.current === 'waiting' && exam === 'in_progress') { checkOpenRef.current = false; setOpenCheck(null); }
    examBefore.current = exam;
  }, [exam]);
  // A re-scan became due: show it (Status tab) wherever the student is.
  useEffect(() => { if (rescanNeeded) { setScanning(false); setTab('status'); } }, [rescanNeeded]);
  // Front-camera glances pause while any check is open (#13): the check's video
  // and the placement still are the back camera throughout.
  useEffect(() => { mediaRef.current.setChecking(!!openCheck && active); }, [openCheck, active]);

  // Opening a check starts live video (the server issues media tokens in READY);
  // closing it stops live video again until the exam starts.
  function openPrecheck(step) {
    if (!active || !credentialRef.current) return;
    checkOpenRef.current = true;
    mediaRef.current.ensure({apiBase: apiBaseRef.current, credential: credentialRef.current, eager: true});
    setOpenCheck(step);
  }
  // While a check is open, keep trying to get live video: the video checks cannot start without it.
  useEffect(() => {
    if (!openCheck || !active) return undefined;
    const id = setInterval(() => {
      if (checkOpenRef.current && credentialRef.current) mediaRef.current.ensure({apiBase: apiBaseRef.current, credential: credentialRef.current, eager: true});
    }, CHECK_RETRY_MS);
    return () => clearInterval(id);
  }, [openCheck, active]);

  // pair_phone: once live video is connected (the server then sees the phone's
  // camera track), start and complete it. Idempotent; a 409 (for example the
  // server already passed it) is fine. A failed pairing is retried at most once
  // per live connection so a slow camera webhook cannot use up every attempt.
  const liveReady = active && liveVideoReady(media);
  useEffect(() => { if (liveReady) setLiveConnections(n => n + 1); }, [liveReady]);
  const pairStep = checks.steps.find(x => x.step === 'pair_phone') || null;
  useEffect(() => {
    if (!liveReady || pairPhoneAction(pairStep) === 'none') return undefined;
    const failed = pairStep.state === 'failed';
    if (failed && pairRetriedOn.current === liveConnections) return undefined;
    const id = setTimeout(() => {
      if (failed) pairRetriedOn.current = liveConnections;
      // Logged in release builds too (logcat), without the credential: only the outcome and the server's words.
      precheckRef.current.pairPhone().then(result => { if (!result.ok) console.warn(`pair_phone ${result.action || ''} failed: ${result.message || 'unknown'}`); });
    }, failed ? PAIR_PHONE_RETRY_MS : PAIR_PHONE_DELAY_MS);
    return () => clearTimeout(id);
  }, [liveReady, liveConnections, pairStep?.state, pairStep?.attempt]);
  // From a video check waiting for live video: try again now instead of after the back-off.
  const retryVideo = useCallback(() => {
    if (!checkOpenRef.current || !credentialRef.current) return;
    mediaRef.current.retryNow();
    mediaRef.current.ensure({apiBase: apiBaseRef.current, credential: credentialRef.current, eager: true});
  }, []);
  const closePrecheck = useCallback(() => {
    checkOpenRef.current = false;
    setOpenCheck(null);
  }, []);
  useEffect(() => {
    if (openCheck || exam === 'in_progress' || !active) return;
    mediaRef.current.stop('not_capturing');
  }, [openCheck, exam, active]);

  async function connect(value, options) {
    stop('permissions');
    const attempt = generation.current;
    try {
      const target = normalizeApiBase(value,LOCAL_TEST_NETWORK);
      if (Platform.OS === 'android') {
        // Camera (required) and, on Android 13+, notifications for the "Live video is on" notice (optional).
        const permissions = pairingPermissions(Platform.Version);
        permissionFlow.current = true;
        let granted;
        try { granted = await PermissionsAndroid.requestMultiple(permissions); } finally { permissionFlow.current = false; }
        if (attempt !== generation.current) return;
        const checked = pairingPermissionResult(permissions, granted, PermissionsAndroid.RESULTS.GRANTED);
        if (checked.error) throw new Error(checked.error);
        setPermissionNotice(checked.notice);
      }
      if (attempt !== generation.current) return;
      if (await inMultiWindow()) throw new Error(SPLIT_SCREEN_PAIR);
      if (attempt !== generation.current) return;
      apiBaseRef.current=target;
      setAddress(target);setSnapshot(INITIAL_SNAPSHOT);setExam('waiting');setLastStoredAt(null);setState('connecting');
      pairingController.current=new AbortController();
      const timeout=setTimeout(()=>pairingController.current?.abort(),15000);
      let credential;
      try{credential=await pairPhone(target,options.sessionId,options.pairingToken,pairingController.current.signal);}finally{clearTimeout(timeout);}
      if(attempt!==generation.current){unpairPhone(target,credential);return;}
      credentialRef.current=credential;
      // Record the consent the student gave before anything starts (#123): the
      // server refuses every capture without it. Older servers answer 404.
      if(!(await recordAnswer(options.consent)))return;
      if(attempt!==generation.current)return;
      // The student left the app while the pairing request was in flight.
      if(AppState.currentState==='background'){stop('disconnected',LEFT_APP);return;}
      if(await inMultiWindow()){stop('disconnected',LEFT_SPLIT_SCREEN);return;}
      if(attempt!==generation.current)return;
      setState('connected');
    } catch (e) {
      if (attempt !== generation.current) return;
      const reason = pairingFailure(e);
      // Logged in release builds too (logcat): the kind of failure and the message shown, never the code or credential.
      console.warn(`pairing failed (${e?.name || 'Error'}): ${reason}`);
      stop('failed', reason);
    }
  }
  onConsentRefusedRef.current = onConsentRefused;
  const connection = snapshot.connection || 'connected';
  const onCameraError = () => {
    if (!mounted.current) return;
    setSnapshot(v => ({...v, state: 'error', message: 'The camera reported an error. Retrying; if this continues, stop sharing and ask your invigilator for help.'}));
  };
  // The app's own dialogs take window focus; that is not the student leaving the app,
  // for a few seconds per dialog (#15): longer counts toward the rolling away budget.
  function confirm(title, message, buttons) {
    const closed = () => { dialogOpen.current = false; leaveRef.current.recheck(); };
    dialogOpen.current = true;
    leaveRef.current.dialogOpened();
    Alert.alert(title, message, buttons.map(b => ({...b, onPress: () => { closed(); b.onPress?.(); }})), {cancelable: true, onDismiss: closed});
  }
  // Pairing links (QR code scanned in-app, or phoneproctor://pair opened by the
  // camera app) only fill the form; the student still reviews, consents and pairs.
  function applyPairingUri(text) {
    if (__DEV__ && String(text).startsWith(SELF_TEST_LINK)) { openSelfTest(text); return; }
    if (['connected','connecting','permissions','consent'].includes(currentState.current)) return;
    const parsed = parsePairingUri(text, {development: LOCAL_TEST_NETWORK});
    setScanning(false); setTab('pair');
    if (!parsed.ok) { setError(parsed.error); return; }
    setError(''); setPrefill({...parsed, key: Date.now()});
  }
  const applyRef = useRef(applyPairingUri);
  applyRef.current = applyPairingUri;
  useEffect(() => {
    Linking.getInitialURL().then(url => { if (url && mounted.current) applyRef.current(url); }).catch(() => {});
    const sub = Linking.addEventListener('url', ({url}) => applyRef.current(url));
    return () => sub.remove();
  }, []);
  useEffect(() => { if (state === 'connected') { setTab('status'); setPreviewIndex(0); } }, [state]);

  async function openScanner() {
    if (Platform.OS === 'android') {
      try {
        if (!(await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA))) {
          permissionFlow.current = true;
          let result;
          try { result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA); } finally { permissionFlow.current = false; }
          if (result !== PermissionsAndroid.RESULTS.GRANTED) { setError(SCAN_PERMISSION); return; }
        }
      } catch (_) { setError(SCAN_PERMISSION); return; }
    }
    if (!mounted.current) return;
    setError(''); setScanning(true);
  }
  const confirmWithdraw = () => confirm('Withdraw your consent?', 'This phone’s camera, live video and snapshots stop now, and the exam server and your invigilator are told. Your exam may not be able to continue without them. You can agree again later from the Pair tab.', [{text:'Keep sharing',style:'cancel'},{text:'Withdraw',style:'destructive',onPress:withdraw}]);
  const confirmUnpair = () => confirm('Unpair this phone?', 'You will need a new code from your invigilator to pair again.', [{text:'Stay paired',style:'cancel'},{text:'Unpair',style:'destructive',onPress:()=>stop('disconnected','Unpaired. Ask your invigilator for a new pairing code to pair again.')}]);
  const confirmStop = () => confirm('Stop sharing?', 'Live video and camera snapshots will stop and the exam server will be told this phone left. You will need a new code from your invigilator to pair again.', [{text:'Keep sharing',style:'cancel'},{text:'Stop sharing',style:'destructive',onPress:()=>stop('disconnected','Sharing stopped. Ask your invigilator for a new pairing code to pair again.')}]);
  onBackRef.current = () => {
    const action = backPressAction({state: currentState.current, tab});
    if (action.tab) setTab(action.tab);
    else if (action.confirm && !dialogOpen.current) (action.confirm === 'stop' ? confirmStop : confirmUnpair)();
    return action.handled;
  };

  function openSelfTest(link) {
    if (!__DEV__ || ['connected','connecting','permissions','consent'].includes(currentState.current)) return;
    let prefill = {};
    try { const q = new URL(link).searchParams; prefill = {url: q.get('url') || '', token: q.get('token') || ''}; } catch (_) { /* empty form */ }
    setScanning(false); setSelfTest({...prefill, key: Date.now()});
  }

  const devPreview = __DEV__ && !active ? DEV_PREVIEWS[previewIndex] : null;
  const liveVideo = media.mode === 'live';
  const statusProps = devPreview ? {
    paired: devPreview.paired, snapshot: devPreview.snapshot, connection: devPreview.connection || 'connected', exam: devPreview.exam, media: devPreview.media || MEDIA_OFF,
    lastStoredAt: devPreview.stored ? new Date(2026, 10, 28, 14, 32, 5) : null, error: devPreview.error || '', address: devPreview.paired ? 'https://exam.example.edu' : '',
    preview: devPreview.snapshot.captureAllowed && <View style={[s.devCamera, {backgroundColor: t.scrim}]}><Text style={[type.footnote, {color: t.onScrim}]}>Development preview: no camera</Text></View>,
    onStop: () => setPreviewIndex(0),
  } : {
    paired: active, snapshot, connection, exam, lastStoredAt, error: state === 'consent' ? consentIssue?.message || '' : error, address, media, permissionNotice,
    // Exactly one owner of the camera: the live stream (native) or the snapshot view.
    // An open check (an in-exam re-scan without live video) has its own camera view.
    preview: !active ? null : liveVideo ? <LivePreview/> : snapshot.captureAllowed && !openCheck ? <CameraStream ref={cameraRef} isActive cameraType={SNAPSHOT_CAMERA} onError={onCameraError}/> : null,
    onStop: confirmStop,
    onWithdraw: consentRef.current ? confirmWithdraw : null,
  };
  const needsAttention = active && (connection !== 'connected' || ['error','unavailable','reconnecting'].includes(snapshot.state) || (liveVideo && media.state === 'reconnecting'));
  const tabs = [
    {key: 'pair', label: 'Pair', icon: QrCode},
    {key: 'status', label: 'Status', icon: Activity, dot: needsAttention && tab !== 'status'},
    {key: 'help', label: 'Help', icon: CircleHelp},
  ];
  const devToggle = __DEV__ && !active ? <>
    <Button variant="ghost" style={{marginTop: spacing.xl}} label={`Preview status: ${DEV_PREVIEWS[previewIndex]?.name || 'Live'} (development only)`} onPress={() => setPreviewIndex(i => (i + 1) % DEV_PREVIEWS.length)}/>
    <Button variant="ghost" label="Media self-test (development only)" onPress={() => openSelfTest(SELF_TEST_LINK)}/>
  </> : null;
  const hidden = {importantForAccessibility: 'no-hide-descendants', accessibilityElementsHidden: true};
  const shown = key => tab === key && !scanning && !openCheck;

  // The Status tab stays mounted and laid out underneath the other tabs so the
  // camera preview (and the capture it backs) keeps running on any tab.
  return <View style={[s.root, {backgroundColor: t.background}]}>
    <StatusBar barStyle={t.scheme === 'dark' ? 'light-content' : 'dark-content'}/>
    {/* Edge to edge: system bars are transparent and drawn over the app, so
        content starts below the status bar and clear of side cutouts. */}
    <View style={{height: insets.top}}/>
    <View style={[s.body, {marginLeft: insets.left, marginRight: insets.right}]}>
      <View style={s.fill} {...(shown('status') ? {} : hidden)}>
        <StatusScreen {...statusProps} cameraType={SNAPSHOT_CAMERA} devPreview={devToggle} onGoToPair={() => setTab('pair')} checks={devPreview ? null : checks} rescan={devPreview ? [] : rescan} onOpenCheck={openPrecheck}/>
      </View>
      <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}, tab !== 'pair' && s.gone]} {...(shown('pair') ? {} : hidden)}>
        <PairScreen onConnect={connect} state={state} error={active || state === 'consent' ? '' : error} consentIssue={state === 'consent' ? consentIssue : null}
          onConsentAgain={consentAgain} onWithdrawRetry={withdraw} onCancel={()=>stop('idle')} onScan={openScanner} prefill={prefill} manualRequest={manualRequest} active={active} onShowStatus={() => setTab('status')}/>
      </View>
      <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}, tab !== 'help' && s.gone]} {...(shown('help') ? {} : hidden)}>
        <HelpScreen/>
      </View>
    </View>
    {!scanning && !openCheck && <TabBar tabs={tabs} active={tab} onChange={setTab}/>}
    {openCheck && active && <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}]}>
      <PrecheckScreen stepName={openCheck} step={checks.steps.find(x => x.step === openCheck) || null} notice={exam === 'in_progress' ? '' : checks.notices?.[openCheck] || ''}
        media={media} precheck={precheckRef.current} onClose={closePrecheck} onRetryVideo={retryVideo} insets={insets}/>
    </View>}
    {__DEV__ && selfTest && <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background, paddingTop: insets.top}]}><MediaSelfTest key={selfTest.key} initialUrl={selfTest.url} initialToken={selfTest.token} onClose={() => setSelfTest(null)}/></View>}
    {scanning && <View style={StyleSheet.absoluteFill}><ScannerScreen onResult={parsed => { setScanning(false); setTab('pair'); setError(''); setPrefill({...parsed, key: Date.now()}); }} onCancel={() => setScanning(false)} onManual={() => { setScanning(false); setTab('pair'); setManualRequest(Date.now()); }}/></View>}
  </View>;
}
const s=StyleSheet.create({root:{flex:1},body:{flex:1},fill:{flex:1},gone:{display:'none'},devCamera:{flex:1,alignItems:'center',justifyContent:'center'}});
