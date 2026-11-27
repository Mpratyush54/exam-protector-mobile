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
  const busy = state === 'permissions' || state === 'connecting';

  // A scanned QR code or deep link fills the fields for review. Consent is
  // always reset so the student has to agree again for these details.
  useEffect(() => {
    if (!prefill) return;
    setAddress(prefill.origin); setSessionId(prefill.sessionId); setPairingToken(prefill.code);
    setConsent(false); setEntry('confirm');
  }, [prefill]);
  useEffect(() => { if (manualRequest) { setConsent(false); setEntry('manual'); } }, [manualRequest]);

  const ready = consent && address.trim() && sessionId.trim() && pairingToken.trim();
  const pair = () => onConnect(address, {sessionId: sessionId.trim(), pairingToken: pairingToken.trim()});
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

        {entry === 'manual' && <Section title="Enter pairing details" collapsible={false}>
          <Field t={t} label="Exam server address" keyboardType="url" placeholder="https://exams.your-school.edu" value={address} onChangeText={setAddress} editable={!busy}/>
          <Field t={t} label="Session ID" placeholder="Provided by your invigilator" value={sessionId} onChangeText={setSessionId} editable={!busy}/>
          <Field t={t} label="One-time pairing code" placeholder="Paste your pairing code" secureTextEntry value={pairingToken} onChangeText={setPairingToken} editable={!busy}/>
          <Text style={[type.footnote, {color: t.muted, marginTop: spacing.md}]}>Your invigilator provides these details. Codes expire after five minutes and can be used once.</Text>
          <View style={s.inline}>
            <Button variant="ghost" icon={QrCode} label="Scan QR code instead" onPress={onScan} disabled={busy} style={s.inlineButton}/>
          </View>
        </Section>}

        <Section title="What you share" initiallyOpen>
          <Row multiline icon={Camera} iconColor={t.icon.blue} title="Camera snapshots" detail="Images are captured silently at random times, a few seconds apart, while your exam runs. Invigilators can see these images."/>
          <Row multiline icon={Mic} iconColor={t.icon.grey} title="Microphone is off" detail="No audio or movement data is collected."/>
        </Section>

        {entry !== 'choose' && <>
          <Pressable accessibilityRole="checkbox" accessibilityState={{checked: consent, disabled: busy}} disabled={busy} onPress={() => setConsent(!consent)} style={s.consent}>
            <View style={[s.checkbox, {borderColor: consent ? t.primary : t.borderStrong, backgroundColor: consent ? t.primary : t.background}]}>{consent && <Check size={16} color={t.primaryText} strokeWidth={3}/>}</View>
            <Text style={[type.footnote, {color: t.text, flex: 1}]}>I agree that this phone will capture camera images silently at random times during this exam and send them to the exam server, where invigilators can see them.</Text>
          </Pressable>
        </>}


        {entry !== 'choose' && <Button style={{marginTop: spacing.lg}} label="Pair with exam" disabled={!ready} loading={busy} onPress={pair}
          accessibilityHint={consent ? undefined : 'Tick the agreement first'}/>}
        {busy && <>
          <Text accessibilityLiveRegion="polite" style={[type.footnote, {color: t.muted, textAlign: 'center', marginTop: spacing.md}]}>{state === 'permissions' ? 'Checking camera permission…' : 'Connecting to the exam server…'}</Text>
          <Button variant="ghost" label="Cancel connection" onPress={onCancel}/>
        </>}
        {entry !== 'choose' && !busy && <Button variant="ghost" label="Start over" onPress={() => { setEntry('choose'); setConsent(false); setAddress(''); setSessionId(''); setPairingToken(''); }}/>}
      </>}

      <View style={s.footer}><ShieldCheck size={15} color={t.muted}/><Text style={[type.caption, {color: t.muted, flexShrink: 1}]}>No images are captured until you pair and your invigilator starts the exam.</Text></View>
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
  footer: {flexDirection: 'row', gap: spacing.sm, justifyContent: 'center', alignItems: 'center', marginTop: spacing.xxl},
});
