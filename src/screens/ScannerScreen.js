import React, {useEffect, useRef, useState} from 'react';
import {LOCAL_TEST_NETWORK} from '../config/localNetwork';
import {BackHandler, Pressable, StatusBar, StyleSheet, Text, View} from 'react-native';
import {Camera} from 'react-native-camera-kit';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {X} from 'lucide-react-native';
import {Button} from '../components/ui';
import {radii, spacing, type, useTheme} from '../theme';
import {parsePairingUri} from '../services/pairingUri';

const FRAME = 248;
const CORNER = 34;
const REPEAT_MS = 2500;

// Full-screen QR scanner for the pairing code on the invigilator's screen.
// Invalid codes show a message and scanning continues; a valid one is handed
// back for the student to review. Nothing is captured or stored here.
export default function ScannerScreen({onResult, onCancel, onManual}) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const [message, setMessage] = useState('');
  const [cameraError, setCameraError] = useState(false);
  const last = useRef({text: '', at: 0});
  const done = useRef(false);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { onCancel(); return true; });
    return () => sub.remove();
  }, [onCancel]);

  const onReadCode = event => {
    if (done.current) return;
    const text = String(event?.nativeEvent?.codeStringValue || '');
    const now = Date.now();
    // The analyser reports every frame; only react to a new code or after a pause.
    if (text === last.current.text && now - last.current.at < REPEAT_MS) return;
    last.current = {text, at: now};
    const parsed = parsePairingUri(text, {development: LOCAL_TEST_NETWORK});
    if (!parsed.ok) { setMessage(parsed.error); return; }
    done.current = true;
    onResult(parsed);
  };

  const corner = {position: 'absolute', width: CORNER, height: CORNER, borderColor: t.onScrim};
  return <View style={[s.root, {backgroundColor: t.camera}]} accessibilityViewIsModal>
    <StatusBar barStyle="light-content"/>
    {!cameraError && <Camera style={StyleSheet.absoluteFill} cameraType="back" flashMode="off" scanBarcode onReadCode={onReadCode} onError={() => setCameraError(true)}/>}
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      <View style={[s.shade, {backgroundColor: t.scrim, paddingTop: insets.top}, s.top]}>
        <View style={[s.topBar, {top: insets.top + spacing.md, left: insets.left + spacing.md}]}>
          <Pressable accessibilityRole="button" accessibilityLabel="Cancel scanning" onPress={onCancel} hitSlop={8} style={({pressed}) => [s.close, {backgroundColor: t.scrim, opacity: pressed ? 0.8 : 1}]}>
            <X size={20} color={t.onScrim}/><Text style={[type.callout, {color: t.onScrim, fontWeight: '600'}]}>Cancel</Text>
          </Pressable>
        </View>
        <Text accessibilityRole="header" style={[type.title, s.light, {color: t.onScrim}]}>Scan the pairing code</Text>
        <Text style={[type.callout, s.light, {color: t.onScrim, opacity: 0.9, marginTop: spacing.sm}]}>Point the camera at the QR code on your invigilator's screen.</Text>
      </View>
      <View style={s.middle}>
        <View style={[s.shade, {backgroundColor: t.scrim}]}/>
        <View accessible accessibilityLabel="Scanning area" style={s.frame}>
          <View style={[corner, {top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: radii.lg}]}/>
          <View style={[corner, {top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: radii.lg}]}/>
          <View style={[corner, {bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: radii.lg}]}/>
          <View style={[corner, {bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: radii.lg}]}/>
        </View>
        <View style={[s.shade, {backgroundColor: t.scrim}]}/>
      </View>
      <View style={[s.shade, {backgroundColor: t.scrim, paddingBottom: insets.bottom + spacing.lg}, s.bottom]}>
        {(!!message || cameraError) && <View accessibilityRole="alert" accessibilityLiveRegion="assertive" style={[s.message, {backgroundColor: t.status.error.bg}]}>
          <Text style={[type.footnote, {color: t.status.error.fg}]}>{cameraError ? 'The camera could not start. Close other apps that use the camera, or enter the code manually.' : message}</Text>
        </View>}
        <Button variant="secondary" label="Enter code manually" onPress={onManual || onCancel} style={{alignSelf: 'stretch'}}/>
      </View>
    </View>
  </View>;
}

const s = StyleSheet.create({
  root: {flex: 1},
  shade: {flex: 1},
  top: {justifyContent: 'flex-end', paddingHorizontal: spacing.xxl, paddingBottom: spacing.xxl},
  topBar: {position: 'absolute', top: spacing.md, left: spacing.md},
  close: {borderRadius: 999, minHeight: 44, paddingHorizontal: spacing.md, flexDirection: 'row', alignItems: 'center', gap: spacing.xs},
  light: {textAlign: 'center'},
  middle: {flexDirection: 'row', height: FRAME},
  frame: {width: FRAME, height: FRAME},
  bottom: {paddingHorizontal: spacing.xxl, paddingTop: spacing.xxl, gap: spacing.md, justifyContent: 'flex-start'},
  message: {padding: spacing.md, borderRadius: radii.md},
});
