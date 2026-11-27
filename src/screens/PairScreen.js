import React, {useEffect, useState} from 'react';
import {KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View} from 'react-native';
import {Camera, Check, Hash, KeyRound, Keyboard, Mic, QrCode, Server, ShieldCheck} from 'lucide-react-native';
import {AppMark, Button, LargeTitle, Notice, Row, Section} from '../components/ui';
import {radii, spacing, touch, type, useTheme} from '../theme';

const shortId = id => (id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);
const hostOf = origin => origin.replace(/^https?:\/\//, '');

function Field({label, t, ...props}) {
  return <View style={{marginTop: spacing.lg}}>
    <Text style={[type.footnote, {color: t.text, fontWeight: '500', marginBottom: spacing.sm}]}>{label}</Text>
    <TextInput accessibilityLabel={label} placeholderTextColor={t.muted} autoCapitalize="none" autoCorrect={false}
      style={[type.body, s.input, {color: t.text, borderColor: t.borderStrong, backgroundColor: t.background}]} {...props}/>
  </View>;
}

export default function PairScreen({onConnect, state, error, onCancel, onScan, prefill, manualRequest, active, onShowStatus}) {
  const t = useTheme();
  const [entry, setEntry] = useState('choose'); // choose | manual | confirm
  const [address, setAddress] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [pairingToken, setPairingToken] = useState('');
  const [consent, setConsent] = useState(false);
  const [audio, setAudio] = useState(true);
  const [mode, setMode] = useState('remote');
  const remote = mode === 'remote';
  const busy = state === 'permissions' || state === 'connecting';

  // A scanned QR code or deep link fills the fields for review. Consent is
  // always reset so the student has to agree again for these details.
  useEffect(() => {
    if (!prefill) return;
    setMode('remote'); setAddress(prefill.origin); setSessionId(prefill.sessionId); setPairingToken(prefill.code);
    setConsent(false); setEntry('confirm');
  }, [prefill]);
  useEffect(() => { if (manualRequest) { setConsent(false); setEntry('manual'); } }, [manualRequest]);

  const ready = consent && address.trim() && (!remote || (sessionId.trim() && pairingToken.trim()));
  const pair = () => onConnect(address, {audio: !remote && audio, mode, sessionId: sessionId.trim(), pairingToken: pairingToken.trim()});
  const reset = next => { setEntry(next); setConsent(false); if (next === 'manual' && entry === 'choose') { setAddress(''); setSessionId(''); setPairingToken(''); } };

  return <KeyboardAvoidingView style={{flex: 1}} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <LargeTitle leading={<AppMark icon={ShieldCheck}/>} title="Phone Proctor" subtitle="Pair this phone with your exam so it can act as a second camera."/>
      {!active && !!error && <View style={{marginBottom: spacing.lg}}><Notice tone="error" role="alert">{error}</Notice></View>}

      {active ? <>
        <Notice tone="ok">This phone is paired and sharing. Keep the app open with the screen on.</Notice>
        <Button style={{marginTop: spacing.lg}} variant="secondary" label="View sharing status" onPress={onShowStatus}/>
      </> : <>
        {entry === 'choose' && <View style={{gap: spacing.md}}>
          <Button icon={QrCode} label="Scan QR code" onPress={onScan} accessibilityHint="Opens the camera to scan the code on your invigilator's screen"/>
          <Button icon={Keyboard} variant="secondary" label="Enter code manually" onPress={() => reset('manual')}/>
          <Text style={[type.footnote, {color: t.muted, marginTop: spacing.xs}]}>Your invigilator shows a QR code on their screen. Codes expire after five minutes and work once.</Text>
        </View>}

        {entry === 'confirm' && <Section title="Check pairing details" collapsible={false} footer="These details came from the QR code. If they look wrong, ask your invigilator before pairing.">
          <Row icon={Server} iconColor={t.icon.blue} title="Exam server" value={hostOf(address)} accessibilityLabel={`Exam server, ${hostOf(address)}`}/>
          <Row icon={Hash} iconColor={t.icon.purple} title="Session" value={shortId(sessionId)} accessibilityLabel={`Session ${sessionId}`}/>
          <Row icon={KeyRound} iconColor={t.icon.green} title="Pairing code" value="Received" accessibilityLabel="Pairing code received"/>
          <View style={s.inline}>
            <Button variant="ghost" label="Scan again" onPress={onScan} disabled={busy} style={s.inlineButton}/>
            <Button variant="ghost" label="Edit details" onPress={() => reset('manual')} disabled={busy} style={s.inlineButton}/>
          </View>
        </Section>}

        {entry === 'manual' && <Section title={remote ? 'Enter pairing details' : 'Local development connection'} collapsible={false}>
          {!remote && <Notice tone="warn">Unencrypted local development connection.</Notice>}
          <Field t={t} label={remote ? 'Exam server address' : 'Laptop server address'} keyboardType="url" placeholder={remote ? 'https://exams.your-school.edu' : '192.168.1.20'} value={address} onChangeText={setAddress} editable={!busy}/>
          {remote && <>
            <Field t={t} label="Session ID" placeholder="Provided by your invigilator" value={sessionId} onChangeText={setSessionId} editable={!busy}/>
            <Field t={t} label="One-time pairing code" placeholder="Paste your pairing code" secureTextEntry value={pairingToken} onChangeText={setPairingToken} editable={!busy}/>
          </>}
          <Text style={[type.footnote, {color: t.muted, marginTop: spacing.md}]}>{remote ? 'Your invigilator provides these details. Codes expire after five minutes and can be used once.' : 'Use the address shown on your laptop. Both devices must be on a trusted network. Local traffic is not encrypted.'}</Text>
          {!remote && <Row icon={Mic} iconColor={audio ? t.icon.blue : t.icon.grey} title="Microphone" detail={audio ? 'Share audio during monitoring' : 'Audio sharing is off'} onPress={() => setAudio(!audio)} accessibilityLabel="Share microphone audio"
            accessory={<View accessibilityElementsHidden style={[s.toggle, {backgroundColor: audio ? t.primary : t.borderStrong}]}><View style={[s.thumb, {backgroundColor: t.background}, audio && {alignSelf: 'flex-end'}]}/></View>}/>}
          <View style={s.inline}>
            {remote && <Button variant="ghost" icon={QrCode} label="Scan QR code instead" onPress={onScan} disabled={busy} style={s.inlineButton}/>}
            {__DEV__ && <Button variant="ghost" label={remote ? 'Local dev mode' : 'Secure pairing'} disabled={busy} onPress={() => { setMode(remote ? 'local' : 'remote'); setAddress(''); setConsent(false); }} style={s.inlineButton}/>}
          </View>
        </Section>}

        <Section title="What you share" initiallyOpen>
          <Row multiline icon={Camera} iconColor={t.icon.blue} title={remote ? 'Camera snapshots' : 'Camera and movement'} detail={remote ? 'Images are captured silently at random times, a few seconds apart, while your exam runs. Invigilators can see these images.' : 'Camera frames and device motion while connected.'}/>
          {remote && <Row multiline icon={Mic} iconColor={t.icon.grey} title="Microphone is off" detail="No audio or movement data is collected."/>}
        </Section>

        {entry !== 'choose' && <>
          <Pressable accessibilityRole="checkbox" accessibilityState={{checked: consent, disabled: busy}} disabled={busy} onPress={() => setConsent(!consent)} style={s.consent}>
            <View style={[s.checkbox, {borderColor: consent ? t.primary : t.borderStrong, backgroundColor: consent ? t.primary : t.background}]}>{consent && <Check size={16} color={t.primaryText} strokeWidth={3}/>}</View>
            <Text style={[type.footnote, {color: t.text, flex: 1}]}>{remote ? 'I agree that this phone will capture camera images silently at random times during this exam and send them to the exam server, where invigilators can see them.' : 'I agree to share the selected camera, motion and audio data with this laptop for my exam.'}</Text>
          </Pressable>
        </>}


        {entry !== 'choose' && <Button style={{marginTop: spacing.lg}} label={remote ? 'Pair with exam' : 'Connect to laptop'} disabled={!ready} loading={busy} onPress={pair}
          accessibilityHint={consent ? undefined : 'Tick the agreement first'}/>}
        {busy && <>
          <Text accessibilityLiveRegion="polite" style={[type.footnote, {color: t.muted, textAlign: 'center', marginTop: spacing.md}]}>{state === 'permissions' ? (remote ? 'Checking camera permission…' : 'Checking camera and microphone permissions…') : (remote ? 'Connecting to the exam server…' : 'Connecting to your laptop…')}</Text>
          <Button variant="ghost" label="Cancel connection" onPress={onCancel}/>
        </>}
        {entry !== 'choose' && !busy && <Button variant="ghost" label="Start over" onPress={() => { setEntry('choose'); setConsent(false); setAddress(''); setSessionId(''); setPairingToken(''); }}/>}
      </>}

      <View style={s.footer}><ShieldCheck size={15} color={t.muted}/><Text style={[type.caption, {color: t.muted, flexShrink: 1}]}>{remote ? 'No images are captured until you pair and your invigilator starts the exam.' : 'Nothing is shared until you connect.'}</Text></View>
    </ScrollView>
  </KeyboardAvoidingView>;
}

const s = StyleSheet.create({
  content: {paddingHorizontal: spacing.xl, paddingBottom: spacing.xxxl, maxWidth: 620, width: '100%', alignSelf: 'center'},
  input: {minHeight: 50, borderWidth: 1, borderRadius: radii.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm},
  inline: {flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.xs},
  inlineButton: {minHeight: touch.min, paddingHorizontal: spacing.sm},
  consent: {flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start', marginTop: spacing.xl, minHeight: touch.min, paddingVertical: spacing.xs},
  checkbox: {width: 24, height: 24, borderWidth: 1.5, borderRadius: radii.sm, alignItems: 'center', justifyContent: 'center'},
  toggle: {width: 42, height: 26, borderRadius: 13, justifyContent: 'center', padding: 3},
  thumb: {height: 20, width: 20, borderRadius: 10},
  footer: {flexDirection: 'row', gap: spacing.sm, justifyContent: 'center', alignItems: 'center', marginTop: spacing.xxl},
});
