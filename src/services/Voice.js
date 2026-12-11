// Thin wrapper over the CheckVoice native module (spoken check prompts, beeps,
// vibration). Every call is best effort: without the module (iOS, tests, an
// older build) or a speech engine, the on-screen text still guides the student.

/** @param {object|null} native NativeModules.CheckVoice */
export function createVoice(native) {
  let speaks = false;
  return {
    /** Resolves {tts, quiet}: tts false without a speech engine; quiet when media volume is 0. */
    async prepare() {
      if (!native?.prepare) return {tts: false, quiet: false};
      try {
        const r = await native.prepare();
        speaks = !!r?.tts;
        return {tts: speaks, quiet: !!r?.quiet};
      } catch (_) { return {tts: false, quiet: false}; }
    },
    get speaks() { return speaks; },
    /** One cue: {cue?, say?}. 'warn' and 'done' interrupt what is being said. */
    play(cue) {
      if (!native?.play || !cue) return;
      try { native.play(cue.cue || '', cue.say || '', cue.cue === 'warn' || cue.cue === 'done'); } catch (_) { /* guidance only */ }
    },
    stop() {
      try { native?.stop?.(); } catch (_) { /* guidance only */ }
    },
  };
}
