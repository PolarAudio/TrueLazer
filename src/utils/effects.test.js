import { describe, it, expect } from 'vitest';
import { applyEffects, applyBlanking, applyColor, DEFAULT_FRAME_POINT_BUDGET, applyBoundaryDwell, applyOutputProcessingWithDwell } from './effects';
import { reduceFramePoints } from './pointReducer';

describe('applyMirror', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });

  const getPoints = (frame) => {
    const pts = [];
    for (let i = 0; i < frame.points.length / 8; i++) {
      pts.push({ x: frame.points[i * 8], y: frame.points[i * 8 + 1] });
    }
    return pts;
  };

  it('should mirror with axisOffset on X', () => {
    const frame = mockFrame([{ x: 0.5, y: 0.5 }]);
    const effects = [{
      id: 'mirror',
      params: { mode: 'x+', axisOffset: 0.2, additive: true }
    }];
    
    const result = applyEffects(frame, effects);
    const pts = getPoints(result);
    
    // Original point at 0.5
    // Mirror axis at 0.2
    // Mirrored point should be at 2 * 0.2 - 0.5 = -0.1
    
    // Buffer layout: original + mirrored + blanked bridge = 3 points
    expect(pts.length).toBe(3);
    expect(pts[0].x).toBeCloseTo(0.5);
    expect(pts[1].x).toBeCloseTo(-0.1);
    // The trailing bridge is a copy of the last original point, blanked
    expect(result.points[2 * 8 + 6]).toBe(1);
  });

  it('should mirror with planeRotation', () => {
    const frame = mockFrame([{ x: 1, y: 0 }]);
    const effects = [{
      id: 'mirror',
      params: { mode: 'x+', planeRotation: 90, additive: true } // Rotate 90 deg makes it mirror Y
    }];
    
    const result = applyEffects(frame, effects);
    const pts = getPoints(result);
    
    // Original (1, 0)
    // Mode x+ rotated 90 deg -> behaves like y+
    // Mirrored across horizontal axis -> (1, 0) stays (1, 0) if mirroring across Y=0? 
    // Wait, if rotation is 90, the X axis becomes the Y axis.
    // Mirroring across what was X (now Y) means negating the new Y (old X).
    // So (1, 0) mirrored should be ( -1, 0 )? No, that's regular X mirroring.
    
    // Let's re-verify logic:
    // P = (1, 0). Rot -90: (0, -1). 
    // Mirror X (negate X): (0, -1).
    // Rot 90: (1, 0). 
    // Ah, if I rotate the plane by 90, it becomes horizontal. Mirroring X across a horizontal line?
    // Usually "Mirror X" means mirroring ACROSS a vertical line.
    // If I rotate that vertical line by 90 deg, it becomes a horizontal line.
    // Mirroring across a horizontal line negates Y.
    
    // P = (0, 1). Rot -90: (1, 0).
    // Mirror X (negate X): (-1, 0).
    // Rot 90: (0, -1).
    // Correct.
    
    const frame2 = mockFrame([{ x: 0, y: 1 }]);
    const result2 = applyEffects(frame2, effects);
    const pts2 = getPoints(result2);
    expect(pts2[1].y).toBeCloseTo(-1);
  });

  it('should keep the buffer end blanked on closed frames so no connector line is drawn', () => {
    // A closed generator-style shape (e.g. circle) mirrored across X. The mirrored
    // copy must sit between the original polyline and a trailing blanked bridge, so
    // the renderer's frame-level closing edge (last -> first) can never draw a lit
    // connector line between the tail of the mirrored copy and the head of the original.
    const frame = mockFrame([
      { x: 0.5, y: 0.5 },
      { x: 0.6, y: 0.4 },
      { x: 0.7, y: 0.5 },
    ]);
    frame.isClosed = true;
    const effects = [{ id: 'mirror', params: { mode: 'x+', axisOffset: 0.2, additive: true } }];

    const result = applyEffects(frame, effects);
    const pts = getPoints(result);

    // Layout: original[3] + mirrored[3] + bridge[1] = 7
    expect(pts.length).toBe(7);

    // The head of the mirrored copy (its first point) must be blanked...
    expect(result.points[3 * 8 + 6]).toBe(1);
    // ...and the trailing bridge must be blanked so the closing edge is suppressed.
    expect(result.points[6 * 8 + 6]).toBe(1);

    // Mirrored points occupy the middle of the buffer (reverse order: p2, p1, p0)
    expect(pts[3].x).toBeCloseTo(-0.3); // mirror of x=0.7 -> 2*0.2 - 0.7
    expect(pts[4].x).toBeCloseTo(-0.2); // mirror of x=0.6 -> 2*0.2 - 0.6
    expect(pts[5].x).toBeCloseTo(-0.1); // mirror of x=0.5 -> 2*0.2 - 0.5
  });
});

describe('applyDelay', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true,
    instanceId: 'test-delay'
  });

  const getPoints = (frame) => {
    const pts = [];
    for (let i = 0; i < frame.points.length / 8; i++) {
      pts.push({ x: frame.points[i * 8], y: frame.points[i * 8 + 1] });
    }
    return pts;
  };

  it('should handle new frame mode by concatenating full history frames', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'd1',
      params: { mode: 'frame', delayAmount: 1 / 30, steps: 2, decay: 1.0, delayDirection: 'left_to_right' }
    }];

    // Frame 1: Point at (0,0)
    const f1 = mockFrame([{ x: 0, y: 0 }]);
    applyEffects(f1, effects, { effectStates });

    // Frame 2: Point at (1,1)
    const f2 = mockFrame([{ x: 1, y: 1 }]);
    const result = applyEffects(f2, effects, { effectStates });
    const pts = getPoints(result);

    // In 'frame' mode with steps=2, output should be:
    // [Frame 2 point, Bridge, Frame 1 point]
    // Total 3 points
    
    expect(pts.length).toBe(3);
    expect(pts[0].x).toBeCloseTo(1);
    expect(pts[2].x).toBeCloseTo(0); 
  });

  it('should have blanked transitions between frames in frame mode', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'd1',
      params: { mode: 'frame', delayAmount: 1 / 30, steps: 2, decay: 1.0, delayDirection: 'left_to_right' }
    }];

    // Frame 1: Point at (0,0)
    const f1 = mockFrame([{ x: 0, y: 0 }]);
    applyEffects(f1, effects, { effectStates });

    // Frame 2: Point at (1,1)
    const f2 = mockFrame([{ x: 1, y: 1 }]);
    const result = applyEffects(f2, effects, { effectStates });
    
    // Points expected:
    // [0]: (1,1) - Frame 2
    // [1]: (1,1) - Bridge (blanked)
    // [2]: (0,0) - Frame 1
    
    // The transition from [1] to [2] must be blanked to avoid a connecting line.
    // In laser terminology, the blanking bit on point [2] must be 1.
    expect(result.points[2 * 8 + 6]).toBe(1); // Point [2] (Frame 1 start) should be blanked
  });

  it('should bypass segment delay if point count is below 5', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'd1',
      params: { mode: 'segment', delayAmount: 1 / 30, steps: 2, decay: 1.0, delayDirection: 'left_to_right' }
    }];

    // 1. Initial Frame (at 0,0) - 4 points
    const f0 = mockFrame([
        { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }
    ]);
    applyEffects(f0, effects, { effectStates });

    // 2. Next Frame (at 1,1) - 4 points
    const f1 = mockFrame([
        { x: 1, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 1 }
    ]);
    
    // With 4 points, it should bypass. So result should have (1,1) points.
    // If it DOESN'T bypass, it would have some points from f0 (0,0) due to segment logic.
    const result = applyEffects(f1, effects, { effectStates });
    
    expect(result.points[0]).toBe(1); // Point 0 from f1
    expect(result.points[2 * 8]).toBe(1); // Point 2 should ALSO be from f1 if bypassed. If not bypassed, it would be from f0 (0).
  });

  it('should not throw for frames larger than the initial processing buffer (1024 pts)', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'd1',
      params: { mode: 'segment', delayAmount: 2 / 30, steps: 3, decay: 0.8, delayDirection: 'left_to_right' }
    }];

    // 2000-point frame (> default 1024-point processing buffer)
    const points = [];
    for (let i = 0; i < 2000; i++) {
      points.push({ x: (i / 2000) * 2 - 1, y: Math.sin(i / 50) });
    }
    const frame = mockFrame(points);

    expect(() => applyEffects(frame, effects, { effectStates })).not.toThrow();
    const result = applyEffects(frame, effects, { effectStates });
    expect(result.points.length / 8).toBe(2000);
  });

  it('should support 0.1 second delay increments', () => {
    const mk = (x) => mockFrame([{ x, y: 0 }]);
    const run = (delayAmount) => {
      const effectStates = new Map();
      const effects = [{
        id: 'delay',
        instanceId: 'd1',
        params: { mode: 'frame', delayAmount, steps: 2, decay: 1.0, delayDirection: 'left_to_right' }
      }];
      const context = { effectStates, fps: 10 }; // 0.1s = 1 frame at 10fps
      applyEffects(mk(0), effects, context); // t0
      applyEffects(mk(1), effects, context); // t1
      applyEffects(mk(2), effects, context); // t2
      return getPoints(applyEffects(mk(3), effects, context)); // t3
    };

    // delayAmount 0.1s @10fps = 1 frame delay: echoes are t3 and t2
    const pts01 = run(0.1);
    expect(pts01.length).toBe(3);
    expect(pts01[0].x).toBeCloseTo(3);
    expect(pts01[2].x).toBeCloseTo(2);

    // delayAmount 0.2s @10fps = 2 frame delay: echoes are t3 and t1
    const pts02 = run(0.2);
    expect(pts02.length).toBe(3);
    expect(pts02[0].x).toBeCloseTo(3);
    expect(pts02[2].x).toBeCloseTo(1);
  });
});

describe('applyChase', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });

  const getPoints = (frame) => {
    const pts = [];
    for (let i = 0; i < frame.points.length / 8; i++) {
      pts.push({ x: frame.points[i * 8], y: frame.points[i * 8 + 1] });
    }
    return pts;
  };

  it('should keep exactly one point per segment step in segment mode', () => {
    const frame = mockFrame([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }]);
    const effects = [{
      id: 'chase',
      instanceId: 'c1',
      params: { mode: 'segment', steps: 4, decay: 0.8, speed: 1, overlap: 1, direction: 'left_to_right' }
    }];

    const result = applyEffects(frame, effects, { progress: 0, time: 0, syncSettings: {} });
    // Segment mode preserves point count
    expect(result.points.length / 8).toBe(4);
  });

  it('should not throw for frames larger than the initial processing buffer (1024 pts)', () => {
    const effects = [{
      id: 'chase',
      instanceId: 'c1',
      params: { mode: 'segment', steps: 4, decay: 0.8, speed: 1, overlap: 1, direction: 'left_to_right' }
    }];

    const points = [];
    for (let i = 0; i < 2000; i++) {
      points.push({ x: (i / 2000) * 2 - 1, y: Math.sin(i / 50) });
    }
    const frame = mockFrame(points);

    expect(() => applyEffects(frame, effects, { progress: 0.5, time: 100, syncSettings: {} })).not.toThrow();
    const result = applyEffects(frame, effects, { progress: 0.5, time: 100, syncSettings: {} });
    expect(result.points.length / 8).toBe(2000);
  });

  it('should keep an all-off plateau (empty step) in channel mode when emptyStep is on', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const effects = [{
      id: 'chase',
      instanceId: 'c-empty',
      params: { mode: 'channel', emptyStep: true, decay: 0.8, speed: 1, overlap: 1, direction: 'left_to_right', useCustomOrder: false, customOrder: [] }
    }];
    const context = { assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 2, time: 0, effectStates: new Map() };
    const result = applyEffects(frame, effects, context);
    const dists = result.points._channelDistributions;
    expect(dists).toBeDefined();
    // Channel 2 is the head; channels 0/1 are outside the one-step window.
    expect(result.points[dists.get(2).start + 3]).toBe(255);
    expect(result.points[dists.get(0).start + 6]).toBe(1);
    expect(result.points[dists.get(1).start + 6]).toBe(1);
  });

  it('loops directly from the last step to the first when emptyStep is off', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const effects = [{
      id: 'chase',
      instanceId: 'c-cont',
      params: { mode: 'channel', emptyStep: false, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', useCustomOrder: false, customOrder: [] }
    }];
    // 4 real steps, so t = 3.5 is halfway from the last step back to step 0.
    const context = { assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 3.5, time: 0, effectStates: new Map() };
    const result = applyEffects(frame, effects, context);
    const dists = result.points._channelDistributions;
    expect(dists).toBeDefined();
    // Both ends of the ring are lit: no extra black step between them.
    expect(result.points[dists.get(3).start + 3]).toBeGreaterThan(120);
    expect(result.points[dists.get(0).start + 3]).toBeGreaterThan(120);
    expect(result.points[dists.get(3).start + 6]).toBe(0);
    expect(result.points[dists.get(0).start + 6]).toBe(0);
  });

  it('adds one virtual dark step at the end when emptyStep is on', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const effects = [{
      id: 'chase',
      instanceId: 'c-virtual',
      params: { mode: 'channel', emptyStep: true, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', useCustomOrder: false, customOrder: [] }
    }];
    const context = { assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 3.5, time: 0, effectStates: new Map() };
    const result = applyEffects(frame, effects, context);
    const dists = result.points._channelDistributions;
    // At 3.5 the last step is still moving out; step 0 is NOT crossfading in
    // yet because the chase has to travel through the virtual step first.
    expect(result.points[dists.get(3).start + 3]).toBeGreaterThan(120);
    expect(result.points[dists.get(0).start + 6]).toBe(1);
    // At t = 4 the head is inside the virtual step: the whole output is black.
    const virtualContext = { ...context, chaseTime: 4 };
    const virtual = applyEffects(frame, effects, virtualContext);
    const virtualDists = virtual.points._channelDistributions;
    for (let dacIndex = 0; dacIndex < 4; dacIndex++) {
      expect(virtual.points[virtualDists.get(dacIndex).start + 6]).toBe(1);
    }
  });

  it('produces the same chase as emptyStep off everywhere except the virtual step', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const make = (emptyStep, instanceId) => [{
      id: 'chase',
      instanceId,
      params: { mode: 'channel', emptyStep, decay: 0.8, speed: 1, overlap: 1, direction: 'left_to_right', useCustomOrder: false, customOrder: [] }
    }];
    const context = { assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 1.5, time: 0, effectStates: new Map() };
    const withEmpty = applyEffects(frame, make(true, 'c-with'), context);
    const withoutEmpty = applyEffects(frame, make(false, 'c-without'), context);
    expect(withEmpty.points).toEqual(withoutEmpty.points);
  });

  it('cycles the distinct steps of center-out and out-to-center directions', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const lit = (result) => {
      const out = [];
      for (const [dacIndex, dist] of result.points._channelDistributions.entries()) {
        if (result.points[dist.start + 3] >= 254) out.push(dacIndex);
      }
      return out;
    };
    const chase = (direction) => [{
      id: 'chase',
      instanceId: `c-${direction}`,
      params: { mode: 'channel', emptyStep: true, decay: 0, speed: 1, overlap: 1, direction, useCustomOrder: false, customOrder: [] }
    }];
    const context = { assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 0, time: 0, effectStates: new Map() };

    // center_to_out: middle channels first, then the outer pair one step later.
    const centerOut = chase('center_to_out');
    const ctx0 = { ...context, chaseTime: 0 };
    const ctx1 = { ...context, chaseTime: 1 };
    expect(lit(applyEffects(frame, centerOut, ctx0))).toEqual([1, 2]);
    expect(lit(applyEffects(frame, centerOut, ctx1))).toEqual([0, 3]);

    // out_to_center is the same sequence reversed.
    const outCenter = chase('out_to_center');
    expect(lit(applyEffects(frame, outCenter, ctx0))).toEqual([0, 3]);
    expect(lit(applyEffects(frame, outCenter, ctx1))).toEqual([1, 2]);
  });

  it('decay darkens the trail instead of flattening it', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const make = (decay) => [{
      id: 'chase',
      instanceId: `c-decay-${decay}`,
      params: { mode: 'channel', emptyStep: true, decay, speed: 1, overlap: 2, direction: 'left_to_right', useCustomOrder: false, customOrder: [] }
    }];
    const context = { assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 0, time: 0, effectStates: new Map() };
    const linear = applyEffects(frame, make(0), context);
    const decayed = applyEffects(frame, make(0.8), context);
    const linearTrail = linear.points[linear.points._channelDistributions.get(1).start + 3];
    const decayedTrail = decayed.points[decayed.points._channelDistributions.get(1).start + 3];
    // One step behind the head is 50% with decay=0; decay must push it DOWN.
    expect(linearTrail).toBeGreaterThan(decayedTrail);
    expect(decayedTrail).toBeLessThan(linearTrail / 2);
  });

  it('once holds the last step instead of wrapping back to the first', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const effects = [{
      id: 'chase',
      instanceId: 'c-once',
      params: { mode: 'channel', emptyStep: true, playstyle: 'once', decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', useCustomOrder: false, customOrder: [] }
    }];
    const context = { assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 99, time: 0, effectStates: new Map() };
    const result = applyEffects(frame, effects, context);
    const dists = result.points._channelDistributions;
    expect(result.points[dists.get(3).start + 3]).toBe(255);
    expect(result.points[dists.get(0).start + 6]).toBe(1);
  });
});

describe('applyChase driving clock (time / fps / bpm)', () => {
  // 16 points across 4 segments (4 points per step) so each step has interior
  // points that keep their color — the 2-point blanking bridge only touches the
  // boundary points at step crossings.
  const segFrame = () => {
    const pts = [];
    for (let i = 0; i < 16; i++) pts.push({ x: i / 16, y: 0 });
    return {
      points: new Float32Array(pts.flatMap((p) => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
      isTypedArray: true,
    };
  };

  const peakSteps = (res) => {
    const n = res.points.length / 8;
    const byStep = {};
    for (let i = 0; i < n; i++) {
      const step = Math.min(3, Math.floor((i / n) * 4));
      const r = res.points[i * 8 + 3];
      if (!(step in byStep) || r > byStep[step]) byStep[step] = r;
    }
    return Object.entries(byStep)
      .filter(([, r]) => r >= 254)
      .map(([s]) => Number(s));
  };

  it('time clock (and the default) advances 1 step per second', () => {
    const base = { id: 'chase', instanceId: 'c-t', params: { mode: 'segment', steps: 4, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time' } };
    expect(peakSteps(applyEffects(segFrame(), [{ ...base, params: { ...base.params } }], { time: 3000 }))).toEqual([3]);
    // No clock param = historical 'time' behavior
    const def = { id: 'chase', instanceId: 'c-td', params: { mode: 'segment', steps: 4, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right' } };
    expect(peakSteps(applyEffects(segFrame(), [def], { time: 3000 }))).toEqual([3]);
  });

  it('progress + clipDuration advances on real clip seconds (not one fixed cycle)', () => {
    const effects = [{ id: 'chase', instanceId: 'c-cd', params: { mode: 'segment', steps: 4, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time' } }];
    // Half of a 2 s clip = 1 s = 1 step on the time clock. Treating progress as
    // a normalized 0..1 cycle would incorrectly land on step 2.
    expect(peakSteps(applyEffects(segFrame(), effects, { progress: 0.5, clipDuration: 2, time: 9999 }))).toEqual([1]);
  });

  it('chaseTime (cue-local seconds) takes priority over absolute timeline time', () => {
    const effects = [{ id: 'chase', instanceId: 'c-local', params: { mode: 'segment', steps: 4, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time' } }];
    // At timeline position 3 s the chase's cue started 1 s ago, so it must show
    // step 1, not step 3.
    expect(peakSteps(applyEffects(segFrame(), effects, { chaseTime: 1, time: 3000 }))).toEqual([1]);
  });

  it('fps clock advances one step per rendered frame', () => {
    const effects = [{ id: 'chase', instanceId: 'c-f', params: { mode: 'segment', steps: 4, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'fps' } }];
    // 3 s at 30 fps = 90 frames -> 90 % 4 = step 2
    expect(peakSteps(applyEffects(segFrame(), effects, { time: 3000, fps: 30 }))).toEqual([2]);
  });

  it('bpm clock advances one step per beat', () => {
    const effects = [{ id: 'chase', instanceId: 'c-b', params: { mode: 'segment', steps: 4, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'bpm' } }];
    // 120 BPM = 2 beats/s; at 2 s -> 4 beats -> 4 % 4 = step 0
    expect(peakSteps(applyEffects(segFrame(), effects, { time: 2000, bpm: 120 }))).toEqual([0]);
  });

  it('without a render clock the chase is NOT pinned and animates on wall time', () => {
    // Regression: applyEffects used to default progress=0 with clipDuration=1,
    // pinning the timeline chase to step 0 forever. With no progress/clipDuration
    // passed the chase must run on the free clock.
    const effects = [{ id: 'chase', instanceId: 'c-free', params: { mode: 'segment', steps: 4, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time' } }];
    expect(peakSteps(applyEffects(segFrame(), effects, { time: 3000 }))).toEqual([3]);
    expect(peakSteps(applyEffects(segFrame(), effects, { time: 6000 }))).toEqual([2]);
  });

  it('fps clock selects the driven channel in channel mode across the assigned DACs', () => {
    const frame = {
      points: new Float32Array([0, 0, 0, 255, 255, 255, 0, 0]),
      isTypedArray: true,
    };
    const effects = [{
      id: 'chase',
      instanceId: 'c-ch',
      params: { mode: 'channel', clock: 'fps', decay: 0, speed: 1, overlap: 1, emptyStep: false, direction: 'left_to_right', useCustomOrder: false, customOrder: [] }
    }];
    const context = { assignedDacs: ['dac-a', 'dac-b', 'dac-c', 'dac-d'], time: 1000, fps: 30 };
    const res = applyEffects(frame, effects, context);
    const dists = res.points._channelDistributions;
    expect(dists.size).toBe(4);
    // 1 s at 30 fps = 30 steps -> 30 % 4 = step 2 -> dac index 2 is fully lit
    let lit = [];
    for (const [dacIndex, dist] of dists.entries()) {
      if (res.points[dist.start + 3] >= 254) lit.push(dacIndex);
    }
    expect(lit).toEqual([2]);
  });

  it('steps = 1 leaves every point untouched (chase floor = no effect)', () => {
    const effects = [{ id: 'chase', instanceId: 'c-one', params: { mode: 'segment', steps: 1, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time' } }];
    const res = applyEffects(segFrame(), effects, { time: 5000 });
    expect(res.points.length / 8).toBe(16);
    for (let i = 0; i < res.points.length / 8; i++) {
      expect(res.points[i * 8 + 3]).toBe(255); // full color kept
      expect(res.points[i * 8 + 6]).toBe(0);    // nothing blanked
    }
  });

  it('automated steps below 1 clamp to the no-effect floor', () => {
    // A curve driving `steps` to 0.5 must behave exactly like the 1-step floor
    // instead of producing negative step indices / boosted colors. 1.05 s gives a
    // fractional clock (t = 1.05) that diverges only when unclamped.
    const stepped = { id: 'chase', instanceId: 'c-low', params: { mode: 'segment', steps: 0.5, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time' } };
    const clamped = { id: 'chase', instanceId: 'c-low2', params: { mode: 'segment', steps: 1, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time' } };
    const a = applyEffects(segFrame(), [stepped], { time: 1050 });
    const b = applyEffects(segFrame(), [clamped], { time: 1050 });
    expect(a.points).toEqual(b.points);
    for (let i = 0; i < a.points.length / 8; i++) {
      expect(a.points[i * 8 + 3]).toBeGreaterThan(0);
      expect(a.points[i * 8 + 3]).toBeLessThanOrEqual(255);
    }
  });
});

describe('MAtrix channel-mode chase/delay', () => {
  const dac = (channel) => ({ ip: '10.0.0.1', channel });
  const frame1 = () => ({
    points: new Float32Array([0, 0, 0, 255, 255, 255, 0, 0]),
    isTypedArray: true,
  });
  const litIndices = (result) => {
    const out = [];
    for (const [dacIndex, dist] of result.points._channelDistributions.entries()) {
      if (result.points[dist.start + 3] >= 254) out.push(dacIndex);
    }
    return out.sort((a, b) => a - b);
  };
  const matrixChase = (instanceId, params) => [{
    id: 'chase',
    instanceId,
    params: {
      mode: 'channel', matrixMode: true, emptyStep: false, decay: 0, speed: 1,
      overlap: 1, clock: 'time', matrixDirection: 'left_to_right', ...params,
    },
  }];

  it('wings=2 pairs mirrored channels: ch1+ch16 first, ch8+ch9 last', () => {
    const assignedDacs = Array.from({ length: 16 }, (_, i) => dac(i + 1));
    const at = (chaseTime) => litIndices(applyEffects(
      frame1(),
      matrixChase('mx-wings', { matrixGroupCount: 1, matrixBlockSize: 1, matrixWingCount: 2 }),
      { assignedDacs, chaseTime, time: 0, effectStates: new Map() },
    ));
    expect(at(0)).toEqual([0, 15]);
    expect(at(1)).toEqual([1, 14]);
    expect(at(7)).toEqual([7, 8]);
  });

  it('saved group supplies output order only; effect sliders win over saved GBW', () => {
    const previousStorage = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: (key) => (key === 'truelazer.matrix.groups'
        ? JSON.stringify([{
          name: 'Rev',
          outputs: ['10.0.0.1:2', '10.0.0.1:1', '10.0.0.1:4', '10.0.0.1:3'],
          groupCount: 1, blockSize: 1, wingCount: 1,
        }])
        : null),
      setItem: () => {},
    };
    try {
      const assignedDacs = [dac(1), dac(2), dac(3), dac(4)];
      const at = (chaseTime) => litIndices(applyEffects(
        frame1(),
        // Slider says Wings=2 even though the saved group stored Wings=1;
        // the saved order [ch2,ch1,ch4,ch3] maps physical DACs to matrix
        // positions, so step 0 lands on ch2+ch3 (physical indices 1,2).
        matrixChase('mx-saved', { matrixGroupName: 'Rev', matrixGroupCount: 1, matrixBlockSize: 1, matrixWingCount: 2 }),
        { assignedDacs, chaseTime, time: 0, effectStates: new Map() },
      ));
      expect(at(0)).toEqual([1, 2]);
      expect(at(1)).toEqual([0, 3]);
    } finally {
      if (previousStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previousStorage;
    }
  });

  it('modulates existing per-DAC slices in place under wings pairing', () => {
    // A channel-mode Delay ahead of the Chase in the same effect stack
    // produces one distinct slice per DAC (echo markers 0.4/0.3/0.2/0.1);
    // the matrix Chase must dim those slices by wing step without moving
    // content between physical outputs or duplicating slices.
    const effectStates = new Map();
    const assignedDacs = [dac(1), dac(2), dac(3), dac(4)];
    const context = { effectStates, assignedDacs, chaseTime: 0, time: 0 };
    const delayOnly = [{
      id: 'delay', instanceId: 'mx-pre-delay',
      params: { mode: 'channel', delayAmount: 1 / 30, decay: 1, delayDirection: 'left_to_right' },
    }];
    const marker = (x) => ({ points: new Float32Array([x, 0, 0, 255, 255, 255, 0, 0]), isTypedArray: true });

    applyEffects(marker(0.1), delayOnly, context);
    applyEffects(marker(0.2), delayOnly, context);
    applyEffects(marker(0.3), delayOnly, context);
    const result = applyEffects(marker(0.4), [
      ...delayOnly,
      ...matrixChase('mx-slices', { matrixGroupCount: 1, matrixBlockSize: 1, matrixWingCount: 2 }),
    ], context);

    const dists = result.points._channelDistributions;
    expect(result.points.length / 8).toBe(4); // one 1-point slice per DAC, no duplication
    expect(litIndices(result)).toEqual([0, 3]);
    expect(dists.size).toBe(4);
    // Content stays with its physical DAC (dac4 still shows its oldest
    // echo); only the chase dimmer is distributed by the matrix.
    expect(result.points[dists.get(0).start]).toBeCloseTo(0.4);
    expect(result.points[dists.get(3).start]).toBeCloseTo(0.1);
    expect(result.points[dists.get(1).start]).toBeCloseTo(0.3);
    expect(result.points[dists.get(1).start + 6]).toBe(1);
  });

  it('delay channel mode shares echo timing across wing partners', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'd-matrix',
      params: {
        mode: 'channel', matrixMode: true, delayAmount: 1 / 30, decay: 1,
        matrixGroupCount: 1, matrixBlockSize: 1, matrixWingCount: 2, matrixDirection: 'left_to_right',
      },
    }];
    const context = { effectStates, assignedDacs: [dac(1), dac(2), dac(3), dac(4)] };
    const marker = (x) => ({ points: new Float32Array([x, 0, 0, 255, 255, 255, 0, 0]), isTypedArray: true });

    applyEffects(marker(0.1), effects, context);
    applyEffects(marker(0.2), effects, context);
    const result = applyEffects(marker(0.3), effects, context);
    const dists = result.points._channelDistributions;

    // Wings=2 steps are [0,1,1,0]: DACs 1+4 show the current frame,
    // DACs 2+3 show the previous frame's echo.
    expect(result.points[dists.get(0).start]).toBeCloseTo(0.3);
    expect(result.points[dists.get(3).start]).toBeCloseTo(0.3);
    expect(result.points[dists.get(1).start]).toBeCloseTo(0.2);
    expect(result.points[dists.get(2).start]).toBeCloseTo(0.2);
  });
});

describe('applyDelay channel mode regression', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });

  it('should keep per-DAC point count unchanged across channel order', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'dch',
      params: { mode: 'channel', delayAmount: 1 / 30, decay: 1.0, delayDirection: 'left_to_right' }
    }];
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }, { x: -1, y: 0 }, { x: 0.5, y: 0 }]);
    const context = { effectStates, assignedDacs: ['a', 'b', 'c'] };

    for (let i = 0; i < 3; i++) {
      applyEffects(frame, effects, context);
    }
    const result = applyEffects(frame, effects, context);
    const buf = result.points;

    // Channel Delay changes per-DAC timing, not point count. No bridge points
    // are added to inflate raw budget; each DAC gets one fixed 4-point slice.
    expect(buf.length / 8).toBe(12);

    // Distributions: one 4-point slice per DAC. `start` order follows step,
    // while keys remain the actual DAC indices.
    const dists = buf._channelDistributions;
    expect(dists.size).toBe(3);
    expect(dists.get(0)).toEqual({ start: 0, length: 32 });
    expect(dists.get(1)).toEqual({ start: 32, length: 32 });
    expect(dists.get(2)).toEqual({ start: 64, length: 32 });
  });

  it('should preview channel mode as source clip content before per-DAC spreading', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0.5, y: 0.5 }, { x: -1, y: 0 }, { x: 0.5, y: -1 }]);
    const effectStates = new Map();
    const effects = [{ id: 'delay', instanceId: 'preview-channel', params: { mode: 'channel', delayAmount: 4, decay: 0.8, delayDirection: 'left_to_right' } }];
    const context = { effectStates, assignedDacs: ['a', 'b', 'c', 'd'], forPreview: true };

    applyEffects(frame, effects, context);
    const result = applyEffects(frame, effects, context);

    expect(result.points.length / 8).toBe(frame.points.length / 8);
    expect(result.points._channelDistributions).toBeUndefined();
    expect(Array.from(result.points)).toEqual(Array.from(frame.points));
  });

  it('should not change raw or per-DAC point counts across channel order', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0.5, y: 0.5 }, { x: -1, y: 0 }, { x: 0.5, y: -1 }, { x: 0, y: 1 }]);
    const assignedDacs = ['a', 'b', 'c', 'd'];
    const counts = [];

    for (const delayDirection of ['left_to_right', 'right_to_left', 'center_to_out', 'out_to_center']) {
      const effectStates = new Map();
      const effects = [{ id: 'delay', instanceId: 'order', params: { mode: 'channel', delayAmount: 1 / 30, decay: 0.8, delayDirection } }];
      const context = { effectStates, assignedDacs };
      applyEffects(frame, effects, context);
      const result = applyEffects(frame, effects, context);
      const rawCount = result.points.length / 8;
      const perDac = assignedDacs.map((_, i) => result.points._channelDistributions.get(i).length / 8);
      counts.push({ delayDirection, rawCount, perDac });
    }

    const expected = { rawCount: frame.points.length / 8 * assignedDacs.length, perDac: assignedDacs.map(() => frame.points.length / 8) };
    for (const c of counts) {
      expect(c.rawCount).toBe(expected.rawCount);
      expect(c.perDac).toEqual(expected.perDac);
    }
  });

  it('should keep per-channel routing when a default (none) mirror follows the delay', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'dch',
      params: { mode: 'channel', delayAmount: 1 / 30, decay: 1.0, delayDirection: 'left_to_right' }
    }, {
      id: 'mirror',
      params: { mode: 'none', additive: true, axisOffset: 0, planeRotation: 0 }
    }];
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }, { x: -1, y: 0 }, { x: 0.5, y: 0 }]);
    const context = { effectStates, assignedDacs: ['a', 'b'] };

    for (let i = 0; i < 3; i++) {
      applyEffects(frame, effects, context);
    }
    const result = applyEffects(frame, effects, context);

    // Mirror 'none' must not strip the per-channel map — otherwise every DAC gets
    // the whole concatenated frame ("all channels turn on").
    expect(result.points._channelDistributions).toBeDefined();
    expect(result.points._channelDistributions.size).toBe(2);
  });

  it('should not throw when delayAmount comes from a binding outside the slider range', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'dch',
      params: { mode: 'channel', delayAmount: 1e10, steps: 10, decay: 0.8, delayDirection: 'left_to_right' }
    }];
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }, { x: -1, y: 0 }]);
    const context = { effectStates, assignedDacs: ['a', 'b'] };

    // Previously: history.length = delayAmount * numEchoes + 1 → RangeError on
    // oversized values. Must degrade gracefully for all three modes.
    for (const mode of ['segment', 'frame', 'channel']) {
      const m = new Map();
      expect(() => applyEffects(frame, [{ id: 'delay', instanceId: 'd1', params: { ...effects[0].params, mode } }],
        { effectStates: m, assignedDacs: ['a', 'b'] })).not.toThrow();
    }
  });

  it('should chase-modulate existing channel slices instead of duplicating the delay output', () => {
    const effectStates = new Map();
    const effects = [
      { id: 'delay', instanceId: 'd1', params: { mode: 'channel', delayAmount: 1 / 30, decay: 1.0, delayDirection: 'left_to_right' } },
      { id: 'chase', instanceId: 'c1', params: { mode: 'channel', steps: 2, decay: 0.8, speed: 1, overlap: 1, emptyStep: false, direction: 'left_to_right' } }
    ];
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }, { x: -1, y: 0 }, { x: 0.5, y: 0 }]);
    const context = { effectStates, assignedDacs: ['a', 'b'], progress: 0.5, time: 100, syncSettings: {} };

    for (let i = 0; i < 3; i++) applyEffects(frame, effects, context);
    const result = applyEffects(frame, effects, context);
    const buf = result.points;

    // Delay produces one 4-point slice per DAC; Chase must NOT re-duplicate
    // per-DAC slices or add bridge points.
    expect(buf.length / 8).toBe(8);
    expect(buf._channelDistributions.size).toBe(2);
    expect(buf._channelDistributions.get(0)).toEqual({ start: 0, length: 32 });
    expect(buf._channelDistributions.get(1)).toEqual({ start: 32, length: 32 });

    // progress 0.5 → t = 1 → dac0 (step 0) fully dimmed, dac1 (step 1) fully lit.
    expect(buf[0 + 6]).toBe(1);   // dac0 slice blanked by chase
    expect(buf[0 + 3]).toBe(0);   // dac0 slice RGB zeroed
    expect(buf[32 + 6]).toBe(0);  // dac1 slice stays lit
    expect(buf[32 + 3]).toBe(255);
  });

  it('should resolve custom channel order by ip:channel identity, not saved index', () => {
    const effectStates = new Map();
    const effects = [{
      id: 'delay',
      instanceId: 'dco',
      params: { mode: 'channel', useCustomOrder: true, delayAmount: 1 / 30, decay: 1.0, customOrder: [
        { ip: 'A', channel: 0, originalIndex: 0 },
        { ip: 'B', channel: 0, originalIndex: 1 }
      ] }
    }];
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);

    // The clip's channel list was reordered AFTER the custom order was saved —
    // B now sits at index 0. An order keyed by the stale originalIndex would
    // route A's step to B (and vice-versa); identity matching must keep A first.
    const context = {
      effectStates,
      assignedDacs: [
        { ip: 'B', channel: 0, hostName: 'B' },
        { ip: 'A', channel: 0, hostName: 'A' },
        { ip: 'C', channel: 0, hostName: 'C' }
      ]
    };

    for (let i = 0; i < 3; i++) applyEffects(frame, effects, context);
    const result = applyEffects(frame, effects, context);
    const dists = result.points._channelDistributions;

    // Step 0 (echo offset 0) must be A (dac index 1), step 1 must be B (dac index 0).
    expect(dists.get(1).start).toBe(0);
    expect(dists.get(0).start).toBeGreaterThan(0);
    // C, which was not part of the saved order, trails behind the known channels.
    expect(dists.get(2).start).toBeGreaterThan(dists.get(0).start);
  });

  it('should keep point count when channel delay and chase run in separate applyEffects passes', () => {
    // App.jsx applies clip, layer and master effects as separate
    // applyEffects() calls. The per-channel distribution map must survive
    // that hand-off; otherwise the next channel effect treats the
    // concatenated slices as one frame and replicates it per DAC (N^2 blowup).
    const effectStates = new Map();
    const delay = { id: 'delay', instanceId: 'dx1', params: { mode: 'channel', delayAmount: 1 / 30, decay: 1.0, delayDirection: 'left_to_right' } };
    const chase = { id: 'chase', instanceId: 'cx1', params: { mode: 'channel', steps: 2, decay: 0.8, speed: 1, overlap: 1, emptyStep: false, direction: 'left_to_right' } };
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }, { x: -1, y: 0 }, { x: 0.5, y: 0 }]);
    const context = { effectStates, assignedDacs: ['a', 'b'], progress: 0.5, time: 100, syncSettings: {} };

    for (let i = 0; i < 3; i++) applyEffects(frame, [delay], context);
    const afterDelay = applyEffects(frame, [delay], context);
    expect(afterDelay.points.length / 8).toBe(8);
    expect(afterDelay.points._channelDistributions.size).toBe(2);

    const result = applyEffects(afterDelay, [chase], context);
    const buf = result.points;
    expect(buf.length / 8).toBe(8);
    expect(buf._channelDistributions.size).toBe(2);
    expect(buf._channelDistributions.get(0)).toEqual({ start: 0, length: 32 });
    expect(buf._channelDistributions.get(1)).toEqual({ start: 32, length: 32 });
    expect(buf[0 + 6]).toBe(1);   // dac0 slice blanked by chase
    expect(buf[32 + 6]).toBe(0);  // dac1 slice stays lit
  });

  it('should keep point count when channel chase runs before channel delay in one pass', () => {
    const effectStates = new Map();
    const delay = { id: 'delay', instanceId: 'dx2', params: { mode: 'channel', delayAmount: 1 / 30, decay: 1.0, delayDirection: 'left_to_right' } };
    const chase = { id: 'chase', instanceId: 'cx2', params: { mode: 'channel', decay: 0, speed: 1, overlap: 1, emptyStep: false, direction: 'left_to_right' } };
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const context = { effectStates, assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 0, time: 0, syncSettings: {} };

    let result;
    for (let i = 0; i < 4; i++) result = applyEffects(frame, [chase, delay], context);

    // 4 DACs x 2 points: chase must not be re-replicated by the delay.
    expect(result.points.length / 8).toBe(8);
    const dists = result.points._channelDistributions;
    expect(dists.size).toBe(4);
    for (const dist of dists.values()) expect(dist.length).toBe(16);
    // DAC 0 (delay step 0, chase step 0) shows the current chased slice.
    expect(result.points[dists.get(0).start]).toBeCloseTo(1);
    expect(result.points[dists.get(0).start + 3]).toBe(255);
  });

  it('should keep point count when channel delay follows channel chase in a separate pass', () => {
    const effectStates = new Map();
    const delay = { id: 'delay', instanceId: 'dx3', params: { mode: 'channel', delayAmount: 1 / 30, decay: 1.0, delayDirection: 'left_to_right' } };
    const chase = { id: 'chase', instanceId: 'cx3', params: { mode: 'channel', decay: 0, speed: 1, overlap: 1, emptyStep: false, direction: 'left_to_right' } };
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const context = { effectStates, assignedDacs: ['a', 'b', 'c', 'd'], chaseTime: 0, time: 0, syncSettings: {} };

    const afterChase = applyEffects(frame, [chase], context);
    expect(afterChase.points.length / 8).toBe(8);

    const result = applyEffects(afterChase, [delay], context);
    expect(result.points.length / 8).toBe(8);
    const dists = result.points._channelDistributions;
    expect(dists.size).toBe(4);
    for (const dist of dists.values()) expect(dist.length).toBe(16);
    // DAC 0 (delay step 0) shows the current slice; later DACs wait on
    // history that was recorded in single-frame layout, so they blank.
    expect(result.points[dists.get(0).start + 3]).toBe(255);
    expect(result.points[dists.get(1).start + 3]).toBe(0);
  });
});

describe('slice-local dispatch on distributed buffers (Phase 1)', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });
  const delayChannel = (instanceId) => ({
    id: 'delay', instanceId,
    params: { mode: 'channel', delayAmount: 1 / 30, decay: 1, delayDirection: 'left_to_right' },
  });
  const chaseChannel = (instanceId) => ({
    id: 'chase', instanceId,
    params: { mode: 'channel', emptyStep: false, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right' },
  });
  const frame4 = () => mockFrame([{ x: 1, y: 0 }, { x: 0.5, y: 0 }, { x: -0.5, y: 0 }, { x: -1, y: 0 }]);

  it('rainbow gradient rebases per slice instead of spanning the concatenation', () => {
    const context = { effectStates: new Map(), assignedDacs: ['a', 'b'], time: 0 };
    const color = { id: 'color', instanceId: 'p1-rainbow', params: { mode: 'rainbow', rainbowSpread: 1, cycleSpeed: 0, rainbowOffset: 0 } };
    let result;
    for (let i = 0; i < 4; i++) result = applyEffects(frame4(), [delayChannel('p1-rd'), color], context);

    const dists = result.points._channelDistributions;
    expect(dists.size).toBe(2);
    // Both slices start the gradient at red and match index-for-index.
    for (let j = 0; j < 4; j++) {
      const a = dists.get(0).start + j * 8;
      const b = dists.get(1).start + j * 8;
      expect([result.points[b + 3], result.points[b + 4], result.points[b + 5]])
        .toEqual([result.points[a + 3], result.points[a + 4], result.points[a + 5]]);
    }
    expect(result.points[dists.get(1).start + 3]).toBe(255);
    expect(result.points[dists.get(1).start + 4]).toBe(0);
  });

  it('blanking cuts restart per slice', () => {
    const context = { effectStates: new Map(), assignedDacs: ['a', 'b'], time: 0 };
    const blanking = { id: 'blanking', instanceId: 'p1-blank', params: { blankingInterval: 2, spacing: 0, position: 1 } };
    let result;
    for (let i = 0; i < 4; i++) result = applyEffects(frame4(), [delayChannel('p1-bd'), blanking], context);

    const dists = result.points._channelDistributions;
    for (const dacIndex of [0, 1]) {
      const flags = [];
      for (let j = 0; j < 4; j++) flags.push(result.points[dists.get(dacIndex).start + j * 8 + 6]);
      expect(flags).toEqual([0, 1, 0, 1]);
    }
  });

  it('segment chase steps restart per slice', () => {
    const context = { effectStates: new Map(), assignedDacs: ['a', 'b'], chaseTime: 0, time: 0 };
    const chaseSeg = {
      id: 'chase', instanceId: 'p1-seg',
      params: { mode: 'segment', steps: 2, decay: 0, speed: 1, overlap: 1, direction: 'left_to_right', clock: 'time', playstyle: 'repeat' },
    };
    let result;
    for (let i = 0; i < 4; i++) result = applyEffects(frame4(), [delayChannel('p1-sd'), chaseSeg], context);

    const dists = result.points._channelDistributions;
    // Step 0 is lit in BOTH slices; a global walk would blank slice 1 entirely.
    expect(result.points[dists.get(0).start + 3]).toBe(255);
    expect(result.points[dists.get(1).start + 3]).toBe(255);
    expect(result.points[dists.get(1).start + 6]).toBe(0);
  });

  it('segment delay reads echoes from each slice', () => {
    const context = { effectStates: new Map(), assignedDacs: ['a', 'b'], chaseTime: 0, time: 0 };
    const delaySeg = {
      id: 'delay', instanceId: 'p1-segdelay',
      params: { mode: 'segment', steps: 2, delayAmount: 1 / 30, decay: 1, delayDirection: 'left_to_right' },
    };
    const marker = (v) => mockFrame(Array.from({ length: 6 }, (_, i) => ({ x: v + i * 0.1, y: 0 })));
    let result;
    for (const v of [0, 0.1, 0.2, 0.3]) result = applyEffects(marker(v), [chaseChannel('p1-segchase'), delaySeg], context);

    expect(result.points.length / 8).toBe(12);
    const dists = result.points._channelDistributions;
    expect(dists.size).toBe(2);
    // Slice-local step 1 (local point 3) shows the PREVIOUS frame's slice.
    expect(result.points[dists.get(0).start + 3 * 8]).toBeCloseTo(0.5);
    expect(result.points[dists.get(0).start]).toBeCloseTo(0.3);
  });

  it('frame delay concatenates echoes per slice and rebuilds distributions', () => {
    const context = { effectStates: new Map(), assignedDacs: ['a', 'b'], chaseTime: 0, time: 0 };
    const delayFrame = {
      id: 'delay', instanceId: 'p1-framedelay',
      params: { mode: 'frame', steps: 2, delayAmount: 1 / 30, decay: 1 },
    };
    const frame2 = () => mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    let result;
    for (let i = 0; i < 3; i++) result = applyEffects(frame2(), [chaseChannel('p1-framechase'), delayFrame], context);

    // Per slice: echo0 (2pts) + bridge (1pt) + echo1 (2pts) = 5 points.
    expect(result.points.length / 8).toBe(10);
    const dists = result.points._channelDistributions;
    expect(dists.size).toBe(2);
    expect(dists.get(0).length).toBe(40);
    expect(dists.get(1)).toEqual({ start: 40, length: 40 });
    // Slice 1 starts with its OWN current frame point, echo 1 is blank-led.
    expect(result.points[dists.get(1).start]).toBeCloseTo(1);
    expect(result.points[dists.get(1).start + 24 + 6]).toBe(1);
  });
});

describe('MAtrix phase distribution on animated effects (Phase 2)', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });
  const dacs4 = ['a', 'b', 'c', 'd'];
  const sliceStart = (result, i) => result.points._channelDistributions.get(i).start;
  const matrixParams = { matrixMode: true, matrixGroupCount: 1, matrixBlockSize: 1, matrixWingCount: 2, matrixDirection: 'left_to_right' };

  it('rotate distributes per DAC and offsets angle by wing-paired phase', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    expect(result.points.length / 8).toBe(8);
    expect(result.points._channelDistributions.size).toBe(4);
    // Wings=2 phases [0, .5, .5, 0] -> rotations [0, 180, 180, 0] degrees.
    const xs = [0, 1, 2, 3].map((i) => result.points[sliceStart(result, i)]);
    expect(xs[0]).toBeCloseTo(1);
    expect(xs[1]).toBeCloseTo(-1);
    expect(xs[2]).toBeCloseTo(-1);
    expect(xs[3]).toBeCloseTo(1);
  });

  it('wave shifts phase per wing pair', () => {
    const frame = mockFrame([{ x: 0.5, y: 0 }, { x: 0, y: 0 }]);
    const result = applyEffects(frame, [{
      id: 'wave', instanceId: 'mx-wave',
      params: { amplitude: 0.1, frequency: Math.PI, speed: 0, direction: 'x', ...matrixParams },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    const ys = [0, 1, 2, 3].map((i) => result.points[sliceStart(result, i) + 1]);
    expect(ys[0]).toBeCloseTo(0.1);
    expect(ys[1]).toBeCloseTo(-0.1);
    expect(ys[2]).toBeCloseTo(-0.1);
    expect(ys[3]).toBeCloseTo(0.1);
  });

  it('noise shifts its time phase per step', () => {
    const frame = mockFrame([{ x: 0, y: 0 }, { x: 0, y: 0 }]);
    const result = applyEffects(frame, [{
      id: 'noise', instanceId: 'mx-noise',
      params: { amplitude: 0.1, scale: 10, speed: 0, seed: 0, ...matrixParams, matrixWingCount: 1 },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // Wings=1 phases [0, .25, .5, .75]; DAC1 t = PI/2 -> x displacement ~0.0448.
    expect(result.points[sliceStart(result, 0)]).toBeCloseTo(0);
    expect(Math.abs(result.points[sliceStart(result, 1)] - 0.0448)).toBeLessThan(0.002);
  });

  it('rainbow color offsets hue per DAC slice', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const result = applyEffects(frame, [{
      id: 'color', instanceId: 'mx-color',
      params: { mode: 'rainbow', rainbowSpread: 1, cycleSpeed: 0, rainbowOffset: 0, ...matrixParams, matrixWingCount: 1 },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    expect(result.points.length / 8).toBe(8);
    const rgb = (i) => [3, 4, 5].map((o) => result.points[sliceStart(result, i) + o]);
    expect(rgb(0)).toEqual([255, 0, 0]);
    expect(rgb(2)).toEqual([0, 255, 255]);
  });

  it('strobe travels across wing pairs', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const result = applyEffects(frame, [{
      id: 'strobe', instanceId: 'mx-strobe',
      params: { strobeSpeed: 100, strobeAmount: 0.5, ...matrixParams },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // Phases [0, .5, .5, 0]: paired slices blank together at t=0.
    const flags = [0, 1, 2, 3].map((i) => result.points[sliceStart(result, i) + 6]);
    expect(flags).toEqual([1, 0, 0, 1]);
  });

  it('move bounce offsets by matrix phase', () => {
    const frame = mockFrame([{ x: 0.2, y: 0 }, { x: 0, y: 0 }]);
    const result = applyEffects(frame, [{
      id: 'move', instanceId: 'mx-move',
      params: { speedX: 0, speedY: 0, sizeX: 1, sizeY: 1, ...matrixParams },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    expect(result.points[sliceStart(result, 0)]).toBeCloseTo(0.2);
    expect(result.points[sliceStart(result, 1)]).toBeCloseTo(-0.2);
    expect(result.points[sliceStart(result, 3)]).toBeCloseTo(0.2);
  });

  it('saved group order maps phases to physical DACs (sliders still win)', () => {
    const previousStorage = globalThis.localStorage;
    const dacObj = (channel) => ({ ip: '10.0.0.1', channel });
    globalThis.localStorage = {
      getItem: (key) => (key === 'truelazer.matrix.groups'
        ? JSON.stringify([{
          name: 'Rev',
          outputs: ['10.0.0.1:2', '10.0.0.1:1', '10.0.0.1:4', '10.0.0.1:3'],
          groupCount: 1, blockSize: 1, wingCount: 1,
        }])
        : null),
      setItem: () => {},
    };
    try {
      const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
      const result = applyEffects(frame, [{
        id: 'rotate', instanceId: 'mx-rot-saved',
        params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixGroupName: 'Rev' },
      }], { assignedDacs: [dacObj(1), dacObj(2), dacObj(3), dacObj(4)], time: 0, effectStates: new Map() });

      // Saved order [ch2,ch1,ch4,ch3] + Wings=2 (slider wins over saved
      // wingCount=1): phase 0 lands on physical ch2+ch3 (indices 1,2).
      const xs = [0, 1, 2, 3].map((i) => result.points[sliceStart(result, i)]);
      expect(xs[0]).toBeCloseTo(-1);
      expect(xs[1]).toBeCloseTo(1);
      expect(xs[2]).toBeCloseTo(1);
      expect(xs[3]).toBeCloseTo(-1);
    } finally {
      if (previousStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previousStorage;
    }
  });

  it('does not distribute in preview context', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-preview',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map(), forPreview: true });

    expect(result.points.length / 8).toBe(2);
    expect(result.points._channelDistributions).toBeUndefined();
    expect(result.points[0]).toBeCloseTo(1);
  });

  it('reuses an existing distribution instead of re-spreading the buffer', () => {
    const context = { effectStates: new Map(), assignedDacs: dacs4, chaseTime: 0, time: 0 };
    const delayChannel = {
      id: 'delay', instanceId: 'mx-rd',
      params: { mode: 'channel', delayAmount: 1 / 30, decay: 1, delayDirection: 'left_to_right' },
    };
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    let result;
    for (let i = 0; i < 3; i++) {
      result = applyEffects(frame, [
        delayChannel,
        { id: 'rotate', instanceId: 'mx-rot-reuse', params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams } },
      ], context);
    }
    // Delay already made 4 slices of 2 points; rotate must not multiply again.
    expect(result.points.length / 8).toBe(8);
    expect(result.points._channelDistributions.size).toBe(4);
  });

  it('phase size scales the spread across channels', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-size',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixPhaseSize: 0.5 },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // Wings=2 step fractions [0,.5,.5,0] halved by Phase Size -> rotations
    // [0, 90, 90, 0] degrees instead of [0, 180, 180, 0].
    expect(result.points[sliceStart(result, 1)]).toBeCloseTo(0);
    expect(result.points[sliceStart(result, 1) + 1]).toBeCloseTo(1);
    expect(result.points[sliceStart(result, 0)]).toBeCloseTo(1);
  });

  it('low/high limit the phase range instead of spreading the full cycle', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-range',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixLow: 0, matrixHigh: 0.25 },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // Step fraction .5 mapped into [0, .25] -> offset .125 cycles = 45 degrees.
    expect(result.points[sliceStart(result, 1)]).toBeCloseTo(Math.SQRT1_2);
    expect(result.points[sliceStart(result, 1) + 1]).toBeCloseTo(Math.SQRT1_2);
    expect(result.points[sliceStart(result, 0)]).toBeCloseTo(1);
  });

  it('phase adds a base offset to every slice', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-phase',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixPhase: 0.25, matrixPhaseSize: 0 },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // Size 0 collapses the spread; the .25 base phase rotates every slice 90 degrees.
    for (let i = 0; i < 4; i++) {
      expect(result.points[sliceStart(result, i)]).toBeCloseTo(0);
      expect(result.points[sliceStart(result, i) + 1]).toBeCloseTo(1);
    }
  });

  it('high limits the rainbow spread across channels', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 0 }]);
    const result = applyEffects(frame, [{
      id: 'color', instanceId: 'mx-color-range',
      params: { mode: 'rainbow', rainbowSpread: 1, cycleSpeed: 0, rainbowOffset: 0, ...matrixParams, matrixWingCount: 1, matrixHigh: 0.25 },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    const rgb = (i) => [3, 4, 5].map((o) => result.points[sliceStart(result, i) + o]);
    expect(rgb(0)).toEqual([255, 0, 0]);
    // DAC4 step fraction .75 mapped into [0,.25] -> hue offset .1875 (sector 1).
    expect(rgb(3)).toEqual([223, 255, 0]);
  });

  it('form sine eases the spread instead of stepping linearly', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-sine',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixWingCount: 1, matrixForm: 'sine' },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // Step fractions [0,.25,.5,.75] shaped by sine -> [0,.5,1,.5] cycles
    // -> rotations [0, 180, 360, 180] degrees (linear would give 90/270).
    const xs = [0, 1, 2, 3].map((i) => result.points[sliceStart(result, i)]);
    expect(xs[0]).toBeCloseTo(1);
    expect(xs[1]).toBeCloseTo(-1);
    expect(xs[2]).toBeCloseTo(1);
    expect(xs[3]).toBeCloseTo(-1);
  });

  it('form square snaps channels to the two extremes', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-square',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixWingCount: 1, matrixForm: 'square', matrixHigh: 0.5 },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // Square snaps the second half to the High extreme (0.5 cycle = 180 degrees).
    const xs = [0, 1, 2, 3].map((i) => result.points[sliceStart(result, i)]);
    expect(xs[0]).toBeCloseTo(1);
    expect(xs[1]).toBeCloseTo(1);
    expect(xs[2]).toBeCloseTo(-1);
    expect(xs[3]).toBeCloseTo(-1);
  });

  it('form triangle peaks at mid-cycle', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const assignedDacs8 = Array.from({ length: 8 }, (_, i) => `dac${i}`);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-tri',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixWingCount: 1, matrixForm: 'triangle' },
    }], { assignedDacs: assignedDacs8, time: 0, effectStates: new Map() });

    // Step 1 fraction 1/8 shaped to 1/4 cycle -> 90 degree rotation.
    expect(result.points[sliceStart(result, 1)]).toBeCloseTo(0);
    expect(result.points[sliceStart(result, 1) + 1]).toBeCloseTo(1);
    // Step 4 fraction 1/2 shaped to 1 -> full cycle, back to identity.
    expect(result.points[sliceStart(result, 4)]).toBeCloseTo(1);
  });

  it('form ramp_down reverses the spread direction', () => {
    const frame = mockFrame([{ x: 1, y: 0 }, { x: 0, y: 1 }]);
    const result = applyEffects(frame, [{
      id: 'rotate', instanceId: 'mx-rot-rampdown',
      params: { angle: 0, speed: 0, direction: 'CW', ...matrixParams, matrixWingCount: 1, matrixForm: 'ramp_down' },
    }], { assignedDacs: dacs4, time: 0, effectStates: new Map() });

    // DAC2 fraction .25 shaped to .75 cycles -> 270 degrees (y = -1).
    expect(result.points[sliceStart(result, 1) + 1]).toBeCloseTo(-1);
    // DAC1 fraction 0 shaped to 1 -> full cycle, still +x.
    expect(result.points[sliceStart(result, 0)]).toBeCloseTo(1);
  });
});

describe('applyWarp (gravitational)', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });

  const getPoints = (frame) => {
    const pts = [];
    for (let i = 0; i < frame.points.length / 8; i++) {
      pts.push({ x: frame.points[i * 8], y: frame.points[i * 8 + 1] });
    }
    return pts;
  };

  it('should pull points toward the warp center with positive strength', () => {
    const frame = mockFrame([{ x: 0.5, y: 0.5 }]);
    const effects = [{
      id: 'warp',
      params: { amount: 0.5, posX: 0, posY: 0, radius: 1.0, decay: 2 }
    }];
    const result = applyEffects(frame, effects);
    const pts = getPoints(result);
    expect(pts[0].x).toBeLessThan(0.5);
    expect(pts[0].y).toBeLessThan(0.5);
    expect(pts[0].x).toBeGreaterThan(0);
  });

  it('should push points away from the warp center with negative strength', () => {
    const frame = mockFrame([{ x: 0.2, y: 0.2 }]);
    const effects = [{
      id: 'warp',
      params: { amount: -0.5, posX: 0, posY: 0, radius: 1.0, decay: 2 }
    }];
    const result = applyEffects(frame, effects);
    const pts = getPoints(result);
    expect(pts[0].x).toBeGreaterThan(0.2);
    expect(pts[0].y).toBeGreaterThan(0.2);
  });

  it('should leave points outside the radius untouched', () => {
    const frame = mockFrame([{ x: 0.9, y: 0.9 }]);
    const effects = [{
      id: 'warp',
      params: { amount: 2.0, posX: 0, posY: 0, radius: 0.5, decay: 2 }
    }];
    const result = applyEffects(frame, effects);
    const pts = getPoints(result);
    expect(pts[0].x).toBeCloseTo(0.9);
    expect(pts[0].y).toBeCloseTo(0.9);
  });

  it('should be time-independent (no animation over time)', () => {
    const frame = mockFrame([{ x: 0.4, y: 0.1, }, { x: 0.2, y: 0.3 }]);
    const effects = [{
      id: 'warp',
      params: { amount: 0.4, posX: 0, posY: 0, radius: 1.0, decay: 2 }
    }];
    const t1 = getPoints(applyEffects(frame, effects, { time: 0 }));
    const t2 = getPoints(applyEffects(frame, effects, { time: 5000 }));
    expect(t1).toEqual(t2);
  });

  it('should respect the warp position to influence different regions', () => {
    const frame = mockFrame([{ x: 0.1, y: 0.1 }]);
    const near = getPoints(applyEffects(frame, [{ id: 'warp', params: { amount: 0.5, posX: 0.1, posY: 0.1, radius: 0.5, decay: 2 } }]));
    const far = getPoints(applyEffects(frame, [{ id: 'warp', params: { amount: 0.5, posX: -0.1, posY: -0.1, radius: 0.5, decay: 2 } }]));
    expect(near[0].x).toBeCloseTo(0.1);
    expect(near[0].y).toBeCloseTo(0.1);
    expect(far[0].x).not.toBeCloseTo(0.1);
  });

  it('should mirror a speed-synced X onto a linked Y at runtime', () => {
    // fps sync at t=0 resolves posX to range[0] (-0.5). With linkXY on, posY
    // must use the SAME resolved value so the effect is symmetric.
    const makeFrame = () => mockFrame([{ x: 0.5, y: 0.1 }]);
    const effects = [{
      id: 'warp',
      instanceId: 'w',
      params: { amount: 0.5, posX: 0.3, posY: 0, radius: 1.5, decay: 1, linkXY: true },
    }];
    const syncSettings = { 'w.posX': { syncMode: 'fps', range: [-0.5, 0.5], speedMultiplier: 1 } };
    const context = { syncSettings, time: 0 };

    const linked = getPoints(applyEffects(makeFrame(), effects, context))[0];
    // Center (-0.5, -0.5): expected displacement toward it
    expect(linked.x).toBeCloseTo(0.4046, 2);
    expect(linked.y).toBeCloseTo(0.0428, 2);

    // Unlinked: posY stays at base 0, center becomes (-0.5, 0)
    const unlinkedEffects = [{
      id: 'warp',
      instanceId: 'w',
      params: { amount: 0.5, posX: 0.3, posY: 0, radius: 1.5, decay: 1, linkXY: false },
    }];
    const unlinked = getPoints(applyEffects(makeFrame(), unlinkedEffects, context))[0];
    expect(unlinked.x).toBeCloseTo(0.3358, 2);
    expect(unlinked.y).toBeCloseTo(0.0836, 2);
  });
});

describe('applyBlanking', () => {
  const createPointBuffer = (numPoints) => {
    const buf = new Float32Array(numPoints * 8);
    for (let i = 0; i < numPoints; i++) {
      buf[i * 8 + 0] = i; // x
      buf[i * 8 + 1] = 0; // y
      buf[i * 8 + 6] = 0; // blanking = 0
    }
    return buf;
  };

  it('does nothing when blankingInterval is 0 or negative', () => {
    const buf = createPointBuffer(100);
    applyBlanking(buf, 100, { blankingInterval: 0, spacing: 5 });
    for (let i = 0; i < 100; i++) {
      expect(buf[i * 8 + 6]).toBe(0);
    }
  });

  it('equally distributes blanking segments across points so the last segment has the same length', () => {
    const numPoints = 100;
    const buf = createPointBuffer(numPoints);
    // 4 blanking segments spaced equally along the shape
    applyBlanking(buf, numPoints, { blankingInterval: 4, spacing: 0 });

    // Each segment has length 25. With spacing=0, blankWidth=1 point at end of each segment.
    const blankedIndices = [];
    for (let i = 0; i < numPoints; i++) {
      if (buf[i * 8 + 6] === 1) {
        blankedIndices.push(i);
      }
    }

    // Exactly 4 blanking segments
    expect(blankedIndices).toEqual([24, 49, 74, 99]);

    // Segment lengths between blanks:
    // Segment 0: 0..24 (25 points, 1 blanked)
    // Segment 1: 25..49 (25 points, 1 blanked)
    // Segment 2: 50..74 (25 points, 1 blanked)
    // Segment 3: 75..99 (25 points, 1 blanked) -> Last segment length is identical to previous ones!
  });

  it('spacing changes the width between blanked segments equally across all segments', () => {
    const numPoints = 100;
    const buf = createPointBuffer(numPoints);
    // 4 blanking segments, spacing=4 -> blank width of 5 points per segment
    applyBlanking(buf, numPoints, { blankingInterval: 4, spacing: 4 });

    const blankedIndices = [];
    for (let i = 0; i < numPoints; i++) {
      if (buf[i * 8 + 6] === 1) {
        blankedIndices.push(i);
      }
    }

    // Each of the 4 segments has 5 blanked points at the end
    // Segment 0: 20..24
    // Segment 1: 45..49
    // Segment 2: 70..74
    // Segment 3: 95..99
    expect(blankedIndices.length).toBe(20);
    expect(blankedIndices.slice(0, 5)).toEqual([20, 21, 22, 23, 24]);
    expect(blankedIndices.slice(5, 10)).toEqual([45, 46, 47, 48, 49]);
    expect(blankedIndices.slice(10, 15)).toEqual([70, 71, 72, 73, 74]);
    expect(blankedIndices.slice(15, 20)).toEqual([95, 96, 97, 98, 99]);

    // Check that every segment has 20 lit points and 5 blanked points (last segment matches first)
    const litLengths = [
      blankedIndices[0] - 0,
      blankedIndices[5] - 25,
      blankedIndices[10] - 50,
      blankedIndices[15] - 75,
    ];
    expect(litLengths).toEqual([20, 20, 20, 20]);
  });

  it('handles non-divisible point counts evenly without cutting off the last segment', () => {
    const numPoints = 50;
    const buf = createPointBuffer(numPoints);
    // 3 segments on 50 points: segments will be round(50/3)=17, round(100/3)-17=17, 50-34=16
    applyBlanking(buf, numPoints, { blankingInterval: 3, spacing: 2 });

    const blankedBySegment = [[], [], []];
    // Segment ranges: 0..17, 17..33, 33..50
    for (let i = 0; i < numPoints; i++) {
      if (buf[i * 8 + 6] === 1) {
        if (i < 17) blankedBySegment[0].push(i);
        else if (i < 33) blankedBySegment[1].push(i);
        else blankedBySegment[2].push(i);
      }
    }

    // Every segment has 3 blanked points, including the last segment
    expect(blankedBySegment[0].length).toBe(3);
    expect(blankedBySegment[1].length).toBe(3);
    expect(blankedBySegment[2].length).toBe(3);
    // Last blanking segment ends exactly at the last point of the shape
    expect(blankedBySegment[2][2]).toBe(49);
  });

  it('works correctly within applyEffects pipeline', () => {
    const numPoints = 60;
    const points = new Float32Array(numPoints * 8);
    const frame = { points, isTypedArray: true };
    const effects = [{
      id: 'blanking',
      params: { blankingInterval: 3, spacing: 1, enabled: true }
    }];

    const result = applyEffects(frame, effects);
    let blankedCount = 0;
    for (let i = 0; i < numPoints; i++) {
      if (result.points[i * 8 + 6] === 1) blankedCount++;
    }
    // 3 segments * 2 blanked points = 6 blanked points
    expect(blankedCount).toBe(6);
  });

  it('position slides the blank window along each segment', () => {
    const numPoints = 100;
    const collectBlanked = (buf) => {
      const out = [];
      for (let i = 0; i < numPoints; i++) {
        if (buf[i * 8 + 6] === 1) out.push(i);
      }
      return out;
    };

    const startBuf = createPointBuffer(numPoints);
    applyBlanking(startBuf, numPoints, { blankingInterval: 4, spacing: 0, position: 0 });
    expect(collectBlanked(startBuf)).toEqual([0, 25, 50, 75]);

    const middleBuf = createPointBuffer(numPoints);
    applyBlanking(middleBuf, numPoints, { blankingInterval: 4, spacing: 0, position: 0.5 });
    expect(collectBlanked(middleBuf)).toEqual([12, 37, 62, 87]);
  });

  it('defaults missing or invalid position to the end of each segment', () => {
    const numPoints = 100;
    const collectBlanked = (buf) => {
      const out = [];
      for (let i = 0; i < numPoints; i++) {
        if (buf[i * 8 + 6] === 1) out.push(i);
      }
      return out;
    };

    const missing = createPointBuffer(numPoints);
    applyBlanking(missing, numPoints, { blankingInterval: 4, spacing: 0 });
    expect(collectBlanked(missing)).toEqual([24, 49, 74, 99]);

    const outOfRange = createPointBuffer(numPoints);
    applyBlanking(outOfRange, numPoints, { blankingInterval: 4, spacing: 0, position: 99 });
    expect(collectBlanked(outOfRange)).toEqual([24, 49, 74, 99]);
  });

  it('keeps wide blanking windows inside their segment when moved', () => {
    const numPoints = 100;
    const buf = createPointBuffer(numPoints);
    applyBlanking(buf, numPoints, { blankingInterval: 4, spacing: 4, position: 0 });

    const blanked = [];
    for (let i = 0; i < numPoints; i++) {
      if (buf[i * 8 + 6] === 1) blanked.push(i);
    }
    // 5-point windows start at each segment start and never cross the boundary.
    expect(blanked).toEqual([0, 1, 2, 3, 4, 25, 26, 27, 28, 29, 50, 51, 52, 53, 54, 75, 76, 77, 78, 79]);
  });
});

describe('applyColor', () => {
  const createBuffer = (numPoints) => new Float32Array(numPoints * 8);

  it('sets solid color correctly from hex and rgb values', () => {
    const numPoints = 10;
    const buf = createBuffer(numPoints);
    applyColor(buf, numPoints, { mode: 'solid', color: '#ff8800' });

    for (let i = 0; i < numPoints; i++) {
      expect(buf[i * 8 + 3]).toBe(255);
      expect(buf[i * 8 + 4]).toBe(136);
      expect(buf[i * 8 + 5]).toBe(0);
    }
  });

  it('keeps the HSV solid path lit all the way down to zero (brightness never snaps off early)', () => {
    const numPoints = 4;
    const buf = createBuffer(numPoints);
    applyColor(buf, numPoints, { mode: 'solid', hue: 0, saturation: 1, brightness: 0.25 }, 0);
    expect(buf[3]).toBeCloseTo(63.75);
    expect(buf[5]).toBe(0);
    applyColor(buf, numPoints, { mode: 'solid', hue: 0, saturation: 1, brightness: 0.02 }, 0);
    expect(buf[3]).toBeGreaterThan(0); // 5.1 — sub-8-bit levels must not vanish early
    applyColor(buf, numPoints, { mode: 'solid', hue: 0, saturation: 1, brightness: 0 }, 0);
    expect(buf[3]).toBe(0);
  });

  it('interpolates rainbow colors across points without NaN or out-of-bounds values', () => {
    const numPoints = 50;
    const buf = createBuffer(numPoints);
    applyColor(buf, numPoints, { mode: 'rainbow', rainbowSpread: 1.0, rainbowOffset: 0 }, 0);

    for (let i = 0; i < numPoints; i++) {
      const r = buf[i * 8 + 3];
      const g = buf[i * 8 + 4];
      const b = buf[i * 8 + 5];
      expect(Number.isFinite(r)).toBe(true);
      expect(Number.isFinite(g)).toBe(true);
      expect(Number.isFinite(b)).toBe(true);
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThanOrEqual(255);
      expect(g).toBeGreaterThanOrEqual(0);
      expect(g).toBeLessThanOrEqual(255);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(255);
    }
  });

  it('correctly uses preset palettes like fire without errors', () => {
    const numPoints = 20;
    const buf = createBuffer(numPoints);
    applyColor(buf, numPoints, { mode: 'rainbow', rainbowPalette: 'fire' }, 0);

    for (let i = 0; i < numPoints; i++) {
      expect(Number.isFinite(buf[i * 8 + 3])).toBe(true);
      expect(Number.isFinite(buf[i * 8 + 4])).toBe(true);
      expect(Number.isFinite(buf[i * 8 + 5])).toBe(true);
    }
  });

  it('handles negative offsets and reverse speeds without NaN or crash', () => {
    const numPoints = 20;
    const buf = createBuffer(numPoints);
    applyColor(buf, numPoints, {
      mode: 'palette',
      paletteColors: ['#ff0000', '#00ff00', '#0000ff'],
      paletteSpread: 1.0,
      rainbowOffset: -90,
      cycleSpeed: -2
    }, 1000);

    for (let i = 0; i < numPoints; i++) {
      expect(Number.isFinite(buf[i * 8 + 3])).toBe(true);
      expect(Number.isFinite(buf[i * 8 + 4])).toBe(true);
      expect(Number.isFinite(buf[i * 8 + 5])).toBe(true);
      expect(buf[i * 8 + 3]).toBeGreaterThanOrEqual(0);
      expect(buf[i * 8 + 4]).toBeGreaterThanOrEqual(0);
      expect(buf[i * 8 + 5]).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('applyRotate', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });

  const rotAngle = (frame) => {
    const pts = frame.points;
    return Math.atan2(pts[1], pts[0]);
  };

  const rotateEff = (speed) => [
    { id: 'rotate', instanceId: 'r1', params: { angle: 0, speed, direction: 'CW' } }
  ];

  it('keeps rotation continuous when speed changes mid-playback', () => {
    const effectStates = new Map();
    const frame = mockFrame([{ x: 1, y: 0 }]);

    // 2 seconds at speed 10 -> phase = 20 rad
    applyEffects(frame, rotateEff(10), { time: 0, effectStates });
    applyEffects(frame, rotateEff(10), { time: 2000, effectStates });
    const before = rotAngle(applyEffects(frame, rotateEff(10), { time: 2000, effectStates }));

    // Speed param changes at the same instant: rotation must NOT jump.
    const after = rotAngle(applyEffects(frame, rotateEff(120), { time: 2000, effectStates }));
    expect(after - before).toBeCloseTo(0, 5);

    // And it keeps advancing at the new rate afterwards.
    const later = rotAngle(applyEffects(frame, rotateEff(120), { time: 2100, effectStates }));
    const delta = ((later - after) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
    expect(delta).toBeCloseTo(12 % (2 * Math.PI), 1); // +0.1s * 120
  });

  it('falls back to absolute time when no effectStates is available', () => {
    const frame = mockFrame([{ x: 1, y: 0 }]);
    const a = rotAngle(applyEffects(frame, rotateEff(10), { time: 0 }));
    const b = rotAngle(applyEffects(frame, rotateEff(10), { time: 2000 }));
    const delta = ((b - a) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
    expect(delta).toBeCloseTo(20 % (2 * Math.PI), 1);
  });
});

describe('applyWave', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });

  const waveEff = (speed) => [
    { id: 'wave', instanceId: 'w1', params: { amplitude: 1, frequency: 1, speed, direction: 'y' } }
  ];

  it('keeps wave phase continuous when speed changes mid-playback', () => {
    const effectStates = new Map();
    const frame = mockFrame([{ x: 0, y: 0 }]);

    // 2 seconds at speed 10 -> phase = 20 rad
    applyEffects(frame, waveEff(10), { time: 0, effectStates });
    applyEffects(frame, waveEff(10), { time: 2000, effectStates });
    const before = applyEffects(frame, waveEff(10), { time: 2000, effectStates }).points[0];

    // Speed param changes at the same instant: displacement must NOT jump.
    const after = applyEffects(frame, waveEff(120), { time: 2000, effectStates }).points[0];
    expect(after).toBeCloseTo(before, 5);

    // And it keeps advancing at the new rate afterwards (phase 20 + 0.1s * 120 = 32 rad).
    const later = applyEffects(frame, waveEff(120), { time: 2100, effectStates }).points[0];
    expect(later).toBeCloseTo(Math.sin(32 % (2 * Math.PI)), 5);
  });

  it('falls back to absolute time when no effectStates is available', () => {
    const frame = mockFrame([{ x: 0, y: 0 }]);
    const t1 = applyEffects(frame, waveEff(10), { time: 0 }).points[0];
    const t2 = applyEffects(frame, waveEff(10), { time: 2000 }).points[0];
    expect(t1).toBeCloseTo(Math.sin(0), 5);
    expect(t2).toBeCloseTo(Math.sin(20 % (2 * Math.PI)), 5);
  });
});

describe('runaway point cap', () => {
  const mockFrame = (points) => ({
    points: new Float32Array(points.flatMap(p => [p.x, p.y, 0, 255, 255, 255, 0, 0])),
    isTypedArray: true
  });

  it('caps a mirror xN + frame delay stack so no output ever exceeds MAX_EFFECT_POINTS', () => {
    const frame = mockFrame(Array.from({ length: 4000 }, (_, i) => ({ x: (i % 2) - 0.5, y: 0 })));
    const effects = [
      { id: 'mirror', instanceId: 'm1', params: { mode: 'x+', axisOffset: 0.2, additive: true } },
      { id: 'mirror', instanceId: 'm2', params: { mode: 'y+', axisOffset: 0.1, additive: true } },
      { id: 'mirror', instanceId: 'm3', params: { mode: 'x+', axisOffset: -0.3, additive: true } },
      { id: 'mirror', instanceId: 'm4', params: { mode: 'y+', axisOffset: -0.2, additive: true } },
      { id: 'delay', instanceId: 'd1', params: { mode: 'frame', delayAmount: 1 / 30, steps: 20, decay: 0.8 } }
    ];

    // Un-capped: 4000 * 2^4 * 20 = 1.28M points -> formerly blew up past 100k
    // and tripped an out-of-range error downstream. Must stay bounded and valid.
    const effectStates = new Map();
    for (let i = 0; i < 3; i++) {
      const result = applyEffects(frame, effects, { effectStates, time: i * 100 });
      expect(result.points.length / 8).toBeLessThanOrEqual(16000);
      expect(result.points.length / 8).toBeGreaterThan(0);
    }
  });

  it('bounds frame-mode delay output to the per-frame point budget while keeping the echo count', () => {
    const frame = mockFrame(Array.from({ length: 2000 }, (_, i) => ({ x: (i % 2) - 0.5, y: 0 })));
    const effectStates = new Map();
    const effect = { id: 'delay', instanceId: 'fb1', params: { mode: 'frame', delayAmount: 1 / 30, steps: 20, decay: 0.8 } };

    const over = applyEffects(frame, [effect], { effectStates, time: 0 });
    expect(over.points.length / 8).toBeLessThanOrEqual(DEFAULT_FRAME_POINT_BUDGET);
    expect(over.points.length / 8).toBeGreaterThan(0);

    // Under-budget frames must pass through untouched (2000 pts, steps 1).
    const under = applyEffects(mockFrame([{ x: 0, y: 0 }, { x: 0, y: 1 }]), 
      [{ id: 'delay', instanceId: 'fb2', params: { mode: 'frame', delayAmount: 1 / 30, steps: 1, decay: 0.8 } }],
      { effectStates: new Map(), time: 0 });
    expect(under.points.length / 8).toBe(2);
  });

  it('honors an explicit context.framePointBudget override', () => {
    const frame = mockFrame(Array.from({ length: 400 }, (_, i) => ({ x: (i % 2) - 0.5, y: 0 })));
    const effect = { id: 'delay', instanceId: 'fb3', params: { mode: 'frame', delayAmount: 1 / 30, steps: 20, decay: 0.8 } };
    const result = applyEffects(frame, [effect], { effectStates: new Map(), time: 0, framePointBudget: 500 });
    expect(result.points.length / 8).toBeLessThanOrEqual(500);
  });

  it('reduces collinear (straight-line) frames without blowing the call stack', () => {
    // A drawn-out straight line: every interior point sits on the start-end
    // chord. The old recursive Douglas-Peucker recurred once per point here
    // and died with "Maximum call stack size exceeded" on mirror/delay stacks.
    const N = 30000;
    const pts = new Float32Array(N * 8);
    let off = 0;
    for (let i = 0; i < N; i++) {
      pts[off] = -1 + (2 * i) / (N - 1);
      pts[off + 1] = 0.5;
      pts[off + 3] = 255; pts[off + 4] = 255; pts[off + 5] = 255;
      off += 8;
    }
    let reduced;
    expect(() => { reduced = reduceFramePoints(pts, N, 1000); }).not.toThrow();
    expect(reduced.length / 8).toBeLessThanOrEqual(1000);
    expect(reduced.length).toBeGreaterThan(0);
  });
});
