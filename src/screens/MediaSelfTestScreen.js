// DEVELOPMENT ONLY. Loaded by App.js behind __DEV__, so it is not in release
// bundles. Exercises the native PhoneMedia module against any LiveKit server
// with a URL and token minted on the host (tools/media-self-test/), without
// the exam server. Open it from Status (dev buttons) or with
//   adb shell am start -n org.phoneproctor.companion/.MainActivity \
//     -d "phoneproctor://media-self-test?url=ws://10.0.2.2:27880&token=..."
import React, {useEffect, useRef, useState} from 'react';
import {NativeEventEmitter, NativeModules, PermissionsAndroid, ScrollView, StyleSheet, Text, TextInput, View} from 'react-native';
import LivePreview from '../components/LivePreview';
import {Button, LargeTitle} from '../components/ui';
import {MEDIA_OPTIONS} from '../services/PhoneMediaSession';
import {radii, spacing, type, useTheme} from '../theme';

const native = NativeModules.PhoneMedia;

export default function MediaSelfTestScreen({initialUrl = '', initialToken = '', onClose}) {
  const t = useTheme();
  const [url, setUrl] = useState(initialUrl);
  const [token, setToken] = useState(initialToken);
  const [log, setLog] = useState([]);
  const [running, setRunning] = useState(false);
  const [stats, setStats] = useState(null);
  const mounted = useRef(true);
  const add = line => mounted.current && setLog(l => [`${new Date().toISOString().slice(11, 19)} ${line}`, ...l].slice(0, 60));

  useEffect(() => {
    mounted.current = true;
    if (!native) { add('PhoneMedia native module is missing'); return undefined; }
    const sub = new NativeEventEmitter(native).addListener('PhoneMediaEvent', e => {
      const {type: kind, ...rest} = e;
      add(`${kind} ${JSON.stringify(rest)}`);
      if (kind === 'state' && e.state === 'disconnected') setRunning(false);
    });
    const poll = setInterval(() => native.diagnostics?.().then(d => mounted.current && setStats(d)).catch(() => {}), 2000);
    return () => { mounted.current = false; sub.remove(); clearInterval(poll); native.stop?.().catch(() => {}); };
  }, []);

  async function start() {
    const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA);
    if (granted !== PermissionsAndroid.RESULTS.GRANTED) { add('camera permission denied'); return; }
    try {
      // Short front-camera intervals (10-15 s) so switching is observable quickly; debug builds only.
      await native.start({url: url.trim(), token: token.trim(), ...MEDIA_OPTIONS, glanceMinMs: 10000, glanceMaxMs: 15000});
      setRunning(true);
      add('start requested');
    } catch (e) { add(`start failed: ${e.code || ''} ${e.message}`); }
  }
  async function stop() { await native.stop().catch(() => {}); setRunning(false); add('stop requested'); }

  const field = {color: t.text, borderColor: t.borderStrong, backgroundColor: t.background};
  return <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
    <LargeTitle title="Media self-test" subtitle="Development only. Publishes the cameras to a LiveKit server using a host-minted token."/>
    <TextInput accessibilityLabel="LiveKit URL" placeholder="ws://10.0.2.2:27880" placeholderTextColor={t.muted} autoCapitalize="none" autoCorrect={false} value={url} onChangeText={setUrl} style={[type.body, s.input, field]}/>
    <TextInput accessibilityLabel="Token" placeholder="Publish token" placeholderTextColor={t.muted} autoCapitalize="none" autoCorrect={false} value={token} onChangeText={setToken} style={[type.body, s.input, field]} numberOfLines={2}/>
    <View style={s.row}>
      <Button label="Start" onPress={start} disabled={running || !url || !token} style={s.button}/>
      <Button label="Stop" variant="secondary" onPress={stop} style={s.button}/>
      <Button label="Close" variant="ghost" onPress={() => { stop(); onClose(); }} style={s.button}/>
    </View>
    <View style={[s.preview, {borderColor: t.border, backgroundColor: t.surface}]}>{running && <LivePreview/>}</View>
    <Text style={[type.footnote, {color: t.text, marginTop: spacing.md}]} accessibilityLabel="Diagnostics">{stats ? JSON.stringify(stats) : 'No diagnostics yet'}</Text>
    {log.map((line, i) => <Text key={i} style={[type.caption, {color: t.muted}]}>{line}</Text>)}
  </ScrollView>;
}

const s = StyleSheet.create({
  content: {paddingHorizontal: spacing.xl, paddingBottom: spacing.xxxl},
  input: {minHeight: 44, borderWidth: 1, borderRadius: radii.md, paddingHorizontal: spacing.md, marginTop: spacing.md},
  row: {flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md},
  button: {flex: 1},
  preview: {height: 200, marginTop: spacing.md, borderRadius: radii.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth},
});
