/* =============================================================
   SAFE CS Vitals Monitor
   -------------------------------------------------------------
   HOW IT WORKS
   1. Each scenario lists TARGET vitals over time ("phases").
   2. Medications add temporary changes on top of those targets.
   3. The CURRENT vitals drift smoothly toward the target.
   4. The numbers, waveforms and beeps all come from CURRENT.

   To change the simulation, edit the SETTINGS sections below.
   All numbers are placeholders: check them with your clinical
   advisors.
   ============================================================= */


/* ---------------- SETTINGS: scenarios ----------------
   "at" = seconds after the start when that phase begins.
   sys/dia = blood pressure, hr = heart rate, spo2 = oxygen %.  */
const SCENARIOS = {
  normal: {
    label: 'Normal',
    phases: [
      { at: 0,   sys: 118, dia: 72,  hr: 82,  spo2: 99 },
    ],
  },
  hypotension: {
    label: 'Hypotension',
    phases: [
      { at: 0,   sys: 122, dia: 76,  hr: 84,  spo2: 99 },  // right after the spinal
      { at: 180, sys: 84,  dia: 46,  hr: 112, spo2: 97 },  // drop starts at 3 min
    ],
  },
  hypertension: {
    label: 'Hypertension',
    phases: [
      { at: 0,   sys: 164, dia: 106, hr: 96,  spo2: 98 },
    ],
  },
};


/* ---------------- SETTINGS: medications ----------------
   Each press of a button = one dose.
   onset    = seconds before it starts working
   duration = seconds it keeps working
   sys/dia/hr = how much it changes the vitals (+ up, - down)
   Doses add together. To add a drug, copy a line and edit it;
   a button for it appears automatically.                     */
const MEDS = {
  phenylephrine: { label: 'Phenylephrine', onset: 30,  duration: 600,  sys: +30, dia: +18, hr: -12 },
  ephedrine:     { label: 'Ephedrine',     onset: 60,  duration: 900,  sys: +22, dia: +12, hr: +14 },
  labetalol:     { label: 'Labetalol',     onset: 180, duration: 3600, sys: -35, dia: -20, hr: -14 },
};


/* ---------------- SETTINGS: other ---------------- */
const DRIFT_SPEED = 0.04;      // how fast vitals approach the target (0.04 ≈ 63% of the way in 25 s)
const NIBP_MEASURE_TIME = 15;  // seconds the cuff "measures" before showing a reading
const SWEEP_SECONDS = 6;       // seconds of waveform shown across the screen

// Alarm limits: the box flashes red outside these
const ALARMS = {
  hrLow: 50, hrHigh: 120,
  spo2Low: 92,
  sysLow: 90, sysHigh: 160,
  mapLow: 65,
};


/* =============================================================
   You shouldn't need to change anything below here to adjust
   the simulation, but feel free to explore.
   ============================================================= */

/* ---------------- State (what's going on right now) ---------------- */
let scenarioKey = null;   // which scenario is running
let wasRandom = false;    // was it picked by "Random"?
let running = false;
let startTime = 0;        // when the scenario started (ms)
let lastFrame = 0;

let current = {};         // what the vitals are right now
let target = {};          // what the vitals are heading toward
let activeDoses = [];     // medications given: { med, givenAt }
let eventLog = [];        // for the debrief screen

let nibpInterval = 60;
let nextNibpAt = 0;
let nibpMeasuringUntil = null;   // null = not measuring
let lastNumbersAt = -10;
let spo2Turn = false;

let muted = false;
let audioCtx = null;
let wakeLock = null;


/* ---------------- Small helpers ---------------- */
const $ = (id) => document.getElementById(id);

function elapsed() {                       // seconds since the start
  return (performance.now() - startTime) / 1000;
}
function fmtTime(s) {                      // 125 -> "02:05"
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}
function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}
function jitter(v, amount) {               // small random wobble
  return v + (Math.random() - 0.5) * 2 * amount;
}
function logEvent(text) {
  eventLog.push({ t: running ? elapsed() : 0, text });
}
function showScreen(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = (s.id !== id);
}


/* =============================================================
   1. TARGET → CURRENT  (the core idea)
   ============================================================= */

// Works out where the vitals should be heading at time t
function computeTarget(t) {
  // a) start from the scenario's current phase
  const phases = SCENARIOS[scenarioKey].phases;
  let base = phases[0];
  for (const p of phases) {
    if (t >= p.at) base = p;
  }
  const tgt = { sys: base.sys, dia: base.dia, hr: base.hr, spo2: base.spo2 };

  // b) forget doses that have worn off
  activeDoses = activeDoses.filter(d => {
    const m = MEDS[d.med];
    return t < d.givenAt + m.onset + m.duration;
  });

  // c) add the effect of doses that have kicked in
  for (const d of activeDoses) {
    const m = MEDS[d.med];
    if (t >= d.givenAt + m.onset) {
      tgt.sys += m.sys;
      tgt.dia += m.dia;
      tgt.hr  += m.hr;
    }
  }

  // d) keep everything in a believable range
  tgt.sys  = clamp(tgt.sys, 50, 230);
  tgt.dia  = clamp(tgt.dia, 25, 140);
  tgt.hr   = clamp(tgt.hr, 35, 180);
  tgt.spo2 = clamp(tgt.spo2, 70, 100);
  return tgt;
}

// Moves CURRENT a little closer to TARGET. dt = seconds since last call.
function drift(dt) {
  const fraction = 1 - Math.exp(-DRIFT_SPEED * dt);
  for (const key in target) {
    current[key] += (target[key] - current[key]) * fraction;
  }
}


/* =============================================================
   2. Starting and ending a scenario
   ============================================================= */
function startScenario(choice) {
  wasRandom = (choice === 'random');
  if (wasRandom) {
    const keys = Object.keys(SCENARIOS);
    scenarioKey = keys[Math.floor(Math.random() * keys.length)];
  } else {
    scenarioKey = choice;
  }

  // reset everything
  nibpInterval = Number($('nibp-interval').value);
  activeDoses = [];
  eventLog = [];
  const first = SCENARIOS[scenarioKey].phases[0];
  current = { sys: first.sys, dia: first.dia, hr: first.hr, spo2: first.spo2 };
  target = { ...current };
  nextNibpAt = 0;
  nibpMeasuringUntil = null;
  lastNumbersAt = -10;
  $('nibp').textContent = '--/--';
  $('map').textContent = '--';
  $('nibp-status').textContent = '';
  for (const id of ['hr-box', 'spo2-box', 'nibp-box']) $(id).classList.remove('alarm');

  $('scenario-label').textContent = wasRandom ? 'Scenario: hidden' : SCENARIOS[scenarioKey].label;

  showScreen('monitor');
  setupAudio();
  requestWakeLock();
  goFullscreen();
  sizeCanvases();
  resetWaves();

  startTime = performance.now();
  lastFrame = startTime;
  running = true;
  logEvent('Started: ' + (wasRandom ? 'Random' : SCENARIOS[scenarioKey].label));
  requestAnimationFrame(frame);
}

function endScenario() {
  if (!confirm('End this scenario and go to the debrief?')) return;
  logEvent('Scenario ended');
  running = false;
  releaseWakeLock();
  if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});

  $('debrief-scenario').textContent =
    SCENARIOS[scenarioKey].label + (wasRandom ? ' (chosen at random)' : '');

  const list = $('event-log');
  list.innerHTML = '';
  for (const e of eventLog) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="time">${fmtTime(e.t)}</span>`;
    li.append(e.text);
    list.appendChild(li);
  }
  showScreen('debrief');
}


/* =============================================================
   3. The main loop: runs ~60 times per second
   ============================================================= */
function frame(now) {
  if (!running) return;
  const dt = (now - lastFrame) / 1000;
  lastFrame = now;
  const t = elapsed();

  target = computeTarget(t);
  drift(dt);

  updateNumbers(t);
  updateNibp(t);
  $('clock').textContent = fmtTime(t);
  drawWaves(Math.min(dt, 0.1));   // cap so a paused tab doesn't draw a huge jump

  requestAnimationFrame(frame);
}


/* =============================================================
   4. Numbers on the right
   ============================================================= */
function updateNumbers(t) {
  if (t - lastNumbersAt < 1) return;   // refresh once per second
  lastNumbersAt = t;

  const hr = Math.round(jitter(current.hr, 1.5));
  $('hr').textContent = hr;
  $('hr-box').classList.toggle('alarm', hr < ALARMS.hrLow || hr > ALARMS.hrHigh);

  spo2Turn = !spo2Turn;                // SpO2 refreshes every 2 seconds
  if (spo2Turn) {
    const spo2 = clamp(Math.round(jitter(current.spo2, 0.6)), 0, 100);
    $('spo2').textContent = spo2;
    $('spo2-box').classList.toggle('alarm', spo2 < ALARMS.spo2Low);
  }
}

// Blood pressure only updates when the "cuff" cycles, like a real monitor
function startNibp() {
  if (nibpMeasuringUntil !== null) return;   // already measuring
  nibpMeasuringUntil = elapsed() + NIBP_MEASURE_TIME;
  $('nibp-status').textContent = 'measuring…';
}

function updateNibp(t) {
  if (nibpMeasuringUntil === null && t >= nextNibpAt) startNibp();

  if (nibpMeasuringUntil !== null && t >= nibpMeasuringUntil) {
    const sys = Math.round(jitter(current.sys, 3));
    const dia = Math.round(jitter(current.dia, 2));
    const map = Math.round((sys + 2 * dia) / 3);
    $('nibp').textContent = sys + '/' + dia;
    $('map').textContent = map;
    $('nibp-status').textContent = '@ ' + fmtTime(t);
    $('nibp-box').classList.toggle('alarm',
      sys < ALARMS.sysLow || sys > ALARMS.sysHigh || map < ALARMS.mapLow);
    logEvent(`NIBP ${sys}/${dia} (MAP ${map}), HR ${Math.round(current.hr)}`);

    nibpMeasuringUntil = null;
    nextNibpAt = t + nibpInterval;
  }
}


/* =============================================================
   5. Medications
   ============================================================= */
function giveMed(key) {
  const t = elapsed();
  activeDoses.push({ med: key, givenAt: t });
  logEvent(MEDS[key].label + ' given');
  showToast(MEDS[key].label + ' given at ' + fmtTime(t));
}

// make one button per medication in MEDS
for (const [key, med] of Object.entries(MEDS)) {
  const btn = document.createElement('button');
  btn.className = 'med';
  btn.textContent = med.label;
  btn.addEventListener('click', () => giveMed(key));
  $('controls').insertBefore(btn, $('cycle-btn'));
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
}


/* =============================================================
   6. Waveforms
   The screen "sweeps" left to right. For every pixel we work
   out the ECG and pleth value at that moment and draw a line.
   ============================================================= */
const waves = {
  ecg:   { canvas: $('ecg-canvas'),   color: '#3dff6e' },
  pleth: { canvas: $('pleth-canvas'), color: '#3fd8ff' },
};
let sweepX = 0;        // where the drawing "pen" is
let pxCarry = 0;       // leftover fraction of a pixel
let waveTime = 0;      // seconds of waveform drawn so far
let prevBeat, lastBeat, nextBeat;   // times of heartbeats (R waves)

function sizeCanvases() {
  const dpr = window.devicePixelRatio || 1;   // sharp lines on high-res screens
  for (const w of Object.values(waves)) {
    const r = w.canvas.getBoundingClientRect();
    w.canvas.width = Math.round(r.width * dpr);
    w.canvas.height = Math.round(r.height * dpr);
    w.ctx = w.canvas.getContext('2d');
    w.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    w.width = r.width;
    w.height = r.height;
    w.lastY = null;
  }
  sweepX = 0;
}

function resetWaves() {
  waveTime = 0;
  pxCarry = 0;
  prevBeat = -1.3;
  lastBeat = -0.5;
  nextBeat = 0.3;
}

// bell-shaped bump used to build the waves
function bump(x, center, width) {
  return Math.exp(-((x - center) ** 2) / (2 * width * width));
}

// ECG (lead II style): P, QRS and T waves around each heartbeat
function ecgValue(tw) {
  const since = tw - lastBeat;   // seconds since the last R wave
  const until = nextBeat - tw;   // seconds until the next R wave
  return 0.12 * bump(until, 0.17, 0.025)    // P wave
       - 0.10 * bump(until, 0.035, 0.008)   // Q
       + 1.00 * bump(until, 0, 0.011)       // R (going up)
       + 1.00 * bump(since, 0, 0.011)       // R (coming down)
       - 0.22 * bump(since, 0.035, 0.010)   // S
       + 0.28 * bump(since, 0.26, 0.05)     // T wave
       + (Math.random() - 0.5) * 0.015;     // a little electrical noise
}

// Pleth: the pulse reaches the finger ~0.2 s after the R wave.
// It gets smaller when blood pressure (MAP) is low.
function plethValue(tw) {
  const delay = 0.22;
  let tp = tw - lastBeat - delay;
  if (tp < 0) tp = tw - prevBeat - delay;
  const map = (current.sys + 2 * current.dia) / 3;
  const size = clamp(map / 90, 0.35, 1.15);
  const width = tp < 0.12 ? 0.045 : 0.11;       // quick rise, slower fall
  return size * (bump(tp, 0.12, width) + 0.25 * bump(tp, 0.36, 0.06));  // + dicrotic notch bump
}

// Called when waveform time passes a heartbeat
function advanceBeats(tw) {
  while (tw >= nextBeat) {
    prevBeat = lastBeat;
    lastBeat = nextBeat;
    const interval = 60 / clamp(current.hr, 30, 200);
    nextBeat = lastBeat + jitter(interval, interval * 0.03);   // tiny beat-to-beat variation
    onBeat();
  }
}

function onBeat() {
  beep();
  const heart = $('heart');
  heart.classList.add('beat');
  setTimeout(() => heart.classList.remove('beat'), 120);
}

function drawWaves(dt) {
  const width = waves.ecg.width;
  if (!width) return;
  const pxPerSec = width / SWEEP_SECONDS;
  pxCarry += dt * pxPerSec;
  const steps = Math.floor(pxCarry);
  pxCarry -= steps;

  for (let i = 0; i < steps; i++) {
    waveTime += 1 / pxPerSec;
    advanceBeats(waveTime);

    sweepX += 1;
    if (sweepX > width) {                  // wrap back to the left edge
      sweepX = 0;
      waves.ecg.lastY = null;
      waves.pleth.lastY = null;
    }

    const e = waves.ecg, p = waves.pleth;
    plot(e, e.height * 0.62 - ecgValue(waveTime) * e.height * 0.5);
    plot(p, p.height * 0.9 - (plethValue(waveTime) / 1.3) * p.height * 0.8);
  }
}

function plot(w, y) {
  const ctx = w.ctx;
  ctx.clearRect(sweepX, 0, 14, w.height);   // erase a gap just ahead of the pen
  if (w.lastY !== null) {
    ctx.strokeStyle = w.color;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(sweepX - 1, w.lastY);
    ctx.lineTo(sweepX, y);
    ctx.stroke();
  }
  w.lastY = y;
}


/* =============================================================
   7. Sound: pulse-ox beep (pitch drops as SpO2 drops)
   ============================================================= */
function setupAudio() {
  // browsers only allow sound after the user taps something,
  // which is why this runs when a scenario button is pressed
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
}

function beep() {
  if (muted || !audioCtx) return;
  const freq = 440 + (clamp(current.spo2, 80, 100) - 80) * 22;  // 100% → 880 Hz, 90% → 660 Hz
  const now = audioCtx.currentTime;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.25, now + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
  osc.connect(gain).connect(audioCtx.destination);
  osc.start(now);
  osc.stop(now + 0.13);
}


/* =============================================================
   8. Phone extras: keep screen on, full screen
   ============================================================= */
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch (err) { /* not supported or not allowed: ignore */ }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
// the screen lock is dropped when you switch apps, so ask again on return
document.addEventListener('visibilitychange', () => {
  if (running && document.visibilityState === 'visible') requestWakeLock();
});

function goFullscreen() {
  const el = document.documentElement;
  if (el.requestFullscreen) el.requestFullscreen().catch(() => {});   // iPhones ignore this
}

// redraw sizes when the device rotates or the window changes
window.addEventListener('resize', () => { if (running) sizeCanvases(); });


/* =============================================================
   9. Hook up the buttons
   ============================================================= */
for (const btn of document.querySelectorAll('[data-scenario]')) {
  btn.addEventListener('click', () => startScenario(btn.dataset.scenario));
}
$('cycle-btn').addEventListener('click', () => { startNibp(); logEvent('NIBP cycled manually'); });
$('end-btn').addEventListener('click', endScenario);
$('menu-btn').addEventListener('click', () => showScreen('menu'));
$('mute-btn').addEventListener('click', () => {
  muted = !muted;
  $('mute-btn').textContent = muted ? '🔇' : '🔊';
});
