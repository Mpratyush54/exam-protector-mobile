import React, {useEffect, useRef, useState} from 'react';
import {Alert, AppState, Linking, StatusBar, StyleSheet, View, Text, PermissionsAndroid, Platform, NativeModules} from 'react-native';
import {Activity, CircleHelp, QrCode} from 'lucide-react-native';
import PairScreen from './src/screens/PairScreen';
import StatusScreen from './src/screens/StatusScreen';
import HelpScreen from './src/screens/HelpScreen';
import ScannerScreen from './src/screens/ScannerScreen';
import CameraStream from './src/components/CameraView';
import {Button, TabBar} from './src/components/ui';
import PhoneSession, {normalizeApiBase, pairPhone, unpairPhone} from './src/services/PhoneSession';
import {parsePairingUri} from './src/services/pairingUri';
import {spacing, type, useTheme} from './src/theme';

// Local development mode only. The requires below sit behind __DEV__, which
// Metro constant-folds to false in release builds, so WebRTC, the WebSocket
// frame streamer and the sensor service never ship in the release bundle.
let devModules = null;
function dev() {
  if (__DEV__) {
    if (!devModules) {
      devModules = {
        socket: require('./src/services/socket'),
        lockdownService: require('./src/services/LockdownService').lockdownService,
        WebRTCService: require('./src/services/WebRTCService').default,
        WSFrameService: require('./src/services/WSFrameService').default,
      };
    }
    return devModules;
  }
  throw new Error('Local development mode is unavailable in this build.');
}
function stopDevModules() {
  if (!devModules) return;
  devModules.socket.disconnectSocket();
  devModules.WSFrameService.stop();
  devModules.WebRTCService.stop();
  devModules.lockdownService.stopMonitoring();
}

const LEFT_APP = 'Sharing stopped because you left the app or turned off the screen. Ask your invigilator for a new pairing code to continue.';
const INITIAL_SNAPSHOT = {state: 'waiting', captureAllowed: false, connection: 'connected'};
const SCAN_PERMISSION = 'Camera access is needed to scan the QR code. Allow camera access for Phone Proctor in Android Settings, or enter the code manually.';

// Development-only status previews for reviewing the Status tab without a
// server. __DEV__ is constant-folded to false in release, so none of this ships.
const DEV_PREVIEWS = __DEV__ ? [
  null,
  {name: 'Waiting', paired: true, connection: 'connected', exam: 'waiting', snapshot: {state: 'waiting', captureAllowed: false, message: 'Waiting for your invigilator to start the exam. Camera sharing is off.'}},
  {name: 'Sharing', paired: true, connection: 'connected', exam: 'in_progress', stored: true, snapshot: {state: 'stored', captureAllowed: true}},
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
  const [state, setState] = useState('idle');
  const [error, setError] = useState('');
  const [address, setAddress] = useState('');
  const [cameraType, setCameraType] = useState('front');
  const [audio, setAudio] = useState(false);
  const [audioState, setAudioState] = useState('off');
  const [frameState, setFrameState] = useState('waiting');
  const [sensors, setSensors] = useState({});
  const [mode,setMode]=useState('remote');
  const [snapshot,setSnapshot]=useState(INITIAL_SNAPSHOT);
  const [exam, setExam] = useState('waiting');
  const [lastStoredAt, setLastStoredAt] = useState(null);
  const [tab, setTab] = useState('pair');
  const [scanning, setScanning] = useState(false);
  const [prefill, setPrefill] = useState(null);
  const [manualRequest, setManualRequest] = useState(0);
  const [previewIndex, setPreviewIndex] = useState(0);
  const t = useTheme();
  const cameraRef = useRef(null);
  const socketRef = useRef(null);
  const credentialRef = useRef(null);
  const apiBaseRef = useRef('');
  const pairingController=useRef(null);
  const permissionFlow = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);
  const foreground = useRef(AppState.currentState !== 'background');
  const currentState = useRef(state);
  currentState.current = state;
  const active = state === 'connected';
  useEffect(() => { NativeModules.ScreenAwake?.setAwake(active); return () => NativeModules.ScreenAwake?.setAwake(false); }, [active]);

  function stop(next = 'disconnected', reason = '') {
    generation.current++;
    socketRef.current = null;
    const credential = credentialRef.current;
    credentialRef.current = null;
    pairingController.current?.abort();
    PhoneSession.stop();
    // Best effort (2 s timeout): tell the server this phone stopped sharing
    // before the credential is forgotten. Older servers answer 404.
    if (credential) unpairPhone(apiBaseRef.current, credential);
    stopDevModules();
    if (mounted.current) { setState(next); setError(reason); setAudioState('off'); setFrameState('waiting'); setSnapshot(INITIAL_SNAPSHOT); }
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
    const sub = AppState.addEventListener('change', next => {
      foreground.current = next === 'active';
      // Permission dialogs move the activity to the background; they are part
      // of pairing, not the student leaving. Only a real background after
      // pairing ends sharing ('inactive' is transient).
      if (next !== 'background' || permissionFlow.current) return;
      if (currentState.current === 'connected') leaveIfBackgrounded();
    });
    return () => { mounted.current = false; sub.remove(); stop(); };
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    if(mode==='remote'){
      if(!credentialRef.current)return undefined;
      PhoneSession.start({apiBase:apiBaseRef.current,credential:credentialRef.current,cameraRef:{get current(){return cameraRef.current?.getCameraRef()?.current;}},onStatus:status=>{if(mounted.current){setSnapshot(status);if(status.exam)setExam(status.exam);if(status.state==='stored')setLastStoredAt(new Date());}},onTerminal:reason=>stop('disconnected',reason)});
      return ()=>PhoneSession.stop();
    }
    const {WSFrameService} = dev();
    const timer = setTimeout(() => {
      if (cameraRef.current && socketRef.current) WSFrameService.start(socketRef.current, cameraRef.current.getCameraRef(), cameraType, status => {
        if (!mounted.current) return;
        if (status === 'cleanup-failed') stop('failed', 'Sharing stopped because a temporary camera image could not be removed. Close the app and contact your exam administrator.');
        else setFrameState(status);
      });
      else setFrameState('unavailable');
    }, 700);
    return () => { clearTimeout(timer); WSFrameService.stop(); };
  }, [active,mode]);
  useEffect(() => { if (devModules) devModules.WSFrameService.setCameraType(cameraType); }, [cameraType]);

  async function connect(value, options) {
    if (options.mode==='local'&&!__DEV__) { setError('Local development mode is unavailable in this build.'); return; }
    stop('permissions');
    const attempt = generation.current;
    const remote=options.mode==='remote';
    try {
      const target = remote?normalizeApiBase(value,__DEV__):dev().socket.normalizeAddress(value,true);
      if (Platform.OS === 'android') {
        const permissions = [PermissionsAndroid.PERMISSIONS.CAMERA];
        if (!remote && options.audio) permissions.push(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
        permissionFlow.current = true;
        let granted;
        try { granted = await PermissionsAndroid.requestMultiple(permissions); } finally { permissionFlow.current = false; }
        if (attempt !== generation.current) return;
        if (permissions.some(p => granted[p] !== PermissionsAndroid.RESULTS.GRANTED)) throw new Error(remote ? 'Camera permission was denied. Allow camera access for Phone Proctor in Android Settings, then try again.' : 'Camera or microphone permission was denied. Enable the selected permissions in Android Settings, then try again.');
      }
      if (attempt !== generation.current) return;
      if(remote){
        apiBaseRef.current=target;
        setAddress(target);setMode('remote');setAudio(false);setAudioState('off');setSnapshot(INITIAL_SNAPSHOT);setExam('waiting');setLastStoredAt(null);setState('connecting');
        pairingController.current=new AbortController();
        const timeout=setTimeout(()=>pairingController.current?.abort(),15000);
        let credential;
        try{credential=await pairPhone(target,options.sessionId,options.pairingToken,pairingController.current.signal);}finally{clearTimeout(timeout);}
        if(attempt!==generation.current){unpairPhone(target,credential);return;}
        credentialRef.current=credential;
        // The student left the app while the pairing request was in flight.
        if(AppState.currentState==='background'){stop('disconnected',LEFT_APP);return;}
        setState('connected');return;
      }
      const {socket: socketModule, lockdownService, WebRTCService} = dev();
      setMode('local');
      setAddress(target); setAudio(options.audio); setAudioState(options.audio ? 'connecting' : 'off'); setState('connecting');
      const socket = socketModule.connectSocket(target, {allowInsecure: true});
      socketRef.current = socket;
      socket.on('connect', async () => {
        if (attempt !== generation.current || !foreground.current) return;
        setState('connected');
        // One sensor subscription path; microphone has one owner (WebRTC).
        lockdownService.startMonitoring({onStatus: status => { if(attempt===generation.current)setSensors(status); }});
        if (options.audio) {
          try { await WebRTCService.start(socket); }
          catch (e) { if (attempt === generation.current) { setAudioState('unavailable'); setError('Audio could not start. Camera sharing continues; tell your exam administrator.'); } }
        }
      });
      socket.on('error', e => { if (attempt === generation.current) stop('failed', e.message); });
      socket.on('close', () => { if (attempt === generation.current) stop('disconnected', 'The laptop connection ended. Camera, audio and movement sharing have stopped.'); });
      socket.on('data', raw => {
        if (attempt !== generation.current) return;
        try {
          const message = JSON.parse(raw);
          if (message.type === 'WEBRTC_ANSWER' && options.audio) WebRTCService.handleAnswer(message.data);
          if (message.type === 'SET_CAMERA' && ['front','back'].includes(message.data?.camera)) {
            Alert.alert('Camera change requested', 'Your laptop requested a different camera view. Allow this change?', [{text:'Keep current camera',style:'cancel'}, {text:'Change camera',onPress:()=>{if(attempt===generation.current)setCameraType(message.data.camera);}}]);
          }
        } catch (_) { /* Unknown messages never change monitoring policy. */ }
      });
    } catch (e) { if (attempt === generation.current) stop('failed', remote ? pairingFailure(e) : e.message || 'Connection could not start.'); }
  }
  useEffect(() => {
    if (!active || !audio || !devModules) return undefined;
    const timer = setInterval(()=>setAudioState(devModules?.WebRTCService.status || 'connecting'),1000);
    return ()=>clearInterval(timer);
  },[active,audio]);
  const remote = mode === 'remote';
  const connection = remote ? snapshot.connection || 'connected' : 'connected';
  const onCameraError = () => {
    if (!mounted.current) return;
    if (remote) setSnapshot(v => ({...v, state: 'error', message: 'The camera reported an error. Retrying; if this continues, stop sharing and ask your invigilator for help.'}));
    else setFrameState('unavailable');
  };
  const changeCamera = () => Alert.alert('Change camera view?', remote ? 'Images from the new view will be sent to the exam server, where your invigilator can see them.' : 'The new view will be shared with your exam laptop.', [{text:'Cancel',style:'cancel'},{text:'Change camera',onPress:()=>setCameraType(v=>v==='front'?'back':'front')}]);
  // Pairing links (QR code scanned in-app, or phoneproctor://pair opened by the
  // camera app) only fill the form; the student still reviews, consents and pairs.
  function applyPairingUri(text) {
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
  const confirmStop = () => Alert.alert('Stop sharing?', remote?'Camera snapshots will stop and the exam server will be told this phone left. You will need a new code from your invigilator to pair again.':'Your camera, microphone and movement sharing will stop. Your exam laptop will see the disconnection.', [{text:'Keep sharing',style:'cancel'},{text:'Stop sharing',style:'destructive',onPress:()=>stop('disconnected',remote?'Sharing stopped. Ask your invigilator for a new pairing code to pair again.':'Sharing stopped. You can connect again when you are ready.')}]);

  const devPreview = __DEV__ && !active ? DEV_PREVIEWS[previewIndex] : null;
  const statusProps = devPreview ? {
    paired: devPreview.paired, remote: true, snapshot: devPreview.snapshot, connection: devPreview.connection || 'connected', exam: devPreview.exam,
    lastStoredAt: devPreview.stored ? new Date(2026, 10, 28, 14, 32, 5) : null, error: devPreview.error || '', address: devPreview.paired ? 'https://exam.example.edu' : '',
    preview: devPreview.snapshot.captureAllowed && <View style={[s.devCamera, {backgroundColor: t.scrim}]}><Text style={[type.footnote, {color: t.onScrim}]}>Development preview: no camera</Text></View>,
    onStop: () => setPreviewIndex(0), onChangeCamera: () => {},
  } : {
    paired: active, remote, snapshot, connection, exam, lastStoredAt, error, address,
    preview: active && (!remote || snapshot.captureAllowed) ? <CameraStream ref={cameraRef} isActive cameraType={cameraType} onError={onCameraError}/> : null,
    onStop: confirmStop, onChangeCamera: changeCamera, frameState, audioState, sensors,
  };
  const needsAttention = active && (connection !== 'connected' || (remote && ['error','unavailable','reconnecting'].includes(snapshot.state)) || (!remote && frameState === 'unavailable'));
  const tabs = [
    {key: 'pair', label: 'Pair', icon: QrCode},
    {key: 'status', label: 'Status', icon: Activity, dot: needsAttention && tab !== 'status'},
    {key: 'help', label: 'Help', icon: CircleHelp},
  ];
  const devToggle = __DEV__ && !active ? <Button variant="ghost" style={{marginTop: spacing.xl}} label={`Preview status: ${DEV_PREVIEWS[previewIndex]?.name || 'Live'} (development only)`} onPress={() => setPreviewIndex(i => (i + 1) % DEV_PREVIEWS.length)}/> : null;
  const hidden = {importantForAccessibility: 'no-hide-descendants', accessibilityElementsHidden: true};
  const shown = key => tab === key && !scanning;

  // The Status tab stays mounted and laid out underneath the other tabs so the
  // camera preview (and the capture it backs) keeps running on any tab.
  return <View style={[s.root, {backgroundColor: t.background}]}>
    <StatusBar barStyle={t.scheme === 'dark' ? 'light-content' : 'dark-content'} backgroundColor={t.background} translucent={false}/>
    <View style={s.body}>
      <View style={s.fill} {...(shown('status') ? {} : hidden)}>
        <StatusScreen {...statusProps} cameraType={cameraType} devPreview={devToggle} onGoToPair={() => setTab('pair')}/>
      </View>
      <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}, tab !== 'pair' && s.gone]} {...(shown('pair') ? {} : hidden)}>
        <PairScreen onConnect={connect} state={state} error={active ? '' : error} onCancel={()=>stop('idle')} onScan={openScanner} prefill={prefill} manualRequest={manualRequest} active={active} onShowStatus={() => setTab('status')}/>
      </View>
      <View style={[StyleSheet.absoluteFill, {backgroundColor: t.background}, tab !== 'help' && s.gone]} {...(shown('help') ? {} : hidden)}>
        <HelpScreen/>
      </View>
    </View>
    {!scanning && <TabBar tabs={tabs} active={tab} onChange={setTab}/>}
    {scanning && <View style={StyleSheet.absoluteFill}><ScannerScreen onResult={parsed => { setScanning(false); setTab('pair'); setError(''); setPrefill({...parsed, key: Date.now()}); }} onCancel={() => setScanning(false)} onManual={() => { setScanning(false); setTab('pair'); setManualRequest(Date.now()); }}/></View>}
  </View>;
}
const s=StyleSheet.create({root:{flex:1},body:{flex:1},fill:{flex:1},gone:{display:'none'},devCamera:{flex:1,alignItems:'center',justifyContent:'center'}});
