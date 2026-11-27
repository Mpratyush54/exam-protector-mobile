import React, {useEffect, useRef, useState} from 'react';
import {Alert, AppState, SafeAreaView, StatusBar, StyleSheet, View, Text, Pressable, ScrollView, PermissionsAndroid, Platform, NativeModules} from 'react-native';
import {ShieldCheck, Camera, Mic, Activity, CircleStop, ChevronRight} from 'lucide-react-native';
import ConnectScreen from './src/screens/ConnectScreen';
import CameraStream from './src/components/CameraView';
import NetworkStatus from './src/components/NetworkStatus';
import PhoneSession, {normalizeApiBase, pairPhone, unpairPhone} from './src/services/PhoneSession';
import {theme as t} from './src/theme';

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
const SNAPSHOT_LABELS = {stored: 'Stored securely', waiting: 'Waiting', unavailable: 'Unavailable', error: 'Camera error', reconnecting: 'Reconnecting…', starting: 'Starting…'};
const CONNECTION_BADGES = {connected: 'Connected', reconnecting: 'Reconnecting…', error: 'Connection error'};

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
      PhoneSession.start({apiBase:apiBaseRef.current,credential:credentialRef.current,cameraRef:{get current(){return cameraRef.current?.getCameraRef()?.current;}},onStatus:status=>{if(mounted.current){setSnapshot(status);}},onTerminal:reason=>stop('disconnected',reason)});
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
        setAddress(target);setMode('remote');setAudio(false);setAudioState('off');setSnapshot(INITIAL_SNAPSHOT);setState('connecting');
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
  const snapshotWarning = ['error','unavailable','reconnecting'].includes(snapshot.state);
  const badgeWarn = connection === 'reconnecting';
  const badgeError = connection === 'error';
  return <SafeAreaView style={s.safe}><StatusBar barStyle="dark-content" backgroundColor="white"/>
    {!active ? <ConnectScreen onConnect={connect} state={state} error={error} onCancel={()=>stop('idle')}/> : <>
      <View style={s.header}><View style={s.brand}><View style={s.mark}><ShieldCheck size={19} color="white"/></View><Text style={s.brandText}>Phone Proctor</Text></View><View accessibilityLiveRegion="polite" style={[s.badge,badgeWarn&&s.badgeWarn,badgeError&&s.badgeError]}><View style={[s.dot,badgeWarn&&s.dotWarn,badgeError&&s.dotError]}/><Text style={[s.badgeText,badgeWarn&&s.badgeTextWarn,badgeError&&s.badgeTextError]}>{CONNECTION_BADGES[connection]||'Connected'}</Text></View></View>
      <ScrollView contentContainerStyle={s.content}>
        <Text style={s.eyebrow}>YOUR EXAM SESSION</Text><Text style={s.title}>{remote?'Your phone is paired.':"You're connected."}</Text><Text style={s.description}>{remote?'Keep this app open with the screen on and your phone in the position agreed with your invigilator. Leaving the app or turning off the screen ends sharing.':'Keep this screen open and your phone in the position agreed with your invigilator.'}</Text>
        {remote&&!!snapshot.message&&<View accessibilityLiveRegion="polite" style={s.notice}><Text style={s.noticeText}>{snapshot.message}</Text></View>}
        {!!error&&<View accessibilityRole="alert" style={s.notice}><Text style={s.noticeText}>{error}</Text></View>}
        <View style={s.preview}>{!remote||snapshot.captureAllowed?<CameraStream ref={cameraRef} isActive cameraType={cameraType} onError={onCameraError}/>:<View style={s.waitingPreview}><ShieldCheck size={32} color={t.muted}/><Text style={s.waitingText}>Camera sharing is off</Text></View>}<View style={s.previewLabel}><Text style={s.previewText}>{cameraType==='front'?'Front camera · room view':'Rear camera · desk view'}</Text></View></View>
        <Pressable accessibilityRole="button" onPress={changeCamera} style={s.cameraChange}><Camera size={17} color={t.muted}/><Text style={s.cameraChangeText}>Change camera view</Text><ChevronRight size={16} color={t.muted}/></Pressable>
        <Text style={s.sectionLabel}>SHARING STATUS</Text>
        <View style={s.statusRow}><Camera size={19} color={t.blue}/><Text style={s.statusLabel}>{remote?'Camera snapshots':'Camera frames'}</Text><Text style={[s.statusValue,(remote?snapshotWarning:frameState==='unavailable')&&s.warning]}>{remote?(SNAPSHOT_LABELS[snapshot.state]||'Starting…'):frameState==='live'?'Sending':frameState==='unavailable'?'Unavailable':'Starting…'}</Text></View>
        {!remote&&<View style={s.statusRow}><Mic size={19} color={t.blue}/><Text style={s.statusLabel}>Microphone</Text><Text style={s.statusValue}>{audioState==='live'?'Live':audioState==='connecting'?'Connecting…':audioState==='unavailable'?'Unavailable':'Off'}</Text></View>}
        <View style={s.statusRow}><Activity size={19} color={t.blue}/><Text style={s.statusLabel}>Movement data</Text><Text style={s.statusValue}>{remote?'Off':sensors.accelerometer==='live'&&sensors.gyroscope==='live'?'Sending':Object.values(sensors).includes('unavailable')?'Partly unavailable':'Starting…'}</Text></View>
        <NetworkStatus/>
        <Text style={s.address} numberOfLines={2}>{address}</Text>
        <Pressable accessibilityRole="button" style={s.stop} onPress={()=>Alert.alert('Stop sharing?', remote?'Camera snapshots will stop and the exam server will be told this phone left. You will need a new code from your invigilator to pair again.':'Your camera, microphone and movement sharing will stop. Your exam laptop will see the disconnection.', [{text:'Keep sharing',style:'cancel'},{text:'Stop sharing',style:'destructive',onPress:()=>stop('disconnected',remote?'Sharing stopped. Ask your invigilator for a new pairing code to pair again.':'Sharing stopped. You can connect again when you are ready.')}])}><CircleStop size={18} color={t.red}/><Text style={s.stopText}>Stop sharing</Text></Pressable>
      </ScrollView>
    </>}
  </SafeAreaView>;
}
const s=StyleSheet.create({safe:{flex:1,backgroundColor:t.background},header:{paddingHorizontal:24,paddingVertical:19,borderBottomWidth:1,borderColor:t.border,flexDirection:'row',alignItems:'center',justifyContent:'space-between'},brand:{flexDirection:'row',alignItems:'center',gap:9},mark:{backgroundColor:t.text,width:30,height:30,borderRadius:8,alignItems:'center',justifyContent:'center'},brandText:{color:t.text,fontSize:16,fontWeight:'600',letterSpacing:-.4},badge:{flexDirection:'row',alignItems:'center',gap:5,backgroundColor:t.greenSoft,paddingHorizontal:8,paddingVertical:5,borderRadius:5},badgeWarn:{backgroundColor:t.amberSoft},badgeError:{backgroundColor:'#FFF1F1'},dot:{width:5,height:5,borderRadius:3,backgroundColor:t.green},dotWarn:{backgroundColor:t.amber},dotError:{backgroundColor:t.red},badgeText:{fontSize:10,color:t.green},badgeTextWarn:{color:t.amber},badgeTextError:{color:t.red},content:{padding:24,maxWidth:620,width:'100%',alignSelf:'center'},eyebrow:{fontSize:10,letterSpacing:1.5,color:t.muted,marginTop:12,marginBottom:15},title:{fontSize:30,fontWeight:'600',letterSpacing:-1,color:t.text},description:{fontSize:14,lineHeight:22,color:t.muted,marginTop:12,marginBottom:25},preview:{height:240,borderRadius:12,overflow:'hidden',backgroundColor:'#F1F2F4'},waitingPreview:{flex:1,alignItems:'center',justifyContent:'center',gap:12},waitingText:{fontSize:13,color:t.muted},previewLabel:{position:'absolute',left:12,bottom:12,backgroundColor:'rgba(0,0,0,.65)',borderRadius:5,padding:7},previewText:{color:'white',fontSize:11},cameraChange:{paddingVertical:17,flexDirection:'row',alignItems:'center',gap:9,borderBottomColor:t.border,borderBottomWidth:1},cameraChangeText:{fontSize:13,color:t.text,flex:1},sectionLabel:{fontSize:10,letterSpacing:1.5,color:t.muted,marginTop:27,marginBottom:12},statusRow:{flexDirection:'row',alignItems:'center',gap:12,paddingVertical:14,borderBottomWidth:1,borderColor:t.border},statusLabel:{fontSize:13,color:t.text,flex:1},statusValue:{fontSize:12,color:t.muted},warning:{color:t.amber},address:{fontSize:11,color:t.muted,marginTop:20,textAlign:'center'},stop:{borderColor:t.border,borderWidth:1,padding:15,borderRadius:8,flexDirection:'row',alignItems:'center',justifyContent:'center',gap:9,marginTop:22,marginBottom:12},stopText:{fontSize:13,color:t.red,fontWeight:'500'},notice:{backgroundColor:t.amberSoft,padding:13,borderRadius:8,marginBottom:16},noticeText:{fontSize:12,color:t.amber,lineHeight:19}});
