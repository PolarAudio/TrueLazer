import { describe, it, expect } from 'vitest';
import { effectDefinitions } from './effectDefinitions';
import { applyEffects } from './effects';
import { generateCircle } from './generators';
import { toFlat8 } from './timelineCompile';
import { buildChannelEffects, applyCueEffectOverrides } from './timelineAutomation';
import { effectSolidColor } from './timelineClipColor';

const GEN_GREEN = { radius: 0.5, numPoints: 10, r: 0, g: 255, b: 0 };
const baseFrame = () => toFlat8(generateCircle(GEN_GREEN).points);
const expectRgb = (frame, expected) => {
    for (let i = 0; i < 3; i++) expect(frame[3 + i]).toBeCloseTo(expected[i], 2);
};

const shortColorLane = () => ({
    id: 'l1',
    channelId: 'ch1',
    clips: [{
        id: 'ac1', startTime: 1, duration: 1,
        effectId: 'color', paramId: 'brightness',
        values: {}, keyframes: [],
    }],
});

function compileAt(t, overrides = {}) {
    const effects = applyCueEffectOverrides(buildChannelEffects([shortColorLane()], t, 'ch1'), overrides);
    const frame = effects.length
        ? applyEffects({ points: baseFrame(), isTypedArray: true }, effects, { time: t * 1000 }).points
        : baseFrame();
    return { effects, frame };
}

describe('Timeline Color effect scope and picker parity', () => {
    it('default Color params have hex and HSV aligned to red (picker shows what the laser outputs)', () => {
        const def = effectDefinitions.find((d) => d.id === 'color');
        expect(effectSolidColor(def.defaultParams)).toBe('#ff0000');
        const frame = applyEffects(
            { points: baseFrame(), isTypedArray: true },
            [{ id: 'color', params: { ...def.defaultParams } }],
            { time: 1500 },
        ).points;
        expectRgb(frame, [255, 0, 0]);
    });

    it('HSV wins over stale hex when showing a picker/swatch (legacy projects)', () => {
        expect(effectSolidColor({ color: '#ffffff', hue: 0, saturation: 1, brightness: 1 })).toBe('#ff0000');
        expect(effectSolidColor({ color: '#ffffff', hue: 2 / 3, saturation: 1, brightness: 1 })).toBe('#0000ff');
    });

    it('a short Color effect clip only recolours its own time window, preserving generator colour elsewhere', () => {
        expectRgb(compileAt(0.5).frame, [0, 255, 0]);
        expectRgb(compileAt(1.5).frame, [255, 0, 0]);
        expectRgb(compileAt(3.0).frame, [0, 255, 0]);
    });

    it('a per-clip colour override recolours the active Color effect without creating a full-clip red effect', () => {
        const override = { color: { color: '#0000ff', hue: 2 / 3, saturation: 1, brightness: 1 } };
        expect(compileAt(0.5, override).effects).toHaveLength(0);
        expectRgb(compileAt(0.5, override).frame, [0, 255, 0]);
        expectRgb(compileAt(1.5, override).frame, [0, 0, 255]);
        expect(compileAt(3.0, override).effects).toHaveLength(0);
        expectRgb(compileAt(3.0, override).frame, [0, 255, 0]);
    });

    it('has no separate solid hex colour picker control between Mode and TrueGrid', () => {
        const def = effectDefinitions.find((d) => d.id === 'color');
        expect(def.paramControls.some((c) => c.type === 'color')).toBe(false);
        expect(def.paramControls[0].id).toBe('mode');
        expect(def.paramControls.find((c) => c.id === 'matrixMode')).toBeTruthy();
    });

    it('uses one canonical solid colour path for hex, RGB and HSV', () => {
        const run = (params) => applyEffects(
            { points: baseFrame(), isTypedArray: true },
            [{ id: 'color', params: { ...effectDefinitions.find((d) => d.id === 'color').defaultParams, ...params } }],
            { time: 1500 },
        ).points;
        // Hex-only (no HSV params), legacy RGB-only, and HSV all agree.
        expectRgb(run({ hue: undefined, saturation: undefined, brightness: undefined, color: '#0080ff' }), [0, 128, 255]);
        expectRgb(run({ hue: undefined, saturation: undefined, brightness: undefined, color: null, r: 0, g: 128, b: 255 }), [0, 128, 255]);
        expectRgb(run({ hue: 2 / 3, saturation: 1, brightness: 1, color: '#0080ff' }), [0, 0, 255]);
    });

    it('rainbow and palette modes override the generator colour along the clip', () => {
        const def = effectDefinitions.find((d) => d.id === 'color');
        const expected = { rainbow: [0, 255, 185], palette: [0, 46, 209] };
        for (const mode of ['rainbow', 'palette']) {
            const { effects, frame } = compileAt(1.5, { color: { mode } });
            expect(effects[0].params.mode).toBe(mode);
            expectRgb(frame.slice(0, 8), [255, 0, 0]);
            expectRgb(frame.slice(5 * 8, 6 * 8), expected[mode]);
        }
        // Outside the Color clip the generator's own colour still shows.
        expectRgb(compileAt(0.5, { color: { mode: 'rainbow' } }).frame, [0, 255, 0]);
    });

    it('an automated hue curve drives output even when a legacy static colour override exists', () => {
        const hueLane = {
            id: 'hue-lane',
            channelId: 'ch1',
            clips: [{
                id: 'hue-clip', startTime: 0, duration: 2,
                effectId: 'color', paramId: 'hue', values: {},
                keyframes: [{ id: 'k1', time: 0, value: 0 }, { id: 'k2', time: 1, value: 2 / 3 }],
            }],
        };
        const legacyOverride = { color: { color: '#ff0000', hue: 0, saturation: 1, brightness: 1 } };
        const curveDrivenParams = new Set(['hue']);
        const effects = applyCueEffectOverrides(buildChannelEffects([hueLane], 1.5, 'ch1'), legacyOverride, curveDrivenParams);
        const frame = applyEffects({ points: baseFrame(), isTypedArray: true }, effects, { time: 1500 }).points;
        expect(effects[0].params.hue).toBeCloseTo(2 / 3, 3);
        expectRgb(frame, [0, 0, 255]);

        // Without curve precedence, the legacy hex override still wins (static case).
        const staticEffects = applyCueEffectOverrides(buildChannelEffects([shortColorLane()], 1.5, 'ch1'), legacyOverride, new Set());
        const staticFrame = applyEffects({ points: baseFrame(), isTypedArray: true }, staticEffects, { time: 1500 }).points;
        expectRgb(staticFrame, [255, 0, 0]);
    });
});
