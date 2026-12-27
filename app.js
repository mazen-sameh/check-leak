// app.js — Check Leak. Mic/line capture, relative signal index, band bars,
// spectrum, noise-floor capture with drift check, position log with a fitted
// extremum, CSV/PNG export, and a fullscreen show mode.

import {
  BANDS, TOTAL_BAND, MAINS_BAND, INDEX_FULL_SCALE_DB, DRIFT_WARN_DB,
  bandsSnapshot, floorFromFrames, driftDelta, indexFromDbAbove, median, fitPosition,
  binFloorFromFrames, residualBinsDb, bandExcessDb, stdDev, leakLikelihood,
  LEAK_WINDOW_MS, LEAK_STABLE_SD_DB, LEAK_HF_MIN_DB, HF_BAND,
} from './dsp.js';

const $ = (id) => document.getElementById(id);
const STORE_KEY = 'checkleak.v1';
const CAPTURE_MS = 3000;
const FFT_SIZE = 16384;
const MAX_HZ = 2500; // right edge of the spectrum display
const RESID_TOP_DB = 24; // residual spectrum axis: +24 dB above baseline at the top

const state = {
  ctx: null,
  analyser: null,
  stream: null,
  track: null,
  freqDb: null,
  sampleRate: 0,
  fftSize: FFT_SIZE,
  running: false,
  live: null,
  floor: null,
  drift: null,
  log: [],
  capturing: null,
  settings: null,
  caps: null,
  deviceLabel: '',
  lastDom: 0,
  showMode: false,
  fit: null,
  maxBin: 0,        // highest FFT bin the display and the baseline use
  window: [],       // rolling frames for the stability signal: {t, total, mains, bands[]}
  leak: null,       // last leak-likelihood result
  specMode: 'raw',  // 'raw' or 'diff' (live minus baseline)
  smooth: null,     // display-only smoothing for the subtracted spectrum
};

// ---------------------------------------------------------------- helpers

const fmt = (v, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : '—');

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function setChip(text, kind) {
  const chip = $('chipState');
  chip.textContent = text;
  chip.className = 'chip' + (kind ? ' ' + kind : '');
}

function alertBox(kind, text) {
  const box = el('div', 'alert ' + kind);
  box.appendChild(el('span', 'dot'));
  box.appendChild(el('span', '', text));
  $('alerts').appendChild(box);
  return box;
}

// ---------------------------------------------------------------- storage

function loadStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (Array.isArray(data.log)) {
      state.log = data.log.filter((e) => Number.isFinite(e.posCm) && Number.isFinite(e.levelDb));
    }
    // A floor saved by an older version has no per-bin baseline, and without it there is
    // no subtraction and no leak estimate. Drop it and ask for a fresh reset instead of
    // keeping a baseline that half the app cannot use.
    if (data.floor && Number.isFinite(data.floor.totalDb) && Array.isArray(data.floor.binDb) && data.floor.binDb.length) {
      state.floor = data.floor;
      state.floor.binDb = Float32Array.from(data.floor.binDb);
      state.specMode = 'diff';
    }
  } catch (err) {
    console.warn('could not read saved log', err);
  }
}

function saveStore() {
  try {
    const floor = state.floor
      ? { ...state.floor, binDb: Array.from(state.floor.binDb || [], (v) => Math.round(v * 10) / 10) }
      : null;
    localStorage.setItem(STORE_KEY, JSON.stringify({ log: state.log, floor, savedAt: Date.now() }));
  } catch (err) {
    console.warn('could not save log', err);
  }
}

// ---------------------------------------------------------------- audio

async function startAudio() {
  const btn = $('btnStart');
  btn.disabled = true;
  $('alerts').replaceChildren();
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alertBox('bad', 'المتصفح ده مش بيدعم التقاط الصوت. افتح الصفحة في Chrome على https.');
      return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
      video: false,
    });

    state.stream = stream;
    state.track = stream.getAudioTracks()[0] || null;
    state.settings = state.track && state.track.getSettings ? state.track.getSettings() : {};
    state.caps = state.track && state.track.getCapabilities ? state.track.getCapabilities() : {};
    state.deviceLabel = (state.settings && state.settings.deviceId) ? 'device ' + String(state.settings.deviceId).slice(0, 8) : 'default input';

    const Ctx = window.AudioContext || window.webkitAudioContext;
    state.ctx = new Ctx();
    await state.ctx.resume();
    state.sampleRate = state.ctx.sampleRate;

    const source = state.ctx.createMediaStreamSource(stream);
    const analyser = state.ctx.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    analyser.smoothingTimeConstant = 0; // no smoothing on the measurement path
    analyser.minDecibels = -120;
    analyser.maxDecibels = 0;
    state.analyser = analyser;
    state.fftSize = analyser.fftSize;
    state.freqDb = new Float32Array(analyser.frequencyBinCount);
    state.maxBin = Math.min(
      analyser.frequencyBinCount - 1,
      Math.floor(MAX_HZ / (state.sampleRate / state.fftSize)),
    );
    state.smooth = new Float32Array(state.maxBin + 1);
    state.window = [];

    source.connect(analyser);
    // Silent sink so the graph is pulled and the analyser keeps updating,
    // without sending the mic to the speaker (no feedback).
    const sink = state.ctx.createGain();
    sink.gain.value = 0;
    analyser.connect(sink);
    sink.connect(state.ctx.destination);

    state.running = true;
    btn.textContent = 'إيقاف';
    btn.classList.remove('primary');
    setChip('بيسمع', 'live');
    ['btnFloor', 'btnLog'].forEach((id) => { $(id).disabled = false; });
    if (state.floor) $('btnDrift').disabled = false;
    $('btnClearFloor').disabled = !state.floor;

    audioAlerts();
    renderDiagnostics();
    requestAnimationFrame(loop);
  } catch (err) {
    const name = err && err.name ? err.name : 'Error';
    const map = {
      NotAllowedError: 'المتصفح رفض إذن المايك. من إعدادات الموقع في Chrome اسمح بالمايك، وبعدين دوس ابدأ تاني.',
      NotFoundError: 'مفيش مدخل صوت متاح. اتأكد إن الكابل متوصل، أو إن الموبايل شايف المايك.',
      NotReadableError: 'مدخل الصوت مشغول بتطبيق تاني. اقفل التطبيقات اللي بتستخدم المايك وحاول تاني.',
      SecurityError: 'الصفحة لازم تكون https عشان المايك يشتغل.',
    };
    alertBox('bad', map[name] || ('مش قدرنا نفتح المايك: ' + name + ' — ' + (err && err.message ? err.message : '')));
  } finally {
    btn.disabled = false;
  }
}

function stopAudio() {
  state.running = false;
  state.capturing = null;
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  if (state.ctx) state.ctx.close().catch(() => {});
  state.stream = null;
  state.ctx = null;
  state.analyser = null;
  state.track = null;
  state.live = null;
  state.window = [];
  state.leak = null;
  const btn = $('btnStart');
  btn.textContent = 'ابدأ الاستماع';
  btn.classList.add('primary');
  setChip('متوقف');
  ['btnFloor', 'btnDrift', 'btnLog'].forEach((id) => { $(id).disabled = true; });
  $('btnClearFloor').disabled = !state.floor;
  renderLive(true);
  drawSpectrum();
}

// What the browser actually gave us, versus what we asked for.
function audioAlerts() {
  const s = state.settings || {};
  const forced = [];
  const unknown = [];
  for (const key of ['echoCancellation', 'noiseSuppression', 'autoGainControl']) {
    if (s[key] === true) forced.push(key);
    else if (s[key] === undefined) unknown.push(key);
  }
  if (forced.length) {
    alertBox('warn', 'المتصفح فرض معالجة صوتية (' + forced.join(', ') + ') رغم إننا طالبناها مقفولة. ده بيغيّر الإشارة والأرقام. جرّب Chrome، واقفل أي تطبيق تاني شغال على المايك.');
  }
  if (unknown.length) {
    alertBox('info', 'المتصفح مش بيقول لنا إعدادات (' + unknown.join(', ') + ') على المدخل ده، فمش مضمون إنها مقفولة. بص على الأرقام: لو المستوى بيتحرك لوحده، افحص الانزياح.');
  }
  if (Number(s.channelCount) > 1) {
    alertBox('info', 'المدخل مالتي-تشانل (' + s.channelCount + ' قنوات). بنحلل القناة الأولى.');
  }
  if (Number(s.sampleRate) && Number(s.sampleRate) < 44100) {
    alertBox('info', 'معدل العينات ' + s.sampleRate + ' Hz — أقل من المعتاد، فدقة الترددات أقل.');
  }
}

// ---------------------------------------------------------------- main loop

function loop() {
  if (!state.running || !state.analyser) return;
  state.analyser.getFloatFrequencyData(state.freqDb);
  const snap = bandsSnapshot(state.freqDb, state.sampleRate, state.fftSize);
  state.live = snap;

  // Frame-by-frame residual against the stored baseline, kept for the last couple of
  // seconds. The stability signal has to come from the frames themselves, not from an
  // average of what the display happens to show.
  const base = state.floor && state.floor.binDb;
  if (base && base.length) {
    const now = performance.now();
    state.window.push({
      t: now,
      total: bandExcessDb(state.freqDb, base, state.sampleRate, state.fftSize, TOTAL_BAND.lo, TOTAL_BAND.hi),
      hf: bandExcessDb(state.freqDb, base, state.sampleRate, state.fftSize, HF_BAND.lo, HF_BAND.hi),
      mains: bandExcessDb(state.freqDb, base, state.sampleRate, state.fftSize, MAINS_BAND.lo, MAINS_BAND.hi),
    });
    while (state.window.length && now - state.window[0].t > LEAK_WINDOW_MS) state.window.shift();
  } else if (state.window.length) {
    state.window = [];
  }

  if (state.capturing) {
    state.capturing.frames.push(snap);
    if (state.capturing.kind === 'floor' && state.maxBin) {
      // Every other frame is plenty for a median, and it keeps the copies small.
      if (state.capturing.frames.length % 2 === 0 && state.capturing.bins.length < 140) {
        state.capturing.bins.push(state.freqDb.slice(0, state.maxBin + 1));
      }
    }
  }
  renderLive();
  drawSpectrum();
  requestAnimationFrame(loop);
}

function aboveFloor(db) {
  if (!state.floor || !Number.isFinite(db)) return NaN;
  return db - state.floor.totalDb;
}

function renderLive(force) {
  const now = performance.now();
  if (!force && now - state.lastDom < 90) return;
  state.lastDom = now;

  const live = state.live;
  const db = live ? live.totalDb : NaN;
  const above = aboveFloor(db);
  const idx = state.floor ? indexFromDbAbove(above) : 0;

  $('indexValue').textContent = state.floor && Number.isFinite(db) ? idx.toFixed(0) : '—';
  $('indexFill').style.width = (state.floor ? idx : 0) + '%';
  $('valDbfs').textContent = Number.isFinite(db) ? db.toFixed(1) : '—';
  $('valAbove').textContent = Number.isFinite(above) ? (above >= 0 ? '+' : '') + above.toFixed(1) + ' dB' : '—';
  $('valPeak').textContent = live && Number.isFinite(live.peak.db) ? Math.round(live.peak.hz) + ' Hz' : '—';

  renderBands(live);
  renderLeak();
  if (state.showMode) renderShow(live, idx, db);
}

// ---------------------------------------------------------------- leak likelihood
// 0-100 from three signals: level above the baseline, a steady excess across 100-2000 Hz,
// and how steady that excess is over the last two seconds. Shown with its parts so the
// number can be argued with instead of believed.
function renderLeak() {
  const host = $('leakWhy');
  const valueEl = $('leakValue');
  const hasBase = !!(state.floor && state.floor.binDb && state.floor.binDb.length);

  if (!hasBase) {
    state.leak = null;
    valueEl.textContent = '—';
    valueEl.style.color = '';
    $('leakFill').style.width = '0%';
    host.replaceChildren(el('span', 'muted', 'محتاج ريست الأول: قف في مكان هادي واضغط «ريست». النسبة بتتحسب بالنسبة للأرضية اللي بتسجلها، فمفيش أرضية معناها مفيش رقم.'));
    return;
  }

  const win = state.window;
  const totals = win.map((f) => f.total);
  const levelDb = median(totals);
  const hfDb = median(win.map((f) => f.hf));
  const mainsDb = median(win.map((f) => f.mains));
  const sdDb = stdDev(totals.filter((v) => Number.isFinite(v)));
  const res = leakLikelihood({ levelDb, hfDb, mainsDb, sdDb, frames: win.length });
  state.leak = res;

  valueEl.textContent = String(res.score);
  valueEl.style.color = res.score < 25 ? '#38d97a' : res.score < 60 ? '#ffd166' : '#ff8f9b';
  $('leakFill').style.width = res.score + '%';

  host.replaceChildren();
  const line = (k, v) => {
    const row = el('div', 'line');
    row.appendChild(el('span', '', k));
    const b = el('b', '', v);
    b.dir = 'ltr';
    row.appendChild(b);
    host.appendChild(row);
  };
  line(
    'فرق المستوى عن الأرضية',
    Number.isFinite(res.aboveDb) ? (res.aboveDb >= 0 ? '+' : '') + res.aboveDb.toFixed(1) + ' dB' : '—',
  );
  line(
    'مكوّن 400–2000 Hz',
    Number.isFinite(res.hfDb)
      ? (res.hfDb >= 0 ? '+' : '') + res.hfDb.toFixed(1) + ' dB فوق الأرضية'
      : 'مفيش فرق واضح',
  );
  line(
    'الثبات (آخر ثانيتين)',
    win.length < 5 || !Number.isFinite(res.sdDb)
      ? 'لسه بيجمع قراءات'
      : '±' + res.sdDb.toFixed(1) + ' dB — ' + (res.sdDb <= LEAK_STABLE_SD_DB ? 'مستقر' : 'متقطع'),
  );
  if (res.hum) {
    host.appendChild(el('div', 'leakNote', 'أغلب اللي طالع عند 50 Hz (ضجيج كهرباء الشبكة) مش في النطاق العالي — فالنسبة اتخفّضت.'));
  }
}

function bandFill(value, scale) {
  const pct = Math.max(0, Math.min(100, (value / scale) * 100));
  const hue = pct < 30 ? 168 : pct < 65 ? 42 : 2;
  return { pct, color: 'hsl(' + hue + ' 85% 55%)' };
}

function renderBands(live) {
  const host = $('bandsList');
  if (!host.children.length) {
    for (const b of BANDS) {
      const row = el('div', 'band');
      row.dataset.id = b.id;
      row.appendChild(el('div', 'name', b.label));
      const track = el('div', 'track');
      const fill = el('div', 'fill');
      track.appendChild(fill);
      row.appendChild(track);
      const val = el('div', 'val', '—');
      val.dir = 'ltr';
      row.appendChild(val);
      host.appendChild(row);
    }
  }
  const rows = host.children;
  for (let i = 0; i < BANDS.length; i++) {
    const row = rows[i];
    const db = live ? live.bands[i] : NaN;
    const useFloor = !!state.floor;
    const value = useFloor ? db - state.floor.bands[i] : db;
    const scale = useFloor ? 30 : 70; // 30 dB above floor, or 70 dB of dBFS span
    const base = useFloor ? 0 : -100;
    const f = bandFill(value - base, scale);
    row.querySelector('.fill').style.width = f.pct + '%';
    row.querySelector('.fill').style.background = f.color;
    row.querySelector('.val').textContent = Number.isFinite(value)
      ? (useFloor ? (value >= 0 ? '+' : '') + value.toFixed(0) : value.toFixed(0)) + ' dB'
      : '—';
  }
  const mains = live ? live.mainsDb : NaN;
  const mainsVal = state.floor ? mains - state.floor.mainsDb : mains;
  const mf = bandFill((state.floor ? mainsVal : mains) - (state.floor ? 0 : -100), state.floor ? 30 : 70);
  $('mainsFill').style.width = mf.pct + '%';
  $('mainsVal').textContent = Number.isFinite(mainsVal)
    ? (state.floor ? (mainsVal >= 0 ? '+' : '') + mainsVal.toFixed(0) : mainsVal.toFixed(0)) + ' dB'
    : '—';
}

// ---------------------------------------------------------------- spectrum

function drawSpectrum() {
  const c = $('specCanvas');
  const w = c.clientWidth || 320;
  const h = 180;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.direction = 'ltr'; // the page is RTL; canvas labels must not anchor right
  g.textAlign = 'left';
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#08111d';
  g.fillRect(0, 0, w, h);

  const diff = state.specMode === 'diff' && state.floor && state.floor.binDb && state.floor.binDb.length;
  const maxHz = MAX_HZ;
  const x = (hz) => (hz / maxHz) * w;
  const dbTop = diff ? RESID_TOP_DB : -10;
  const dbBottom = diff ? -RESID_TOP_DB : -110;
  const y = (db) => {
    const t = (dbTop - db) / (dbTop - dbBottom);
    return Math.max(0, Math.min(h, t * h));
  };

  // band regions
  for (const b of BANDS) {
    g.fillStyle = 'rgba(41,211,194,0.06)';
    g.fillRect(x(b.lo), 0, Math.max(1, x(b.hi) - x(b.lo)), h);
    g.strokeStyle = 'rgba(41,211,194,0.18)';
    g.beginPath();
    g.moveTo(x(b.lo), 0); g.lineTo(x(b.lo), h);
    g.stroke();
  }

  // 50 Hz mains marker
  g.strokeStyle = 'rgba(255,77,94,0.75)';
  g.setLineDash([4, 3]);
  g.beginPath();
  g.moveTo(x(50), 0); g.lineTo(x(50), h);
  g.stroke();
  g.setLineDash([]);
  g.fillStyle = 'rgba(255,150,160,0.9)';
  g.font = '10px ui-monospace, Menlo, monospace';
  g.fillText('50 Hz', x(50) + 3, 11);

  if (diff) {
    // The baseline line: anything sitting on it was already there at reset time.
    g.strokeStyle = 'rgba(143,166,196,0.55)';
    g.setLineDash([6, 4]);
    g.beginPath();
    g.moveTo(0, y(0)); g.lineTo(w, y(0));
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = 'rgba(143,166,196,0.85)';
    g.fillText('0 dB = baseline', 4, Math.min(h - 4, y(0) + 12));
    g.textAlign = 'right'; // the 50 Hz marker label owns the left corner
    g.fillText('+' + dbTop + ' dB', w - 4, 12);
    g.textAlign = 'left';
  }

  if (!state.live || !state.freqDb) {
    g.fillStyle = 'rgba(143,166,196,0.8)';
    g.font = '12px system-ui, sans-serif';
    g.fillText('spectrum — press start', 10, h / 2);
    return;
  }

  const bin = state.sampleRate / state.fftSize;
  const maxBin = Math.min(state.freqDb.length - 1, Math.floor(maxHz / bin));

  if (diff) {
    // Live minus baseline, per bin, with a light display-only smoothing so the line can
    // be read; the numbers the app reports come from the unsmoothed frames.
    const resid = residualBinsDb(state.freqDb, state.floor.binDb);
    if (!state.smooth || state.smooth.length !== resid.length) state.smooth = new Float32Array(resid.length);
    const a = 0.25;
    for (let k = 1; k < resid.length; k++) {
      state.smooth[k] += a * (resid[k] - state.smooth[k]);
    }
    g.beginPath();
    for (let k = 1; k < resid.length; k++) {
      const px = x(k * bin);
      const py = y(Math.max(dbBottom, Math.min(dbTop, state.smooth[k])));
      if (k === 1) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.strokeStyle = 'rgba(79,156,255,0.95)';
    g.lineWidth = 1.2;
    g.stroke();
  } else {
    g.beginPath();
    for (let k = 1; k <= maxBin; k++) {
      const px = x(k * bin);
      const py = y(state.freqDb[k]);
      if (k === 1) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.strokeStyle = 'rgba(79,156,255,0.95)';
    g.lineWidth = 1;
    g.stroke();

    // peak marker
    if (Number.isFinite(state.live.peak.db)) {
      g.strokeStyle = 'rgba(255,209,102,0.9)';
      g.beginPath();
      g.moveTo(x(state.live.peak.hz), y(state.live.peak.db) - 5);
      g.lineTo(x(state.live.peak.hz), h);
      g.stroke();
    }
  }

  g.fillStyle = 'rgba(143,166,196,0.85)';
  g.font = '10px ui-monospace, Menlo, monospace';
  for (const hz of [500, 1000, 1500, 2000]) {
    g.fillText(String(hz), x(hz) - 8, h - 4);
  }
}

// ---------------------------------------------------------------- spectrum mode

function setSpecModeButtons() {
  const raw = $('btnSpecRaw');
  const diffBtn = $('btnSpecDiff');
  if (!raw || !diffBtn) return;
  const hasBase = !!(state.floor && state.floor.binDb);
  const mode = state.specMode === 'diff' && hasBase ? 'diff' : 'raw';
  raw.classList.toggle('on', mode === 'raw');
  diffBtn.classList.toggle('on', mode === 'diff');
  $('specHint').textContent = mode === 'diff'
    ? 'ده الطيف بعد خصم الأرضية: أي حاجة ثابتة في المكان بتنزل عند خط الصفر، واللي بيطلع فوقه هو اللي اتغيّر. المحور الرأسي من ‎−24 لـ ‎+24 dB فوق الأرضية.'
    : 'المحور الأفقي تردد حتى 2500 Hz، والرأسي مستوى كل تردد. النطاقات الخمسة مظللة، والخط الأحمر عند 50 Hz.';
}

function setSpecMode(mode) {
  const hasBase = !!(state.floor && state.floor.binDb);
  if (mode === 'diff' && !hasBase) return;
  state.specMode = mode;
  setSpecModeButtons();
  drawSpectrum();
}

// ---------------------------------------------------------------- capture

function startCapture(kind) {
  return new Promise((resolve) => {
    const cap = { kind, frames: [], bins: [], startedAt: performance.now() };
    state.capturing = cap;
    setChip(kind === 'floor' ? 'تسجيل الأرضية…' : 'تسجيل المستوى…', 'rec');
    setBusy(true);
    setTimeout(() => {
      state.capturing = null;
      setBusy(false);
      setChip('بيسمع', 'live');
      resolve(cap);
    }, CAPTURE_MS);
  });
}

function setBusy(busy) {
  for (const id of ['btnFloor', 'btnDrift', 'btnLog', 'btnClearFloor']) {
    const b = $(id);
    if (!b) continue;
    if (busy) { b.dataset.wasDisabled = b.disabled ? '1' : ''; b.disabled = true; }
    else if (b.dataset.wasDisabled !== '1') b.disabled = id === 'btnClearFloor' ? !state.floor : !state.running;
  }
}

async function captureFloor() {
  const cap = await startCapture('floor');
  const frames = cap.frames;
  const f = floorFromFrames(frames);
  if (!f) {
    alertBox('bad', 'مفيش قراءات أثناء التسجيل. اتأكد إن الصفحة شغالة والمايك بيسمع.');
    return null;
  }
  f.at = Date.now();
  f.sampleRate = state.sampleRate;
  f.fftSize = state.fftSize;
  f.binDb = cap.bins.length ? binFloorFromFrames(cap.bins, cap.bins[0].length) : null;
  f.binCount = f.binDb ? f.binDb.length : 0;
  return f;
}

async function onFloor() {
  const f = await captureFloor();
  if (!f) return;
  if (!f.binDb) {
    alertBox('bad', 'التسجيل ما جابش طيف كامل، فمش هنقدر نخصم الأرضية. جرّب الريست تاني.');
    return;
  }
  state.floor = f;
  state.drift = null;
  state.window = [];
  state.smooth = new Float32Array(f.binDb.length);
  state.specMode = 'diff';
  saveStore();
  renderFloor();
  renderLive(true);
  drawSpectrum();
}

function onClearFloor() {
  if (!state.floor) return;
  if (!confirm('تمسح الأرضية المسجلة؟ بعد كده مفيش خصم ومفيش نسبة احتمالية لحد ما تعمل ريست تاني.')) return;
  state.floor = null;
  state.drift = null;
  state.window = [];
  state.leak = null;
  state.smooth = null;
  state.specMode = 'raw';
  saveStore();
  renderFloor();
  renderLive(true);
  drawSpectrum();
}

async function onDrift() {
  if (!state.floor) return;
  const f = await captureFloor();
  if (!f) return;
  const delta = driftDelta(state.floor, f);
  const warn = Math.abs(delta) > DRIFT_WARN_DB;
  state.drift = { delta, at: Date.now(), warn, fresh: f };
  renderFloor();
}

function renderFloor() {
  const out = $('floorOut');
  out.replaceChildren();

  const chip = $('floorChip');
  if (state.floor) {
    chip.textContent = 'الأرضية مسجلة ✓';
    chip.className = 'chip live';
  } else {
    chip.textContent = 'مفيش أرضية';
    chip.className = 'chip';
  }
  $('btnClearFloor').disabled = !state.floor;
  $('btnDrift').disabled = !state.floor || !state.running;
  $('btnSpecDiff').disabled = !state.floor;
  setSpecModeButtons();

  if (!state.floor) {
    out.appendChild(el('span', 'muted', 'لسه ما اتسجلتش أرضية.'));
  } else {
    const rows = [
      ['أرضية الضوضاء', state.floor.totalDb.toFixed(1) + ' dBFS'],
      ['الطيف المخصوم', (state.floor.binCount || 0) + ' bin · حتى ' + MAX_HZ + ' Hz'],
      ['اتسجلت', new Date(state.floor.at).toLocaleString('ar-EG', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })],
      ['عدد القراءات', String(state.floor.n)],
    ];
    for (const [k, v] of rows) {
      const line = el('div', 'line');
      line.appendChild(el('span', '', k));
      const val = el('span', '', v);
      val.dir = 'ltr';
      line.appendChild(val);
      out.appendChild(line);
    }
  }

  const drift = $('driftOut');
  drift.replaceChildren();
  if (state.drift) {
    const d = state.drift.delta;
    const sign = d >= 0 ? '+' : '';
    if (state.drift.warn) {
      const box = alertBox('bad', 'الأرضية اتحركت ' + sign + d.toFixed(1) + ' dB — أكتر من ' + DRIFT_WARN_DB + ' dB. ده التوقيع المتوقع من الـautoGainControl بيعاندك، أو إن الحساس اتحرك/الكابل اتغيّر. كل رقم بعد كده مش موثوق.');
      const btn = el('button', 'btn small', 'اعتمد الأرضية الجديدة');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        state.floor = state.drift.fresh;
        state.drift = null;
        state.window = [];
        state.smooth = state.floor.binDb ? new Float32Array(state.floor.binDb.length) : null;
        if (state.floor.binDb) state.specMode = 'diff';
        saveStore();
        renderFloor();
        renderLive(true);
        drawSpectrum();
      });
      box.appendChild(btn);
      drift.appendChild(box);
    } else {
      drift.appendChild(box('good', 'فحص الانزياح: ' + sign + d.toFixed(1) + ' dB — في الحدود المسموحة (' + DRIFT_WARN_DB + ' dB). الأرضية لسه صالحة.'));
    }
  }
}

function box(kind, text) {
  const b = el('div', 'alert ' + kind);
  b.appendChild(el('span', 'dot'));
  b.appendChild(el('span', '', text));
  return b;
}

// ---------------------------------------------------------------- position log

async function onLog() {
  const input = $('posInput');
  const pos = parseFloat(input.value);
  if (!Number.isFinite(pos) || pos < 0) {
    alertBox('bad', 'اكتب المسافة بالسنتيمتر الأول (مثال: 120).');
    return;
  }
  const cap = await startCapture('level');
  const frames = cap.frames;
  const level = median(frames.map((f) => f.totalDb));
  if (!Number.isFinite(level)) {
    alertBox('bad', 'مفيش قراءات في التسجيل ده. حاول تاني.');
    return;
  }
  state.log.push({
    id: 'p' + Date.now().toString(36),
    posCm: pos,
    levelDb: level,
    aboveDb: state.floor ? level - state.floor.totalDb : null,
    at: Date.now(),
    driftWarn: !!(state.drift && state.drift.warn),
    n: frames.length,
  });
  state.log.sort((a, b) => a.posCm - b.posCm);
  saveStore();
  input.value = '';
  renderLog();
  renderFit();
}

function renderLog() {
  const host = $('logTable');
  host.replaceChildren();
  if (!state.log.length) {
    host.appendChild(el('div', 'empty', 'مفيش نقط مسجلة. اكتب المسافة ودوس «سجّل».'));
    return;
  }
  const table = el('table');
  const head = el('tr');
  for (const t of ['المسافة cm', 'المستوى dBFS', 'فوق الأرضية dB', 'الوقت', '']) {
    head.appendChild(el('th', '', t));
  }
  table.appendChild(head);
  for (const e of state.log) {
    const tr = el('tr');
    const cells = [
      [e.posCm.toFixed(0), true],
      [e.levelDb.toFixed(1), true],
      [Number.isFinite(e.aboveDb) ? (e.aboveDb >= 0 ? '+' : '') + e.aboveDb.toFixed(1) : '—', true],
      [new Date(e.at).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }), false],
    ];
    for (const [text, num] of cells) {
      const td = el('td', num ? 'num' : '', String(text));
      tr.appendChild(td);
    }
    const del = el('td');
    const b = el('button', '', 'حذف');
    b.type = 'button';
    b.addEventListener('click', () => {
      state.log = state.log.filter((x) => x.id !== e.id);
      saveStore();
      renderLog();
      renderFit();
    });
    del.appendChild(b);
    tr.appendChild(del);
    table.appendChild(tr);
  }
  host.appendChild(table);
}

function renderFit() {
  const host = $('fitOut');
  host.replaceChildren();
  const points = state.log.map((e) => ({ x: e.posCm, y: e.levelDb }));
  const fit = fitPosition(points);
  state.fit = fit;
  drawPlot();

  if (!fit.primary) {
    const card = el('div', 'fitCard');
    card.appendChild(el('div', 'muted', fit.n < 4
      ? 'محتاج 4 نقط على الأقل على مسافات مختلفة عشان نحسب مكان التسريب.'
      : 'مفيش قمة ولا قاع واضحة في المستوى على المسافات دي، فمفيش نقطة تتقال.'));
    if (fit.caveats.length) {
      const ul = el('ul', 'caveat');
      for (const c of fit.caveats) ul.appendChild(el('li', '', c));
      card.appendChild(ul);
    }
    host.appendChild(card);
    return;
  }

  const p = fit.primary;
  const isMax = p.type === 'max';
  const card = el('div', 'fitCard');
  const big = el('div', 'fitBig');
  const num = el('span', 'num', p.vertex.toFixed(1) + ' cm');
  num.dir = 'ltr';
  big.appendChild(num);
  big.appendChild(el('span', 'tag', isMax ? 'أقصى مستوى (peak)' : 'أدنى مستوى (minimum)'));
  if (fit.ci) {
    const ci = el('span', 'tag', '95%: ' + fit.ci.lo.toFixed(1) + '–' + fit.ci.hi.toFixed(1) + ' cm');
    ci.dir = 'ltr';
    big.appendChild(ci);
  }
  card.appendChild(big);

  const rows = el('div', 'fitRows');
  const add = (k, v) => {
    const span = el('span', '', k + ': ');
    const b = el('b', '', v);
    b.dir = 'ltr';
    span.appendChild(b);
    rows.appendChild(span);
  };
  add('النقط', String(fit.n));
  add('R²', p.r2 === null ? '—' : p.r2.toFixed(3));
  add('RMSE', p.rmse.toFixed(1) + ' dB');
  add('نموذج', p.model === 'v' ? 'V (خطين)' : 'قطع مكافئ');
  if (fit.quad && fit.quad.ok) add('القطع المكافئ', fit.quad.vertex.toFixed(1) + ' cm');
  card.appendChild(rows);

  if (fit.caveats.length) {
    const ul = el('ul', 'caveat');
    for (const c of fit.caveats) ul.appendChild(el('li', '', c));
    card.appendChild(ul);
  }
  host.appendChild(card);
}

// ---------------------------------------------------------------- plot

function drawPlot(exportMode) {
  const c = $('plotCanvas');
  const W = exportMode ? 900 : (c.clientWidth || 320);
  const H = exportMode ? 520 : 300;
  const dpr = exportMode ? 2 : Math.min(2, window.devicePixelRatio || 1);
  if (!exportMode) {
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
    }
  } else {
    c.width = Math.round(W * dpr);
    c.height = Math.round(H * dpr);
  }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.direction = 'ltr'; // the page is RTL; canvas labels must not anchor right
  g.textAlign = 'left';

  const bg = exportMode ? '#ffffff' : '#08111d';
  const fg = exportMode ? '#12202f' : '#cfe1f7';
  const grid = exportMode ? 'rgba(18,32,47,0.14)' : 'rgba(34,54,79,0.75)';
  const muted = exportMode ? '#4a5b6d' : '#8fa6c4';

  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);

  const points = state.log.map((e) => ({ x: e.posCm, y: e.levelDb })).sort((a, b) => a.x - b.x);
  const padL = 52, padR = 16, padT = 18;
  const resH = 44;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB - resH - 14;

  g.font = (exportMode ? '13px' : '11px') + ' ui-monospace, Menlo, monospace';
  g.fillStyle = muted;
  g.fillText('Level vs position', padL, 12);

  if (!points.length) {
    g.fillStyle = muted;
    g.font = '13px system-ui, sans-serif';
    g.fillText('no points yet', padL, padT + plotH / 2);
    return;
  }

  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  if (x1 - x0 < 1e-9) { x0 -= 5; x1 += 5; }
  const xPad = (x1 - x0) * 0.08;
  x0 -= xPad; x1 += xPad;
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  const yPad = Math.max(1.5, (y1 - y0) * 0.12);
  y0 -= yPad; y1 += yPad;

  const X = (v) => padL + ((v - x0) / (x1 - x0)) * plotW;
  const Y = (v) => padT + ((y1 - v) / (y1 - y0)) * plotH;

  // grid + axes
  g.strokeStyle = grid;
  g.lineWidth = 1;
  g.fillStyle = muted;
  for (let i = 0; i <= 4; i++) {
    const vy = y0 + ((y1 - y0) * i) / 4;
    g.beginPath(); g.moveTo(padL, Y(vy)); g.lineTo(padL + plotW, Y(vy)); g.stroke();
    g.fillText(vy.toFixed(0) + ' dB', 4, Y(vy) + 4);
  }
  for (let i = 0; i <= 4; i++) {
    const vx = x0 + ((x1 - x0) * i) / 4;
    g.beginPath(); g.moveTo(X(vx), padT); g.lineTo(X(vx), padT + plotH); g.stroke();
    g.fillText(vx.toFixed(0), X(vx) - 8, padT + plotH + 15);
  }
  g.fillText('cm', padL + plotW - 14, padT + plotH + 30);

  // fit curve + CI
  const fit = state.fit;
  if (fit && fit.primary) {
    const p = fit.primary;
    if (fit.ci) {
      g.fillStyle = exportMode ? 'rgba(41,180,160,0.18)' : 'rgba(41,211,194,0.16)';
      const a = Math.max(x0, fit.ci.lo), b = Math.min(x1, fit.ci.hi);
      if (b > a) g.fillRect(X(a), padT, X(b) - X(a), plotH);
    }
    g.strokeStyle = exportMode ? '#0f8f80' : '#29d3c2';
    g.lineWidth = 2;
    g.beginPath();
    const steps = 160;
    for (let i = 0; i <= steps; i++) {
      const vx = x0 + ((x1 - x0) * i) / steps;
      const vy = p.predict(vx);
      const px = X(vx), py = Y(vy);
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.stroke();

    // extremum marker
    const px = X(p.vertex);
    g.strokeStyle = exportMode ? '#c2255c' : '#ff4d5e';
    g.setLineDash([5, 4]);
    g.beginPath(); g.moveTo(px, padT); g.lineTo(px, padT + plotH); g.stroke();
    g.setLineDash([]);
    g.fillStyle = exportMode ? '#c2255c' : '#ff8f9b';
    g.fillText(p.vertex.toFixed(1) + ' cm', Math.min(px + 5, padL + plotW - 60), padT + 12);
  }

  // points
  for (const p of points) {
    g.fillStyle = exportMode ? '#12202f' : '#eaf2ff';
    g.beginPath();
    g.arc(X(p.x), Y(p.y), exportMode ? 4 : 3.2, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = exportMode ? '#0f8f80' : '#29d3c2';
    g.lineWidth = 1.5;
    g.stroke();
  }

  // residuals strip
  const resTop = padT + plotH + 26;
  g.strokeStyle = grid;
  g.beginPath(); g.moveTo(padL, resTop + resH / 2); g.lineTo(padL + plotW, resTop + resH / 2); g.stroke();
  g.fillStyle = muted;
  g.fillText('residuals', 4, resTop + 8);
  if (fit && fit.primary && fit.primary.residuals) {
    const res = fit.primary.residuals;
    const maxR = Math.max(0.8, ...res.map((r) => Math.abs(r)));
    fit.points.forEach((p, i) => {
      const r = res[i];
      const h = (Math.abs(r) / maxR) * (resH / 2 - 2);
      g.fillStyle = exportMode ? 'rgba(18,32,47,0.55)' : 'rgba(79,156,255,0.65)';
      g.fillRect(X(p.x) - 2, r >= 0 ? resTop + resH / 2 - h : resTop + resH / 2, 4, h);
    });
    g.fillStyle = muted;
    g.fillText('±' + maxR.toFixed(1) + ' dB', padL + plotW - 52, resTop + 8);
  }
}

// ---------------------------------------------------------------- exports

function download(name, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function onCsv() {
  if (!state.log.length) { alertBox('info', 'مفيش نقط في السجل عشان تتصدّر.'); return; }
  const lines = [];
  lines.push('# Check Leak position log');
  lines.push('# exported,' + new Date().toISOString());
  lines.push('# sample_rate_hz,' + state.sampleRate + ',fft_size,' + state.fftSize + ',bin_hz,' + (state.sampleRate / state.fftSize).toFixed(3));
  lines.push('# floor_dbfs,' + (state.floor ? state.floor.totalDb.toFixed(2) : ''));
  lines.push('# index_scale,' + INDEX_FULL_SCALE_DB + ' dB above floor = 100 (relative index, not a leak rate)');
  lines.push('position_cm,level_dbfs,above_floor_db,captured_at,drift_warning');
  for (const e of state.log.slice().sort((a, b) => a.posCm - b.posCm)) {
    lines.push([
      e.posCm,
      e.levelDb.toFixed(2),
      Number.isFinite(e.aboveDb) ? e.aboveDb.toFixed(2) : '',
      new Date(e.at).toISOString(),
      e.driftWarn ? 'yes' : 'no',
    ].join(','));
  }
  if (state.fit && state.fit.primary) {
    const p = state.fit.primary;
    lines.push('# fit_model,' + p.model + ',extremum,' + p.type + ',position_cm,' + p.vertex.toFixed(2) + ',r2,' + (p.r2 === null ? '' : p.r2.toFixed(4)) + ',rmse_db,' + p.rmse.toFixed(2));
    if (state.fit.ci) lines.push('# ci95_cm,' + state.fit.ci.lo.toFixed(2) + ',' + state.fit.ci.hi.toFixed(2));
  }
  download('check-leak-log.csv', new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
}

function onPng() {
  if (!state.log.length) { alertBox('info', 'مفيش نقط في السجل عشان تتصدّر.'); return; }
  drawPlot(true);
  const c = $('plotCanvas');
  c.toBlob((blob) => {
    if (blob) download('check-leak-plot.png', blob);
    drawPlot();
  }, 'image/png');
}

function onClear() {
  if (!state.log.length) return;
  if (!confirm('تمسح كل النقط المسجلة؟ ده م بيرجعش.')) return;
  state.log = [];
  saveStore();
  renderLog();
  renderFit();
}

// ---------------------------------------------------------------- show mode

function setShowMode(on) {
  state.showMode = on;
  $('showMode').classList.toggle('hidden', !on);
  if (on) {
    document.body.style.overflow = 'hidden';
    renderShow(state.live, state.floor ? indexFromDbAbove(aboveFloor(state.live ? state.live.totalDb : NaN)) : 0, state.live ? state.live.totalDb : NaN);
  } else {
    document.body.style.overflow = '';
  }
}

function renderShow(live, idx, db) {
  $('showIndex').textContent = state.floor && Number.isFinite(db) ? idx.toFixed(0) : '0';
  $('showLeak').textContent = state.leak ? String(state.leak.score) : '—';
  $('showFill').style.width = (state.floor ? idx : 0) + '%';
  $('showDb').textContent = Number.isFinite(db) ? db.toFixed(1) : '—';
  const host = $('showBands');
  if (!host.children.length) {
    for (const b of BANDS) {
      const wrap = el('div', 'showBand');
      const col = el('div', 'col');
      wrap.appendChild(col);
      wrap.appendChild(el('div', 'cap', b.label.replace(' Hz', '')));
      host.appendChild(wrap);
    }
  }
  BANDS.forEach((b, i) => {
    const col = host.children[i].querySelector('.col');
    const dbv = live ? live.bands[i] : NaN;
    const val = state.floor ? dbv - state.floor.bands[i] : dbv + 100;
    const pct = Math.max(2, Math.min(100, (val / (state.floor ? 30 : 70)) * 100));
    col.style.height = pct + '%';
    const hue = pct < 30 ? 168 : pct < 65 ? 42 : 2;
    col.style.background = 'hsl(' + hue + ' 85% 55%)';
  });
}

// ---------------------------------------------------------------- diagnostics

function renderDiagnostics() {
  const host = $('diagOut');
  host.replaceChildren();
  const s = state.settings || {};
  const rows = [
    ['sample rate', (state.sampleRate || 0) + ' Hz'],
    ['fftSize', String(state.fftSize)],
    ['bin width', (state.sampleRate ? state.sampleRate / state.fftSize : 0).toFixed(2) + ' Hz'],
    ['smoothing', '0 (off)'],
    ['echoCancellation', String(s.echoCancellation)],
    ['noiseSuppression', String(s.noiseSuppression)],
    ['autoGainControl', String(s.autoGainControl)],
    ['channelCount', String(s.channelCount)],
    ['latency', s.latency !== undefined ? String(s.latency) : '—'],
    ['input', state.deviceLabel],
    ['caps echoCancellation', state.caps && state.caps.echoCancellation ? String(state.caps.echoCancellation) : '—'],
    ['caps autoGainControl', state.caps && state.caps.autoGainControl ? String(state.caps.autoGainControl) : '—'],
    ['caps noiseSuppression', state.caps && state.caps.noiseSuppression ? String(state.caps.noiseSuppression) : '—'],
  ];
  for (const [k, v] of rows) {
    const line = el('div', 'line');
    line.appendChild(el('span', '', k));
    const val = el('span', '', v);
    val.dir = 'ltr';
    line.appendChild(val);
    host.appendChild(line);
  }
}

// ---------------------------------------------------------------- self-test

async function runSelfTestClick() {
  const host = $('selfTestOut');
  host.replaceChildren();
  host.appendChild(el('div', 'empty', 'بيشتغل… (حوالي 15 ثانية)'));
  const btn = $('btnSelfTest');
  btn.disabled = true;
  try {
    const { runSelfTest } = await import('./selftest.js');
    const res = await runSelfTest();
    host.replaceChildren();
    const table = el('table');
    const head = el('tr');
    for (const t of ['الاختبار', 'المتوقع', 'الفعلي', 'النتيجة']) head.appendChild(el('th', '', t));
    table.appendChild(head);
    for (const r of res.rows) {
      const tr = el('tr');
      tr.appendChild(el('td', '', r.name));
      tr.appendChild(el('td', 'num', r.expected));
      tr.appendChild(el('td', 'num', r.actual));
      const td = el('td', '', r.pass ? 'PASS' : 'FAIL');
      td.style.color = r.pass ? '#38d97a' : '#ff8f9b';
      td.style.fontWeight = '700';
      tr.appendChild(td);
      table.appendChild(tr);
    }
    host.appendChild(table);
    const summary = el('p', 'hint', res.pass + '/' + res.total + ' اختبار ناجح · sample rate ' + res.meta.sampleRate + ' Hz · fftSize ' + res.meta.fftSize);
    host.appendChild(summary);
  } catch (err) {
    host.replaceChildren();
    host.appendChild(el('div', 'empty', 'الاختبار وقع: ' + (err && err.message ? err.message : String(err))));
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- init

function init() {
  loadStore();
  renderFloor();
  renderLog();
  renderFit();
  drawSpectrum();
  renderLive(true);

  $('btnStart').addEventListener('click', () => {
    if (state.running) stopAudio(); else startAudio();
  });
  $('btnFloor').addEventListener('click', onFloor);
  $('btnClearFloor').addEventListener('click', onClearFloor);
  $('btnSpecRaw').addEventListener('click', () => setSpecMode('raw'));
  $('btnSpecDiff').addEventListener('click', () => setSpecMode('diff'));
  $('btnDrift').addEventListener('click', onDrift);
  $('btnLog').addEventListener('click', onLog);
  $('btnCsv').addEventListener('click', onCsv);
  $('btnPng').addEventListener('click', onPng);
  $('btnClear').addEventListener('click', onClear);
  $('btnShow').addEventListener('click', () => setShowMode(true));
  $('btnExitShow').addEventListener('click', () => setShowMode(false));
  $('showMode').addEventListener('click', (e) => {
    if (e.target.id !== 'btnExitShow') setShowMode(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.showMode) setShowMode(false);
  });
  window.addEventListener('resize', () => { drawSpectrum(); drawPlot(); });

  if (new URLSearchParams(location.search).has('selftest')) {
    $('selftestCard').classList.remove('hidden');
    $('btnSelfTest').addEventListener('click', runSelfTestClick);
  }

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('sw failed', err));
    });
  }
}

init();
