// Synthesised answering-machine sounds for the design references.
// No audio files: everything is made with the Web Audio API after a gesture.
const TapeSound = (() => {
  let ctx = null;
  let out = null;
  let hiss = null;

  function ready() {
    if (ctx) return true;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return false;
    ctx = new Ctor();
    out = ctx.createGain();
    out.gain.value = 0.7;
    out.connect(ctx.destination);
    return true;
  }

  function noise(seconds) {
    const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * seconds), ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  function env(param, at, peak, attack, release) {
    param.setValueAtTime(0.0001, at);
    param.exponentialRampToValueAtTime(peak, at + attack);
    param.exponentialRampToValueAtTime(0.0001, at + attack + release);
  }

  // A mechanical key: two short ticks, the press and the latch.
  function clunk() {
    if (!ready()) return;
    [0, 0.06].forEach((offset, i) => {
      const t = ctx.currentTime + offset;
      const src = ctx.createBufferSource();
      src.buffer = noise(0.05);
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = i === 0 ? 900 : 2400;
      const g = ctx.createGain();
      env(g.gain, t, 0.5, 0.001, 0.04);
      src.connect(f).connect(g).connect(out);
      src.start(t);
    });
  }

  // The beep before you speak: 1 kHz, about half a second.
  function beep() {
    if (!ready()) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.frequency.value = 1000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.18, t + 0.01);
    g.gain.setValueAtTime(0.18, t + 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
    osc.connect(g).connect(out);
    osc.start(t);
    osc.stop(t + 0.6);
  }

  // Tape hiss while the reels turn. `possessed` adds wow and flutter.
  function startHiss(possessed = false) {
    if (!ready()) return;
    stopHiss();
    const src = ctx.createBufferSource();
    src.buffer = noise(2);
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = 'highpass';
    f.frequency.value = 4000;
    const g = ctx.createGain();
    g.gain.value = 0.0001;
    g.gain.exponentialRampToValueAtTime(possessed ? 0.08 : 0.035, ctx.currentTime + 0.3);
    src.connect(f).connect(g).connect(out);
    src.start();
    const parts = [src];
    if (possessed) {
      // A detuned drone that wobbles like stretched tape.
      const drone = ctx.createOscillator();
      drone.type = 'sawtooth';
      drone.frequency.value = 55;
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.7;
      const depth = ctx.createGain();
      depth.gain.value = 9;
      lfo.connect(depth).connect(drone.frequency);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 400;
      const dg = ctx.createGain();
      dg.gain.value = 0.05;
      drone.connect(lp).connect(dg).connect(out);
      drone.start();
      lfo.start();
      parts.push(drone, lfo);
    }
    hiss = { parts, gain: g };
  }

  function stopHiss() {
    if (!hiss) return;
    const t = ctx.currentTime;
    hiss.gain.gain.cancelScheduledValues(t);
    hiss.gain.gain.setValueAtTime(hiss.gain.gain.value, t);
    hiss.gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
    hiss.parts.forEach((p) => p.stop(t + 0.25));
    hiss = null;
  }

  // The machine's own voice, through the browser's speech synthesis.
  function say(text, { possessed = false, lang = 'en-US' } = {}) {
    if (!('speechSynthesis' in window)) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.rate = possessed ? 0.78 : 0.95;
    u.pitch = possessed ? 0.35 : 1;
    speechSynthesis.speak(u);
  }

  return { clunk, beep, startHiss, stopHiss, say };
})();
