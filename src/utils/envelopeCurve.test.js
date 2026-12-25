import { describe, it, expect } from 'vitest';
import { evaluateEnvelope, snapPhase, ENVELOPE_PRESETS, clamp01, mapEnvelopeToRange } from './envelopeCurve';
import { resolveParam } from './effects';

const env = (keyframes) => ({ enabled: true, keyframes });

describe('envelopeCurve', () => {
  it('linear interpolation clamped 0..1', () => {
    const e = env([{ phase: 0, value: 0 }, { phase: 1, value: 1 }]);
    expect(evaluateEnvelope(e, 0)).toBe(0);
    expect(evaluateEnvelope(e, 0.5)).toBe(0.5);
    expect(evaluateEnvelope(e, 1)).toBe(1);
    expect(evaluateEnvelope(e, -1)).toBe(0);
    expect(evaluateEnvelope(e, 2)).toBe(1);
  });

  it('no overshoot for elastic/back/bounce; output clamped', () => {
    for (const curve of ['elastic', 'back', 'bounce', 'quadratic', 'sine', 'circular', 'exponential']) {
      const e = env([{ phase: 0, value: 0, curve, ease: 'inout' }, { phase: 1, value: 1 }]);
      for (let i = 0; i <= 20; i++) {
        const v = evaluateEnvelope(e, i / 20);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
  });

  it('hold creates stepped segments', () => {
    const e = env([{ phase: 0, value: 0, curve: 'hold' }, { phase: 0.5, value: 1, curve: 'hold' }, { phase: 1, value: 0 }]);
    expect(evaluateEnvelope(e, 0.49)).toBe(0);
    expect(evaluateEnvelope(e, 0.5)).toBe(1);
    expect(evaluateEnvelope(e, 0.99)).toBe(1);
  });

  it('snapPhase defaults to 4/4 grid', () => {
    expect(snapPhase(0.13, '4/4')).toBe(0.25);
    expect(snapPhase(0.26, '4/4')).toBe(0.25);
    expect(snapPhase(0.01, '4/4')).toBe(0);
    expect(snapPhase(0.99, '4/4')).toBe(1);
    expect(snapPhase(0.13, 'off')).toBeCloseTo(0.13);
  });

  it('mapEnvelopeToRange clamps output', () => {
    expect(mapEnvelopeToRange(0.5, [10, 20], 0)).toBe(15);
    expect(mapEnvelopeToRange(2, [10, 20], 0)).toBe(20);
    expect(mapEnvelopeToRange(-1, [10, 20], 0)).toBe(10);
  });

  it('presets exist incl noise deterministic + lfo', () => {
    const ids = ENVELOPE_PRESETS.map(p => p.id);
    expect(ids).toContain('default-linear');
    expect(ids).toContain('4-to-the-floor');
    expect(ids).toContain('fasd');
    expect(ids).toContain('digital-saw-pwm');
    expect(ids).toContain('easyease');
    expect(ids).toContain('jaws');
    expect(ids).toContain('lfo');
    expect(ids).toContain('noise');
    expect(ids).toContain('saw');
    const noise = ENVELOPE_PRESETS.find(p => p.id === 'noise');
    expect(noise.keyframes.length).toBeGreaterThan(2);
  });

  it('clamp01 safe', () => {
    expect(clamp01(NaN)).toBe(0);
    expect(clamp01(Infinity)).toBe(1);
  });
});

describe('resolveParam + envelope', () => {
  const baseSettings = {
    syncMode: 'timeline',
    duration: 1,
    speedMultiplier: 1,
    style: 'loop',
    direction: 'forward',
    range: [0, 100],
    envelope: { enabled: true, keyframes: [{ phase: 0, value: 0 }, { phase: 0.5, value: 1 }, { phase: 1, value: 0 }] },
  };
  const ctx = { progress: 0.25, time: 0, clipDuration: 1, bpm: 120, fftLevels: { low: 0, mid: 0, high: 0 }, activationTime: 0 };

  it('applies envelope after selected sync', () => {
    // timeline speed driver -> rawProgress=0.25 -> envelope value at 0.25 -> range
    const v = resolveParam('x', 0, baseSettings, ctx);
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThanOrEqual(100);
  });

  it('envelope OR quantize: quantize ignored when envelope enabled', () => {
    const withQ = { ...baseSettings, syncMode: 'bpm', beats: 4, quantize: '4bar', progress: undefined };
    const context = { ...ctx, progress: 0.13, clipDuration: 4 };
    const noQ = { ...withQ, quantize: 'off' };
    // quantize would snap differently, but envelope path should match noQ
    expect(resolveParam('x', 0, withQ, context)).toBe(resolveParam('x', 0, noQ, context));
  });

  it('no overshoot output clamped to range', () => {
    const e = {
      ...baseSettings,
      envelope: { enabled: true, keyframes: [{ phase: 0, value: 0, curve: 'back', ease: 'inout' }, { phase: 1, value: 1 }] },
    };
    for (let i = 0; i <= 20; i++) {
      const v = resolveParam('x', 0, e, { ...ctx, progress: i / 20, clipDuration: 1 });
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });

  it('no envelope = unchanged legacy path', () => {
    const noEnv = { syncMode: 'timeline', duration: 1, style: 'loop', direction: 'forward', range: [0, 100] };
    expect(resolveParam('x', 0, noEnv, ctx)).toBe(25);
  });
});
