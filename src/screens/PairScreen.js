import React, {useEffect, useState} from 'react';
import {LOCAL_TEST_NETWORK} from '../config/localNetwork';
import {KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View} from 'react-native';
import {NOTICES_UNAVAILABLE} from '../services/Consent';
import {Archive, Camera, Check, Compass, Hash, KeyRound, Keyboard, LogOut, Mic, QrCode, Server, ShieldCheck, Video} from 'lucide-react-native';
import {AppMark, Button, LargeTitle, Notice, Row, Section} from '../components/ui';
import {radii, spacing, touch, type, useTheme} from '../theme';
import {normalizeApiBase} from '../services/PhoneSession';
import {fetchConsentNotices} from '../services/Consent';

// Consent and disclosure copy. It must match what the app does (PhoneMediaSession,
// PhoneSession, native PhoneMedia); keep HelpScreen consistent with it.
export const LIVE_VIDEO = 'While your exam runs, this phone streams live video from both of its cameras: the back camera shows your desk and laptop, the front camera shows the room and you. Invigilators watch it live and may look through the front camera at random moments. On phones that cannot use both cameras at once, the front camera is shown for a few seconds at random times. No audio is sent.';
// Phone lockdown mode: follows the server's phone.sensors.v1 notice (notices.v4.json) and
// what PhoneSensorSession / PhoneSensorFeatures send.
export const SENSORS = 'While your exam runs, the phone also uses its motion, orientation, proximity, light and magnetic sensors (phone lockdown mode). Every second it works out a few numbers (how much it moved, how far it turned since the exam started, whether something is close to the screen, a rough light level, how much the magnetic field changed) and sends them, so invigilators can see if the phone is picked up or moved, held to your ear, covered or put away, or near another device. The sensor readings themselves, your location and sound are never sent. It stops when the exam is paused or ends, or you stop sharing.';
export const SNAPSHOTS = 'If live video is not available for your exam, the phone instead captures camera images silently at random times, a few seconds apart. Invigilators can see these images.';
// LIVE_VIDEO, KEPT and CONSENT follow the server's phone.live_video.v3 and
// phone.snapshot.v1 notices (Phone-Proctor server/consent/notices.v3.json): both
// cameras, invigilators looking through the front camera at random moments, clips
// that start at a flag (never before it), the phone placement reference, and the
// default retention periods. The consent recorded is always the server's text.
// The built-in CONSENT is shown only by an older server without consent records; such a
// server has no phone-sensors endpoint either, so no sensor telemetry is sent to it.
export const KEPT = 'Live video is watched as it happens and is not recorded, except during the checks before the exam (room scan, desk check, ear check and phone placement) and in a short clip (usually 30 seconds, at most 2 minutes) that starts when an automatic check flags a moment. Nothing before the flag is recorded. The camera frame that raised a flag is kept as a still photo. When an invigilator accepts where your phone is placed, a small grey picture of what each camera sees is kept, encrypted and never shown to anyone, to notice if the phone is moved; it is deleted when your exam session ends or the exam closes. Snapshots, when used instead, are stored with your exam. By default, evidence of an exam with a flag that was not cleared is kept for one year after the exam closes; the rest is deleted about 90 days after the exam closes. Your institution may set other periods, and may keep evidence longer for an appeal or a legal reason.';
export const CONSENT = 'I agree that during this exam this phone will share its cameras with the exam server: live video from both cameras (the back camera shows my desk and laptop, the front camera the room and me, and invigilators may look through it at random moments) or, if live video is not available, camera images captured silently at random times. Invigilators can see them live. Live video is not recorded except during the start-of-exam checks and in a short clip (usually 30 seconds, at most 2 minutes) that starts when an automatic check flags a moment; nothing before the flag is recorded, and the camera frame that raised the flag is kept as a still photo. When an invigilator accepts where my phone is placed, a small grey picture of what each camera sees is kept, encrypted and never shown, until my exam session ends or the exam closes. Snapshots are stored with my exam. By default, evidence of an exam with a flag that was not cleared is kept for one year after the exam closes and other evidence is deleted about 90 days after the exam closes; my institution may set other periods, and may keep evidence longer for an appeal or a legal reason. Before the exam starts, live video is shared only while I do a pre-exam check, and those checks are recorded.';
/** Leaving the app ends sharing (LeaveDetector, App); keep HelpScreen and the live video notification consistent. */
export const LEAVING = 'Keep Phone Proctor open with the screen on. Switching apps, split screen, a pop-up window, locking the phone, or pulling down notifications for more than 15 seconds stops sharing.';

const shortId = id => (id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);
const hostOf = origin => origin.replace(/^https?:\/\//, '');

function Field({label, t, ...props}) {
  return <View style={{marginTop: spacing.lg}}>
    <Text style={[type.footnote, {color: t.text, fontWeight: '500', marginBottom: spacing.sm}]}>{label}</Text>
    <TextInput accessibilityLabel={label} placeholderTextColor={t.muted} autoCapitalize="none" autoCorrect={false}
      style={[type.body, s.input, {color: t.text, borderColor: t.borderStrong, backgroundColor: t.background}]} {...props}/>
  </View>;
}

export default function PairScreen({onConnect, state, error, onCancel, onScan, prefill, manualRequest, active, onShowStatus, consentIssue, onConsentAgain, onWithdrawRetry}) {
  const t = useTheme();
  const [entry, setEntry] = useState('choose'); // choose | manual | confirm
  const [address, setAddress] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [pairingToken, setPairingToken] = useState('');
  const [consent, setConsent] = useState(false);
  const [consentAt, setConsentAt] = useState(0);
  // The consent shown is the exam server's published notice text (its hash is
  // recorded after pairing). Built-in CONSENT is used only for older servers (404).
  const [notices, setNotices] = useState({status: 'idle'});
  const [noticeRequest, setNoticeRequest] = useState(0);
  const busy = state === 'permissions' || state === 'connecting';
  // Paired, but the server has no recorded consent (#123): show the notice again.
  const consenting = state === 'consent';

  // A scanned QR code or deep link fills the fields for review. Consent is
  // always reset so the student has to agree again for these details.
  useEffect(() => {
    if (!prefill) return;
    setAddress(prefill.origin); setSessionId(prefill.sessionId); setPairingToken(prefill.code);
    setConsent(false); setEntry('confirm');
  }, [prefill]);
  useEffect(() => { if (manualRequest) { setConsent(false); setEntry('manual'); } }, [manualRequest]);

  useEffect(() => {
    if (entry === 'choose') { setNotices({status: 'idle'}); return undefined; }
    let origin;
    try { origin = normalizeApiBase(address, LOCAL_TEST_NETWORK); } catch (_) { setNotices({status: 'idle'}); return undefined; }
    let cancelled = false;
    setConsent(false);
    setNotices({status: 'loading', origin});
    // Typed addresses settle first; a scanned address loads at once.
    const timer = setTimeout(() => {
      fetchConsentNotices({apiBase: origin, fetch: (...args) => fetch(...args)})
        .then(result => { if (!cancelled) setNotices({...result, origin}); })
        .catch(() => { if (!cancelled) setNotices({status: 'error', origin}); });
    }, entry === 'manual' ? 700 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [entry, address, noticeRequest]);
  useEffect(() => { if (consentIssue && !consentIssue.sending) setNoticeRequest(n => n + 1); }, [consentIssue]);

  const noticesReady = notices.status === 'ok' || notices.status === 'unsupported';
  const ready = consent && noticesReady && address.trim() && sessionId.trim() && pairingToken.trim();
  const answer = () => (notices.status === 'ok' ? {notices: notices.notices, answeredAt: consentAt} : null);
  const agreeAgain = () => onConsentAgain?.(answer());
  const pair = () => onConnect(address, {sessionId: sessionId.trim(), pairingToken: pairingToken.trim(),
    consent: notices.status === 'ok' ? {notices: notices.notices, answeredAt: consentAt} : null});
  const toggleConsent = () => { setConsentAt(Date.now()); setConsent(!consent); };
  const reset = next => { setEntry(next); setConsent(false); if (next === 'manual' && entry === 'choose') { setAddress(''); setSessionId(''); setPairingToken(''); } };

  // The server's notice text, verbatim, with the agreement checkbox.
  const noticeBlock = <>
          {notices.status === 'loading' && <Text accessibilityLiveRegion="polite" style={[type.footnote, {color: t.muted, marginTop: spacing.xl}]}>Loading the consent notice from your exam server…</Text>}
          {notices.status === 'error' && <>
            <Notice tone="error" role="alert">{notices.message || NOTICES_UNAVAILABLE}</Notice>
            <Button variant="secondary" style={{marginTop: spacing.sm}} label="Try loading the notice again" onPress={() => setNoticeRequest(n => n + 1)} disabled={busy}/>
          </>}
          {noticesReady && <Pressable accessibilityRole="checkbox" accessibilityState={{checked: consent, disabled: busy}} disabled={busy} onPress={toggleConsent} style={s.consent}>
            <View style={[s.checkbox, {borderColor: consent ? t.primary : t.borderStrong, backgroundColor: consent ? t.primary : t.background}]}>{consent && <Check size={16} color={t.primaryText} strokeWidth={3}/>}</View>
            {notices.status === 'ok'
              ? <View style={{flex: 1, gap: spacing.sm}}>
                <Text style={[type.footnote, {color: t.text, fontWeight: '600'}]}>I agree:</Text>
                {/* Shown verbatim: the server records the hash of exactly this text. */}
                {notices.notices.map(n => <Text key={n.id} style={[type.footnote, {color: t.text}]}>{n.text}</Text>)}
              </View>
              : <Text style={[type.footnote, {color: t.text, flex: 1}]}>{CONSENT}</Text>}
          </Pressable>}
    </>;

  return <KeyboardAvoidingView style={{flex: 1}} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <LargeTitle leading={<AppMark icon={ShieldCheck}/>} title="Phone Proctor" subtitle="Pair this phone with your exam so it can act as a second camera."/>
      {!active && !!error && <View style={{marginBottom: spacing.lg}}><Notice tone="error" role="alert">{error}</Notice></View>}

      {consenting && consentIssue ? <>
        <Notice tone={consentIssue.withdrawn && !consentIssue.retryWithdraw ? 'warn' : 'error'} role="alert">{consentIssue.message}</Notice>
        {consentIssue.retryWithdraw && <Button style={{marginTop: spacing.md}} variant="secondary" label="Send withdrawal again" onPress={onWithdrawRetry}/>}
        {noticeBlock}
        <Button style={{marginTop: spacing.lg}} label={consentIssue.guardian ? 'Try again' : 'Agree and share'} disabled={!consent || !noticesReady || !!consentIssue.sending}
          loading={!!consentIssue.sending} onPress={agreeAgain} accessibilityHint={consent ? 'Sends your agreement to the exam server, then starts sharing' : 'Tick the agreement first'}/>
        <Button variant="ghost" label="Stop and unpair" onPress={onCancel}/>
      </> : active ? <>
        <Notice tone="ok">{`This phone is paired and sharing. ${LEAVING}`}</Notice>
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
          <Row multiline icon={Video} iconColor={t.icon.red} title="Live video" detail={LIVE_VIDEO}/>
          <Row multiline icon={Camera} iconColor={t.icon.blue} title="Camera snapshots" detail={SNAPSHOTS}/>
          <Row multiline icon={Compass} iconColor={t.icon.purple} title="Phone sensors" detail={SENSORS}/>
          <Row multiline icon={Archive} iconColor={t.icon.orange} title="What is kept" detail={KEPT}/>
          <Row multiline icon={Mic} iconColor={t.icon.grey} title="Microphone is off" detail="No audio is collected; the microphone is never used."/>
          <Row multiline icon={LogOut} iconColor={t.icon.red} title="Leaving the app" detail={LEAVING}/>
        </Section>

        {entry !== 'choose' && noticeBlock}


        {entry !== 'choose' && <Button style={{marginTop: spacing.lg}} label="Pair with exam" disabled={!ready} loading={busy} onPress={pair}
          accessibilityHint={consent ? undefined : 'Tick the agreement first'}/>}
        {busy && <>
          <Text accessibilityLiveRegion="polite" style={[type.footnote, {color: t.muted, textAlign: 'center', marginTop: spacing.md}]}>{state === 'permissions' ? 'Checking camera permission…' : 'Connecting to the exam server…'}</Text>
          <Button variant="ghost" label="Cancel connection" onPress={onCancel}/>
        </>}
        {entry !== 'choose' && !busy && <Button variant="ghost" label="Start over" onPress={() => { setEntry('choose'); setConsent(false); setAddress(''); setSessionId(''); setPairingToken(''); }}/>}
      </>}

      <View style={s.footer}><ShieldCheck size={15} color={t.muted}/><Text style={[type.caption, {color: t.muted, flexShrink: 1}]}>No video or images are captured until you pair. Before the exam, live video is on only while you do a pre-exam check.</Text></View>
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
