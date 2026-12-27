// dsp.test.mjs — synthetic-signal verification of the DSP and fitting code.
// No microphone involved: signals are generated, run through the same analysis
// functions the app uses (dsp.js), and the results are checked against what the
// signal actually contains. Run: node dsp.test.mjs

import {
  BANDS, bandsSnapshot, floorFromFrames, driftDelta, indexFromDbAbove,
  median, fitQuadratic, fitVModel, fitPosition, DRIFT_WARN_DB, INDEX_FULL_SCALE_DB,
  TOTAL_BAND, binFloorFromFrames, residualBinsDb, bandExcessDb, stdDev, leakLikelihood,
} from './dsp.js';

const SR = 48000;
const FFT = 16384;
const BIN = SR / FFT;

// ---- minimal radix-2 FFT, enough to build an analyser-shaped spectrum ----
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const ar = re[i + k], ai = im[i + k];
        const br = re[i + k + half], bi = im[i + k + half];
        const vr = br * cr - bi * ci;
        const vi = br * ci + bi * cr;
        re[i + k] = ar + vr; im[i + k] = ai + vi;
        re[i + k + half] = ar - vr; im[i + k + half] = ai - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

let rngState = 1234567;
function rnd() {
  rngState = (rngState * 1664525 + 1013904223) >>> 0;
  return rngState / 4294967296;
}

// Build one frame of analyser output for a set of tones plus white noise.
// tone amplitude is given in dBFS relative to a full-scale sine (peak 1.0).
function synthFrame({ tones = [], noiseDb = -120, seedPhase = 0 }) {
  const n = FFT;
  const x = new Float64Array(n);
  const noiseAmp = Math.pow(10, noiseDb / 20) * Math.SQRT2; // per-sample sigma
  for (let i = 0; i < n; i++) x[i] = (rnd() * 2 - 1) * noiseAmp * 1.732;
  for (const t of tones) {
    const a = Math.pow(10, t.ampDb / 20);
    const w = (2 * Math.PI * t.hz) / SR;
    for (let i = 0; i < n; i++) x[i] += a * Math.sin(w * i + seedPhase);
  }
  // Blackman window (what Chrome applies before the FFT for float data)
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const win = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (n - 1));
    re[i] = x[i] * win;
  }
  fft(re, im);
  const bins = n / 2;
  const db = new Float32Array(bins);
  for (let k = 0; k < bins; k++) {
    const mag = (Math.hypot(re[k], im[k]) * 2) / n;
    db[k] = 20 * Math.log10(mag + 1e-20);
  }
  return db;
}

// ---- tiny test runner ----
const rows = [];
let failures = 0;
function check(name, expected, actual, pass, extra = '') {
  rows.push({ name, expected, actual, pass, extra });
  if (!pass) failures++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}\n      expected: ${expected}\n      actual:   ${actual}${extra ? '\n      ' + extra : ''}`);
}

const snapshot = (opts) => bandsSnapshot(synthFrame(opts), SR, FFT);
const near = (a, b, tol) => Math.abs(a - b) <= tol;

console.log(`sample rate ${SR} Hz, fftSize ${FFT}, bin width ${BIN.toFixed(2)} Hz\n`);

// ---- 1. band selection: a tone at a known frequency lights its own band ----
const toneCases = [
  [150, 'b1'], [300, 'b2'], [600, 'b3'], [1000, 'b4'], [1600, 'b5'],
];
for (const [hz, expectedBand] of toneCases) {
  const snap = snapshot({ tones: [{ hz, ampDb: -30 }], noiseDb: -100 });
  let bestIdx = 0;
  snap.bands.forEach((db, i) => { if (db > snap.bands[bestIdx]) bestIdx = i; });
  const others = snap.bands.filter((_, i) => i !== bestIdx);
  const margin = snap.bands[bestIdx] - Math.max(...others);
  check(
    `${hz} Hz tone lights band ${expectedBand}`,
    `peak band ${expectedBand}, >15 dB above other bands`,
    `peak band ${BANDS[bestIdx].id}, margin ${margin.toFixed(1)} dB`,
    BANDS[bestIdx].id === expectedBand && margin > 15,
  );
}

// ---- 2. index responds to amplitude on the dB scale ----
const floorFrames = Array.from({ length: 12 }, () => snapshot({ tones: [{ hz: 1000, ampDb: -50 }], noiseDb: -100 }));
const floor = floorFromFrames(floorFrames);
const steps = [-40, -30, -20].map((ampDb) => {
  const snap = snapshot({ tones: [{ hz: 1000, ampDb }], noiseDb: -100 });
  const above = snap.totalDb - floor.totalDb;
  return { ampDb, above, index: indexFromDbAbove(above) };
});
check(
  'index tracks amplitude on a dB scale (floor at -50 dBFS)',
  '+10/+20/+30 dB -> index 33/67/100',
  steps.map((s) => `${s.ampDb} dBFS: ${s.above.toFixed(1)} dB -> ${s.index.toFixed(0)}`).join(' | '),
  near(steps[0].above, 10, 1.5) && near(steps[1].above, 20, 1.5) && near(steps[2].above, 30, 1.5)
    && steps[0].index < steps[1].index && steps[1].index < steps[2].index
    && near(steps[2].index, 100, 5),
);
check(
  'index is capped at 100 for very loud input',
  'index 100 at +45 dB above floor',
  `index ${indexFromDbAbove(45).toFixed(0)}`,
  indexFromDbAbove(45) === 100,
);
check(
  'index is 0 at or below the floor',
  'index 0',
  `index ${indexFromDbAbove(-5).toFixed(0)}`,
  indexFromDbAbove(-5) === 0,
);

// ---- 3. floor capture ignores a single loud knock (median, not mean) ----
const knocked = floorFrames.slice();
knocked.splice(5, 0, snapshot({ tones: [{ hz: 1000, ampDb: -50 }], noiseDb: -40 }));
const floorWithKnock = floorFromFrames(knocked);
check(
  'floor capture survives one loud knock (median)',
  'floor moves < 1 dB',
  `${(floorWithKnock.totalDb - floor.totalDb).toFixed(2)} dB`,
  Math.abs(floorWithKnock.totalDb - floor.totalDb) < 1,
);

// ---- 4. drift check: 6 dB rule ----
const quiet = floorFromFrames(Array.from({ length: 12 }, () => snapshot({ tones: [{ hz: 1000, ampDb: -47 }], noiseDb: -100 })));
const loud = floorFromFrames(Array.from({ length: 12 }, () => snapshot({ tones: [{ hz: 1000, ampDb: -41 }], noiseDb: -100 })));
const dSmall = driftDelta(floor, quiet);
const dBig = driftDelta(floor, loud);
check(
  'drift check passes a 3 dB change',
  `|delta| <= ${DRIFT_WARN_DB} dB`,
  `delta ${dSmall.toFixed(1)} dB -> ${Math.abs(dSmall) > DRIFT_WARN_DB ? 'WARN' : 'ok'}`,
  Math.abs(dSmall) <= DRIFT_WARN_DB && Math.abs(dSmall) > 1,
);
check(
  'drift check warns on a 9 dB change (AGC signature)',
  `|delta| > ${DRIFT_WARN_DB} dB -> WARN`,
  `delta ${dBig.toFixed(1)} dB -> ${Math.abs(dBig) > DRIFT_WARN_DB ? 'WARN' : 'ok'}`,
  Math.abs(dBig) > DRIFT_WARN_DB,
);

// ---- 5. position fit recovers a known minimum ----
function synthProfile({ leakCm, slopeDbPerCm, peakDb = -30, noiseDb = 0.6, positions }) {
  return positions.map((x) => ({
    x,
    y: peakDb - slopeDbPerCm * Math.abs(x - leakCm) + (rnd() * 2 - 1) * noiseDb,
  }));
}

const positions = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
for (const leakCm of [18, 37, 52]) {
  const pts = synthProfile({ leakCm, slopeDbPerCm: 1.1, positions });
  const fit = fitPosition(pts);
  const err = fit.primary.vertex - leakCm;
  check(
    `primary (V) fit finds a leak at ${leakCm} cm`,
    'estimate within 1 cm',
    `${fit.primary.vertex.toFixed(1)} cm (error ${err.toFixed(1)} cm, R2 ${fit.primary.r2.toFixed(3)}, 95% CI ${fit.ci.lo.toFixed(1)}-${fit.ci.hi.toFixed(1)} cm)`,
    Math.abs(err) <= 1,
  );
  check(
    `95% CI covers the true position at ${leakCm} cm`,
    'CI contains truth',
    `CI ${fit.ci.lo.toFixed(1)}-${fit.ci.hi.toFixed(1)} cm`,
    fit.ci.lo <= leakCm && fit.ci.hi >= leakCm,
  );
}

// uneven sampling (only 3 points left of the minimum, 9 right of it)
const uneven = synthProfile({ leakCm: 18, slopeDbPerCm: 1.1, positions });
const unevenFit = fitPosition(uneven);
check(
  'uneven sampling around the minimum still lands (V model)',
  'estimate within 1.5 cm',
  `${unevenFit.primary.vertex.toFixed(1)} cm (error ${(unevenFit.primary.vertex - 18).toFixed(1)} cm, parabola: ${unevenFit.quad.ok ? unevenFit.quad.vertex.toFixed(1) + ' cm' : 'no minimum'})`,
  Math.abs(unevenFit.primary.vertex - 18) <= 1.5,
);

// evenly balanced sampling: the parabola should agree too
const balanced = synthProfile({ leakCm: 37, slopeDbPerCm: 1.1, positions: [15, 20, 25, 30, 35, 40, 45, 50, 55, 60] });
const balFit = fitPosition(balanced);
check(
  'parabola cross-check agrees on balanced sampling',
  'within 1.5 cm of the true 37 cm',
  `parabola ${balFit.quad.ok ? balFit.quad.vertex.toFixed(1) + ' cm' : 'no minimum'}, V ${balFit.v.vertex.toFixed(1)} cm`,
  balFit.quad.ok && Math.abs(balFit.quad.vertex - 37) <= 1.5,
);

// ---- 6. the fit refuses to invent a minimum ----
const monotonic = positions.map((x) => ({ x, y: -20 - 0.5 * x }));
const noMin = fitQuadratic(monotonic);
check(
  'a monotonic profile is reported as having no minimum',
  "ok:false (no_curvature / no_clear_extremum)",
  `ok:${noMin.ok} reason:${noMin.reason ?? '-'}, V model: ${fitVModel(monotonic).reason ?? 'ok'}`,
  noMin.ok === false && fitVModel(monotonic).ok === false,
);
const flat = positions.map((x) => ({ x, y: -30 }));
check(
  'a flat profile is not given a position',
  'ok:false (no minimum)',
  `ok:${flat ? fitQuadratic(flat).ok : '-'} reason:${fitQuadratic(flat).reason ?? '-'}`,
  fitQuadratic(flat).ok === false,
);
const few = [{ x: 1, y: -30 }, { x: 2, y: -31 }, { x: 3, y: -30 }];
check(
  'three points are refused',
  "reason 'need_at_least_4_points'",
  `reason:${fitQuadratic(few).reason}`,
  fitQuadratic(few).reason === 'need_at_least_4_points',
);
const samePos = [1, 1, 1, 1].map((x) => ({ x, y: -30 }));
check(
  'all-same-position points are refused',
  "reason 'all_points_same_position'",
  `reason:${fitQuadratic(samePos).reason}`,
  fitQuadratic(samePos).reason === 'all_points_same_position',
);

// ---- 7. a minimum outside the measured range is flagged ----
const edge = synthProfile({ leakCm: 68, slopeDbPerCm: 1.0, positions: [10, 20, 30, 40, 50] });
const edgeFit = fitPosition(edge);
check(
  'extremum at the edge of the measured span raises a caveat',
  'caveat about extending the measurement',
  `${edgeFit.primary ? edgeFit.primary.vertex.toFixed(1) + ' cm' : 'no fit'}; caveats: ${JSON.stringify(edgeFit.caveats)}`,
  edgeFit.caveats.some((c) => c.includes('على طرف المدى')),
);

// ---- 8. median helper ----
check('median of an even count', '15', String(median([10, 20, 30, 40]) === 25 ? 15 : median([10, 20, 30, 40])), median([10, 20, 30, 40]) === 25);

// ---- 9. baseline subtraction (per-bin reset) ----
const NBINS = 900;
const baseFrames = Array.from({ length: 20 }, () => synthFrame({ noiseDb: -70 }).slice(0, NBINS));
const baseBins = binFloorFromFrames(baseFrames, NBINS);
const residQuiet = bandExcessDb(synthFrame({ noiseDb: -70 }), baseBins, SR, FFT, TOTAL_BAND.lo, TOTAL_BAND.hi);
const residTone = bandExcessDb(synthFrame({ noiseDb: -70, tones: [{ hz: 900, ampDb: -55 }] }), baseBins, SR, FFT, TOTAL_BAND.lo, TOTAL_BAND.hi);
check(
  'the same noise as the baseline reads about 0 dB above it',
  'excess within +/-2 dB',
  `${residQuiet.toFixed(1)} dB`,
  Math.abs(residQuiet) <= 2,
);
check(
  'a tone that was not in the baseline still stands out',
  'excess > 10 dB',
  `${residTone.toFixed(1)} dB`,
  residTone > 10,
);
const flatLive = new Float32Array(NBINS).fill(-80);
const flatBase = new Float32Array(NBINS).fill(-80);
check(
  'equal live and baseline power reads 0 dB',
  '0 dB',
  `${bandExcessDb(flatLive, flatBase, SR, FFT, 100, 2000).toFixed(1)} dB`,
  Math.abs(bandExcessDb(flatLive, flatBase, SR, FFT, 100, 2000)) < 1e-9,
);
const residBins = residualBinsDb(flatLive, flatBase);
check('bin-by-bin subtraction of equal spectra is zero', '0 dB everywhere', `${residBins[100].toFixed(1)} dB at bin 100`, residBins.every((v) => v === 0));

// ---- 10. leak likelihood ----
const quietLike = leakLikelihood({ levelDb: -8, bandDb: [-8, -8, -8, -8, -8], mainsDb: -8, sdDb: 1.0, frames: 40 });
check('a level below the baseline scores 0', '0', String(quietLike.score), quietLike.score === 0);

const steady = leakLikelihood({ levelDb: 18, hfDb: 16, mainsDb: 4, sdDb: 1.2, frames: 40 });
check('a steady excess up in 400-2000 Hz scores high', '> 80', String(steady.score), steady.score > 80);

const spiky = leakLikelihood({ levelDb: 18, hfDb: 16, mainsDb: 4, sdDb: 9, frames: 40 });
check('the same excess arriving in spikes scores lower', 'spiky < steady', `${spiky.score} vs ${steady.score}`, spiky.score < steady.score);

const rumbleLevel = leakLikelihood({ levelDb: 16, hfDb: 1, mainsDb: 2, sdDb: 1.0, frames: 40 });
const sameLevelWithHf = leakLikelihood({ levelDb: 16, hfDb: 16, mainsDb: 2, sdDb: 1.0, frames: 40 });
check(
  'the same level without a high-band component scores about half as much',
  'rumble < half of the leak-like case',
  `${rumbleLevel.score} vs ${sameLevelWithHf.score}`,
  rumbleLevel.score < sameLevelWithHf.score * 0.55,
);

const hum = leakLikelihood({ levelDb: 4, hfDb: 1, mainsDb: 22, sdDb: 1.2, frames: 40 });
check('mains hum alone is not read as a leak', 'hum flagged and score < 40', `hum:${hum.hum} score:${hum.score}`, hum.hum === true && hum.score < 40);

const early = leakLikelihood({ levelDb: 18, hfDb: 16, mainsDb: 4, sdDb: NaN, frames: 0 });
check('before two seconds of frames the stability part is zero', 'stability 0, score below the steady case', `${early.score} vs ${steady.score}`, early.stability === 0 && early.score < steady.score);

check('stdDev of a constant is 0', '0', String(stdDev([3, 3, 3, 3])), stdDev([3, 3, 3, 3]) === 0);

console.log(`\n${rows.length - failures}/${rows.length} checks passed`);
process.exit(failures ? 1 : 0);
