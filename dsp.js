// dsp.js — signal analysis and curve fitting for Check Leak.
// Shared by the browser app (app.js) and by the Node test harness (test/dsp.test.mjs),
// so the numbers verified in the test are produced by the same code the app runs.

export const BANDS = [
  { id: 'b1', lo: 100, hi: 200, label: '100–200 Hz' },
  { id: 'b2', lo: 200, hi: 400, label: '200–400 Hz' },
  { id: 'b3', lo: 400, hi: 800, label: '400–800 Hz' },
  { id: 'b4', lo: 800, hi: 1200, label: '800–1200 Hz' },
  { id: 'b5', lo: 1200, hi: 2000, label: '1200–2000 Hz' },
];

export const TOTAL_BAND = { lo: 100, hi: 2000 };
export const MAINS_BAND = { lo: 45, hi: 55 };

// The index saturates at +30 dB above the captured noise floor. This is a display
// scale only: it is not a leak rate, a pressure, or a calibrated level.
export const INDEX_FULL_SCALE_DB = 30;
// A floor that moved by more than this between captures means the phone's automatic
// gain control (or the coupling) changed under us, so every later number is suspect.
export const DRIFT_WARN_DB = 6;

export function binHz(sampleRate, fftSize) {
  return sampleRate / fftSize;
}

// Sum the linear power of every FFT bin between lo and hi, then back to dB.
// freqDb is what AnalyserNode.getFloatFrequencyData returns: dB per bin.
export function bandPowerDb(freqDb, sampleRate, fftSize, lo, hi) {
  const w = binHz(sampleRate, fftSize);
  const k0 = Math.max(1, Math.ceil(lo / w));
  const k1 = Math.min(freqDb.length - 1, Math.floor(hi / w));
  if (k1 < k0) return NaN;
  let power = 0;
  for (let k = k0; k <= k1; k++) {
    const db = freqDb[k];
    if (!Number.isFinite(db)) continue;
    power += Math.pow(10, db / 10);
  }
  if (!(power > 0)) return -Infinity;
  return 10 * Math.log10(power);
}

export function peakBin(freqDb, sampleRate, fftSize, lo = 20, hi = 2500) {
  const w = binHz(sampleRate, fftSize);
  const k0 = Math.max(1, Math.ceil(lo / w));
  const k1 = Math.min(freqDb.length - 1, Math.floor(hi / w));
  let best = -Infinity;
  let bestK = k0;
  for (let k = k0; k <= k1; k++) {
    const db = freqDb[k];
    if (Number.isFinite(db) && db > best) { best = db; bestK = k; }
  }
  return { hz: bestK * w, db: best };
}

// One frame of measurements from one analyser read.
export function bandsSnapshot(freqDb, sampleRate, fftSize) {
  return {
    totalDb: bandPowerDb(freqDb, sampleRate, fftSize, TOTAL_BAND.lo, TOTAL_BAND.hi),
    mainsDb: bandPowerDb(freqDb, sampleRate, fftSize, MAINS_BAND.lo, MAINS_BAND.hi),
    bands: BANDS.map((b) => bandPowerDb(freqDb, sampleRate, fftSize, b.lo, b.hi)),
    peak: peakBin(freqDb, sampleRate, fftSize),
  };
}

export function median(values) {
  const a = values.filter((v) => Number.isFinite(v)).slice().sort((x, y) => x - y);
  if (!a.length) return NaN;
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// Noise floor = median over the frames captured in the window (median, not mean,
// so one knock or a passing car does not move the baseline).
export function floorFromFrames(frames) {
  const good = frames.filter((f) => Number.isFinite(f.totalDb));
  if (!good.length) return null;
  return {
    totalDb: median(good.map((f) => f.totalDb)),
    mainsDb: median(good.map((f) => f.mainsDb)),
    bands: BANDS.map((_, i) => median(good.map((f) => f.bands[i]))),
    n: good.length,
  };
}

export function driftDelta(floorA, floorB) {
  if (!floorA || !floorB) return NaN;
  return floorB.totalDb - floorA.totalDb;
}

export function indexFromDbAbove(dbAbove) {
  if (!Number.isFinite(dbAbove)) return 0;
  const pct = (dbAbove / INDEX_FULL_SCALE_DB) * 100;
  return Math.max(0, Math.min(100, pct));
}

// ---------------------------------------------------------------- fitting

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function solve3(M, v) {
  // Gaussian elimination with partial pivoting on a 3x3 system.
  const A = M.map((row, i) => row.concat([v[i]]));
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    [A[col], A[piv]] = [A[piv], A[col]];
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let c = col; c < 4; c++) A[r][c] -= f * A[col][c];
    }
  }
  return [A[0][3] / A[0][0], A[1][3] / A[1][1], A[2][3] / A[2][2]];
}

function solve2(M, v) {
  const det = M[0][0] * M[1][1] - M[0][1] * M[1][0];
  if (Math.abs(det) < 1e-12) return null;
  return [
    (v[0] * M[1][1] - M[0][1] * v[1]) / det,
    (M[0][0] * v[1] - v[0] * M[1][0]) / det,
  ];
}

function stats(ys, preds) {
  const n = ys.length;
  const mean = ys.reduce((a, b) => a + b, 0) / n;
  const sst = ys.reduce((a, y) => a + (y - mean) * (y - mean), 0);
  const sse = ys.reduce((a, y, i) => a + (y - preds[i]) * (y - preds[i]), 0);
  return {
    r2: sst > 1e-12 ? 1 - sse / sst : null,
    rmse: Math.sqrt(sse / n),
    residuals: ys.map((y, i) => y - preds[i]),
  };
}

// Level (dB) against position (cm), fitted with a parabola. The minimum of the
// parabola is the estimated leak position. Quadratic is a local approximation:
// it assumes the level rises roughly evenly on both sides of the minimum.
export function fitQuadratic(points) {
  const n = points.length;
  if (n < 4) return { ok: false, reason: 'need_at_least_4_points', n };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const xm = xs.reduce((a, b) => a + b, 0) / n;
  const span = Math.max(...xs) - Math.min(...xs);
  if (!(span > 0)) return { ok: false, reason: 'all_points_same_position', n };
  const scale = span / 2;
  const u = xs.map((x) => (x - xm) / scale);

  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, t0 = 0, t1 = 0, t2 = 0;
  for (let i = 0; i < n; i++) {
    const ui = u[i];
    const p1 = ui, p2 = ui * ui, p3 = p1 * p2, p4 = p2 * p2;
    s0 += 1; s1 += p1; s2 += p2; s3 += p3; s4 += p4;
    t0 += ys[i]; t1 += p1 * ys[i]; t2 += p2 * ys[i];
  }
  const sol = solve3([[s0, s1, s2], [s1, s2, s3], [s2, s3, s4]], [t0, t1, t2]);
  if (!sol) return { ok: false, reason: 'singular_system', n };
  const [A, B, C] = sol; // y = A + B u + C u^2
  const predict = (x) => {
    const uu = (x - xm) / scale;
    return A + B * uu + C * uu * uu;
  };
  const preds = xs.map(predict);
  const st = stats(ys, preds);

  if (!(Math.abs(C) > 1e-6)) {
    return { ok: false, reason: 'no_curvature', model: 'quadratic', n, ...st, predict };
  }
  const uVertex = -B / (2 * C);
  return {
    ok: true,
    model: 'quadratic',
    type: C > 0 ? 'min' : 'max',
    n,
    vertex: xm + scale * uVertex,
    a: C, b: B, c: A, xm, scale,
    xMin: Math.min(...xs), xMax: Math.max(...xs),
    predict,
    ...st,
  };
}

// Straight-line fit, used only to judge whether the two-line model is worth anything.
function fitLinear(points) {
  const n = points.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of points) { sx += p.x; sy += p.y; sxx += p.x * p.x; sxy += p.x * p.y; }
  const sol = solve2([[n, sx], [sx, sxx]], [sy, sxy]);
  if (!sol) return { ok: false, sse: Infinity };
  const [a, b] = sol;
  let sse = 0;
  for (const p of points) { const r = p.y - (a + b * p.x); sse += r * r; }
  return { ok: true, a, b, sse };
}

// Level (dB) against distance from the leak is close to two straight lines meeting at
// the extremum, so this fits y = L0 + k * |x - c| and searches c on a grid. The sign of
// k says what the data actually shows: k > 0 means the level dips at c (minimum),
// k < 0 means it peaks at c (maximum). Both are reported, neither is assumed.
export function fitVModel(points) {
  const n = points.length;
  if (n < 4) return { ok: false, reason: 'need_at_least_4_points', n };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const span = xMax - xMin;
  if (!(span > 0)) return { ok: false, reason: 'all_points_same_position', n };

  const sseAt = (c) => {
    let s00 = 0, s01 = 0, s11 = 0, t0 = 0, t1 = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(xs[i] - c);
      s00 += 1; s01 += d; s11 += d * d;
      t0 += ys[i]; t1 += d * ys[i];
    }
    const sol = solve2([[s00, s01], [s01, s11]], [t0, t1]);
    if (!sol) return { sse: Infinity, L0: NaN, k: NaN };
    const [L0, k] = sol;
    let sse = 0;
    for (let i = 0; i < n; i++) {
      const r = ys[i] - (L0 + k * Math.abs(xs[i] - c));
      sse += r * r;
    }
    return { sse, L0, k };
  };

  const lo = xMin - 0.3 * span;
  const hi = xMax + 0.3 * span;
  const steps = 400;
  let best = { sse: Infinity, c: NaN };
  for (let i = 0; i <= steps; i++) {
    const c = lo + ((hi - lo) * i) / steps;
    const r = sseAt(c);
    if (r.sse < best.sse) best = { ...r, c };
  }
  if (!Number.isFinite(best.sse)) return { ok: false, reason: 'singular_system', model: 'v', n };

  // Refine around the grid winner.
  let step = (hi - lo) / steps;
  let c = best.c;
  for (let it = 0; it < 40; it++) {
    step /= 2;
    const a = sseAt(c - step);
    const b = sseAt(c + step);
    if (a.sse < best.sse && a.sse <= b.sse) { best = { ...a, c: c - step }; c -= step; }
    else if (b.sse < best.sse) { best = { ...b, c: c + step }; c += step; }
    else break;
  }

  const lin = fitLinear(points);
  // If two lines buy almost nothing over one line, there is no extremum to report.
  if (lin.ok && !(best.sse < lin.sse * 0.8)) {
    return { ok: false, reason: 'no_clear_extremum', model: 'v', n, sse: best.sse, linearSse: lin.sse };
  }
  if (!Number.isFinite(best.k) || Math.abs(best.k) < 1e-9) {
    return { ok: false, reason: 'no_clear_extremum', model: 'v', n, sse: best.sse };
  }

  const preds = xs.map((x) => best.L0 + best.k * Math.abs(x - best.c));
  const st = stats(ys, preds);
  return {
    ok: true,
    model: 'v',
    type: best.k > 0 ? 'min' : 'max',
    n,
    vertex: best.c,
    L0: best.L0,
    k: best.k,
    xMin, xMax,
    predict: (x) => best.L0 + best.k * Math.abs(x - best.c),
    ...st,
  };
}

// Residual bootstrap for the minimum: resample the residuals, refit with the same
// model, and take the middle 95% of the minima. This is the honest width of the
// estimate given the scatter of the points, not a guarantee.
export function bootstrapVertex(points, model = 'v', { iterations = 300, seed = 20261213, alpha = 0.05 } = {}) {
  const fitter = model === 'quadratic' ? fitQuadratic : fitVModel;
  const base = fitter(points);
  if (!base.ok) return null;
  const rand = mulberry32(seed);
  const n = points.length;
  const verts = [];
  for (let it = 0; it < iterations; it++) {
    const sample = points.map((p) => ({
      x: p.x,
      y: base.predict(p.x) + base.residuals[Math.floor(rand() * n)],
    }));
    const f = fitter(sample);
    if (f.ok && Number.isFinite(f.vertex)) verts.push(f.vertex);
  }
  if (verts.length < 20) return null;
  verts.sort((a, b) => a - b);
  const loIdx = Math.max(0, Math.floor((alpha / 2) * verts.length));
  const hiIdx = Math.min(verts.length - 1, Math.ceil((1 - alpha / 2) * verts.length) - 1);
  return { lo: verts[loIdx], hi: verts[hiIdx], n: verts.length };
}

// One call that produces everything the UI shows about a set of log points.
// The V model (two straight lines meeting at the minimum) is the primary estimate
// because level falls off with distance from the leak on both sides, and it does not
// fall apart when the samples are unevenly spread either side of the minimum.
// The parabola is the cross-check.
export function fitPosition(points) {
  const clean = points
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
    .sort((a, b) => a.x - b.x);
  const v = fitVModel(clean);
  const quad = fitQuadratic(clean);
  const primary = v.ok ? v : (quad.ok ? quad : null);
  const ci = primary ? bootstrapVertex(clean, primary.model) : null;
  const caveats = [];

  if (clean.length < 4) caveats.push('محتاج 4 نقط على الأقل على مسافات مختلفة.');
  if (primary) {
    const span = primary.xMax - primary.xMin;
    if (primary.vertex < primary.xMin - 0.05 * span || primary.vertex > primary.xMax + 0.05 * span) {
      caveats.push('النقطة طلعت برّه المسافات اللي قِستها — ده استنتاج خارج المدى المقاس، مش قياس.');
    } else if (primary.vertex < primary.xMin + 0.05 * span || primary.vertex > primary.xMax - 0.05 * span) {
      caveats.push('النقطة على طرف المدى المقاس: يبقى التسريب غالبًا برّه المسافات اللي قِستها — امتد القياس في الاتجاه ده.');
    }
    if (primary.r2 !== null && primary.r2 < 0.5) {
      caveats.push('التطابق ضعيف (R² < 0.5): النقط مش بتوصف منحنى واضح.');
    }
    if (!v.ok) caveats.push('النموذج الأساسي (V) مش نافع على النقط دي، فبنستخدم القطع المكافئ — راجع النقط.');
    if (v.ok && quad.ok && v.type !== quad.type) {
      caveats.push('النقط بتقول أقصى نقطة في نموذج وأدنى نقطة في التاني — التوقيع مش واضح، راجع القياس.');
    }
    if (v.ok && quad.ok && ci && (quad.vertex < ci.lo - 2 || quad.vertex > ci.hi + 2)) {
      caveats.push('النموذجين (V والقطع المكافئ) مش متفقين على الموضع — خُد النتيجة بحذر.');
    }
  } else if (v.reason === 'no_clear_extremum' || quad.reason === 'no_curvature') {
    caveats.push('المستوى مش عامل قمة ولا قاع واضحة على المسافات دي — مفيش نقطة تتقال. (ممكن تسريبين، أو المستوى بيزيد في اتجاه واحد.)');
  }

  return { n: clean.length, primary, v, quad, ci, caveats, points: clean };
}

// ---------------------------------------------------------------- baseline subtraction
// The reset (ريست) records the room's noise floor bin by bin, not just as one number,
// so the live spectrum can be subtracted from it. Constant background (fan, pump,
// street rumble, mains hum) then collapses toward zero and only what changed shows.

// Median of every FFT bin across the frames captured during a reset. Median, not mean,
// so one knock or a passing car in the 3-second window does not move the baseline.
export function binFloorFromFrames(frames, binCount) {
  const n = frames.length;
  if (!n || !binCount) return null;
  const out = new Float32Array(binCount);
  const col = new Array(n);
  for (let k = 0; k < binCount; k++) {
    for (let i = 0; i < n; i++) col[i] = frames[i][k];
    out[k] = median(col);
  }
  return out;
}

// Live minus baseline, bin by bin, in dB. Used to draw the subtracted spectrum.
export function residualBinsDb(liveDb, baseBins) {
  const n = Math.min(liveDb.length, baseBins.length);
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const l = liveDb[k];
    const b = baseBins[k];
    out[k] = Number.isFinite(l) && Number.isFinite(b) ? l - b : 0;
  }
  return out;
}

// How far a band sits above the same band in the baseline, in dB. This is the log ratio
// of the two band powers, so +3 dB means twice the power, 0 dB means the band is exactly
// as it was at reset, and a negative number means it is quieter than the baseline.
export function bandExcessDb(liveDb, baseBins, sampleRate, fftSize, lo, hi) {
  const live = bandPowerDb(liveDb, sampleRate, fftSize, lo, hi);
  const base = bandPowerDb(baseBins, sampleRate, fftSize, lo, hi);
  if (!Number.isFinite(live) || !Number.isFinite(base)) return NaN;
  return live - base;
}

export function stdDev(values) {
  const a = values.filter((v) => Number.isFinite(v));
  if (a.length < 2) return NaN;
  const m = a.reduce((x, y) => x + y, 0) / a.length;
  const v = a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1);
  return Math.sqrt(v);
}

// ---------------------------------------------------------------- leak likelihood
// A 0-100 estimate, not a measurement. Three signals, weighted:
//   level     how far the 100-2000 Hz band sits above the stored baseline (0.45)
//   hf        how far the upper part of that band, 400-2000 Hz, sits above it (0.35):
//             a leak's hiss reaches up here, while footsteps, a door or a pump mostly
//             do not, so this is what separates a leak-like signal from low rumble
//   stability how steady that excess is over the last couple of seconds (halves it at worst)
// The whole thing is gated by the level: at or below the baseline it reads 0 however
// steady the signal is. Mains hum that towers over the high band is discounted, because
// a 50 Hz spike is the electrical supply, not a leak.
export const LEAK_LEVEL_FULL_DB = 20;   // 20 dB above baseline = full level score
export const LEAK_HF_FULL_DB = 12;      // 12 dB above baseline in 400-2000 Hz = full high-band score
export const LEAK_HF_MIN_DB = 3;        // under 3 dB up there it does not count
export const LEAK_GATE_DB = 3;          // under 3 dB above baseline the score fades to 0
export const LEAK_STABLE_SD_DB = 5;     // excess wobbling by 5 dB over the window = 0 stability
export const LEAK_HUM_MARGIN_DB = 8;    // mains this far above the high band counts as hum
export const LEAK_WINDOW_MS = 2000;     // the stability window
export const HF_BAND = { lo: 400, hi: 2000 };

const clamp01 = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

export function leakLikelihood({ levelDb, hfDb = NaN, mainsDb = NaN, sdDb = NaN, frames = 0 } = {}) {
  const above = Number.isFinite(levelDb) ? levelDb : -Infinity;

  const sLevel = above > 0 ? Math.pow(clamp01(above / LEAK_LEVEL_FULL_DB), 0.8) : 0;

  let sHf = Number.isFinite(hfDb)
    ? clamp01((hfDb - LEAK_HF_MIN_DB) / (LEAK_HF_FULL_DB - LEAK_HF_MIN_DB))
    : 0;

  let hum = false;
  if (Number.isFinite(mainsDb) && Number.isFinite(hfDb) && mainsDb - hfDb > LEAK_HUM_MARGIN_DB) {
    hum = true;
    sHf *= 0.5;
  }

  const sd = Number.isFinite(sdDb) ? sdDb : LEAK_STABLE_SD_DB;
  const sStable = frames >= 5 ? clamp01(1 - sd / LEAK_STABLE_SD_DB) : 0;

  const gate = Number.isFinite(above) ? clamp01(above / LEAK_GATE_DB) : 0;
  const core = clamp01((0.45 * sLevel + 0.35 * sHf) / 0.8);
  const score = Math.round(100 * clamp01(gate * core * (0.5 + 0.5 * sStable)));

  return {
    score: Math.max(0, Math.min(100, score)),
    level: sLevel,
    hf: sHf,
    stability: sStable,
    gate,
    aboveDb: Number.isFinite(above) ? above : NaN,
    hfDb: Number.isFinite(hfDb) ? hfDb : NaN,
    sdDb: Number.isFinite(sd) ? sd : NaN,
    frames,
    hum,
  };
}
