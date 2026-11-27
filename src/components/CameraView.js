import React, {useRef, useImperativeHandle, forwardRef} from 'react';
import {StyleSheet, View} from 'react-native';
import {Camera} from 'react-native-camera-kit';
// No system brightness writes and no invisible camera surface. The user can
// always see which view is being shared; OS permissions are checked by App.
const CameraStream=forwardRef(({isActive,cameraType='front',onError},ref)=>{
  const cameraRef=useRef(null);
  useImperativeHandle(ref,()=>({getCameraRef:()=>cameraRef}));
  return <View style={s.container}>{isActive&&<Camera ref={cameraRef} style={s.camera} cameraType={cameraType} flashMode="off" onError={onError}/>}</View>;
});
export default CameraStream;
const s=StyleSheet.create({container:{flex:1},camera:{flex:1,width:'100%',height:'100%'}});
