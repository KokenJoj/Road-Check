// Guided test protocol: the person follows spoken/visual prompts, the app knows the
// ground truth of every segment and compares it with what the engine detected.
// Pure logic (no DOM) — tested by tests/run-tests.mjs.

// eyes: expected eye state; head: expected head state; yawn: a yawn must be found;
// yawnNeg: a yawn here is a false detection; noAlarm: any yellow/red alert here is a false alarm.
export const PROTOCOL = [
  { key: 't_normal', ms: 15000, eyes: 'open', head: 'normal', yawnNeg: true, noAlarm: true },
  { key: 't_close',  ms: 4000,  eyes: 'closed', alarm: true },
  { key: 't_open',   ms: 6000,  eyes: 'open', head: 'normal' },
  { key: 't_yawn',   ms: 5000,  yawn: true },
  { key: 't_talk',   ms: 10000, eyes: 'open', head: 'normal', yawnNeg: true, noAlarm: true },
  { key: 't_down',   ms: 5000,  head: 'abnormal' },
  { key: 't_back',   ms: 5000,  eyes: 'open', head: 'normal' },
  { key: 't_side',   ms: 4000,  head: 'abnormal' },
  { key: 't_end',    ms: 6000,  eyes: 'open', head: 'normal' },
];
export const EYE_SKIP_START = 800, HEAD_SKIP_START = 1200, SKIP_END = 200, YAWN_GRACE = 1500, BLINK_MAX = 500;

export class TestRun {
  constructor(protocol = PROTOCOL) {
    this.p = protocol; this.t0 = null; this.frames = []; this.yawnT = []; this.levelUps = [];
    this.starts = []; let s = 0; for (const g of protocol) { this.starts.push(s); s += g.ms; } this.total = s;
    this.lastLevel = 'green';
  }
  // feed every engine state; returns progress info
  step(st) {
    if (this.t0 == null) this.t0 = st.t;
    const rt = st.t - this.t0;
    let i = this.starts.findIndex((s, k) => rt >= s && rt < s + this.p[k].ms);
    const done = rt >= this.total;
    if (i < 0) i = this.p.length - 1;
    this.frames.push({ rt, seg: i, face: st.face, eyeClosed: !!st.eyeClosed, head: st.head, level: st.level });
    for (const e of st.events || []) if (e.type === 'yawn') this.yawnT.push(rt);
    const R = { green: 0, yellow: 1, red: 2 };
    if (R[st.level] > R[this.lastLevel]) this.levelUps.push({ rt, to: st.level });
    this.lastLevel = st.level;
    return { seg: i, segLeft: Math.max(0, this.starts[i] + this.p[i].ms - rt), done, progress: Math.min(1, rt / this.total) };
  }
  metrics() { return computeMetrics(this); }
}

export function confusion(tp, fp, fn, tn) {
  const n = tp + fp + fn + tn, r = (a, b) => b > 0 ? a / b : null;
  const prec = r(tp, tp + fp), rec = r(tp, tp + fn);
  return { tp, fp, fn, tn, n, acc: r(tp + tn, n), prec, rec, fpr: r(fp, fp + tn),
    f1: prec != null && rec != null && prec + rec > 0 ? 2 * prec * rec / (prec + rec) : null };
}

export function computeMetrics(run) {
  const { p, starts, frames } = run;
  let e = [0, 0, 0, 0], h = [0, 0, 0, 0];   // tp fp fn tn
  const add = (m, pred, act) => { m[pred ? (act ? 0 : 1) : (act ? 2 : 3)]++; };
  // natural blinks (< 0.5 s) during "eyes open" steps are real closures, not detector errors: mark them
  const blink = new Array(frames.length).fill(false);
  for (let i = 0; i < frames.length;) {
    if (!frames[i].eyeClosed) { i++; continue; }
    let j = i; while (j + 1 < frames.length && frames[j + 1].eyeClosed) j++;
    const dur = (frames[Math.min(j + 1, frames.length - 1)].rt) - frames[i].rt;
    if (dur < BLINK_MAX) for (let k = i; k <= j; k++) blink[k] = true;
    i = j + 1;
  }
  let faceN = 0;
  frames.forEach((f, idx) => {
    if (f.face) faceN++;
    const g = p[f.seg], st = f.rt - starts[f.seg];
    if (!f.face || st > g.ms - SKIP_END) return;
    if (g.eyes && st >= EYE_SKIP_START && !(g.eyes === 'open' && blink[idx])) add(e, f.eyeClosed, g.eyes === 'closed');
    if (g.head && st >= HEAD_SKIP_START) add(h, f.head && f.head !== 'normal', g.head === 'abnormal');
  });
  let yawnPos = 0, yawnHit = 0, yawnFP = 0, negMs = 0, falseAlarms = 0, latency = [];
  p.forEach((g, k) => {
    const a = starts[k], b = a + g.ms;
    if (g.yawn) { yawnPos++; if (run.yawnT.some(x => x >= a && x <= b + YAWN_GRACE)) yawnHit++; }
    if (g.yawnNeg) yawnFP += run.yawnT.filter(x => x >= a && x < b).length;
    if (g.noAlarm) { negMs += g.ms; falseAlarms += run.levelUps.filter(x => x.rt >= a && x.rt < b).length; }
    if (g.alarm) {
      const hit = frames.find(f => f.rt >= a && f.rt <= b + 2000 && f.level === 'red');
      latency.push(hit ? hit.rt - a : null);
    }
  });
  const dur = frames.length > 1 ? frames[frames.length - 1].rt - frames[0].rt : 0;
  return {
    eyes: confusion(...e), head: confusion(...h),
    yawn: { found: yawnHit, total: yawnPos, falsePos: yawnFP },
    falseAlarms, negMinutes: negMs / 60000,
    alarmLatencyMs: latency.length ? latency[0] : null,
    fps: dur > 0 ? (frames.length - 1) * 1000 / dur : null,
    faceRate: frames.length ? faceN / frames.length : null,
    frames: frames.length, durationMs: dur,
  };
}

// combine many runs into one table (sums of confusion matrices)
export function aggregate(results) {
  const sum = k => { const s = [0, 0, 0, 0]; for (const r of results) { const m = r.metrics[k]; s[0] += m.tp; s[1] += m.fp; s[2] += m.fn; s[3] += m.tn; } return confusion(...s); };
  const lat = results.map(r => r.metrics.alarmLatencyMs).filter(x => x != null);
  const fps = results.map(r => r.metrics.fps).filter(x => x != null);
  const y = results.reduce((a, r) => ({ found: a.found + r.metrics.yawn.found, total: a.total + r.metrics.yawn.total, fp: a.fp + r.metrics.yawn.falsePos }), { found: 0, total: 0, fp: 0 });
  const fa = results.reduce((a, r) => a + r.metrics.falseAlarms, 0);
  const negMin = results.reduce((a, r) => a + r.metrics.negMinutes, 0);
  const missed = results.filter(r => r.metrics.alarmLatencyMs == null).length;
  return {
    runs: results.length, eyes: sum('eyes'), head: sum('head'), yawn: y,
    falseAlarmsPerMin: negMin > 0 ? fa / negMin : null, falseAlarms: fa,
    latencyMean: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : null,
    latencyMax: lat.length ? Math.max(...lat) : null, alarmsMissed: missed,
    fpsMean: fps.length ? fps.reduce((a, b) => a + b, 0) / fps.length : null,
  };
}
