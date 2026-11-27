import React, {useEffect, useRef, useState} from 'react';
import {Alert, AppState, SafeAreaView, StatusBar, StyleSheet, View, Text, Pressable, ScrollView, PermissionsAndroid, Platform, NativeModules} from 'react-native';
import {ShieldCheck, Camera, Mic, Activity, CircleStop, ChevronRight} from 'lucide-react-native';
import ConnectScreen from './src/screens/ConnectScreen';
import CameraStream from './src/components/CameraView';
import NetworkStatus from './src/components/NetworkStatus';
import {connectSocket, disconnectSocket, normalizeAddress} from './src/services/socket';
import {lockdownService} from './src/services/LockdownService';
import WebRTCService from './src/services/WebRTCService';
import WSFrameService from './src/services/WSFrameService';
import PhoneSession, {normalizeApiBase, pairPhone} from './src/services/PhoneSession';
import {theme as t} from './src/theme';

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
  const [snapshot,setSnapshot]=useState({state:'waiting',captureAllowed:false});
  const cameraRef = useRef(null);
  const socketRef = useRef(null);
  const credentialRef = useRef(null);
  const pairingController=useRef(null);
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
    credentialRef.current=null;
    pairingController.current?.abort();
    PhoneSession.stop();
    disconnectSocket();
    WSFrameService.stop();
    WebRTCService.stop();
    lockdownService.stopMonitoring();
    if (mounted.current) { setState(next); setError(reason); setAudioState('off'); setFrameState('waiting'); }
  }
  useEffect(() => {
    const sub = AppState.addEventListener('change', next => {
      foreground.current = next === 'active';
      if (next !== 'active' && ['permissions','connecting','connected'].includes(currentState.current)) stop('disconnected', 'Sharing stopped because the app left the foreground. Pair or connect again when you are ready.');
    });
    return () => { mounted.current = false; sub.remove(); stop(); };
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    if(mode==='remote'){
      if(!credentialRef.current)return undefined;
      PhoneSession.start({apiBase:address,credential:credentialRef.current,cameraRef:{get current(){return cameraRef.current?.getCameraRef()?.current;}},onStatus:status=>{if(mounted.current){setSnapshot(status);}},onTerminal:reason=>stop('disconnected',reason)});
      return ()=>PhoneSession.stop();
    }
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
  useEffect(() => { WSFrameService.setCameraType(cameraType); }, [cameraType]);

  async function connect(value, options) {
    if (options.mode==='local'&&!__DEV__) { setError('Local development mode is unavailable in this build.'); return; }
    stop('permissions');
    const attempt = generation.current;
    try {
      const remote=options.mode==='remote';
      const target = remote?normalizeApiBase(value,__DEV__):normalizeAddress(value,true);
      if (Platform.OS === 'android') {
        const permissions = [PermissionsAndroid.PERMISSIONS.CAMERA];
        if (options.audio) permissions.push(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
        const granted = await PermissionsAndroid.requestMultiple(permissions);
        if (attempt !== generation.current) return;
        if (permissions.some(p => granted[p] !== PermissionsAndroid.RESULTS.GRANTED)) throw new Error('Camera or microphone permission was denied. Enable the selected permissions in Android Settings, then try again.');
      }
      if (attempt !== generation.current || !foreground.current) return;
      if(remote){
        setAddress(target);setMode('remote');setAudio(false);setAudioState('off');setSnapshot({state:'waiting',captureAllowed:false});setState('connecting');
        pairingController.current=new AbortController();
        const timeout=setTimeout(()=>pairingController.current?.abort(),15000);
        let credential;
        try{credential=await pairPhone(target,options.sessionId,options.pairingToken,pairingController.current.signal);}finally{clearTimeout(timeout);}
        if(attempt!==generation.current||!foreground.current)return;
        credentialRef.current=credential;setState('connected');return;
      }
      setMode('local');
      setAddress(target); setAudio(options.audio); setAudioState(options.audio ? 'connecting' : 'off'); setState('connecting');
      const socket = connectSocket(target, {allowInsecure: true});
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
    } catch (e) { if (attempt === generation.current) stop('failed', e.name==='AbortError'?'Pairing timed out. Your code may have been used; ask your invigilator for a new code and try again.':e.message || 'Connection could not start.'); }
  }
  useEffect(() => {
    if (!active || !audio) return undefined;
    const timer = setInterval(()=>setAudioState(WebRTCService.status || 'connecting'),1000);
    return ()=>clearInterval(timer);
  },[active,audio]);
  const changeCamera = () => Alert.alert('Change camera view?', 'The new view will be shared with your exam laptop.', [{text:'Cancel',style:'cancel'},{text:'Change camera',onPress:()=>setCameraType(v=>v==='front'?'back':'front')}]);
  return <SafeAreaView style={s.safe}><StatusBar barStyle="dark-content" backgroundColor="white"/>
    {!active ? <ConnectScreen onConnect={connect} state={state} error={error} onCancel={()=>stop('idle')}/> : <>
      <View style={s.header}><View style={s.brand}><View style={s.mark}><ShieldCheck size={19} color="white"/></View><Text style={s.brandText}>Phone Proctor</Text></View><View style={s.badge}><View style={s.dot}/><Text style={s.badgeText}>Connected</Text></View></View>
      <ScrollView contentContainerStyle={s.content}>
        <Text style={s.eyebrow}>YOUR EXAM SESSION</Text><Text style={s.title}>{mode==='remote'?'Your phone is paired.':"You're connected."}</Text><Text style={s.description}>Keep this screen open and your phone in the position agreed with your invigilator.</Text>
        {mode==='remote'&&snapshot.message&&<View accessibilityLiveRegion="polite" style={s.notice}><Text style={s.noticeText}>{snapshot.message}</Text></View>}
        {!!error&&<View accessibilityRole="alert" style={s.notice}><Text style={s.noticeText}>{error}</Text></View>}
        <View style={s.preview}>{mode==='local'||snapshot.captureAllowed?<CameraStream ref={cameraRef} isActive cameraType={cameraType} onError={()=>setFrameState('unavailable')}/>:<View style={s.waitingPreview}><ShieldCheck size={32} color={t.muted}/><Text style={s.waitingText}>Camera sharing is off</Text></View>}<View style={s.previewLabel}><Text style={s.previewText}>{cameraType==='front'?'Front camera · room view':'Rear camera · desk view'}</Text></View></View>
        <Pressable accessibilityRole="button" onPress={changeCamera} style={s.cameraChange}><Camera size={17} color={t.muted}/><Text style={s.cameraChangeText}>Change camera view</Text><ChevronRight size={16} color={t.muted}/></Pressable>
        <Text style={s.sectionLabel}>SHARING STATUS</Text>
        <View style={s.statusRow}><Camera size={19} color={t.blue}/><Text style={s.statusLabel}>{mode==='remote'?'Camera snapshots':'Camera frames'}</Text><Text style={[s.statusValue,frameState==='unavailable'&&s.warning]}>{mode==='remote'?(snapshot.state==='stored'?'Stored securely':snapshot.state==='waiting'?'Waiting':snapshot.state==='unavailable'?'Unavailable':'Starting…'):frameState==='live'?'Sending':frameState==='unavailable'?'Unavailable':'Starting…'}</Text></View>
        <View style={s.statusRow}><Mic size={19} color={t.blue}/><Text style={s.statusLabel}>Microphone</Text><Text style={s.statusValue}>{audioState==='live'?'Live':audioState==='connecting'?'Connecting…':audioState==='unavailable'?'Unavailable':'Off'}</Text></View>
        <View style={s.statusRow}><Activity size={19} color={t.blue}/><Text style={s.statusLabel}>Movement data</Text><Text style={s.statusValue}>{mode==='remote'?'Off':sensors.accelerometer==='live'&&sensors.gyroscope==='live'?'Sending':Object.values(sensors).includes('unavailable')?'Partly unavailable':'Starting…'}</Text></View>
        <NetworkStatus/>
        <Text style={s.address} numberOfLines={2}>{address}</Text>
        <Pressable accessibilityRole="button" style={s.stop} onPress={()=>Alert.alert('Stop sharing?', 'Your camera, microphone and movement sharing will stop. Your exam laptop will see the disconnection.', [{text:'Keep sharing',style:'cancel'},{text:'Stop sharing',style:'destructive',onPress:()=>stop('disconnected','Sharing stopped. You can connect again when you are ready.')}])}><CircleStop size={18} color={t.red}/><Text style={s.stopText}>Stop sharing</Text></Pressable>
      </ScrollView>
    </>}
  </SafeAreaView>;
}
const s=StyleSheet.create({safe:{flex:1,backgroundColor:t.background},header:{paddingHorizontal:24,paddingVertical:19,borderBottomWidth:1,borderColor:t.border,flexDirection:'row',alignItems:'center',justifyContent:'space-between'},brand:{flexDirection:'row',alignItems:'center',gap:9},mark:{backgroundColor:t.text,width:30,height:30,borderRadius:8,alignItems:'center',justifyContent:'center'},brandText:{color:t.text,fontSize:16,fontWeight:'600',letterSpacing:-.4},badge:{flexDirection:'row',alignItems:'center',gap:5,backgroundColor:t.greenSoft,paddingHorizontal:8,paddingVertical:5,borderRadius:5},dot:{width:5,height:5,borderRadius:3,backgroundColor:t.green},badgeText:{fontSize:10,color:t.green},content:{padding:24,maxWidth:620,width:'100%',alignSelf:'center'},eyebrow:{fontSize:10,letterSpacing:1.5,color:t.muted,marginTop:12,marginBottom:15},title:{fontSize:30,fontWeight:'600',letterSpacing:-1,color:t.text},description:{fontSize:14,lineHeight:22,color:t.muted,marginTop:12,marginBottom:25},preview:{height:240,borderRadius:12,overflow:'hidden',backgroundColor:'#F1F2F4'},waitingPreview:{flex:1,alignItems:'center',justifyContent:'center',gap:12},waitingText:{fontSize:13,color:t.muted},previewLabel:{position:'absolute',left:12,bottom:12,backgroundColor:'rgba(0,0,0,.65)',borderRadius:5,padding:7},previewText:{color:'white',fontSize:11},cameraChange:{paddingVertical:17,flexDirection:'row',alignItems:'center',gap:9,borderBottomColor:t.border,borderBottomWidth:1},cameraChangeText:{fontSize:13,color:t.text,flex:1},sectionLabel:{fontSize:10,letterSpacing:1.5,color:t.muted,marginTop:27,marginBottom:12},statusRow:{flexDirection:'row',alignItems:'center',gap:12,paddingVertical:14,borderBottomWidth:1,borderColor:t.border},statusLabel:{fontSize:13,color:t.text,flex:1},statusValue:{fontSize:12,color:t.muted},warning:{color:t.amber},address:{fontSize:11,color:t.muted,marginTop:20,textAlign:'center'},stop:{borderColor:t.border,borderWidth:1,padding:15,borderRadius:8,flexDirection:'row',alignItems:'center',justifyContent:'center',gap:9,marginTop:22,marginBottom:12},stopText:{fontSize:13,color:t.red,fontWeight:'500'},notice:{backgroundColor:t.amberSoft,padding:13,borderRadius:8,marginBottom:16},noticeText:{fontSize:12,color:t.amber,lineHeight:19}});
