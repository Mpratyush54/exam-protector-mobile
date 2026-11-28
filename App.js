import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Alert, AppState, Linking, NativeEventEmitter, StatusBar, StyleSheet, View, Text, PermissionsAndroid, Platform, NativeModules} from 'react-native';
import {Activity, CircleHelp, QrCode} from 'lucide-react-native';
import PairScreen from './src/screens/PairScreen';
import StatusScreen from './src/screens/StatusScreen';
import HelpScreen from './src/screens/HelpScreen';
import ScannerScreen from './src/screens/ScannerScreen';
import CameraStream from './src/components/CameraView';
import LivePreview from './src/components/LivePreview';
import {SafeAreaProvider, useSafeAreaInsets} from 'react-native-safe-area-context';
import {Button, TabBar} from './src/components/ui';
import PhoneSession, {normalizeApiBase, pairPhone, unpairPhone} from './src/services/PhoneSession';
import {MEDIA_OFF, PhoneMediaSession} from './src/services/PhoneMediaSession';
import {CHECKS_IDLE, PrecheckSession} from './src/services/PrecheckSession';
import {recordConsent} from './src/services/Consent';
import PrecheckScreen from './src/screens/PrecheckScreen';
import {parsePairingUri} from './src/services/pairingUri';
import {pairingPermissionResult, pairingPermissions} from './src/services/Permissions';
import {spacing, type, useTheme} from './src/theme';

const LEFT_APP = 'Sharing stopped because you left the app or turned off the screen. Ask your invigilator for a new pairing code to continue.';
const INITIAL_SNAPSHOT = {state: 'waiting', captureAllowed: false, connection: 'connected'};
const SCAN_PERMISSION = 'Camera access is needed to scan the QR code. Allow camera access for Phone Proctor in Android Settings, or enter the code manually.';

// Live video (LiveKit) through the native PhoneMedia module; snapshots are the fallback.
function createMediaSession() {
  const native = Platform.OS === 'android' ? NativeModules.PhoneMedia : null;
  return new PhoneMediaSession({
    native, fetch: (...args) => fetch(...args), development: __DEV__,
    subscribe: handler => {
      const sub = new NativeEventEmitter(native).addListener('PhoneMediaEvent', handler);
      return () => sub.remove();
    },
  });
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
  const [cameraType, setCameraType] = useState('front');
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
  const mediaRef = useRef(null);
  if (!mediaRef.current) mediaRef.current = createMediaSession();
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
  const generation = useRef(0);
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
    precheckRef.current.stop();
    checkOpenRef.current = false;
    mediaRef.current.stop('stopped');
    // Best effort (2 s timeout): tell the server this phone stopped sharing
    // before the credential is forgotten. Older servers answer 404.
    if (credential) unpairPhone(apiBaseRef.current, credential);
    if (mounted.current) { setState(next); setError(reason); setSnapshot(INITIAL_SNAPSHOT); setOpenCheck(null); setPermissionNotice(''); }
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
    const sub = AppState.addEventListener('change', next => {
      // Permission dialogs move the activity to the background; they are part
      // of pairing, not the student leaving. Only a real background after
      // pairing ends sharing ('inactive' is transient).
      if (next !== 'background' || permissionFlow.current) return;
      if (currentState.current === 'connected') leaveIfBackgrounded();
    });
    return () => { mounted.current = false; sub.remove(); stop(); };
  }, []);

  useEffect(() => {
    if (!active || !credentialRef.current) return undefined;
    PhoneSession.start({apiBase:apiBaseRef.current,credential:credentialRef.current,media:mediaRef.current,cameraRef:{get current(){return cameraRef.current?.getCameraRef()?.current;}},onStatus:status=>{if(mounted.current){setSnapshot(status);if(status.exam)setExam(status.exam);if(status.state==='stored')setLastStoredAt(new Date());}},onTerminal:reason=>stop('disconnected',reason),keepMedia:()=>checkOpenRef.current});
    return ()=>PhoneSession.stop();
  }, [active]);

  // Pre-exam checks: polled while paired and the exam has not started.
  useEffect(() => {
    if (active && exam === 'waiting' && credentialRef.current) precheckRef.current.watch({apiBase: apiBaseRef.current, credential: credentialRef.current});
    else { precheckRef.current.stop(); setOpenCheck(null); }
  }, [active, exam]);

  // Opening a check starts live video (the server issues media tokens in READY);
  // closing it stops live video again until the exam starts.
  function openPrecheck(step) {
    if (!active || !credentialRef.current) return;
    checkOpenRef.current = true;
    mediaRef.current.ensure({apiBase: apiBaseRef.current, credential: credentialRef.current});
    setOpenCheck(step);
  }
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
      const target = normalizeApiBase(value,__DEV__);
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
      apiBaseRef.current=target;
      setAddress(target);setSnapshot(INITIAL_SNAPSHOT);setExam('waiting');setLastStoredAt(null);setState('connecting');
      pairingController.current=new AbortController();
      const timeout=setTimeout(()=>pairingController.current?.abort(),15000);
      let credential;
      try{credential=await pairPhone(target,options.sessionId,options.pairingToken,pairingController.current.signal);}finally{clearTimeout(timeout);}
      if(attempt!==generation.current){unpairPhone(target,credential);return;}
      credentialRef.current=credential;
      // Record the consent the student gave (best effort; older servers answer 404).
      if(options.consent)recordConsent({apiBase:target,credential,notices:options.consent.notices,answeredAt:options.consent.answeredAt,fetch:(...args)=>fetch(...args)})
        .then(result=>{if(__DEV__&&result!=='recorded')console.warn(`Consent record: ${result}`);});
      // The student left the app while the pairing request was in flight.
      if(AppState.currentState==='background'){stop('disconnected',LEFT_APP);return;}
      setState('connected');
    } catch (e) { if (attempt === generation.current) stop('failed', pairingFailure(e)); }
  }
  const connection = snapshot.connection || 'connected';
  const onCameraError = () => {
    if (!mounted.current) return;
    setSnapshot(v => ({...v, state: 'error', message: 'The camera reported an error. Retrying; if this continues, stop sharing and ask your invigilator for help.'}));
  };
  const changeCamera = () => Alert.alert('Change camera view?', 'Images from the new view will be sent to the exam server, where your invigilator can see them.', [{text:'Cancel',style:'cancel'},{text:'Change camera',onPress:()=>setCameraType(v=>v==='front'?'back':'front')}]);
  // Pairing links (QR code scanned in-app, or phoneproctor://pair opened by the
  // camera app) only fill the form; the student still reviews, consents and pairs.
  function applyPairingUri(text) {
    if (__DEV__ && String(text).startsWith(SELF_TEST_LINK)) { openSelfTest(text); return; }
    if (['connected','connecting','permissions'].includes(currentState.current)) return;
    const parsed = parsePairingUri(text, {development: __DEV__});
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
  const confirmStop = () => Alert.alert('Stop sharing?', 'Live video and camera snapshots will stop and the exam server will be told this phone left. You will need a new code from your invigilator to pair again.', [{text:'Keep sharing',style:'cancel'},{text:'Stop sharing',style:'destructive',onPress:()=>stop('disconnected','Sharing stopped. Ask your invigilator for a new pairing code to pair again.')}]);

  function openSelfTest(link) {
    if (!__DEV__ || ['connected','connecting','permissions'].includes(currentState.current)) return;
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
    onStop: () => setPreviewIndex(0), onChangeCamera: () => {},
  } : {
    paired: active, snapshot, connection, exam, lastStoredAt, error, address, media, permissionNotice,
    // Exactly one owner of the camera: the live stream (native) or the snapshot view.
    preview: !active ? null : liveVideo ? <LivePreview/> : snapshot.captureAllowed ? <CameraStream ref={cameraRef} isActive cameraType={cameraType} onError={onCameraError}/> : null,
    onStop: confirmStop, onChangeCamera: changeCamera,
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
        <StatusScreen {...statusProps} cameraType={cameraType} devPreview={devToggle} onGoToPair={() => setTab('pair')} checks={devPreview ? null : checks} onOpenCheck={openPrecheck}/>
      </View>
      <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}, tab !== 'pair' && s.gone]} {...(shown('pair') ? {} : hidden)}>
        <PairScreen onConnect={connect} state={state} error={active ? '' : error} onCancel={()=>stop('idle')} onScan={openScanner} prefill={prefill} manualRequest={manualRequest} active={active} onShowStatus={() => setTab('status')}/>
      </View>
      <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}, tab !== 'help' && s.gone]} {...(shown('help') ? {} : hidden)}>
        <HelpScreen/>
      </View>
    </View>
    {!scanning && !openCheck && <TabBar tabs={tabs} active={tab} onChange={setTab}/>}
    {openCheck && active && <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}]}>
      <PrecheckScreen stepName={openCheck} step={checks.steps.find(x => x.step === openCheck) || null} notice={checks.notices?.[openCheck] || ''}
        media={media} precheck={precheckRef.current} onClose={closePrecheck} insets={insets}/>
    </View>}
    {__DEV__ && selfTest && <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background, paddingTop: insets.top}]}><MediaSelfTest key={selfTest.key} initialUrl={selfTest.url} initialToken={selfTest.token} onClose={() => setSelfTest(null)}/></View>}
    {scanning && <View style={StyleSheet.absoluteFill}><ScannerScreen onResult={parsed => { setScanning(false); setTab('pair'); setError(''); setPrefill({...parsed, key: Date.now()}); }} onCancel={() => setScanning(false)} onManual={() => { setScanning(false); setTab('pair'); setManualRequest(Date.now()); }}/></View>}
  </View>;
}
const s=StyleSheet.create({root:{flex:1},body:{flex:1},fill:{flex:1},gone:{display:'none'},devCamera:{flex:1,alignItems:'center',justifyContent:'center'}});
