// selftest.js — proves the analysis path with synthetic tones.
// A real AnalyserNode is fed by an oscillator of known frequency and amplitude,
// and the same dsp.js functions the app uses report what they see. No microphone.

import {
  BANDS, bandsSnapshot, floorFromFrames, driftDelta, indexFromDbAbove,
  fitPosition, DRIFT_WARN_DB,
} from './dsp.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runSelfTest() {
  const rows = [];
  const add = (name, expected, actual, pass) => rows.push({ name, expected, actual, pass });

  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  await ctx.resume();

  const analyser = ctx.createAnalyser();
  analyser.fftSize = 16384;
  analyser.smoothingTimeConstant = 0; // same as the app's measurement path

  const osc = ctx.createOscillator();
  osc.type = 'sine';
  const gain = ctx.createGain();
  gain.gain.value = 0;
  const sink = ctx.createGain();
  sink.gain.value = 0; // silent: nothing reaches the speaker
  osc.connect(gain);
  gain.connect(analyser);
  analyser.connect(sink);
  sink.connect(ctx.destination);
  osc.start();

  const sampleRate = ctx.sampleRate;
  const fftSize = analyser.fftSize;
  const freqDb = new Float32Array(analyser.frequencyBinCount);
  const settleMs = Math.ceil((fftSize / sampleRate) * 1000) + 150;

  const read = () => {
    analyser.getFloatFrequencyData(freqDb);
    return bandsSnapshot(freqDb, sampleRate, fftSize);
  };

  async function tone(hz, ampDb) {
    osc.frequency.setValueAtTime(hz, ctx.currentTime);
    gain.gain.setValueAtTime(Math.pow(10, ampDb / 20), ctx.currentTime);
    await sleep(settleMs);
  }

  async function capture(ms) {
    const frames = [];
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      frames.push(read());
      await sleep(40);
    }
    return frames;
  }

  try {
    add(
      'analyser settings',
      'fftSize >= 8192, bin width < 5 Hz, smoothing 0',
      'fftSize ' + fftSize + ', bin ' + (sampleRate / fftSize).toFixed(2) + ' Hz, smoothing ' + analyser.smoothingTimeConstant,
      fftSize >= 8192 && sampleRate / fftSize < 5 && analyser.smoothingTimeConstant === 0,
    );

    // 1. each tone lights its own band
    for (const [hz, expectedBand] of [[150, 'b1'], [300, 'b2'], [600, 'b3'], [1000, 'b4'], [1600, 'b5']]) {
      await tone(hz, -30);
      const snap = read();
      let best = 0;
      snap.bands.forEach((db, i) => { if (db > snap.bands[best]) best = i; });
      const others = snap.bands.filter((_, i) => i !== best);
      const margin = snap.bands[best] - Math.max(...others);
      add(
        hz + ' Hz tone lights band ' + expectedBand,
        'peak band ' + expectedBand,
        'peak band ' + BANDS[best].id + ', margin ' + margin.toFixed(0) + ' dB',
        BANDS[best].id === expectedBand && margin > 10,
      );
    }

    // 2. floor capture, then the index as the amplitude rises
    await tone(1000, -50);
    const floor = floorFromFrames(await capture(900));
    const steps = [];
    for (const ampDb of [-40, -30, -20]) {
      await tone(1000, ampDb);
      const snap = read();
      const above = snap.totalDb - floor.totalDb;
      steps.push({ ampDb, above, index: indexFromDbAbove(above) });
    }
    add(
      'index responds to amplitude (floor at -50 dBFS)',
      '+10/+20/+30 dB -> 33/67/100',
      steps.map((s) => s.ampDb + ': ' + s.above.toFixed(1) + ' dB -> ' + s.index.toFixed(0)).join(' | '),
      Math.abs(steps[0].above - 10) <= 2 && Math.abs(steps[1].above - 20) <= 2 && Math.abs(steps[2].above - 30) <= 2
        && steps[0].index < steps[1].index && steps[1].index < steps[2].index,
    );

    // 3. drift check: small change passes, big change warns
    await tone(1000, -47);
    const small = floorFromFrames(await capture(900));
    await tone(1000, -41);
    const big = floorFromFrames(await capture(900));
    const dSmall = driftDelta(floor, small);
    const dBig = driftDelta(floor, big);
    add(
      'drift check passes a ' + Math.abs(dSmall).toFixed(0) + ' dB change',
      'no warning (<= ' + DRIFT_WARN_DB + ' dB)',
      'delta ' + dSmall.toFixed(1) + ' dB -> ' + (Math.abs(dSmall) > DRIFT_WARN_DB ? 'WARN' : 'ok'),
      Math.abs(dSmall) <= DRIFT_WARN_DB,
    );
    add(
      'drift check warns on a ' + Math.abs(dBig).toFixed(0) + ' dB change',
      'warning (> ' + DRIFT_WARN_DB + ' dB)',
      'delta ' + dBig.toFixed(1) + ' dB -> ' + (Math.abs(dBig) > DRIFT_WARN_DB ? 'WARN' : 'ok'),
      Math.abs(dBig) > DRIFT_WARN_DB,
    );

    // 4. position fit on a synthetic profile with a known peak
    const truth = 37;
    const positions = [10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
    const pts = positions.map((x, i) => ({ x, y: -30 - 1.1 * Math.abs(x - truth) + (i % 3 - 1) * 0.4 }));
    const fit = fitPosition(pts);
    add(
      'position fit recovers a known peak at 37 cm',
      'within 1 cm, peak type',
      fit.primary ? fit.primary.vertex.toFixed(1) + ' cm, type ' + fit.primary.type + ', R² ' + (fit.primary.r2 === null ? '—' : fit.primary.r2.toFixed(3)) : 'no fit',
      !!fit.primary && Math.abs(fit.primary.vertex - truth) <= 1 && fit.primary.type === 'max',
    );
  } finally {
    try { osc.stop(); } catch (err) { /* already stopped */ }
    try { await ctx.close(); } catch (err) { /* already closed */ }
  }

  const pass = rows.filter((r) => r.pass).length;
  return { rows, pass, total: rows.length, meta: { sampleRate, fftSize } };
}

window.__runSelfTest = runSelfTest;
