// Pure parameter-envelope curve evaluation. All curve output is clamped to 0..1.
// Envelope keyframes are normalized; callers map 0..1 to the parameter range.

export const ENVELOPE_CURVE_TYPES = [
  'linear',
  'quadratic',
  'sine',
  'circular',
  'exponential',
  'elastic',
  'back',
  'bounce',
  'hold',
];

export const ENVELOPE_EASINGS = ['in', 'out', 'inout'];

export const DEFAULT_ENVELOPE_SNAP = '4/4';

export const clamp01 = (v) => {
  if (v === Infinity) return 1;
  if (v === -Infinity) return 0;
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
};

const clampRange = (v, lo, hi) => {
  if (!Number.isFinite(v)) return Number.isFinite(lo) ? lo : 0;
  const a = Number.isFinite(lo) ? lo : 0;
  const b = Number.isFinite(hi) ? hi : 1;
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), v));
};

// Standard easing formulas, clamped at the end. "No overshoot" means output can
// never leave 0..1; elastic/back/bounce may internally recoil but clamp on output.
export function easeEnvelope(t, curve = 'linear', ease = 'inout') {
  const x = clamp01(t);
  const kind = curve || 'linear';
  const mode = ease || 'inout';

  if (kind === 'hold') return 0; // step handled at segment level
  if (kind === 'linear') return x;

  const easeIn = () => {
    switch (kind) {
      case 'quadratic': return x * x;
      case 'sine': return 1 - Math.cos((x * Math.PI) / 2);
      case 'circular': return 1 - Math.sqrt(1 - x * x);
      case 'exponential': return x === 0 ? 0 : Math.pow(2, 10 * (x - 1));
      case 'elastic': {
        const c4 = (2 * Math.PI) / 3;
        if (x === 0 || x === 1) return x;
        return -Math.pow(2, 10 * x - 10) * Math.sin((x * 10 - 10.75) * c4);
      }
      case 'back': {
        const c1 = 1.70158;
        const c3 = c1 + 1;
        return c3 * x * x * x - c1 * x * x;
      }
      case 'bounce': return 1 - bounceOut(1 - x);
      default: return x;
    }
  };

  const easeOut = () => {
    switch (kind) {
      case 'quadratic': return 1 - (1 - x) * (1 - x);
      case 'sine': return Math.sin((x * Math.PI) / 2);
      case 'circular': return Math.sqrt(1 - (x - 1) * (x - 1));
      case 'exponential': return x === 1 ? 1 : 1 - Math.pow(2, -10 * x);
      case 'elastic': {
        const c4 = (2 * Math.PI) / 3;
        if (x === 0 || x === 1) return x;
        return Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * c4) + 1;
      }
      case 'back': {
        const c1 = 1.70158;
        const c3 = c1 + 1;
        return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
      }
      case 'bounce': return bounceOut(x);
      default: return x;
    }
  };

  if (mode === 'in') return clamp01(easeIn());
  if (mode === 'out') return clamp01(easeOut());

  // inout: ease in first half, ease out second half. Build from clamped easeIn/Out.
  if (x < 0.5) {
    // easeIn(2x)/2 for symmetric curves; approximate using easeIn at half then scale.
    const inVal = easeInAt(x * 2, kind);
    return clamp01(inVal * 0.5);
  }
  const outVal = easeOutAt((x - 0.5) * 2, kind);
  return clamp01(0.5 + outVal * 0.5);
}

function easeInAt(x, kind) {
  // helper for inout without recursion
  switch (kind) {
    case 'quadratic': return x * x;
    case 'sine': return 1 - Math.cos((x * Math.PI) / 2);
    case 'circular': return 1 - Math.sqrt(1 - x * x);
    case 'exponential': return x === 0 ? 0 : Math.pow(2, 10 * (x - 1));
    case 'elastic': { const c4 = (2 * Math.PI) / 3; if (x === 0 || x === 1) return x; return -Math.pow(2, 10 * x - 10) * Math.sin((x * 10 - 10.75) * c4); }
    case 'back': { const c1 = 1.70158; const c3 = c1 + 1; return c3 * x * x * x - c1 * x * x; }
    case 'bounce': return 1 - bounceOut(1 - x);
    default: return x;
  }
}
function easeOutAt(x, kind) {
  switch (kind) {
    case 'quadratic': return 1 - (1 - x) * (1 - x);
    case 'sine': return Math.sin((x * Math.PI) / 2);
    case 'circular': return Math.sqrt(1 - (x - 1) * (x - 1));
    case 'exponential': return x === 1 ? 1 : 1 - Math.pow(2, -10 * x);
    case 'elastic': { const c4 = (2 * Math.PI) / 3; if (x === 0 || x === 1) return x; return Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * c4) + 1; }
    case 'back': { const c1 = 1.70158; const c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); }
    case 'bounce': return bounceOut(x);
    default: return x;
  }
}

function bounceOut(x) {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75;
  if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375;
  return n1 * (x -= 2.625 / d1) * x + 0.984375;
}

// snapStepFor maps snap names to phase step in 0..1. '4/4' default = quarter-beat in a 4/4 bar -> 1/16 step.
export function snapStepFor(snap) {
  if (snap == null || snap === false || snap === 'off' || snap === 'none') return 0;
  if (typeof snap === 'number') return Number.isFinite(snap) && snap > 0 ? snap : 0;
  const s = String(snap);
  switch (s) {
    case '4/4': return 0.25; // 4/4 bar, snap to beats in bar
    case '1/4': return 0.25;
    case '1/2': return 0.5;
    case '1': return 1;
    case 'bar': return 1;
    case '2bar': return 1;
    case '4bar': return 1;
    case '4to4': return 0.25;
    default: return 0.25;
  }
}

export function snapPhase(phase, snap = DEFAULT_ENVELOPE_SNAP) {
  const step = snapStepFor(snap);
  const p = clamp01(phase);
  if (step <= 0) return p;
  // Keep endpoints exact; snap interior to grid.
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  return clamp01(Math.round(p / step) * step);
}

function keyframePhase(k) { return Number(k?.phase ?? k?.t ?? 0); }
function keyframeValue(k) { return clamp01(Number(k?.value ?? k?.v ?? 0)); }

export function normalizeEnvelopeKeyframes(keyframes) {
  const src = Array.isArray(keyframes) && keyframes.length ? keyframes : [{ phase: 0, value: 0 }, { phase: 1, value: 1 }];
  return src
    .map((k) => ({
      phase: clamp01(keyframePhase(k)),
      value: keyframeValue(k),
      curve: k?.curve || k?.easing || 'linear',
      ease: k?.ease || k?.easeMode || 'inout',
    }))
    .sort((a, b) => a.phase - b.phase);
}

export function evaluateEnvelope(envelope, phase) {
  const env = envelope || {};
  const pts = normalizeEnvelopeKeyframes(env.keyframes || env.points);
  const p = clamp01(Number.isFinite(phase) ? phase : 0);
  if (pts.length === 0) return 0;
  if (pts.length === 1) return clamp01(pts[0].value);
  if (p <= pts[0].phase) return clamp01(pts[0].value);
  if (p >= pts[pts.length - 1].phase) return clamp01(pts[pts.length - 1].value);

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (p >= a.phase && p <= b.phase) {
      if (p === b.phase) return clamp01(b.value);
      if (a.curve === 'hold') return clamp01(a.value); // hold until next keyframe
      const span = Math.max(1e-6, b.phase - a.phase);
      const local = clamp01((p - a.phase) / span);
      const eased = easeEnvelope(local, a.curve, a.ease);
      return clamp01(a.value + (b.value - a.value) * eased);
    }
  }
  return clamp01(pts[pts.length - 1].value);
}

export function mapEnvelopeToRange(normalized, range, fallback = 0) {
  const v = clamp01(normalized);
  if (range && Array.isArray(range) && range.length === 2) {
    const lo = Number(range[0]);
    const hi = Number(range[1]);
    const out = (Number.isFinite(lo) ? lo : 0) + ((Number.isFinite(hi) ? hi : 1) - (Number.isFinite(lo) ? lo : 0)) * v;
    return clampRange(out, Number.isFinite(lo) ? lo : 0, Number.isFinite(hi) ? hi : 1);
  }
  return Number.isFinite(fallback) ? fallback : 0;
}

export function isEnvelopeEnabled(settings) {
  return !!(settings && settings.envelope && settings.envelope.enabled);
}

// Envelope OR quantize: when envelope is enabled, quantize snapping is ignored.
export function shouldUseQuantize(settings) {
  return !isEnvelopeEnabled(settings);
}

// --- Presets ---------------------------------------------------------------

const kf = (phase, value, curve = 'linear', ease = 'inout') => ({ phase, value, curve, ease });

function makeNoise(count = 16, seed = 12345) {
  let s = seed >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0xffffffff; };
  const out = [];
  for (let i = 0; i < count; i++) out.push(kf(i / count, clamp01(rnd()), 'hold'));
  out.push(kf(1, out[0].value, 'hold'));
  return out;
}

export const ENVELOPE_PRESETS = [
  { id: 'default-linear', name: 'Default Linear', snap: '4/4', keyframes: [kf(0, 0), kf(1, 1)] },
  {
    id: '4-to-the-floor', name: '4 to the Floor', snap: '4/4',
    keyframes: [kf(0, 1, 'quadratic', 'out'), kf(0.24, 0, 'hold'), kf(0.25, 1, 'quadratic', 'out'), kf(0.49, 0, 'hold'), kf(0.5, 1, 'quadratic', 'out'), kf(0.74, 0, 'hold'), kf(0.75, 1, 'quadratic', 'out'), kf(1, 0, 'hold')],
  },
  {
    id: 'fasd', name: 'FASD', snap: '4/4',
    keyframes: [kf(0, 0, 'quadratic', 'out'), kf(0.125, 1), kf(0.5, 1, 'quadratic', 'out'), kf(0.625, 0.5, 'sine', 'inout'), kf(0.75, 1, 'quadratic', 'out'), kf(1, 0, 'sine', 'inout')],
  },
  {
    id: 'digital-saw-pwm', name: 'Digital/Saw/PWM', snap: '4/4',
    keyframes: [kf(0, 1, 'hold'), kf(0.125, 0, 'hold'), kf(0.25, 1, 'hold'), kf(0.375, 0, 'hold'), kf(0.5, 1, 'hold'), kf(0.625, 0, 'hold'), kf(0.75, 1, 'hold'), kf(0.875, 0, 'hold'), kf(1, 0, 'hold')],
  },
  { id: 'easyease', name: 'EasyEase', snap: '4/4', keyframes: [kf(0, 0, 'sine', 'inout'), kf(1, 1, 'sine', 'inout')] },
  {
    id: 'jaws', name: 'Jaws', snap: '4/4',
    keyframes: [kf(0, 1, 'quadratic', 'out'), kf(0.24, 0, 'hold'), kf(0.25, 1, 'quadratic', 'in'), kf(0.49, 0, 'hold'), kf(0.5, 1, 'quadratic', 'out'), kf(0.74, 0, 'hold'), kf(0.75, 1, 'quadratic', 'in'), kf(1, 0, 'hold')],
  },
  { id: 'lfo', name: 'LFO', snap: '4/4', keyframes: [kf(0, 0.5, 'sine', 'inout'), kf(0.25, 1, 'sine', 'inout'), kf(0.5, 0.5, 'sine', 'inout'), kf(0.75, 0, 'sine', 'inout'), kf(1, 0.5, 'sine', 'inout')] },
  { id: 'noise', name: 'Noise', snap: '4/4', keyframes: makeNoise(16, 12345) },
  { id: 'saw', name: 'Saw', snap: '4/4', keyframes: [kf(0, 0), kf(1, 1)] },
];

export function getEnvelopePreset(id) {
  return ENVELOPE_PRESETS.find((p) => p.id === id) || null;
}
