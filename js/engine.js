// Smart Driver Safety — AI Analysis Engine
// Pure logic: no DOM, no camera. Input = face landmarks + sensor values, output = state.
// Tested by tests/run-tests.mjs (node).

export const CFG = {
  // calibration
  calibMs: 6000,            // time with a visible face needed for the personal baseline
  minCalibFrames: 20,
  minBaseEar: 0.12,         // lower = eyes were not open during calibration
  // eyes
  eyeCloseRatio: 0.70,      // EAR < baseline*0.70  -> eye closed
  eyeOpenRatio: 0.80,       // EAR > baseline*0.80  -> eye open again (hysteresis)
  minBlinkMs: 60,
  longBlinkMs: 500,         // closures 0.5-1.5 s = long (slow) blinks
  microsleepMs: 1500,       // eyes closed this long -> RED at once
  perclosWinMs: 60000,
  perclosMinMs: 10000,      // PERCLOS used in the score only after 10 s of data
  // mouth
  yawnMarAbs: 0.55,
  yawnMarAboveBase: 0.30,
  yawnMinMs: 1200,
  yawnWinMs: 300000,
  // head (deviation from the personal baseline)
  pitchDown: 0.09,
  pitchUp: 0.12,
  yawDev: 0.14,
  rollDeg: 20,
  nodMinMs: 300,
  nodMaxMs: 2500,
  nodWinMs: 300000,
  // face lost
  faceLostWarnMs: 2500,
  faceLostDangerMs: 6000,
  // sensors
  hrStaleMs: 10000,         // watch value older than this = no data
  manualHrStaleMs: 180000,  // value typed by hand is valid 3 min
  hrBaselineMs: 60000,
  gpsStaleMs: 5000,
  // scoring
  weights: { perclos: 35, eyes: 15, yawn: 20, head: 20, hr: 10 },
  levelYellow: 31,          // 0-30 low, 31-60 moderate, 61-100 high
  levelRed: 61,
  speedFrom: 40, speedTo: 120, speedBoost: 0.5,   // fatigue x up to 1.5 at high speed
  overspeedPts: 30, overspeedFull: 0.25,          // 25 % over the limit = +30
  holdDownMs: 3000,         // a level is lowered only after 3 s of calm (fewer flickers)
};

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
export const median = a => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

// MediaPipe Face Mesh indices
export const EYE_R = [33, 160, 158, 133, 153, 144];
export const EYE_L = [362, 385, 387, 263, 373, 380];

export function ear(p, i) {
  const w = dist(p[i[0]], p[i[3]]);
  return w > 0 ? (dist(p[i[1]], p[i[5]]) + dist(p[i[2]], p[i[4]])) / (2 * w) : 0;
}
export function mar(p) {
  const w = dist(p[78], p[308]);
  return w > 0 ? dist(p[13], p[14]) / w : 0;
}
// Head pose proxies from landmarks (relative to a personal baseline, so no camera model is needed)
export function headPose(p) {
  const fh = p[10], ch = p[152], ns = p[1];
  const faceH = ch.y - fh.y;
  const pitch = faceH !== 0 ? (ns.y - fh.y) / faceH : 0.5;          // grows when the head goes down
  const fw = p[454].x - p[234].x;
  const yaw = fw !== 0 ? (ns.x - p[234].x) / fw - 0.5 : 0;           // 0 = facing the camera
  const roll = Math.atan2(p[263].y - p[33].y, p[263].x - p[33].x) * 180 / Math.PI;
  return { pitch, yaw, roll };
}
const angDiff = d => ((d + 540) % 360) - 180;

const RANK = { green: 0, yellow: 1, red: 2 };

export class Engine {
  constructor(cfg = CFG) { this.cfg = cfg; this.reset(); }

  reset() {
    this.calib = { ear: [], mar: [], pitch: [], yaw: [], roll: [], ms: 0, tries: 0, warn: null };
    this.base = null;
    this.lastT = null;
    this.eyeClosed = false; this.closedSince = 0; this.microsleepFired = false;
    this.closeEvents = [];          // {t, dur}
    this.perc = [];                 // [t, dt, closed]
    this.mouthSince = 0; this.yawnLatched = false; this.yawns = [];
    this.headState = 'normal'; this.headSince = 0; this.downSince = 0; this.nods = [];
    this.faceLostSince = 0; this.drowsyAtLoss = false; this.faceSeen = false; this.lostFired = 0;
    this.hrFirstT = null; this.hrVals = []; this.hrBase = null; this.lastHrT = null;
    this.level = 'green'; this.lowerSince = 0;
    this.last = {};
  }

  get calibrated() { return !!this.base; }

  // after a pause (app in background, camera switch) forget short-term states, keep baseline and history
  resume() {
    this.lastT = null; this.eyeClosed = false; this.closedSince = 0; this.microsleepFired = false;
    this.mouthSince = 0; this.yawnLatched = false; this.headState = 'normal'; this.headSince = 0;
    this.faceLostSince = 0; this.drowsyAtLoss = false;
  }

  // input: { t (ms), lm: [{x,y}] in pixels | null, hr: {value, source, t} | null,
  //          speed: {value, source, t} | null, limit: number }
  update(input) {
    const c = this.cfg, t = input.t;
    const dt = this.lastT == null ? 0 : clamp(t - this.lastT, 0, 200);
    this.lastT = t;
    const events = [];
    const lm = input.lm;
    const st = { t, face: !!lm, events, phase: this.base ? 'run' : 'calib' };

    // ---------- sensors (heart rate, speed) ----------
    const hr = input.hr;
    const hrFresh = !!(hr && hr.value > 30 && hr.value < 220 &&
      t - hr.t <= (hr.source === 'manual' ? c.manualHrStaleMs : c.hrStaleMs));
    if (hrFresh && hr.t !== this.lastHrT) {
      this.lastHrT = hr.t;
      if (this.hrFirstT == null) this.hrFirstT = t;
      if (t - this.hrFirstT <= c.hrBaselineMs) this.hrVals.push(hr.value);
    }
    if (this.hrBase == null && this.hrFirstT != null && t - this.hrFirstT > c.hrBaselineMs && this.hrVals.length)
      this.hrBase = mean(this.hrVals);
    st.hr = hrFresh ? hr.value : null;
    st.hrSource = hr ? hr.source : null;
    st.hrBase = this.hrBase;
    st.hrDrop = hrFresh && this.hrBase ? Math.max(0, (this.hrBase - hr.value) / this.hrBase) : null;

    const sp = input.speed;
    const spFresh = !!(sp && sp.value != null && isFinite(sp.value) &&
      (sp.source === 'test' || t - sp.t <= c.gpsStaleMs));
    st.speed = spFresh ? Math.max(0, sp.value) : null;
    st.speedSource = sp ? sp.source : null;
    st.limit = input.limit > 0 ? input.limit : 0;

    // ---------- calibration ----------
    if (!this.base) {
      if (lm) {
        const e = (ear(lm, EYE_R) + ear(lm, EYE_L)) / 2, hp = headPose(lm);
        const k = this.calib;
        k.ear.push(e); k.mar.push(mar(lm)); k.pitch.push(hp.pitch); k.yaw.push(hp.yaw); k.roll.push(hp.roll);
        k.ms += dt;
        st.ear = e;
        if (k.ms >= c.calibMs && k.ear.length >= c.minCalibFrames) {
          const b = { ear: median(k.ear), mar: median(k.mar), pitch: median(k.pitch), yaw: median(k.yaw), roll: median(k.roll) };
          if (b.ear < c.minBaseEar) {
            this.calib = { ear: [], mar: [], pitch: [], yaw: [], roll: [], ms: 0, tries: k.tries + 1, warn: 'calibEyes' };
          } else {
            this.base = b; this.faceSeen = true;
            events.push({ type: 'calibrated', base: b });
          }
        }
      }
      st.calibLeft = Math.max(0, Math.ceil((c.calibMs - this.calib.ms) / 1000));
      st.calibWarn = this.calib.warn;
      st.phase = this.base ? 'run' : 'calib';
      if (!this.base) return this.finish(st, null, events);
    }

    // ---------- camera signals ----------
    const b = this.base;
    if (lm) {
      if (this.faceLostSince) events.push({ type: 'faceBack', dur: t - this.faceLostSince });
      this.faceLostSince = 0; this.lostFired = 0;
      const e = (ear(lm, EYE_R) + ear(lm, EYE_L)) / 2;
      const m = mar(lm), hp = headPose(lm);
      st.ear = e; st.mar = m;

      // mouth / yawn
      const yThr = Math.max(c.yawnMarAbs, b.mar + c.yawnMarAboveBase);
      const mouthOpen = m > yThr;
      if (mouthOpen) {
        if (!this.mouthSince) this.mouthSince = t;
        if (!this.yawnLatched && t - this.mouthSince >= c.yawnMinMs) {
          this.yawns.push(t); this.yawnLatched = true; events.push({ type: 'yawn' });
        }
      } else if (m < yThr * 0.85) { this.mouthSince = 0; this.yawnLatched = false; }
      st.mouthOpen = mouthOpen; st.yawning = this.yawnLatched;

      // eyes (hysteresis)
      if (!this.eyeClosed && e < b.ear * c.eyeCloseRatio) { this.eyeClosed = true; this.closedSince = t; }
      else if (this.eyeClosed && e > b.ear * c.eyeOpenRatio) {
        const dur = t - this.closedSince;
        if (dur >= c.minBlinkMs) this.closeEvents.push({ t, dur });
        this.eyeClosed = false; this.closedSince = 0; this.microsleepFired = false;
      }
      // a wide yawn squeezes the eyes: that time is not counted as eye closure
      const countClosed = this.eyeClosed && !mouthOpen;
      this.perc.push([t, dt, countClosed ? 1 : 0]);

      // head
      const dp = hp.pitch - b.pitch, dy = hp.yaw - b.yaw, dr = angDiff(hp.roll - b.roll);
      const hs = dp > c.pitchDown ? 'down' : dp < -c.pitchUp ? 'up' :
        Math.abs(dy) > c.yawDev ? 'turned' : Math.abs(dr) > c.rollDeg ? 'tilted' : 'normal';
      if (hs === 'down' && this.headState !== 'down') this.downSince = t;
      if (this.headState === 'down' && hs !== 'down') {
        const d = t - this.downSince;
        if (d >= c.nodMinMs && d <= c.nodMaxMs) { this.nods.push(t); events.push({ type: 'nod' }); }
      }
      if (hs !== 'normal' && this.headState === 'normal') this.headSince = t;
      this.headState = hs;
      st.head = hs; st.pitch = dp; st.yaw = dy; st.roll = dr;
    } else {
      if (!this.faceLostSince) {
        this.faceLostSince = t;
        this.drowsyAtLoss = this.eyeClosed || this.headState === 'down';
        events.push({ type: 'faceLost' });
      }
      // nothing is known about the eyes while the face is not visible
      this.eyeClosed = false; this.closedSince = 0; this.mouthSince = 0;
      this.headState = 'normal'; this.headSince = 0;
      st.head = null;
    }

    // windows
    while (this.perc.length && this.perc[0][0] < t - c.perclosWinMs) this.perc.shift();
    while (this.closeEvents.length && this.closeEvents[0].t < t - 60000) this.closeEvents.shift();
    while (this.yawns.length && this.yawns[0] < t - c.yawnWinMs) this.yawns.shift();
    while (this.nods.length && this.nods[0] < t - c.nodWinMs) this.nods.shift();

    let cov = 0, closedMs = 0;
    for (const s of this.perc) { cov += s[1]; closedMs += s[1] * s[2]; }
    st.perclos = cov > 0 ? closedMs / cov : 0;
    st.perclosCoverage = cov;
    st.eyeClosed = this.eyeClosed;
    st.closedFor = this.eyeClosed ? t - this.closedSince : 0;
    const covMin = Math.max(cov, 1000);
    st.blinkRate = Math.round(this.closeEvents.length * 60000 / Math.min(60000, covMin));
    st.longBlinks = this.closeEvents.filter(x => x.dur >= c.longBlinkMs).length;
    st.yawns = this.yawns.length;
    st.nods = this.nods.length;
    st.headFor = this.headState !== 'normal' && this.headSince ? t - this.headSince : 0;
    st.faceLostFor = this.faceLostSince ? t - this.faceLostSince : 0;

    if (st.closedFor >= c.microsleepMs && !st.mouthOpen && !this.microsleepFired) {
      this.microsleepFired = true; events.push({ type: 'microsleep' });
    }
    return this.finish(st, true, events);
  }

  finish(st, running, events) {
    const c = this.cfg, t = st.t, w = c.weights;
    let fatigue = 0, scoreA = 0, scoreB = 0;
    const reasons = [], comp = {};
    if (running) {
      const x = {
        perclos: clamp((st.perclos - 0.05) / 0.20),
        eyes: Math.max(clamp((st.closedFor - 300) / 1200), clamp(st.longBlinks / 4)),
        yawn: clamp(st.yawns / 3),
        head: Math.max(clamp((st.headFor - 1000) / 4000), clamp(st.nods / 3)),
        hr: st.hrDrop != null ? clamp(st.hrDrop / 0.15) : 0,
      };
      const q = { perclos: st.perclosCoverage >= c.perclosMinMs ? 1 : 0, eyes: 1, yawn: 1, head: 1, hr: st.hrDrop != null ? 1 : 0 };
      let num = 0, den = 0;
      for (const k in w) { num += w[k] * q[k] * x[k]; den += w[k] * q[k]; }
      fatigue = den > 0 ? 100 * num / den : 0;                        // C: quality-weighted, used for alerts
      scoreB = num;                                                    // B: fixed weights, missing data = 0
      const eyesDen = w.perclos * q.perclos + w.eyes;
      scoreA = 100 * (w.perclos * q.perclos * x.perclos + w.eyes * x.eyes) / eyesDen;  // A: eyes only
      for (const k in w) {
        comp[k] = { x: x[k], q: q[k], pts: den > 0 ? 100 * w[k] * q[k] * x[k] / den : 0 };
        if (comp[k].pts >= 3) reasons.push({ key: 'r_' + k, pts: Math.round(comp[k].pts) });
      }
    }
    // speed x fatigue
    let risk = fatigue;
    const sf = st.speed != null ? clamp((st.speed - c.speedFrom) / (c.speedTo - c.speedFrom)) : 0;
    const boost = fatigue * c.speedBoost * sf;
    if (boost >= 3) reasons.push({ key: 'r_speedFatigue', pts: Math.round(boost) });
    risk += boost;
    const over = st.speed != null && st.limit > 0 && st.speed > st.limit;
    if (over) {
      const op = c.overspeedPts * clamp((st.speed - st.limit) / (c.overspeedFull * st.limit));
      risk += op;
      reasons.push({ key: 'r_overspeed', pts: Math.round(op) });
    }
    risk = clamp(risk, 0, 100);
    reasons.sort((a, b) => b.pts - a.pts);

    // level + overrides
    let target = risk >= c.levelRed ? 'red' : risk >= c.levelYellow ? 'yellow' : 'green';
    let alert = running ? (target === 'red' ? 'a_high' : target === 'yellow' ? 'a_moderate' : 'a_low') : 'a_calib';
    const ov = [];                       // overrides, least important first
    if (over) ov.push(['yellow', 'o_overspeed']);
    if (running) {
      if (st.faceLostFor >= c.faceLostDangerMs || (this.drowsyAtLoss && st.faceLostFor >= c.faceLostWarnMs)) ov.push(['red', 'o_faceLostLong']);
      else if (st.faceLostFor >= c.faceLostWarnMs) ov.push(['yellow', 'o_faceLost']);
      if (st.closedFor >= c.microsleepMs && !st.mouthOpen) ov.push(['red', 'o_microsleep']);
    }
    for (const [lv, key] of ov) if (RANK[lv] >= RANK[target]) { target = lv; alert = key; }

    // hysteresis: raise at once, lower only after holdDownMs of calm
    const prev = this.level;
    if (RANK[target] >= RANK[prev]) { this.lowerSince = 0; this.level = target; }
    else {
      if (!this.lowerSince) this.lowerSince = t;
      if (t - this.lowerSince >= c.holdDownMs) { this.level = target; this.lowerSince = 0; }
    }
    if (this.level !== prev) events.push({ type: 'level', from: prev, to: this.level, alert, risk: Math.round(risk), reasons: reasons.slice(0, 3) });
    if (this.level !== target) {   // still holding a higher level: the cause is gone, keep a general warning
      alert = this.level === 'red' ? 'a_high' : 'a_moderate';
    }

    Object.assign(st, {
      fatigue: Math.round(fatigue), scoreA: Math.round(scoreA), scoreB: Math.round(scoreB),
      risk: Math.round(risk), level: this.level, target, alert, reasons, comp, overspeed: over,
    });
    this.last = { alert, level: this.level };
    return st;
  }
}
