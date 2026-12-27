# Check Leak — acoustic leak detector front end

A phone-first, installable web app (PWA) that turns an Android phone into the analysis front end
for a homemade acoustic water-leak detector: a piezo contact sensor into a preamp, then a cable
into the phone's mic input.

It replaces an APK that turned out to be only a browser wrapper with no signal processing.

**Live:** https://mazen-sameh.github.io/check-leak/

## What it measures

- **Audio input taken raw.** `getUserMedia` with `echoCancellation`, `noiseSuppression` and
  `autoGainControl` all explicitly `false`, mono. The app reads back `track.getSettings()` and shows
  a warning when the browser overrode any of them. Sample rate, channel count, FFT size and bin
  width are on screen under *audio diagnostics*.
- **Analysis:** one `AnalyserNode`, `fftSize` 16384, `smoothingTimeConstant` 0, so nothing is
  averaged or smeared before measurement. At 48 kHz that is a 2.93 Hz bin width.
- **Relative signal index (0–100).** You capture a noise floor for 3 seconds; after that the index
  shows how far the 100–2000 Hz band power sits above that floor, on a dB scale, with +30 dB
  reaching 100. Raw dBFS is shown next to it. **This is a relative index. It is not a leak rate,
  not a pressure, and not calibrated.**
- **Reset / baseline (`ريست`).** Stand in a quiet spot with the sensor away from the leak, press
  reset: the app records the room's noise floor for 3 seconds **bin by bin** and stores it. After
  that the spectrum switches to live-minus-baseline, so anything constant in the room (fan, pump,
  street rumble, mains hum) sits on the zero line and only what changed stands up. The baseline is
  kept in local storage, the card says plainly whether one is set and when it was taken, and
  *مسح الأرضية* clears it to start again.
- **Leak likelihood (0–100), an estimate.** Built from three signals: how far the 100–2000 Hz band
  power sits above the stored baseline (weight 0.45), how far the upper part of that band, 400–2000
  Hz, sits above it (0.35) — a leak's hiss reaches up there while footsteps, a door or a pump mostly
  do not — and how steady the excess is over the last two seconds instead of spiking (halves the
  score at worst). Below the baseline it reads 0 however steady the signal is,
  and mains hum that towers over the bands is discounted. The number is labelled on screen as an
  estimate from the phone microphone, never a measurement, and its three parts are shown under it so
  the number can be argued with.
- **Band bars** for 100–200, 200–400, 400–800, 800–1200 and 1200–2000 Hz, plus a live spectrum to
  2500 Hz. The 50 Hz mains region is marked so hum can be seen and explained.
- **Drift check.** Re-measure the floor on demand; if it moved more than 6 dB the app warns, because
  that is the signature of the phone's automatic gain control fighting the measurement (or the
  sensor or cable moving). Every number after that point is unreliable until a new floor is adopted.
- **Position log.** Type a position in cm, press capture: the app records 3 seconds and takes the
  median. Repeat along the pipe, then it plots level against position, fits the extremum and reports
  the estimated leak position with a 95% interval from a residual bootstrap, the raw points, the
  fitted curve and the residuals.
- **Export:** CSV of the log, PNG of the plot (white background, for the poster).
- **Show mode:** fullscreen big index, bar and band bars for filming.
- **Installable and offline:** manifest, service worker, icons, works from the home screen.
  Arabic interface with English technical labels.

## About the "minimum"

Level versus position is fitted for whichever extremum the data actually shows, and the app says
which one it is. With a contact sensor on the pipe the leak noise is **loudest closest to the leak**,
so the expected signature is a **peak** at the leak position. A minimum is also supported (the same
fit with the opposite sign) for the case where the reading dips instead, but the app never assumes
one: it reports `peak` or `minimum` from the sign of the fit, and warns when the two models disagree.

## Verification (no microphone needed)

`dsp.test.mjs` generates signals of known frequency and amplitude, runs them through the same
analysis functions the app uses, and checks the results:

```bash
node dsp.test.mjs      # 35/35 checks pass
```

It checks: each tone lights the right band with >15 dB margin; the index moves 33/67/100 for
+10/+20/+30 dB above the floor; the floor capture ignores a loud knock (median); the drift check
passes a 3 dB change and warns on 9 dB; the position fit recovers known extrema at 18, 37 and 52 cm
within 1 cm with a 95% interval that covers the truth; a monotonic profile, a flat profile, three
points and repeated positions are all refused rather than given a number; the same noise as the
baseline reads about 0 dB above it while a tone that was not there at reset reads +21 dB; and the
likelihood scores 0 below the baseline, 80 for a steady broadband excess, 45 for the same excess
arriving in spikes, and 14 for mains hum alone.

`?selftest=1` on the live app runs the same idea inside the browser against a real `AnalyserNode`
fed by a generated tone (silent, nothing reaches the speaker) and prints a pass/fail table.

## Files

| File | What it does |
|---|---|
| `index.html` | The page and layout |
| `app.js` | Capture, rendering, baseline/reset, likelihood, log, fit, exports, show mode |
| `dsp.js` | Band power, floor/median, drift, baseline subtraction, likelihood, curve fitting (shared with the tests) |
| `selftest.js` | In-browser synthetic-tone self test |
| `styles.css` | Look and colours, phone first |
| `sw.js`, `manifest.webmanifest`, `icon-*.png` | Installable + offline |
| `dsp.test.mjs` | Node verification with synthetic signals |

## Install on the phone

Open the link in Chrome on Android → menu → **Install app** (or *Add to Home screen*). It opens
standalone and works offline after the first visit.

## Limits, stated plainly

- No absolute calibration: the app cannot report pascals, dB SPL, leak rate or distance-to-leak in
  metres. Every number is relative to the floor captured on that phone, with that cable, in that room.
- The leak likelihood is a heuristic score, not a probability in any statistical sense and not a
  measurement. It was built and checked on synthetic signals, not against a known leak on a real
  pipe: the weights (0.45 / 0.35 / stability) are a design choice, not a calibration. It says "this
  looks more like a leak than the quiet room did", nothing stronger. A hiss from a fitting, a
  pump switching on, or someone walking can raise it; a leak that is quieter than the room at reset
  time will not.
- The baseline is only as good as the moment it was taken. If the room, the cable or the phone's
  gain changes afterwards, the subtracted spectrum and the likelihood are wrong: the drift check
  exists to catch that, and a new reset fixes it.
- A phone's mic input is not a measurement microphone. Automatic gain control, a shared headset jack
  and the phone's own filtering can all change the level. The drift check exists to catch that.
- The position estimate assumes the level falls off reasonably evenly either side of the leak and
  that the pipe is roughly uniform. A branch, a fitting, a bend or a second leak breaks that.
