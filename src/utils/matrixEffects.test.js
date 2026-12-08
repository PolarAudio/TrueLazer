
import { describe, it, expect } from 'vitest';
import { contiguousGroups, applyBlocks, matrixOrder, matrixChannelSteps, matrixOutputOrder, matrixStepForm, matrixFormValue } from './matrixEffects';

describe('matrixEffects', () => {
  it('Groups: splits contiguously into N groups', () => {
    const ch = Array.from({ length: 100 }, (_, i) => i + 1);
    const groups = contiguousGroups(ch, 4);
    expect(groups).toHaveLength(4);
    expect(groups[0]).toEqual(ch.slice(0, 25));
    expect(groups[1]).toEqual(ch.slice(25, 50));
    expect(groups[3][24]).toBe(100);
  });
  it('Blocks: N neighboring channels act as one per group', () => {
    const ch = Array.from({ length: 50 }, (_, i) => i + 1);
    const blocks = applyBlocks([ch], 2)[0];
    expect(blocks).toHaveLength(25);
    expect(blocks[0]).toEqual([1, 2]);
    expect(blocks[1]).toEqual([3, 4]);
  });
  it('Order Groups -> Blocks -> Wings per group', () => {
    const ch = Array.from({ length: 10 }, (_, i) => i + 1);
    // Wings=2 pairs mirrored channels on shared steps: 1+10, 2+9, ...
    expect(matrixOrder(ch, { groupCount: 1, blockSize: 1, wingCount: 2 })).toEqual([[1, 10, 2, 9, 3, 8, 4, 7, 5, 6]]);
  });
});


describe('matrixChannelSteps', () => {
  it('100 channels in 4 groups: firsts of each group share step 0', () => {
    const r = matrixChannelSteps(100, { groupCount: 4, blockSize: 1, wingCount: 1, direction: 'left_to_right' });
    expect(r.groupCounts).toEqual([25, 25, 25, 25]);
    expect(r.steps[0]).toBe(0);
    expect(r.steps[25]).toBe(0);
    expect(r.steps[50]).toBe(0);
    expect(r.steps[75]).toBe(0);
    expect(r.steps[24]).toBe(24);
  });
  it('50 channels blocks=2 groups=1 wings=1 => 25 effective channels', () => {
    const r = matrixChannelSteps(50, { groupCount: 1, blockSize: 2, wingCount: 1 });
    expect(r.groupCounts[0]).toBe(25);
    expect(r.steps[0]).toBe(0); expect(r.steps[1]).toBe(0);
    expect(r.steps[2]).toBe(1); expect(r.steps[3]).toBe(1);
  });
  it('10 channels wings=2 groups=1 blocks=1 mirrored pairs share steps', () => {
    const r = matrixChannelSteps(10, { groupCount: 1, blockSize: 1, wingCount: 2 });
    // ch1+ch10 play together first, then ch2+ch9 ... ch5+ch6 last.
    expect(r.steps).toEqual([0, 1, 2, 3, 4, 4, 3, 2, 1, 0]);
    expect(r.groupCounts).toEqual([5]);
  });
  it('16 channels wings=2 pairs ch1+ch16 through ch8+ch9', () => {
    const r = matrixChannelSteps(16, { groupCount: 1, blockSize: 1, wingCount: 2 });
    expect(r.steps).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 7, 6, 5, 4, 3, 2, 1, 0]);
    expect(r.groupCounts).toEqual([8]);
    expect(r.numSteps).toBe(8);
    expect(r.wingIds).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1]);
  });
  it('wings fold after blocks: mirrored blocks share steps with blockSize=2', () => {
    const r = matrixChannelSteps(16, { groupCount: 1, blockSize: 2, wingCount: 2 });
    // 8 effective blocks folded into 4 paired steps.
    expect(r.groupCounts).toEqual([4]);
    expect(r.steps).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 3, 3, 2, 2, 1, 1, 0, 0]);
  });
  it('wings apply per group: each group folds independently', () => {
    const r = matrixChannelSteps(16, { groupCount: 2, blockSize: 1, wingCount: 2 });
    expect(r.groupCounts).toEqual([4, 4]);
    expect(r.steps.slice(0, 8)).toEqual([0, 1, 2, 3, 3, 2, 1, 0]);
    expect(r.steps.slice(8)).toEqual([0, 1, 2, 3, 3, 2, 1, 0]);
    expect(r.groupIds[8]).toBe(1);
  });
  it('direction reverses paired steps without breaking the pairing', () => {
    const r = matrixChannelSteps(16, { groupCount: 1, blockSize: 1, wingCount: 2, direction: 'right_to_left' });
    expect(r.steps).toEqual([7, 6, 5, 4, 3, 2, 1, 0, 0, 1, 2, 3, 4, 5, 6, 7]);
    expect(r.groupCounts).toEqual([8]);
  });
  it('matrixOutputOrder lists paired outputs together per step', () => {
    expect(matrixOutputOrder(16, { groupCount: 1, blockSize: 1, wingCount: 2 }))
      .toEqual([0, 15, 1, 14, 2, 13, 3, 12, 4, 11, 5, 10, 6, 9, 7, 8]);
  });
});


describe('matrixStepForm', () => {
  it('linear (default) is identity and clamps out-of-range input', () => {
    expect(matrixStepForm('linear', 0.3)).toBeCloseTo(0.3);
    expect(matrixStepForm('ramp_up', 0.3)).toBeCloseTo(0.3);
    expect(matrixStepForm(undefined, 0.3)).toBeCloseTo(0.3);
    expect(matrixStepForm('linear', -0.5)).toBe(0);
    expect(matrixStepForm('linear', 1.5)).toBe(1);
  });
  it('sine eases between the ends with a mid-cycle peak', () => {
    expect(matrixStepForm('sine', 0)).toBeCloseTo(0);
    expect(matrixStepForm('sine', 0.25)).toBeCloseTo(0.5);
    expect(matrixStepForm('sine', 0.5)).toBeCloseTo(1);
    expect(matrixStepForm('sine', 1)).toBeCloseTo(0);
  });
  it('triangle rises linearly to mid-cycle and falls back', () => {
    expect(matrixStepForm('triangle', 0.25)).toBeCloseTo(0.5);
    expect(matrixStepForm('triangle', 0.5)).toBeCloseTo(1);
    expect(matrixStepForm('triangle', 0.75)).toBeCloseTo(0.5);
  });
  it('ramp_down inverts the fraction', () => {
    expect(matrixStepForm('ramp_down', 0)).toBe(1);
    expect(matrixStepForm('ramp_down', 0.75)).toBeCloseTo(0.25);
  });
  it('square splits at the midpoint', () => {
    expect(matrixStepForm('square', 0.49)).toBe(0);
    expect(matrixStepForm('square', 0.5)).toBe(1);
    expect(matrixStepForm('square', 0.99)).toBe(1);
  });
  it('bounce peaks at mid-cycle with a rounder shoulder than triangle', () => {
    expect(matrixStepForm('bounce', 0)).toBeCloseTo(0);
    expect(matrixStepForm('bounce', 0.25)).toBeCloseTo(Math.SQRT1_2);
    expect(matrixStepForm('bounce', 0.5)).toBeCloseTo(1);
    expect(matrixStepForm('bounce', 1)).toBeCloseTo(0);
  });
});

describe('matrixFormValue', () => {
  it('applies phase/rate-side local phase, width, low/high, attack/decay safely', () => {
    expect(matrixFormValue('sine', 0, 0, 4, { low: 0.2, high: 0.8 })).toBeCloseTo(0.5);
    expect(matrixFormValue('square', 0, 0, 4, { width: 0.5, attack: 0, decay: 0, low: 0, high: 1 })).toBe(1);
    expect(matrixFormValue('square', 2, 0, 4, { width: 0.25, attack: 0, decay: 0, low: 0, high: 1 })).toBe(0);
    expect(matrixFormValue('saw', 1, 0, 4)).toBeCloseTo(0.25);
    expect(matrixFormValue('square', 0, 0, 4, { attack: 1, decay: 1, width: 0.5 })).toBeCloseTo(0);
  });
});
