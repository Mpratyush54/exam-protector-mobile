import React from 'react';
import {Platform, StyleSheet, UIManager, View, requireNativeComponent} from 'react-native';

// Renders the track that is being published right now (back camera, or the
// front camera during a short view), so the student always sees what is
// shared. It never opens a camera itself; the native PhoneMedia module does.
const NativePreview = Platform.OS === 'android' && UIManager.hasViewManagerConfig?.('PhoneMediaPreview') !== false
  ? requireNativeComponent('PhoneMediaPreview') : null;

export default function LivePreview() {
  return <View style={s.fill}>{NativePreview && <NativePreview style={s.fill}/>}</View>;
}
const s = StyleSheet.create({fill: {flex: 1}});
