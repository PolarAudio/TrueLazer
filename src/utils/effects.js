import { effectDefinitions } from './effectDefinitions';
import { reduceFramePoints } from './pointReducer';
import { evaluateEnvelope, isEnvelopeEnabled, mapEnvelopeToRange, shouldUseQuantize } from './envelopeCurve';
import { matrixChannelSteps, matrixStepForm } from './matrixEffects';

// Hard safety cap for the per-frame effect pipeline. Effects that multiply
// points (mirror additive, delay/chase in frame mode) compound multiplicatively,
// so a mirror×N + delay stack can run away to six-figure point counts and blow
// past every consumer's assumptions ("out of range", giant allocations). No DAC
// budget (~pps/fps, ~1000 at 30kpps/30fps, ILDA frames ≤ 4000) can ever render
// beyond this, so capping early loses no visible output — it only stops the
// runaway. `reduceFramePoints` is shape-preserving: blanks, corner dwell and
// lit-run structure survive the reduction.
export const MAX_EFFECT_POINTS = 16000;

// Per-frame point budget used to bound frame-mode delay output. Frame mode
// concatenates ~numPoints per echo, so steps>5 on a dense frame yields
// thousands of points that no DAC frame can digest — the send stage decimates
// to ~1k anyway, so the extra points are pure waste that inflates stats way
// over 100% (and formerly crashed the pipeline). The effect preserves the
// number of echoes and only trims per-echo fidelity when the concatenation
// would exceed this budget. Overridable per-call via context.framePointBudget.
export const DEFAULT_FRAME_POINT_BUDGET = 1000;

// Animated effects that can consume a MAtrix phase offset per DAC slice
// (Phase 2). When matrixMode is on, the frame is spread to one slice per
// assigned DAC and each slice's animation phase is shifted by its matrix
// step fraction, so paired wings (e.g. ch1+ch16) share phase.
const MATRIX_PHASE_EFFECTS = new Set(['rotate', 'wave', 'noise', 'color', 'move', 'strobe']);

// X/Y axis pairs that stay in lockstep when the effect's `linkXY` flag is on:
// animating one axis also mirrors its resolved value onto the partner (unless
// the partner has its own speed-sync setting).
const linkedParamPairs = {};
for (const def of effectDefinitions) {
    if (!def.linkPairs) continue;
    linkedParamPairs[def.id] = linkedParamPairs[def.id] || {};
    for (const pair of def.linkPairs) {
        if (Array.isArray(pair) && pair.length === 2) {
            linkedParamPairs[def.id][pair[0]] = pair[1];
            linkedParamPairs[def.id][pair[1]] = pair[0];
        }
    }
}

// Cache definitions by ID for O(1) lookup
const definitionsById = effectDefinitions.reduce((acc, def) => {
    acc[def.id] = def;
    return acc;
}, {});

const withDefaults = (params, defaults) => {
    // Optimization: If params already contains all keys, avoid spreading
    // For now, keep it simple but avoid calling this in the tightest loops if possible
    return { ...defaults, ...params };
};

export function calculateAnimPhase(rawProgress, settings, baseValue, range) {
    const style = settings.style || 'loop';
    const direction = settings.direction || 'forward';
    if (direction === 'pause') return baseValue;

    let progress = rawProgress;
    if (style === 'bounce') {
        progress *= 2;
    }

    let animPhase = 0;
    if (style === 'once') {
        animPhase = Math.min(progress, 1.0);
        if (direction === 'backward') animPhase = 1.0 - animPhase;
    } else if (style === 'bounce') {
        let localPhase = progress % 1.0;
        const lap = Math.floor(progress);
        if (lap % 2 === 1) animPhase = 1.0 - localPhase;
        else animPhase = localPhase;
        if (direction === 'backward') animPhase = 1.0 - animPhase;
    } else {
        animPhase = progress % 1.0;
        if (direction === 'backward') animPhase = 1.0 - animPhase;
    }

    // Envelope Curve: applied after selected sync + speed + playstyle, before range mapping.
    // No overshoot; normalized curve output is clamped 0..1; output is clamped to range.
    if (isEnvelopeEnabled(settings)) {
        let envPhase = animPhase;
        if (style !== 'once' && style !== 'bounce') {
            envPhase = ((envPhase % 1.0) + 1.0) % 1.0;
        } else {
            envPhase = Math.max(0, Math.min(1, envPhase));
        }
        const envValue = evaluateEnvelope(settings.envelope, envPhase);
        if (range && Array.isArray(range) && range.length === 2) {
            return mapEnvelopeToRange(envValue, range, baseValue);
        }
        return baseValue;
    }

    if (range && Array.isArray(range) && range.length === 2) {
        return range[0] + (range[1] - range[0]) * animPhase;
    }

    return baseValue;
}

// Helper to resolve animated parameter values
export function resolveParam(key, baseValue, animSettings, context, minVal, maxValue) {
    if (!animSettings) return baseValue;

    // Handle legacy simple string mode or object mode
    const settings = typeof animSettings === 'string'
        ? { syncMode: animSettings }
        : animSettings;

    if (!settings.syncMode) return baseValue;

    const { time, progress = 0, bpm = 120, clipDuration = 0, fftLevels = { low: 0, mid: 0, high: 0 }, activationTime = 0 } = context;

    // Resolve range
    let range = settings.range;
    if (!range || !Array.isArray(range) || range.length !== 2) {
        if (minVal !== undefined && maxValue !== undefined) {
            range = [minVal, maxValue];
        }
    }

    let rawProgress = 0;

    // 1. Calculate Raw Progress (Unwrapped, 0..infinity)
    const speedMult = settings.speedMultiplier || 1.0;
    const style = settings.style || 'loop';

    if (style === 'once' && activationTime > 0) {
        // Special case for 'once': use absolute time since activation
        const elapsed = (time - activationTime) * 0.001; // seconds
        // Map elapsed to progress using duration logic
        let duration = 1.0;
        if (settings.syncMode === 'timeline') {
            duration = Math.max(0.01, settings.duration || 1.0);
        } else if (settings.syncMode === 'bpm') {
            const paramBeats = Math.max(0.1, settings.beats || 4);
            const bps = bpm / 60;
            duration = paramBeats / (bps || 2);
        } else if (settings.syncMode === 'fps') {
            rawProgress = elapsed * speedMult;
            return calculateAnimPhase(rawProgress, settings, baseValue, range);
        }

        rawProgress = (elapsed / duration) * speedMult;
    } else if (settings.syncMode === 'fps') {
        rawProgress = (time * 0.001 * speedMult);
    } else if (settings.syncMode === 'timeline') {
        const paramDur = Math.max(0.01, settings.duration || 1.0);
        if (clipDuration > 0) {
            const clipTime = progress * clipDuration;
            rawProgress = (clipTime / paramDur) * speedMult;
        } else {
            rawProgress = 0;
        }
    } else if (settings.syncMode === 'bpm') {
        const paramBeats = Math.max(0.1, settings.beats || 4);
        const bps = bpm / 60;
        const paramDur = paramBeats / (bps || 2);

        if (clipDuration > 0) {
            const clipTime = progress * clipDuration;
            rawProgress = (clipTime / paramDur) * speedMult;
        } else {
            rawProgress = 0;
        }
    } else if (settings.syncMode === 'fft') {
        const level = fftLevels[settings.fftRange || 'low'] || 0;
        if (isEnvelopeEnabled(settings)) {
            // Envelope applies after FFT speed source instead of returning early.
            rawProgress = level;
        } else {
            if (range) return range[0] + (range[1] - range[0]) * level;
            return baseValue;
        }
    }

    // Quantize param transport position (BPM-synced): snap progress to beat/bar grid.
    // Envelope Curve is OR Quantize, not both: envelope snapping overrides quantize.
    if (shouldUseQuantize(settings) && settings.syncMode === 'bpm' && settings.quantize && settings.quantize !== 'off') {
        const qBeats = ({ '1/4': 0.25, '1/2': 0.5, '1': 1, 'bar': 4, '2bar': 8, '4bar': 16 })[settings.quantize];
        const paramBeats = Math.max(0.1, settings.beats || 4);
        if (qBeats && Number.isFinite(qBeats)) {
            const stepCycles = qBeats / paramBeats;
            if (stepCycles > 0.000001) {
                rawProgress = Math.floor(rawProgress / stepCycles) * stepCycles;
            }
        }
    }

    return calculateAnimPhase(rawProgress, settings, baseValue, range);
}

function resolveFftValue(level, baseValue, settings) {
    const range = settings.range;
    if (range && Array.isArray(range) && range.length === 2) {
        return range[0] + (range[1] - range[0]) * level;
    }
    return baseValue;
}

function reduceChannelDistributedPoints(points, maxPointsPerSlice) {
    const dists = points._channelDistributions;
    if (!dists || dists.size === 0) return points;
    const keys = Array.from(dists.keys()).sort((a, b) => dists.get(a).start - dists.get(b).start);
    const outSlices = [];
    const newDists = new Map();
    let outOffset = 0;
    for (const key of keys) {
        const d = dists.get(key);
        const start = Math.max(0, d.start);
        const end = Math.min(start + d.length, points.length);
        if (end <= start) continue;
        const slice = points.subarray(start, end);
        const reduced = reduceFramePoints(slice, slice.length / 8, maxPointsPerSlice);
        if (reduced.length === 0) continue;
        newDists.set(key, { start: outOffset, length: reduced.length });
        outSlices.push(reduced);
        outOffset += reduced.length;
    }
    const result = new Float32Array(outOffset);
    let o = 0;
    for (const s of outSlices) {
        result.set(s, o);
        o += s.length;
    }
    result._channelDistributions = newDists;
    return result;
}

// Spread a single logical frame into one identical slice per DAC, keyed by
// physical DAC index — the same layout channel Delay/Chase emit, so the DAC
// send path and downstream slice-aware effects treat it uniformly.
function distributePointsPerDac(points, numPoints, dacCount) {
    const sliceLen = numPoints * 8;
    const buffer = new Float32Array(sliceLen * dacCount);
    const distributions = new Map();
    for (let i = 0; i < dacCount; i++) {
        const start = i * sliceLen;
        buffer.set(points.subarray(0, sliceLen), start);
        distributions.set(i, { start, length: sliceLen });
    }
    buffer._channelDistributions = distributions;
    return buffer;
}

// Global processing buffer and utilities for performance
let globalProcessingBuffer = new Float32Array(1024 * 8);
let globalBufferResizeCount = 0;
function ensureBufferSize(numPoints) {
    if (globalProcessingBuffer.length < numPoints * 8) {
        const newSize = Math.max(numPoints * 8 * 2, 1024 * 8 * 2);
        globalProcessingBuffer = new Float32Array(newSize);
        globalBufferResizeCount++;
    }
}

export function applyEffects(frame, effects, context = {}) {
    const { progress = 0, time = performance.now(), effectStates, syncSettings = {}, fftLevels, direction = 'forward', style = 'loop' } = context;

    // Apply playback direction and style to progress for effects
    let effectiveProgress = progress;
    if (direction !== 'forward' || style !== 'loop') {
        effectiveProgress = calculateAnimPhase(progress, { style, direction }, 0, [0, 1]);
    }

    if (!effects || effects.length === 0) return frame;

    const sourcePoints = frame.points;
    const isSourceTyped = sourcePoints instanceof Float32Array;
    const numPointsCount = isSourceTyped ? (sourcePoints.length / 8) : sourcePoints.length;

    // Copy source to global processing buffer
    let currentNumPoints = numPointsCount;
    ensureBufferSize(numPointsCount);
    let activePoints = globalProcessingBuffer;
    if (isSourceTyped) {
        activePoints.set(sourcePoints);
        // Float32Array.set() copies elements only — the per-channel
        // distribution map (an expando on the source buffer) would be lost
        // when a channel-mode frame crosses from one applyEffects pass to
        // the next (clip -> layer -> master in App.jsx). The next channel
        // effect would then treat the concatenated slices as a single
        // frame and replicate the whole buffer per DAC (N^2 point blowup).
        // Carry the map over explicitly, and clear any stale map left on
        // the shared processing buffer by an earlier call.
        if (sourcePoints._channelDistributions) {
            activePoints._channelDistributions = sourcePoints._channelDistributions;
        } else {
            delete activePoints._channelDistributions;
        }
    } else {
        delete activePoints._channelDistributions;
        // Fallback copy for non-typed arrays (objects)
        for (let i = 0; i < currentNumPoints; i++) {
            const p = sourcePoints[i];
            const offset = i * 8;
            activePoints[offset] = p.x ?? 0;
            activePoints[offset + 1] = p.y ?? 0;
            activePoints[offset + 2] = p.z ?? 0;
            activePoints[offset + 3] = p.r ?? 255;
            activePoints[offset + 4] = p.g ?? 255;
            activePoints[offset + 5] = p.b ?? 255;
            activePoints[offset + 6] = p.blanking ? 1 : 0;
            activePoints[offset + 7] = p.lastPoint ? 1 : 0;
        }
    }

    // Process each effect in sequence
    for (const effect of effects) {
        const params = effect.params;
        if (params?.enabled === false) continue;

        const instancePrefix = effect.instanceId ? `${effect.instanceId}.` : `${effect.id}.`;
        let needsResolution = false;
        for (const key in params) {
            if (syncSettings[instancePrefix + key]) {
                needsResolution = true;
                break;
            }
        }

        // Resolve synced parameters if needed
        let resolvedParams = params;
        if (needsResolution) {
            resolvedParams = { ...params };
            const linkXY = params.linkXY !== false;
            const pairs = linkedParamPairs[effect.id];
            for (const key in resolvedParams) {
                const paramKey = instancePrefix + key;
                if (syncSettings[paramKey]) {
                    resolvedParams[key] = resolveParam(key.replace(instancePrefix, ''), resolvedParams[key], syncSettings[paramKey], context);
                    if (linkXY && pairs && pairs[key] && !syncSettings[instancePrefix + pairs[key]] && resolvedParams[pairs[key]] !== undefined) {
                        resolvedParams[pairs[key]] = resolvedParams[key];
                    }
                }
            }
        }

        // MAtrix phase distribution (Phase 2): animated effects with
        // matrixMode on spread the frame to one slice per assigned DAC
        // (once — later effects reuse the distribution) and shift each
        // slice's animation phase by its matrix step fraction
        // (step / group cycle length). The base progression still follows
        // the clip/effect clock carried in context (fps/bpm/clipDuration
        // and each effect's own time base); the matrix offset is a
        // fraction of the effect's own cycle, so wings pairing in the
        // step map means paired outputs share phase at every instant.
        // Previews keep the single-frame shape (phase 0), like channel
        // Delay previews show the undistributed source.
        let matrixPhaseFor = null;
        if (MATRIX_PHASE_EFFECTS.has(effect.id) && (resolvedParams.matrixMode || resolvedParams.useMatrix) && !context.forPreview) {
            const assigned = context.assignedDacs;
            if (Array.isArray(assigned) && assigned.length > 0) {
                if (!(activePoints._channelDistributions && activePoints._channelDistributions.size > 0)) {
                    activePoints = distributePointsPerDac(activePoints, currentNumPoints, assigned.length);
                    currentNumPoints = activePoints.length / 8;
                }
                const selection = resolveMatrixGroupSelection(assigned, resolvedParams);
                const info = matrixChannelSteps(assigned.length, {
                    groupCount: resolvedParams.matrixGroupCount ?? 1,
                    blockSize: resolvedParams.matrixBlockSize ?? 1,
                    wingCount: resolvedParams.matrixWingCount ?? 1,
                    direction: resolvedParams.matrixDirection ?? 'left_to_right',
                });
                // Spread shaping: offset = Phase + Low + (High-Low) * Form(stepFraction)
                // * PhaseSize (all cycle fractions, defaults 0/0/1/1 + Linear = full
                // spread). Phase Size scales how much of the cycle the group
                // progression covers; Low/High limit the phase range it maps
                // into — e.g. High=0.25 keeps a rainbow spread across channels
                // inside one quarter of the spectrum instead of the full cycle.
                const clamp01 = (v, fallback) => {
                    const n = Number(v);
                    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
                };
                const mPhase = clamp01(resolvedParams.matrixPhase, 0);
                const mSize = clamp01(resolvedParams.matrixPhaseSize, 1);
                const mLow = clamp01(resolvedParams.matrixLow, 0);
                const mHigh = Math.max(mLow, clamp01(resolvedParams.matrixHigh, 1));
                matrixPhaseFor = (physicalIndex) => {
                    const mapped = selection.matrixIndexByPhysical[physicalIndex];
                    const pos = Number.isFinite(mapped) ? mapped : physicalIndex;
                    const cycle = Math.max(1, info.groupCounts[info.groupIds[pos] || 0] || 1);
                    const stepFraction = ((info.steps[pos] || 0) % cycle) / cycle;
                    const shaped = matrixStepForm(resolvedParams.matrixForm, stepFraction);
                    return mPhase + mLow + (mHigh - mLow) * shaped * mSize;
                };
            }
        }
        const phaseArg = (dacIndex) => (matrixPhaseFor ? matrixPhaseFor(dacIndex) : 0);

        // Slice-local dispatch for in-place effects: when the buffer is
        // per-channel distributed, each slice is a logical frame again.
        // Subarray views share memory with the parent buffer, so handlers
        // mutate their slice in place with zero copies, and index-based
        // effects (rainbow/palette gradients, blanking segments) rebase
        // per slice instead of spanning the concatenation. Continuous-phase
        // handlers (rotate/wave/noise) are safe to call once per slice at
        // the same timestamp: only the first call integrates dt.
        const runInPlace = (fn) => {
            const dists = activePoints._channelDistributions;
            if (dists && dists.size > 0) {
                for (const [dacIndex, dist] of dists.entries()) {
                    const start = Math.max(0, dist.start);
                    const end = Math.min(dist.start + dist.length, activePoints.length);
                    if (end <= start) continue;
                    fn(activePoints.subarray(start, end), (end - start) / 8, dacIndex);
                }
            } else {
                fn(activePoints, currentNumPoints, 0);
            }
        };

        // Dispatch to appropriate handler
        switch (effect.id) {
            // --- Existing effects ---
            case 'rotate': runInPlace((pts, n, dacIndex) => applyRotate(pts, n, resolvedParams, effectiveProgress, time, effectStates, effect.instanceId, phaseArg(dacIndex))); break;
            case 'scale': runInPlace((pts, n) => applyScale(pts, n, resolvedParams)); break;
            case 'translate': runInPlace((pts, n) => applyTranslate(pts, n, resolvedParams)); break;
            case 'color': runInPlace((pts, n, dacIndex) => applyColor(pts, n, resolvedParams, time, phaseArg(dacIndex))); break;
            case 'wave': runInPlace((pts, n, dacIndex) => applyWave(pts, n, resolvedParams, time, effectStates, effect.instanceId, phaseArg(dacIndex))); break;
            case 'blanking': runInPlace((pts, n) => applyBlanking(pts, n, resolvedParams)); break;
            case 'strobe': runInPlace((pts, n, dacIndex) => applyStrobe(pts, n, resolvedParams, time, phaseArg(dacIndex))); break;
            case 'mirror':
                activePoints = applyMirror(activePoints, currentNumPoints, resolvedParams);
                currentNumPoints = activePoints.length / 8;
                break;
            case 'warp': runInPlace((pts, n) => applyWarp(pts, n, resolvedParams)); break;
            case 'move': runInPlace((pts, n, dacIndex) => applyMove(pts, n, resolvedParams, time, phaseArg(dacIndex))); break;
            case 'delay': 
                if (effectStates && effect.instanceId) { 
                    activePoints = applyDelay(activePoints, currentNumPoints, resolvedParams, effectStates, effect.instanceId, context); 
                    currentNumPoints = activePoints.length / 8;
                } 
                break;
            case 'chase': 
                activePoints = applyChase(activePoints, currentNumPoints, resolvedParams, time, context); 
                currentNumPoints = activePoints.length / 8;
                break;

            // --- New point‑based effects ---
            case 'invert': runInPlace((pts, n) => applyInvert(pts, n, resolvedParams)); break;
            case 'noise': runInPlace((pts, n, dacIndex) => applyNoise(pts, n, resolvedParams, time, phaseArg(dacIndex))); break;
            case 'threshold': runInPlace((pts, n) => applyThreshold(pts, n, resolvedParams)); break;
            case 'grow': runInPlace((pts, n) => applyGrow(pts, n, resolvedParams)); break;

            // ... other existing effects continued ...
            default: /* no-op */ break;
        }

        // Runaway-frame guard: mirror (additive), delay and chase in frame mode
        // multiply point counts multiplicatively — a mirror×N + delay stack can
        // compound to >100k points and trip an out-of-range / giant-allocation
        // failure downstream. Capping each stage keeps every intermediate buffer
        // bounded; `reduceFramePoints` preserves blanks + lit-run structure, and
        // since no DAC budget ever exceeds this, visible output is unaffected.
        if (currentNumPoints > MAX_EFFECT_POINTS) {
            const hadDistributions = !!activePoints._channelDistributions;
            activePoints = hadDistributions
                ? reduceChannelDistributedPoints(activePoints, MAX_EFFECT_POINTS)
                : reduceFramePoints(activePoints, currentNumPoints, MAX_EFFECT_POINTS);
            currentNumPoints = activePoints.length / 8;
            if (!hadDistributions || currentNumPoints > MAX_EFFECT_POINTS) {
                console.warn(`[effects] Frame exceeded ${MAX_EFFECT_POINTS} points; reduced to ${currentNumPoints} to prevent runaway allocation.`);
            }
        }
    }

    // Final result must be a NEW buffer because it's passed around, but we've reduced intermediate ones
    const finalPoints = new Float32Array(currentNumPoints * 8);
    finalPoints.set(activePoints.subarray(0, currentNumPoints * 8));
    if (activePoints._channelDistributions) {
        finalPoints._channelDistributions = activePoints._channelDistributions;
    }
    return { ...frame, points: finalPoints, isTypedArray: true, isClosed: frame.isClosed === true };
}
// Returns a continuous phase that integrates dt*speed instead of recomputing the
// whole `time*speed` product, which jumps when speed changes mid-playback.
// When effectStates (a Map) and a key are provided, the phase accumulates there;
// otherwise it falls back to absolute time (e.g. thumbnails).
function getContinuousPhase(effectStates, key, time, speed, dirMult = 1) {
    const canAccumulate = effectStates && key && typeof effectStates.get === 'function';
    if (!canAccumulate) {
        return (time * 0.001) * speed * dirMult;
    }
    let state = effectStates.get(key);
    if (!state) {
        state = { phase: 0, lastTime: time };
        effectStates.set(key, state);
    } else if (time < state.lastTime) {
        // Time went backwards: playback restarted (stop + play), the playhead
        // wrapped around a loop, or an external clock jumped back. The accumulated
        // phase and lastTime from the previous run are stale, so reset instead
        // of freezing the effect (which is what `time >= state.lastTime` did
        // when it silently skipped accumulation). Otherwise a wave/rotate
        // effect animates on the first play and appears frozen on every
        // subsequent one.
        state.phase = 0;
        state.lastTime = time;
    } else if (time >= state.lastTime) {
        state.phase += ((time - state.lastTime) * 0.001) * speed * dirMult;
        state.lastTime = time;
    }
    return state.phase;
}

function applyRotate(points, numPoints, params, progress, time, effectStates, instanceId, matrixPhase = 0) {
    const { angle, speed, direction } = params;
    const dirMult = direction === 'CCW' ? -1 : 1;
    const phaseOffset = getContinuousPhase(effectStates, instanceId ? `rotate:${instanceId}` : null, time, speed, dirMult);
    const currentAngle = (angle * Math.PI / 180) + phaseOffset + matrixPhase * Math.PI * 2;
    const sin = Math.sin(currentAngle);
    const cos = Math.cos(currentAngle);
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        const x = points[offset];
        const y = points[offset + 1];
        points[offset] = x * cos - y * sin;
        points[offset + 1] = x * sin + y * cos;
    }
}


function applyScale(points, numPoints, params) {
    const { scaleX, scaleY } = params;
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        points[offset] *= scaleX;
        points[offset + 1] *= scaleY;
    }
}

function applyTranslate(points, numPoints, params) {
    const { translateX, translateY } = params;
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        points[offset] += translateX;
        points[offset + 1] += translateY;
    }
}

const hexColorCache = new Map();
function hexToRgb(hex) {
    if (!hex) return { r: 255, g: 255, b: 255 };
    const cached = hexColorCache.get(hex);
    if (cached) return cached;

    let clean = hex.charCodeAt(0) === 35 ? hex.slice(1) : hex;
    if (clean.length === 3) {
        clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
    }
    const num = parseInt(clean, 16);
    let parsed;
    if (Number.isNaN(num) || clean.length !== 6) {
        parsed = { r: 255, g: 255, b: 255 };
    } else {
        parsed = {
            r: (num >> 16) & 255,
            g: (num >> 8) & 255,
            b: num & 255
        };
    }
    if (hexColorCache.size > 256) hexColorCache.clear();
    hexColorCache.set(hex, parsed);
    return parsed;
}

function hsvToRgb(h, s, v) {
    let r, g, b;
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    switch (i % 6) {
        case 0: r = v; g = t; b = p; break;
        case 1: r = q; g = v; b = p; break;
        case 2: r = p; g = v; b = t; break;
        case 3: r = p; g = q; b = v; break;
        case 4: r = t; g = p; b = v; break;
        case 5: r = v; g = p; b = q; break;
    }
    // Continuous 0–255 floats, NOT rounded to bytes: rounding here would snap
    // low-brightness channels to 0 before the slider reaches the real end of
    // range (perceptually "turns off early"), and it corrupts channel ratios
    // (one byte can drop a step before its neighbors, shifting hue at dim
    // levels). The final byte conversion happens downstream on the DAC path.
    return [r * 255, g * 255, b * 255];
}

function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h, s, v = max;
    const d = max - min;
    s = max === 0 ? 0 : d / max;
    if (max === min) {
        h = 0;
    } else {
        switch (max) {
            case r: h = (g - b) / d + (g < b ? 6 : 0); break;
            case g: h = (b - r) / d + 2; break;
            case b: h = (r - g) / d + 4; break;
        }
        h /= 6;
    }
    return { h, s, v };
}

const PRESET_PALETTES = {
    fire: [
        { r: 255, g: 0, b: 0 },
        { r: 255, g: 128, b: 0 },
        { r: 255, g: 255, b: 0 },
        { r: 255, g: 0, b: 0 }
    ],
    ice: [
        { r: 0, g: 0, b: 255 },
        { r: 0, g: 255, b: 255 },
        { r: 255, g: 255, b: 255 },
        { r: 0, g: 0, b: 255 }
    ],
    cyber: [
        { r: 255, g: 0, b: 255 },
        { r: 0, g: 255, b: 255 },
        { r: 0, g: 0, b: 255 },
        { r: 255, g: 0, b: 255 }
    ]
};

export function applyColor(points, numPoints, params, time = 0, matrixPhase = 0) {
    if (!points || numPoints <= 0) return;
    const {
        mode = 'solid', r = 255, g = 255, b = 255, color,
        hue, saturation, brightness,
        cycleSpeed = 0, rainbowSpread = 1.0, rainbowOffset = 0, rainbowPalette = 'rainbow',
        paletteColors = [], paletteSize = 4, paletteSpread = 1.0
    } = params;

    const cycleTime = time * 0.001 * cycleSpeed;
    const bri = (typeof brightness === 'number' && isFinite(brightness)) ? Math.max(0, Math.min(1, brightness)) : 1;
    const isTyped = points instanceof Float32Array || (typeof points.length === 'number' && typeof points[0] === 'number');

    if (mode === 'palette') {
        const activeCount = Math.min(paletteColors.length, paletteSize);
        const colors = activeCount > 0
            ? paletteColors.slice(0, activeCount).map(hexToRgb)
            : [{ r: 255, g: 255, b: 255 }];

        const colorCount = colors.length;
        const invNumPoints = paletteSpread / numPoints;
        const baseOffset = (cycleTime * 0.5) + (rainbowOffset / 360) + matrixPhase;

        for (let i = 0; i < numPoints; i++) {
            let normalizedPos = (i * invNumPoints + baseOffset) % 1.0;
            if (normalizedPos < 0) normalizedPos += 1.0;

            const scaledPos = normalizedPos * colorCount;
            const index = Math.floor(scaledPos);
            const factor = scaledPos - index;
            const c1 = colors[index % colorCount];
            const c2 = colors[(index + 1) % colorCount];

            const cr = Math.round((c1.r + (c2.r - c1.r) * factor) * bri);
            const cg = Math.round((c1.g + (c2.g - c1.g) * factor) * bri);
            const cb = Math.round((c1.b + (c2.b - c1.b) * factor) * bri);

            if (isTyped) {
                const offset = i * 8;
                points[offset + 3] = cr;
                points[offset + 4] = cg;
                points[offset + 5] = cb;
            } else if (points[i]) {
                points[i].r = cr;
                points[i].g = cg;
                points[i].b = cb;
            }
        }
    } else if (mode === 'rainbow') {
        const palette = rainbowPalette || 'rainbow';
        const invNumPoints = rainbowSpread / numPoints;
        const baseOffset = (cycleTime * 0.5) + (rainbowOffset / 360) + matrixPhase;

        if (palette === 'rainbow') {
            // Direct zero-allocation HSL rainbow (S=1, L=0.5)
            for (let i = 0; i < numPoints; i++) {
                let pos = (i * invNumPoints + baseOffset) % 1.0;
                if (pos < 0) pos += 1.0;

                const h6 = pos * 6;
                const sector = Math.floor(h6);
                const f = h6 - sector;
                const up = Math.round(f * 255);
                const down = Math.round((1 - f) * 255);

                let cr, cg, cb;
                switch (sector) {
                    case 0: cr = 255; cg = up; cb = 0; break;
                    case 1: cr = down; cg = 255; cb = 0; break;
                    case 2: cr = 0; cg = 255; cb = up; break;
                    case 3: cr = 0; cg = down; cb = 255; break;
                    case 4: cr = up; cg = 0; cb = 255; break;
                    default: cr = 255; cg = 0; cb = down; break;
                }
                if (bri !== 1) { cr = Math.round(cr * bri); cg = Math.round(cg * bri); cb = Math.round(cb * bri); }

                if (isTyped) {
                    const offset = i * 8;
                    points[offset + 3] = cr;
                    points[offset + 4] = cg;
                    points[offset + 5] = cb;
                } else if (points[i]) {
                    points[i].r = cr;
                    points[i].g = cg;
                    points[i].b = cb;
                }
            }
        } else {
            // Preset palettes (fire, ice, cyber)
            const colors = PRESET_PALETTES[palette] || PRESET_PALETTES.fire;
            const maxIndex = colors.length - 1;

            for (let i = 0; i < numPoints; i++) {
                let pos = (i * invNumPoints + baseOffset) % 1.0;
                if (pos < 0) pos += 1.0;

                const scaledPos = pos * maxIndex;
                const index = Math.floor(scaledPos);
                const factor = scaledPos - index;
                const c1 = colors[index];
                const c2 = colors[index + 1] || c1;

                const cr = Math.round(c1.r + (c2.r - c1.r) * factor);
                const cg = Math.round(c1.g + (c2.g - c1.g) * factor);
                const cb = Math.round(c1.b + (c2.b - c1.b) * factor);

                if (isTyped) {
                    const offset = i * 8;
                    points[offset + 3] = cr;
                    points[offset + 4] = cg;
                    points[offset + 5] = cb;
                } else if (points[i]) {
                    points[i].r = cr;
                    points[i].g = cg;
                    points[i].b = cb;
                }
            }
        }
    } else {
        // One canonical solid-colour path: HSV sliders/curves win when present;
        // hex `color` and legacy r/g/b are converted into the same HSV space so
        // matrixPhase, brightness and hue automation behave identically across
        // every representation and every UI (Show Control, Timeline, presets).
        let solidHsv = null;
        if (hue !== undefined && saturation !== undefined && brightness !== undefined) {
            solidHsv = { h: hue, s: saturation, v: brightness };
        } else if (color) {
            const c = hexToRgb(color);
            solidHsv = rgbToHsv(c.r, c.g, c.b);
        } else {
            solidHsv = rgbToHsv(r, g, b);
        }
        const offsetHue = (((solidHsv.h + matrixPhase) % 1) + 1) % 1;
        const [fr, fg, fb] = hsvToRgb(offsetHue, solidHsv.s, solidHsv.v);

        if (cycleSpeed !== 0) {
            let hueNorm = ((cycleTime * (50 / 360)) + matrixPhase) % 1.0;
            if (hueNorm < 0) hueNorm += 1.0;
            const [cr, cg, cb] = hslToRgb(hueNorm, 1, 0.5);
            for (let i = 0; i < numPoints; i++) {
                if (isTyped) {
                    const offset = i * 8;
                    points[offset + 3] = cr;
                    points[offset + 4] = cg;
                    points[offset + 5] = cb;
                } else if (points[i]) {
                    points[i].r = cr;
                    points[i].g = cg;
                    points[i].b = cb;
                }
            }
        } else {
            for (let i = 0; i < numPoints; i++) {
                if (isTyped) {
                    const offset = i * 8;
                    points[offset + 3] = fr;
                    points[offset + 4] = fg;
                    points[offset + 5] = fb;
                } else if (points[i]) {
                    points[i].r = fr;
                    points[i].g = fg;
                    points[i].b = fb;
                }
            }
        }
    }
}

function getPaletteColor(paletteName, pos) {
    const colors = PRESET_PALETTES[paletteName] || PRESET_PALETTES.fire;
    const maxIndex = colors.length - 1;
    let p = pos % 1.0;
    if (p < 0) p += 1.0;
    const scaledPos = p * maxIndex;
    const index = Math.floor(scaledPos);
    const factor = scaledPos - index;
    const c1 = colors[index];
    const c2 = colors[index + 1] || c1;
    return [Math.round(c1.r + (c2.r - c1.r) * factor), Math.round(c1.g + (c2.g - c1.g) * factor), Math.round(c1.b + (c2.b - c1.b) * factor)];
}

function hue2rgb(p, q, t) {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
}

function hslToRgb(h, s, l) {
    if (s === 0) {
        const val = Math.round(l * 255);
        return [val, val, val];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [
        Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
        Math.round(hue2rgb(p, q, h) * 255),
        Math.round(hue2rgb(p, q, h - 1 / 3) * 255)
    ];
}

function applyWave(points, numPoints, params, time, effectStates, instanceId, matrixPhase = 0) {
    const { amplitude, frequency, speed, direction } = params;
    const timeShift = getContinuousPhase(effectStates, instanceId ? `wave:${instanceId}` : null, time, speed) + matrixPhase * Math.PI * 2;
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        if (direction === 'x') {
            points[offset + 1] += amplitude * Math.sin(points[offset] * frequency + timeShift);
        } else if (direction === 'y') {
            points[offset] += amplitude * Math.sin(points[offset + 1] * frequency + timeShift);
        }
    }
}

export function applyBlanking(points, numPoints, params) {
    const blankingInterval = Number(params?.blankingInterval) || 0;
    const spacing = Number(params?.spacing) || 0;
    // Older projects and live bindings may not carry `position`; 1 keeps the
    // original look, where each blank sits at the end of its segment.
    const rawPosition = Number(params?.position);
    const position = Number.isFinite(rawPosition) ? Math.min(1, Math.max(0, rawPosition)) : 1;
    if (blankingInterval <= 0 || numPoints <= 0) return;

    const numSegments = Math.max(1, Math.round(blankingInterval));
    const effectiveSpacing = Math.max(0, spacing);
    const isTyped = points instanceof Float32Array || (typeof points.length === 'number' && typeof points[0] === 'number');

    for (let k = 0; k < numSegments; k++) {
        const startIdx = Math.round((k * numPoints) / numSegments);
        const endIdx = Math.round(((k + 1) * numPoints) / numSegments);
        const segLen = endIdx - startIdx;
        if (segLen <= 0) continue;

        // Blanking width in points. At spacing = 0, default to 1 point cut.
        // As spacing increases, the blanking width between the segments grows wider.
        const blankWidth = segLen === 1
            ? 1
            : Math.min(segLen - 1, Math.max(1, Math.round(effectiveSpacing + 1)));

        // Position slides the blank window along the segment. It is kept inside
        // the segment so a blank never spills into the previous segment, which
        // would make the first and last segment look different from the rest.
        const travel = Math.max(0, segLen - blankWidth);
        const blankStart = startIdx + Math.round(travel * position);
        for (let i = blankStart; i < blankStart + blankWidth; i++) {
            if (isTyped) {
                points[i * 8 + 6] = 1;
            } else if (points[i]) {
                points[i].blanking = true;
            }
        }
    }
}

function applyStrobe(points, numPoints, params, time, matrixPhase = 0) {
    const { strobeSpeed, strobeAmount } = params;
    const cyclePosition = strobeSpeed > 0
        ? (((time % strobeSpeed) / strobeSpeed) + matrixPhase) % 1
        : (time % strobeSpeed) / strobeSpeed;
    if (cyclePosition < strobeAmount) {
        for (let i = 0; i < numPoints; i++) {
            points[i * 8 + 6] = 1;
        }
    }
}

function applyMirror(points, numPoints, params) {
    const { mode, additive = true, axisOffset = 0, planeRotation = 0 } = params;
    if (mode === 'none' || numPoints === 0) {
        // A subarray view silently drops the _channelDistributions property. When a
        // channel-mode delay/chase frame passes through a mirror that is left at its
        // default ('none') this would discard the per-channel map and every DAC would
        // receive the entire concatenated buffer. Keep the full copy for dist-bearing
        // frames so per-channel slicing survives downstream effects.
        const out = points.subarray(0, numPoints * 8);
        if (points._channelDistributions) {
            const copy = new Float32Array(out);
            copy._channelDistributions = points._channelDistributions;
            return copy;
        }
        return out;
    }

    const angleRad = planeRotation * Math.PI / 180;
    const cosA = Math.cos(angleRad);
    const sinA = Math.sin(angleRad);

    // Helper to mirror coordinates in place on a temporary point object
    const tempCoord = { x: 0, y: 0 };
    const updateMirroredCoords = (x, y) => {
        let px = x, py = y;

        // 1. Rotate to axis-aligned
        if (angleRad !== 0) {
            const rx = x * cosA + y * sinA;
            const ry = -x * sinA + y * cosA;
            px = rx; py = ry;
        }

        // 2. Mirror
        if (mode === 'x-' || mode === 'x+') px = 2 * axisOffset - px;
        else if (mode === 'y-' || mode === 'y+') py = 2 * axisOffset - py;

        // 3. Rotate back
        if (angleRad !== 0) {
            const rx = px * cosA - py * sinA;
            const ry = px * sinA + py * cosA;
            px = rx; py = ry;
        }
        tempCoord.x = px; tempCoord.y = py;
    };

    const filterPoint = (x, y) => {
        if (additive) return true;
        let px = x, py = y;
        if (angleRad !== 0) {
            px = x * cosA + y * sinA;
            py = -x * sinA + y * cosA;
        }
        if (mode === 'x+') return px >= axisOffset;
        if (mode === 'x-') return px <= axisOffset;
        if (mode === 'y+') return py >= axisOffset;
        if (mode === 'y-') return py <= axisOffset;
        return true;
    };

    let newBuffer;
    const distributions = points._channelDistributions;

    if (distributions) {
        newBuffer = new Float32Array((numPoints * 2 + distributions.size * 2 + 50) * 8);
        const newDists = new Map();
        let currentOffset = 0;

        for (const [id, dist] of distributions) {
            const sliceNumPoints = dist.length / 8;
            const sliceStart = dist.start;
            const targetStart = currentOffset;
            let keptInSlice = 0;
            let lastWasIn = true;

            // 1. Original (filtered)
            for (let i = 0; i < sliceNumPoints; i++) {
                const off = sliceStart + i * 8;
                const isIn = filterPoint(points[off], points[off + 1]);
                if (isIn) {
                    if (!lastWasIn && keptInSlice > 0) {
                        newBuffer.set(points.subarray(off, off + 8), currentOffset);
                        newBuffer[currentOffset + 6] = 1;
                        newBuffer[currentOffset + 3] = 0; newBuffer[currentOffset + 4] = 0; newBuffer[currentOffset + 5] = 0;
                        currentOffset += 8;
                        keptInSlice++;
                    }
                    newBuffer.set(points.subarray(off, off + 8), currentOffset);
                    currentOffset += 8;
                    keptInSlice++;
                }
                lastWasIn = isIn;
            }

            if (keptInSlice > 0) {
                // 2. Bridge source (copy of the last kept original point, blanked). It is
                // written AFTER the mirrored section so the buffer always ends blanked.
                // Otherwise the renderer's frame-level closing edge (last -> first) would
                // draw a lit connector line between the end of the mirrored copy and the
                // start of the original copy on closed frames (e.g. generator shapes).
                const bridgeSrcOff = currentOffset - 8;

                // 3. Mirrored (with shifted blanking)
                let lastWasInMirror = true;
                let mirrorKeptCount = 0;
                for (let i = sliceNumPoints - 1; i >= 0; i--) {
                    const off = sliceStart + i * 8;
                    const isIn = filterPoint(points[off], points[off + 1]);
                    if (isIn) {
                        // Bridge within mirrored part (if a point was filtered out)
                        if (!lastWasInMirror && mirrorKeptCount > 0) {
                            newBuffer.set(points.subarray(off, off + 8), currentOffset);
                            updateMirroredCoords(newBuffer[currentOffset], newBuffer[currentOffset + 1]);
                            newBuffer[currentOffset] = tempCoord.x; newBuffer[currentOffset + 1] = tempCoord.y;
                            newBuffer[currentOffset + 6] = 1;
                            newBuffer[currentOffset + 3] = 0; newBuffer[currentOffset + 4] = 0; newBuffer[currentOffset + 5] = 0;
                            currentOffset += 8;
                        }

                        newBuffer.set(points.subarray(off, off + 8), currentOffset);
                        const dstOff = currentOffset;
                        updateMirroredCoords(newBuffer[dstOff], newBuffer[dstOff + 1]);
                        newBuffer[dstOff] = tempCoord.x; newBuffer[dstOff + 1] = tempCoord.y;

                        // METADATA SHIFT: Mirrored segment properties (color, blanking, intensity) 
                        // must come from the original's next point to preserve segment visibility in reverse.
                        if (i === sliceNumPoints - 1) {
                            newBuffer[dstOff + 6] = 1; // First mirrored point always blanked
                            newBuffer[dstOff + 3] = 0; newBuffer[dstOff + 4] = 0; newBuffer[dstOff + 5] = 0; // Zero color
                            newBuffer[dstOff + 7] = 0; // Zero intensity
                        } else {
                            // Copy R, G, B, Blanking, Intensity from the next point in the original sequence
                            newBuffer[dstOff + 3] = points[off + 8 + 3];
                            newBuffer[dstOff + 4] = points[off + 8 + 4];
                            newBuffer[dstOff + 5] = points[off + 8 + 5];
                            newBuffer[dstOff + 6] = points[off + 8 + 6];
                            newBuffer[dstOff + 7] = points[off + 8 + 7];
                        }

                        currentOffset += 8;
                        mirrorKeptCount++;
                    }
                    lastWasInMirror = isIn;
                }

                // 2b. Bridge (at the end of the slice, blanked)
                newBuffer.set(newBuffer.subarray(bridgeSrcOff, bridgeSrcOff + 8), currentOffset);
                newBuffer[currentOffset + 6] = 1;
                newBuffer[currentOffset + 3] = 0; newBuffer[currentOffset + 4] = 0; newBuffer[currentOffset + 5] = 0;
                currentOffset += 8;

                newDists.set(id, { start: targetStart, length: (currentOffset - targetStart) });
            }
        }
        const finalBuffer = new Float32Array(currentOffset);
        finalBuffer.set(newBuffer.subarray(0, currentOffset));
        finalBuffer._channelDistributions = newDists;
        return finalBuffer;
    } else {
        newBuffer = new Float32Array((numPoints * 2 + 50) * 8);
        let currentOffset = 0;
        let keptPoints = 0;
        let lastWasIn = true;

        for (let i = 0; i < numPoints; i++) {
            const off = i * 8;
            const isIn = filterPoint(points[off], points[off + 1]);
            if (isIn) {
                if (!lastWasIn && keptPoints > 0) {
                    newBuffer.set(points.subarray(off, off + 8), currentOffset);
                    newBuffer[currentOffset + 6] = 1;
                    newBuffer[currentOffset + 3] = 0; newBuffer[currentOffset + 4] = 0; newBuffer[currentOffset + 5] = 0;
                    currentOffset += 8;
                    keptPoints++;
                }
                newBuffer.set(points.subarray(off, off + 8), currentOffset);
                currentOffset += 8;
                keptPoints++;
            }
            lastWasIn = isIn;
        }

        if (keptPoints > 0) {
            // 2. Bridge source (copy of the last kept original point, blanked). It is
            // written AFTER the mirrored section so the buffer always ends blanked.
            // Otherwise the renderer's frame-level closing edge (last -> first) would
            // draw a lit connector line between the end of the mirrored copy and the
            // start of the original copy on closed frames (e.g. generator shapes).
            const bridgeSrcOff = currentOffset - 8;

            // 3. Mirrored (with shifted blanking)
            let lastWasInMirror = true;
            let mirrorKeptCount = 0;
            for (let i = numPoints - 1; i >= 0; i--) {
                const off = i * 8;
                const isIn = filterPoint(points[off], points[off + 1]);
                if (isIn) {
                    // Bridge within mirrored part (if a point was filtered out)
                    if (!lastWasInMirror && mirrorKeptCount > 0) {
                        newBuffer.set(points.subarray(off, off + 8), currentOffset);
                        updateMirroredCoords(newBuffer[currentOffset], newBuffer[currentOffset + 1]);
                        newBuffer[currentOffset] = tempCoord.x; newBuffer[currentOffset + 1] = tempCoord.y;
                        newBuffer[currentOffset + 6] = 1;
                        newBuffer[currentOffset + 3] = 0; newBuffer[currentOffset + 4] = 0; newBuffer[currentOffset + 5] = 0;
                        currentOffset += 8;
                    }

                    newBuffer.set(points.subarray(off, off + 8), currentOffset);
                    const dstOff = currentOffset;
                    updateMirroredCoords(newBuffer[dstOff], newBuffer[dstOff + 1]);
                    newBuffer[dstOff] = tempCoord.x; newBuffer[dstOff + 1] = tempCoord.y;

                    // METADATA SHIFT: Mirrored segment properties (color, blanking, intensity) 
                    // must come from the original's next point to preserve segment visibility in reverse.
                    if (i === numPoints - 1) {
                        newBuffer[dstOff + 6] = 1; // First mirrored point always blanked
                        newBuffer[dstOff + 3] = 0; newBuffer[dstOff + 4] = 0; newBuffer[dstOff + 5] = 0; // Zero color
                        newBuffer[dstOff + 7] = 0; // Zero intensity
                    } else {
                        // Copy R, G, B, Blanking, Intensity from the next point in the original sequence
                        newBuffer[dstOff + 3] = points[off + 8 + 3];
                        newBuffer[dstOff + 4] = points[off + 8 + 4];
                        newBuffer[dstOff + 5] = points[off + 8 + 5];
                        newBuffer[dstOff + 6] = points[off + 8 + 6];
                        newBuffer[dstOff + 7] = points[off + 8 + 7];
                    }

                    currentOffset += 8;
                    mirrorKeptCount++;
                }
                lastWasInMirror = isIn;
            }

            // 2b. Bridge (at the end, blanked)
            newBuffer.set(newBuffer.subarray(bridgeSrcOff, bridgeSrcOff + 8), currentOffset);
            newBuffer[currentOffset + 6] = 1;
            newBuffer[currentOffset + 3] = 0; newBuffer[currentOffset + 4] = 0; newBuffer[currentOffset + 5] = 0;
            currentOffset += 8;
        }
        return newBuffer.slice(0, currentOffset);
    }
}

// Gravitational warp: pulls (positive strength) or pushes (negative strength)
// points radially toward/away from a center position, attenuated by distance
// so the influence is strongest at the core and fades to zero at the radius.
// Time-independent – a pure spatial field, but every parameter is still
// animatable through the speed-sync methods.
function applyWarp(points, numPoints, params) {
    const { amount = 0.5, posX = 0, posY = 0, radius = 0.5, decay = 2 } = params;
    const rad = Math.max(0.00001, Math.abs(radius));
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        const x = points[offset];
        const y = points[offset + 1];
        const dx = x - posX;
        const dy = y - posY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist <= 0.000001) continue;

        // Influence: 1.0 at the center, 0.0 at the radius edge
        const t = Math.min(1, dist / rad);
        const falloff = Math.pow(1 - t, decay);

        // Signed strength: positive attracts, negative repels
        const strength = amount * falloff;
        if (Math.abs(strength) <= 0.000001) continue;

        // Displacement capped at the point's distance so nothing crosses the center
        const mag = Math.min(dist, Math.abs(strength)) * (strength < 0 ? 1 : -1);
        points[offset] = x + (dx / dist) * mag;
        points[offset + 1] = y + (dy / dist) * mag;
    }
    return points;
}

function applyMove(points, numPoints, params, time, matrixPhase = 0) {
    const { speedX, speedY, sizeX = 1.0, sizeY = 1.0 } = params;
    const t = time * 0.001;
    // One full bounce cycle spans 4*size of travel, so a matrix phase
    // fraction shifts the bounce by that fraction of its cycle per axis.
    const offsetX = t * speedX + matrixPhase * 4 * sizeX;
    const offsetY = t * speedY + matrixPhase * 4 * sizeY;
    // Bounce the shape within [-sizeX, sizeX] x [-sizeY, sizeY] using a reflex
    // triangle wave (cycle period 4*size, wrapping at twice the size).
    const fold = (v, size) => {
        if (!size || size <= 0) return v;
        const cycle = size * 4;
        let val = (v + size) % cycle;
        if (val < 0) val += cycle;
        if (val > size * 2) val = cycle - val;
        return val - size;
    };
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        const x = fold(points[offset] + offsetX, sizeX);
        const y = fold(points[offset + 1] + offsetY, sizeY);
        points[offset] = x; points[offset + 1] = y;
    }
}

// Utility: Simple 1D Perlin noise function
// ---------- New point‑based effect helpers ----------

function applyInvert(points, numPoints, params) {
    const { invertX, invertY, invertZ, invertColor } = params;
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        if (invertX) points[offset] = -points[offset];
        if (invertY) points[offset + 1] = -points[offset + 1];
        if (invertZ) points[offset + 2] = -points[offset + 2];
        if (invertColor) {
            // A pen-up move is not a colour - it is the beam being off. It
            // must stay black: the boundary-dwell pass decides whether a
            // point is lit from its COLOUR and ignores the blanking flag, so
            // a blanked point that was "inverted" to white reads as lit and
            // the settle samples the scanner needs at a beam toggle are
            // dropped. That is a galvo overshoot, not a cosmetic issue.
            if (points[offset + 6] === 1) continue;
            const r = points[offset + 3];
            const g = points[offset + 4];
            const b = points[offset + 5];
            // Clamped: the frame is 0..255, and an out-of-range colour would
            // travel all the way to the wire.
            points[offset + 3] = Math.max(0, Math.min(255, 255 - r));
            points[offset + 4] = Math.max(0, Math.min(255, 255 - g));
            points[offset + 5] = Math.max(0, Math.min(255, 255 - b));
        }
    }
    return points;
}

function applyNoise(points, numPoints, params, time, matrixPhase = 0) {
    const { amplitude = 0.05, scale = 5, speed = 1, seed = 0 } = params;
    const t = time * 0.001 * speed + matrixPhase * Math.PI * 2;
    
    // Simple but stable pseudo-noise based on coordinates
    const getNoise = (nx, ny, nt) => {
        return Math.sin(nx * scale + nt) * Math.cos(ny * scale - nt * 0.7) * 
               Math.sin(nx * scale * 0.5 - ny * scale * 0.3 + nt * 1.1);
    };

    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        const x = points[offset];
        const y = points[offset + 1];
        
        // Decouple X and Y by using different phase shifts and offsets
        const noiseX = getNoise(x + seed, y, t);
        const noiseY = getNoise(x, y + seed + 10, t + 0.5);
        
        points[offset] += noiseX * amplitude;
        points[offset + 1] += noiseY * amplitude;
    }
    return points;
}

function applyThreshold(points, numPoints, params) {
    const { value = 0.5, mode = 'intensity', action = 'blank' } = params;
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        let threshold;
        switch (mode) {
            case 'red': threshold = points[offset + 3] / 255; break;
            case 'green': threshold = points[offset + 4] / 255; break;
            case 'blue': threshold = points[offset + 5] / 255; break;
            default: threshold = (points[offset + 3] + points[offset + 4] + points[offset + 5]) / (3 * 255);
        }
        if (threshold < value) {
            if (action === 'blank') {
                points[offset + 3] = 0;
                points[offset + 4] = 0;
                points[offset + 5] = 0;
                points[offset + 6] = 1;
            } else if (action === 'remove') {
                // Mark for removal by setting blanking flag; caller will filter
                points[offset + 6] = 1;
            }
        }
    }
    return points;
}

function applyGrow(points, numPoints, params) {
    const { factor = 1.5, centerX = 0, centerY = 0, ease = 0 } = params;
    const cX = centerX;
    const cY = centerY;
    for (let i = 0; i < numPoints; i++) {
        const offset = i * 8;
        const x = points[offset];
        const y = points[offset + 1];
        const dx = x - cX;
        const dy = y - cY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const newDist = dist * factor;
        const ratio = dist > 0 ? newDist / dist : 0;
        points[offset] = cX + dx * ratio;
        points[offset + 1] = cY + dy * ratio;
    }
    return points;
}
// ---------- end of new helpers ----------


// Trim the delay/chase frame history, safely ignoring invalid sizes.
// Param values can arrive from MIDI/bindings outside the UI sliders' range, so
// guard against negative/NaN/oversized lengths (setting Array#length to those
// throws "Invalid array length").
function safeTrimHistory(history, maxHistory) {
    if (
        history &&
        Number.isFinite(maxHistory) &&
        maxHistory > 0 &&
        maxHistory <= 0xffffffff &&
        history.length > maxHistory
    ) {
        history.length = Math.floor(maxHistory);
    }
}

export function resolveChannelStepOrder(customOrder, assignedDacs) {
    const hasDacs = Array.isArray(assignedDacs) && assignedDacs.length > 0;
    const hasOrder = Array.isArray(customOrder) && customOrder.length > 0;
    if (!hasDacs) return hasOrder ? customOrder.map((item, idx) => (item && typeof item.originalIndex === 'number' ? item.originalIndex : idx)) : [0];
    if (!hasOrder) return assignedDacs.map((_, i) => i);

    const keyOf = (d) => (d && d.ip !== undefined) ? `${d.ip}:${d.channel !== undefined ? d.channel : ''}` : null;
    const allHaveIdentity = assignedDacs.every((d) => keyOf(d) !== null)
        && customOrder.every((item) => keyOf(item) !== null);

    if (allHaveIdentity) {
        const savedIndexByKey = new Map();
        customOrder.forEach((item, idx) => {
            const k = keyOf(item);
            if (k != null && !savedIndexByKey.has(k)) savedIndexByKey.set(k, idx);
        });

        const matched = assignedDacs
            .map((d, i) => ({ i, saved: savedIndexByKey.has(keyOf(d)) ? savedIndexByKey.get(keyOf(d)) : null }));
        const anyMatch = matched.some((m) => m.saved !== null);
        if (anyMatch) {
            return matched
                .sort((A, B) => {
                    if (A.saved === null && B.saved === null) return A.i - B.i;
                    if (A.saved === null) return 1;
                    if (B.saved === null) return -1;
                    if (A.saved !== B.saved) return A.saved - B.saved;
                    return A.i - B.i;
                })
                .map((m) => m.i);
        }
    }

    const fallback = customOrder
        .map((item, idx) => (item && typeof item.originalIndex === 'number' ? item.originalIndex : idx))
        .filter((idx) => idx >= 0 && idx < assignedDacs.length);
    if (fallback.length > 0) return fallback;
    return assignedDacs.map((_, i) => i);
}

function applyDelay(points, numPoints, params, effectStates, instanceId, context) {
    const { mode = 'segment', delayAmount, decay, delayDirection, useCustomOrder, customOrder, playstyle = 'repeat', steps = 10 } = params;
    // points may be the shared processing buffer whose physical length exceeds
    // the logical frame size (numPoints * 8) — always size from numPoints.
    const currentFrameLen = numPoints * 8;

    // Channel mode routes delayed slices to different DACs. Previews should
    // show the clip content BEFORE per-DAC spreading, not every DAC slice
    // concatenated into one frame. Frame/segment modes keep their visual delay.
    if (mode === 'channel' && context?.forPreview) {
        return new Float32Array(points.subarray(0, currentFrameLen));
    }

    // delayAmount is in seconds (0.1s increments). Convert to history frames
    // using the active render/output FPS so delay timing is wall-clock stable.
    // Legacy projects stored delayAmount as integer frame counts (1-60); migrate
    // values above the new max to seconds so old projects don't get huge delays.
    let delaySec = Number(delayAmount) || 0;
    if (delaySec > 10) delaySec = delaySec / 30;
    const fps = Math.max(1, Number(context?.fps) || 30);
    const delayFrames = Math.max(1, Math.round(delaySec * fps));

    if (!effectStates.has(instanceId)) effectStates.set(instanceId, []);
    const history = effectStates.get(instanceId);
    history.unshift(new Float32Array(points.subarray(0, currentFrameLen)));

    if (mode === 'segment') {
        const sourceDists = points._channelDistributions;
        const hasDists = !!(sourceDists && sourceDists.size > 0);
        // SEGMENT MODE THRESHOLD: Minimum 5 points required (per slice when distributed)
        if (numPoints < 5 && !hasDists) {
            return points;
        }

        const maxHistory = delayFrames * steps + 1;
        safeTrimHistory(history, maxHistory);
        const newPoints = new Float32Array(currentFrameLen);
        // Slice-local when distributed: normalized position and bridges
        // restart per DAC slice instead of spanning the concatenation.
        const segments = hasDists
            ? Array.from(sourceDists.values()).map((d) => ({ start: d.start, length: d.length, numPoints: Math.floor(d.length / 8) }))
            : [{ start: 0, length: currentFrameLen, numPoints }];
        const stepForNorm = (norm) => {
            let step = 0;
            if (delayDirection === 'left_to_right') step = Math.floor(norm * steps);
            else if (delayDirection === 'right_to_left') step = Math.floor((1 - norm) * steps);
            else if (delayDirection === 'center_to_out') step = Math.floor(Math.abs(norm - 0.5) * 2 * steps);
            else if (delayDirection === 'out_to_center') step = Math.floor((1 - Math.abs(norm - 0.5) * 2) * steps);
            return Math.min(steps - 1, Math.max(0, step));
        };

        for (const segment of segments) {
            if (segment.numPoints < 5) {
                newPoints.set(points.subarray(segment.start, segment.start + segment.length), segment.start);
                continue;
            }
            for (let i = 0; i < segment.numPoints; i++) {
                const norm = i / segment.numPoints;
                const step = stepForNorm(norm);

                const idx = step * delayFrames;
                const echo = (idx < history.length) ? history[idx] : null;
                const factor = Math.pow(decay, step);
                const off = segment.start + i * 8;

                // Where this slice lives inside the echo buffer: same layout
                // when history was recorded distributed, local otherwise.
                let echoBase = null;
                if (echo && echo.length > 0) {
                    if (hasDists && echo.length >= segment.start + segment.length) echoBase = segment.start;
                    else echoBase = 0;
                }

                if (echoBase !== null) {
                    const echoSliceLen = echoBase === segment.start && hasDists ? segment.length : echo.length;
                    let echoOff;
                    if (echoSliceLen === segment.length) {
                        echoOff = echoBase + i * 8;
                    } else {
                        const echoNumPoints = echoSliceLen / 8;
                        let echoIdx = Math.floor(norm * echoNumPoints);
                        if (echoIdx >= echoNumPoints) echoIdx = echoNumPoints - 1;
                        echoOff = echoBase + echoIdx * 8;
                    }

                    newPoints[off] = echo[echoOff];
                    newPoints[off + 1] = echo[echoOff + 1];
                    newPoints[off + 2] = echo[echoOff + 2];
                    newPoints[off + 3] = echo[echoOff + 3] * factor;
                    newPoints[off + 4] = echo[echoOff + 4] * factor;
                    newPoints[off + 5] = echo[echoOff + 5] * factor;

                    // CRITICAL: Preserve blanking from current frame (e.g. Mirror bridges)
                    // OR use the blanking from the echo frame.
                    const inputBlanked = points[off + 6] > 0.5;
                    newPoints[off + 6] = inputBlanked ? 1 : echo[echoOff + 6];
                    if (newPoints[off + 6] > 0.5) {
                        newPoints[off + 3] = 0; newPoints[off + 4] = 0; newPoints[off + 5] = 0;
                    }

                    newPoints[off + 7] = echo[echoOff + 7];

                    // 2-POINT BLANKING BRIDGE for step transitions
                    if (i > 0) {
                        const prevStep = stepForNorm((i - 1) / segment.numPoints);

                        if (prevStep !== step) {
                            // 1. Blank the destination point
                            newPoints[off + 6] = 1;
                            newPoints[off + 3] = 0; newPoints[off + 4] = 0; newPoints[off + 5] = 0;

                            // 2. Blank the source point (previous point)
                            const prevOff = segment.start + (i - 1) * 8;
                            newPoints[prevOff + 6] = 1;
                            newPoints[prevOff + 3] = 0; newPoints[prevOff + 4] = 0; newPoints[prevOff + 5] = 0;
                        }
                    }
                } else {
                    newPoints.set(points.subarray(off, off + 8), off);
                    newPoints[off + 3] = 0; newPoints[off + 4] = 0; newPoints[off + 5] = 0; newPoints[off + 6] = 1;
                }
            }
        }
        if (points._channelDistributions) newPoints._channelDistributions = points._channelDistributions;
        return newPoints;
    } else if (mode === 'frame') {
        const numEchoes = steps;
        const maxHistory = delayFrames * numEchoes + 1;
        safeTrimHistory(history, maxHistory);

        const echoes = [];
        for (let k = 0; k < numEchoes; k++) {
            const index = k * delayFrames;
            const echoPoints = (index < history.length) ? history[index] : null;
            echoes.push({
                points: echoPoints,
                factor: Math.pow(decay, k)
            });
        }

        // Distributed input: run frame delay per DAC slice and rebuild the
        // distribution map (like Mirror), instead of concatenating echoes
        // of the whole concatenated buffer and dropping per-channel routing.
        const frameSourceDists = points._channelDistributions;
        if (frameSourceDists && frameSourceDists.size > 0) {
            const distFrameBudget = Math.max(1, Math.floor((context && context.framePointBudget) || DEFAULT_FRAME_POINT_BUDGET));
            const extractSlice = (buf, dist) => {
                if (!buf) return null;
                if (buf.length >= dist.start + dist.length) return buf.subarray(dist.start, dist.start + dist.length);
                if (buf.length >= dist.length) return buf.subarray(0, dist.length);
                return null;
            };
            const outBuffers = [];
            const newDists = new Map();
            let totalOut = 0;
            for (const [dacIndex, dist] of frameSourceDists.entries()) {
                const currentSlice = points.subarray(dist.start, dist.start + dist.length);
                let sliceEchoes = echoes.map((echo) => ({
                    points: extractSlice(echo.points, dist) || currentSlice,
                    factor: echo.factor,
                }));
                const countSlicePoints = (list) => list.reduce((sum, e, k) => sum + e.points.length / 8 + (k < list.length - 1 ? 1 : 0), 0);
                if (countSlicePoints(sliceEchoes) > distFrameBudget && sliceEchoes.length > 1) {
                    const perEchoBudget = Math.max(1, Math.floor((distFrameBudget - (sliceEchoes.length - 1)) / sliceEchoes.length));
                    sliceEchoes = sliceEchoes.map((e) => ({
                        factor: e.factor,
                        points: e.points.length / 8 > perEchoBudget ? reduceFramePoints(e.points, e.points.length / 8, perEchoBudget) : e.points,
                    }));
                }
                const sliceBuf = new Float32Array(countSlicePoints(sliceEchoes) * 8);
                let sliceOff = 0;
                sliceEchoes.forEach((echo, k) => {
                    const src = echo.points;
                    const srcNumPoints = src.length / 8;
                    for (let i = 0; i < srcNumPoints; i++) {
                        const srcOff = i * 8;
                        const dstOff = sliceOff + i * 8;
                        sliceBuf[dstOff] = src[srcOff];
                        sliceBuf[dstOff + 1] = src[srcOff + 1];
                        sliceBuf[dstOff + 2] = src[srcOff + 2];
                        sliceBuf[dstOff + 3] = src[srcOff + 3] * echo.factor;
                        sliceBuf[dstOff + 4] = src[srcOff + 4] * echo.factor;
                        sliceBuf[dstOff + 5] = src[srcOff + 5] * echo.factor;
                        if (k > 0 && i === 0) {
                            sliceBuf[dstOff + 6] = 1;
                            sliceBuf[dstOff + 3] = 0; sliceBuf[dstOff + 4] = 0; sliceBuf[dstOff + 5] = 0;
                        } else {
                            sliceBuf[dstOff + 6] = src[srcOff + 6];
                        }
                        sliceBuf[dstOff + 7] = src[srcOff + 7];
                    }
                    sliceOff += srcNumPoints * 8;
                    if (k < sliceEchoes.length - 1 && srcNumPoints > 0) {
                        const lastSrcOff = (srcNumPoints - 1) * 8;
                        sliceBuf[sliceOff] = src[lastSrcOff];
                        sliceBuf[sliceOff + 1] = src[lastSrcOff + 1];
                        sliceBuf[sliceOff + 2] = src[lastSrcOff + 2];
                        sliceBuf[sliceOff + 6] = 1;
                        sliceOff += 8;
                    }
                });
                outBuffers.push(sliceBuf);
                newDists.set(dacIndex, { start: totalOut, length: sliceBuf.length });
                totalOut += sliceBuf.length;
            }
            const distResult = new Float32Array(totalOut);
            let outPos = 0;
            for (const buf of outBuffers) { distResult.set(buf, outPos); outPos += buf.length; }
            distResult._channelDistributions = newDists;
            return distResult;
        }

        // Calculate precise total points needed by summing all echo sizes
        let totalPointsNeeded = 0;
        for (let k = 0; k < echoes.length; k++) {
            const src = echoes[k].points || points;
            totalPointsNeeded += (src === points ? numPoints : src.length / 8);
            if (k < echoes.length - 1) totalPointsNeeded += 1; // Bridge
        }

        // Frame-mode budget: each echo is a full copy of the frame, so steps
        // >~5 on a dense frame multiplies the point count past what any DAC
        // frame can hold. Instead of throwing echoes away (which would break
        // the step count the artist asked for), reduce each echo's fidelity
        // so the total concatenation fits the per-frame point budget. Only
        // active when over budget — normal under-budget frames pass through
        // untouched. The downstream DAC send decimates to ~1k regardless, so
        // this changes nothing visible on laser output; it just stops the
        // runaway counts that inflated stats to >300% (and crashed the
        // pipeline before MAX_EFFECT_POINTS existed).
        const frameBudget = Math.max(1, Math.floor((context && context.framePointBudget) || DEFAULT_FRAME_POINT_BUDGET));
        if (totalPointsNeeded > frameBudget && numEchoes > 1) {
            const perEchoBudget = Math.max(1, Math.floor((frameBudget - (numEchoes - 1)) / numEchoes));
            for (let k = 0; k < echoes.length; k++) {
                const echo = echoes[k];
                const src = echo.points || points;
                const srcNum = src === points ? numPoints : src.length / 8;
                if (srcNum > perEchoBudget) {
                    echo.points = reduceFramePoints(src, srcNum, perEchoBudget);
                }
            }
            totalPointsNeeded = 0;
            for (let k = 0; k < echoes.length; k++) {
                const src = echoes[k].points || points;
                totalPointsNeeded += (src === points ? numPoints : src.length / 8);
                if (k < echoes.length - 1) totalPointsNeeded += 1; // Bridge
            }
        }

        const newPoints = new Float32Array(totalPointsNeeded * 8);
        let currentOffset = 0;

        for (let k = 0; k < echoes.length; k++) {
            const echo = echoes[k];
            const src = echo.points || points;
            const factor = echo.factor;
            const srcNumPoints = src === points ? numPoints : src.length / 8;

            // Copy echo points
            for (let i = 0; i < srcNumPoints; i++) {
                const srcOff = i * 8;
                const dstOff = currentOffset + i * 8;
                newPoints[dstOff] = src[srcOff];
                newPoints[dstOff + 1] = src[srcOff + 1];
                newPoints[dstOff + 2] = src[srcOff + 2];
                newPoints[dstOff + 3] = src[srcOff + 3] * factor;
                newPoints[dstOff + 4] = src[srcOff + 4] * factor;
                newPoints[dstOff + 5] = src[srcOff + 5] * factor;

                // Force blanking on the first point of subsequent echoes to hide transition lines
                if (k > 0 && i === 0) {
                    newPoints[dstOff + 6] = 1;
                    newPoints[dstOff + 3] = 0; newPoints[dstOff + 4] = 0; newPoints[dstOff + 5] = 0;
                } else {
                    newPoints[dstOff + 6] = src[srcOff + 6];
                }

                newPoints[dstOff + 7] = src[srcOff + 7];
            }
            currentOffset += srcNumPoints * 8;

            // Add blanked bridge point after echo (except for the very last one)
            if (k < echoes.length - 1) {
                const lastSrcOff = (srcNumPoints - 1) * 8;
                const bridgeOff = currentOffset;
                newPoints[bridgeOff] = src[lastSrcOff];
                newPoints[bridgeOff + 1] = src[lastSrcOff + 1];
                newPoints[bridgeOff + 2] = src[lastSrcOff + 2];
                newPoints[bridgeOff + 3] = 0;
                newPoints[bridgeOff + 4] = 0;
                newPoints[bridgeOff + 5] = 0;
                newPoints[bridgeOff + 6] = 1;
                newPoints[bridgeOff + 7] = 0;
                currentOffset += 8;
            }
        }

        // NOTE: frame-mode delay concatenates per-echo copies. Distributed
        // inputs are handled per slice above (with a rebuilt map); this
        // plain path only runs when there is no distribution to preserve.
        return newPoints;
    } else {
        const { assignedDacs } = context || {};
        let channelDelayMap = new Map();
        let maxStep = 0;
        const isCustom = useCustomOrder || params.delayMode === 'channel';
        if ((params.matrixMode || params.useMatrix) && mode === 'channel') {
            // MAtrix replaces the direction distribution: each DAC's delay
            // step comes from its matrix position (saved-group order), so
            // mirrored wings (e.g. ch1+ch16) share the same echo timing.
            // Distribution keys remain physical DAC indices.
            const selection = resolveMatrixGroupSelection(assignedDacs || [], params);
            const N = (assignedDacs && assignedDacs.length ? assignedDacs.length : 1) || 1;
            const info = matrixChannelSteps(N, {
                groupCount: params.matrixGroupCount ?? params.groupCount ?? 1,
                blockSize: params.matrixBlockSize ?? params.blockSize ?? 1,
                wingCount: params.matrixWingCount ?? params.wingCount ?? 1,
                direction: params.matrixDirection ?? delayDirection ?? 'left_to_right',
            });
            for (let physicalIndex = 0; physicalIndex < N; physicalIndex++) {
                const matrixIndex = Number.isFinite(selection.matrixIndexByPhysical[physicalIndex])
                    ? selection.matrixIndexByPhysical[physicalIndex] : physicalIndex;
                const step = info.steps[matrixIndex] || 0;
                channelDelayMap.set(physicalIndex, step);
                maxStep = Math.max(maxStep, step);
            }
        } else if (isCustom) {
            const list = resolveChannelStepOrder(customOrder, assignedDacs);
            list.forEach((dacIdx, step) => { channelDelayMap.set(dacIdx, step); maxStep = Math.max(maxStep, step); });
        } else {
            const dacs = assignedDacs || [];
            const N = dacs.length || 1;
            for (let i = 0; i < N; i++) {
                let step = i;
                if (delayDirection === 'right_to_left') step = N - 1 - i;
                else if (delayDirection === 'center_to_out') step = Math.floor(Math.abs(i - (N - 1) / 2));
                else if (delayDirection === 'out_to_center') step = Math.min(i, N - 1 - i);
                channelDelayMap.set(i, step); maxStep = Math.max(maxStep, step);
            }
        }
        const numEchoes = maxStep + 1;
        const maxHistory = delayFrames * numEchoes + 1;
        safeTrimHistory(history, maxHistory);
        const echoes = [];
        for (let k = 0; k < numEchoes; k++) {
            const index = k * delayFrames;
            echoes.push({ points: (index < history.length) ? history[index] : null, factor: Math.pow(decay, k), index: k });
        }
        // If the input is already per-channel distributed (e.g. a channel-mode
        // Chase ran earlier in the stack or in a previous pass), `numPoints`
        // is the concatenated total, not one frame. Delay each DAC's OWN
        // slice by that DAC's step and keep the buffer shape untouched —
        // treating the concatenation as a single frame would emit one full
        // concatenated copy per DAC (N^2 blowup) and every DAC would show
        // every other channel's delayed content. History entries recorded
        // above are whole distributed buffers, so echo slices are read back
        // at the same offsets (bounds-guarded for layout changes).
        const sourceDists = points._channelDistributions;
        if (sourceDists && sourceDists.size > 0) {
            const distributedBuffer = new Float32Array(points.subarray(0, numPoints * 8));
            for (const [dacIndex, dist] of sourceDists.entries()) {
                const step = channelDelayMap.get(dacIndex) ?? 0;
                const echo = echoes[step];
                const src = echo ? echo.points : null;
                const factor = echo ? echo.factor : 1;
                const hasEchoSlice = !!(src && src.length >= dist.start + dist.length);
                for (let i = 0; i < dist.length; i += 8) {
                    const dstOff = dist.start + i;
                    if (hasEchoSlice) {
                        distributedBuffer[dstOff] = src[dstOff];
                        distributedBuffer[dstOff + 1] = src[dstOff + 1];
                        distributedBuffer[dstOff + 2] = src[dstOff + 2];
                        distributedBuffer[dstOff + 3] = src[dstOff + 3] * factor;
                        distributedBuffer[dstOff + 4] = src[dstOff + 4] * factor;
                        distributedBuffer[dstOff + 5] = src[dstOff + 5] * factor;
                        distributedBuffer[dstOff + 6] = src[dstOff + 6];
                        distributedBuffer[dstOff + 7] = src[dstOff + 7];
                    } else {
                        distributedBuffer[dstOff + 3] = 0;
                        distributedBuffer[dstOff + 4] = 0;
                        distributedBuffer[dstOff + 5] = 0;
                        distributedBuffer[dstOff + 6] = 1;
                    }
                }
            }
            distributedBuffer._channelDistributions = sourceDists;
            return distributedBuffer;
        }
        // Channel Delay changes per-DAC timing, not point count. Do NOT emit a
        // concatenated `numEchoes * numPoints` buffer here: downstream point
        // budgets would see inflated counts for left/right vs center ordering.
        // Emit one fixed-length slice per DAC and let `_channelDistributions`
        // route each slice; `start` order follows `step` for stable ordering.
        const sliceLen = numPoints * 8;
        const orderedDacIndices = Array.from(channelDelayMap.keys()).sort((a, b) => {
            const stepA = channelDelayMap.get(a) || 0;
            const stepB = channelDelayMap.get(b) || 0;
            return (stepA - stepB) || (a - b);
        });
        const newBuffer = new Float32Array(orderedDacIndices.length * sliceLen);
        const distributions = new Map();
        let offset = 0;

        for (const dacIndex of orderedDacIndices) {
            const step = channelDelayMap.get(dacIndex) || 0;
            const echo = echoes[step];
            const src = echo.points; // null => blanked echo until history fills
            const factor = echo.factor;
            const dstBase = offset;

            for (let i = 0; i < numPoints; i++) {
                const srcOff = i * 8;
                const dstOff = dstBase + srcOff;
                if (src && srcOff + 7 < src.length) {
                    newBuffer[dstOff] = src[srcOff];
                    newBuffer[dstOff + 1] = src[srcOff + 1];
                    newBuffer[dstOff + 2] = src[srcOff + 2];
                    newBuffer[dstOff + 3] = src[srcOff + 3] * factor;
                    newBuffer[dstOff + 4] = src[srcOff + 4] * factor;
                    newBuffer[dstOff + 5] = src[srcOff + 5] * factor;
                    newBuffer[dstOff + 6] = src[srcOff + 6];
                    newBuffer[dstOff + 7] = src[srcOff + 7];
                } else {
                    newBuffer[dstOff + 6] = 1;
                }
            }

            distributions.set(dacIndex, { start: offset, length: sliceLen });
            offset += sliceLen;
        }

        newBuffer._channelDistributions = distributions;
        return newBuffer;
    }
}

// Chase phases move continuously through a ring of N steps. Distance is always
// measured the short way around that ring so the head wraps seamlessly from the
// last step back to the first (left→right) or from the outer ring back to the
// middle (center→out).
function chaseStepDistance(phase, stepIndex, period) {
    const p = Math.max(1, period);
    const raw = Math.abs(phase - stepIndex) % p;
    return Math.min(raw, p - raw);
}

// How bright a step is at the current phase.
//
// - `window` is how many steps the light covers (the user's overlap).
// - `decay` must DARKEN the trail as it rises. The old `pow(base, 1 - decay)`
//   did the opposite (0.8 lifted a 50% step to 87%), which flattened the chase
//   so only decay=0 looked like a fade.
function chaseStepIntensity(stepIndex, phase, period, window, decay) {
    if (!(window > 0)) return 0;
    const distance = chaseStepDistance(phase, stepIndex, period);
    if (distance >= window) return 0;
    const base = 1 - distance / window;
    const amount = Number.isFinite(decay) ? Math.max(0, Math.min(1, decay)) : 0;
    return Math.pow(base, 1 + amount * 2);
}

// Step index of a point/segment: a normalized position 0..1 is remapped by the
// direction and then quantized into `steps` buckets. Keeping this in one helper
// makes segment-mode point mapping and the blanking bridge use exactly the same
// boundaries (center-out used to duplicate the formula in two places).
function chaseSegmentStep(norm, steps, direction) {
    let pos = norm;
    if (direction === 'right_to_left') pos = 1 - norm;
    else if (direction === 'center_to_out') pos = Math.abs(norm - 0.5) * 2;
    else if (direction === 'out_to_center') pos = 1 - Math.abs(norm - 0.5) * 2;
    return Math.min(steps - 1, Math.max(0, Math.floor(pos * steps)));
}

// Resolve how the chase advances. A caller that renders a clip can pass
// `chaseTime` in seconds (cue-local time). Older callers pass progress +
// clipDuration; if only progress exists it remains a normalized 0..1 cycle for
// thumbnail/legacy compatibility. Without any clip clock the effect runs on the
// free-running wall clock. This is what lets the timeline reset the chase at the
// cue start instead of using the absolute timeline position.
function chasePhaseAt(context, time, cycleLength, clockRate, speed) {
    const { progress, clipDuration, chaseTime } = context;
    const speedMult = Number.isFinite(speed) ? Math.max(0, speed) : 1;
    const rate = Number.isFinite(clockRate) ? Math.max(0, clockRate) : 1;

    let phase;
    if (Number.isFinite(chaseTime)) {
        phase = Math.max(0, chaseTime) * rate * speedMult;
    } else if (progress !== undefined && progress !== null && Number.isFinite(progress)
        && Number.isFinite(clipDuration) && clipDuration > 0) {
        phase = Math.max(0, progress) * clipDuration * rate * speedMult;
    } else if (progress !== undefined && progress !== null && Number.isFinite(progress)) {
        phase = progress * cycleLength * speedMult;
    } else {
        const ms = Number.isFinite(time) ? time : 0;
        phase = (ms * 0.001) * rate * speedMult;
    }
    return phase;
}

function wrapChasePhase(rawPhase, cycleLength, playstyle, holdStep = cycleLength - 1) {
    const span = Math.max(1, cycleLength);
    if (playstyle === 'bounce') {
        const cycle = ((rawPhase % (span * 2)) + span * 2) % (span * 2);
        return cycle > span ? (span * 2) - cycle : cycle;
    }
    if (playstyle === 'once') {
        // A "once" chase runs one full pass and holds the LAST real step.
        // Clamping to `span` made the ring wrap back to step 0, so the effect
        // never ended on the far end.
        return Math.min(Math.max(0, rawPhase), Math.max(0, holdStep));
    }
    return ((rawPhase % span) + span) % span;
}

function matrixDacKey(d) {
    return d && d.ip !== undefined ? `${d.ip}:${d.channel !== undefined ? d.channel : ''}` : null;
}

function readSavedMatrixGroups() {
    try { return (typeof localStorage !== 'undefined' ? JSON.parse(localStorage.getItem('truelazer.matrix.groups') || '[]') : []) || []; }
    catch { return []; }
}

// A saved MAtrix group supplies ONLY the output order: which physical DAC
// sits at which matrix position. The effect's own Groups/Blocks/Wings
// sliders always win over the GBW stored with the group (the editor copies
// the saved GBW into the sliders when a group is picked, so they stay
// editable afterwards instead of being silently overridden per frame).
//
// Returns the matrix-ordered DAC list plus both directions of the
// physical <-> matrix position map. Distribution keys stay PHYSICAL
// (indexed by the caller's assignedDacs order, which is what the DAC send
// path slices by); only the step lookup goes through the matrix position.
// DACs that are not part of the saved group keep the tail positions in
// their assigned order instead of being dropped.
function resolveMatrixGroupSelection(assignedDacs = [], params = {}) {
    const base = Array.isArray(assignedDacs) ? assignedDacs : [];
    const identity = () => ({
        assignedDacs: base,
        params,
        physicalIndexByMatrix: base.map((_, i) => i),
        matrixIndexByPhysical: base.map((_, i) => i),
    });
    const groupName = params.matrixGroupName || params.matrixGroup || params.groupName || '';
    if (!groupName) return identity();
    const groups = readSavedMatrixGroups();
    const group = groups.find((g) => g && g.name === groupName);
    if (!group) return identity();
    const wanted = Array.isArray(group.outputs) ? group.outputs : [];

    const queuesByKey = new Map();
    base.forEach((dac, physicalIndex) => {
        const key = matrixDacKey(dac);
        if (!key) return;
        if (!queuesByKey.has(key)) queuesByKey.set(key, []);
        queuesByKey.get(key).push(physicalIndex);
    });
    const picked = [];
    for (const id of wanted) {
        const queue = queuesByKey.get(String(id));
        if (queue && queue.length) picked.push(queue.shift());
    }
    if (!picked.length) return identity();
    const pickedSet = new Set(picked);
    const remaining = base.map((_, i) => i).filter((i) => !pickedSet.has(i));
    const physicalIndexByMatrix = [...picked, ...remaining];
    const matrixIndexByPhysical = new Array(base.length).fill(0);
    physicalIndexByMatrix.forEach((physicalIndex, matrixIndex) => {
        matrixIndexByPhysical[physicalIndex] = matrixIndex;
    });
    return {
        assignedDacs: physicalIndexByMatrix.map((i) => base[i]),
        params,
        physicalIndexByMatrix,
        matrixIndexByPhysical,
    };
}

function applyMatrixChase(points, numPoints, params, time, context = {}) {
    const { assignedDacs: rawAssignedDacs = [], fps = 30, bpm = 120 } = context;
    const matrixSelection = resolveMatrixGroupSelection(rawAssignedDacs, params || {});
    params = matrixSelection.params;
    const numChannels = (rawAssignedDacs && rawAssignedDacs.length ? rawAssignedDacs.length : 1) || 1;
    const playstyle = params.playstyle || 'repeat';
    const speed = Number.isFinite(Number(params.speed)) ? Number(params.speed) : 1;
    const emptyStep = params.emptyStep !== false;
    const window = Number.isFinite(Number(params.overlap)) ? Math.max(1, Number(params.overlap)) : 1;

    const chaseClock = params.clock || 'time';
    const clockRate = chaseClock === 'fps' ? Math.max(1, fps) : chaseClock === 'bpm' ? Math.max(0, bpm) / 60 : 1;

    const info = matrixChannelSteps(numChannels, {
        groupCount: params.matrixGroupCount ?? params.groupCount ?? 1,
        blockSize: params.matrixBlockSize ?? params.blockSize ?? 1,
        wingCount: params.matrixWingCount ?? params.wingCount ?? 1,
        direction: params.matrixDirection ?? params.direction ?? 'left_to_right',
    });

    const rawPhase = chasePhaseAt(context, time, info.numSteps, clockRate, speed);
    const wrappedPlaystyle = playstyle === 'once' ? 'once' : (playstyle === 'bounce' ? 'bounce' : 'loop');
    // Distribution keys are physical DAC indices; the MAtrix step for a DAC
    // comes from its matrix position (saved-group order), not its slice key.
    const matrixIndexForPhysical = (physicalIndex) => {
        const mapped = matrixSelection.matrixIndexByPhysical[physicalIndex];
        return Number.isFinite(mapped) ? mapped : physicalIndex;
    };
    const intensityFor = (physicalIndex) => {
        const matrixIndex = matrixIndexForPhysical(physicalIndex);
        const stepIndex = info.steps[matrixIndex] || 0;
        const groupId = info.groupIds[matrixIndex] || 0;
        const realCycleLength = Math.max(1, info.groupCounts[groupId] || 1);
        const cycleSpan = realCycleLength + (emptyStep ? 1 : 0);
        const t = wrapChasePhase(rawPhase, cycleSpan, wrappedPlaystyle, realCycleLength - 1);
        return chaseStepIntensity(stepIndex, t, cycleSpan, window, params.decay);
    };

    // If input is already per-channel concatenated, modulate each per-DAC slice
    // in place shape-preservingly. MAtrix only changes which output sees which
    // step in the ordered sequence; it does NOT override Chase dimmer controls.
    const sourceDists = points._channelDistributions;
    if (sourceDists && sourceDists.size > 0) {
        // Copy only the logical frame: `points` may be the shared oversized
        // processing buffer when a distributed frame crossed applyEffects passes.
        const newBuffer = new Float32Array(points.subarray(0, numPoints * 8));
        for (const [dacIndex, dist] of sourceDists.entries()) {
            const intensity = intensityFor(dacIndex);
            for (let i = 0; i < dist.length; i += 8) {
                const dstOff = dist.start + i;
                newBuffer[dstOff + 3] *= intensity; newBuffer[dstOff + 4] *= intensity; newBuffer[dstOff + 5] *= intensity;
                if (intensity < 0.05 || newBuffer[dstOff + 6] > 0.5) { newBuffer[dstOff + 6] = 1; newBuffer[dstOff + 3] = 0; newBuffer[dstOff + 4] = 0; newBuffer[dstOff + 5] = 0; }
            }
        }
        newBuffer._channelDistributions = sourceDists;
        return newBuffer;
    }

    const totalPoints = numPoints * numChannels;
    const newBuffer = new Float32Array(totalPoints * 8);
    const distributions = new Map();

    for (let dacIndex = 0; dacIndex < numChannels; dacIndex++) {
        const intensity = intensityFor(dacIndex);
        const startOffset = dacIndex * numPoints * 8;
        for (let i = 0; i < numPoints; i++) {
            const srcOff = i * 8; const dstOff = startOffset + i * 8;
            newBuffer.set(points.subarray(srcOff, srcOff + 8), dstOff);
            newBuffer[dstOff + 3] *= intensity; newBuffer[dstOff + 4] *= intensity; newBuffer[dstOff + 5] *= intensity;
            if (intensity < 0.05 || newBuffer[dstOff + 6] > 0.5) { newBuffer[dstOff + 6] = 1; newBuffer[dstOff + 3] = 0; newBuffer[dstOff + 4] = 0; newBuffer[dstOff + 5] = 0; }
        }
        distributions.set(dacIndex, { start: startOffset, length: numPoints * 8 });
    }
    newBuffer._channelDistributions = distributions;
    return newBuffer;
}

export function applyChase(points, numPoints, params, time, context = {}) {
    if ((params.matrixMode || params.useMatrix) && (params.mode === 'channel' || params.mode == null)) return applyMatrixChase(points, numPoints, params, time, context);
    const { mode = 'segment', steps: paramSteps, decay, speed, overlap, emptyStep, direction, useCustomOrder, customOrder, playstyle = 'loop', clock: chaseClock = 'time' } = params;
    const { assignedDacs, fps = 30, bpm = 120 } = context;

    // Driving clock: how many steps the chase advances per second. 'time' = 1
    // step per second (historical default), 'fps' = 1 step per rendered frame at
    // the timeline framerate, 'bpm' = 1 step per musical beat.
    const clockRate =
        chaseClock === 'fps' ? Math.max(1, fps)
        : chaseClock === 'bpm' ? Math.max(0, bpm) / 60
        : 1;

    if (mode === 'segment') {
        // A single step is the no-effect floor: every point maps to step 0 and
        // the phase always lands on it. Curves that dip below 1 clamp here
        // instead of producing negative/ghost step indices.
        const steps = Math.max(1, Math.round(Number.isFinite(paramSteps) ? paramSteps : 1));
        const rawPhase = chasePhaseAt(context, time, steps, clockRate, speed);
        const t = wrapChasePhase(rawPhase, steps, playstyle);
        const overlapWidth = Number.isFinite(overlap) ? Math.max(1, overlap) : 1;
        const window = Math.max(0.5, Math.min(overlapWidth, steps / 2));

        // Slice-local when distributed: steps and bridges restart per DAC
        // slice instead of walking across the concatenation.
        const chaseSegments = (points._channelDistributions && points._channelDistributions.size > 0)
            ? Array.from(points._channelDistributions.values()).map((d) => ({ start: d.start, numPoints: Math.floor(d.length / 8) }))
            : [{ start: 0, numPoints }];

        const newPoints = new Float32Array(numPoints * 8);
        for (const segment of chaseSegments) {
            for (let i = 0; i < segment.numPoints; i++) {
                const stepIndex = chaseSegmentStep(i / segment.numPoints, steps, direction);
                const intensity = chaseStepIntensity(stepIndex, t, steps, window, decay);

                const off = segment.start + i * 8;
                newPoints.set(points.subarray(off, off + 8), off);

                newPoints[off + 3] *= intensity; newPoints[off + 4] *= intensity; newPoints[off + 5] *= intensity;

                // Preserve blanking if the current point is already blanked (e.g. a
                // Mirror bridge) and blank the fully-unlit tail of each step.
                if (intensity < 0.05 || points[off + 6] > 0.5) {
                    newPoints[off + 6] = 1;
                    newPoints[off + 3] = 0; newPoints[off + 4] = 0; newPoints[off + 5] = 0;
                }

                // 2-POINT BLANKING BRIDGE for chase step transitions: never draw a
                // lit line between two spatial steps that are in different states.
                if (i > 0) {
                    const prevStepIndex = chaseSegmentStep((i - 1) / segment.numPoints, steps, direction);
                    if (prevStepIndex !== stepIndex) {
                        newPoints[off + 6] = 1;
                        newPoints[off + 3] = 0; newPoints[off + 4] = 0; newPoints[off + 5] = 0;

                        const prevOff = segment.start + (i - 1) * 8;
                        newPoints[prevOff + 6] = 1;
                        newPoints[prevOff + 3] = 0; newPoints[prevOff + 4] = 0; newPoints[prevOff + 5] = 0;
                    }
                }
            }
        }
        if (points._channelDistributions) newPoints._channelDistributions = points._channelDistributions;
        return newPoints;
    } else {
        const channelStepMap = new Map();
        let numChannels = 0;
        let maxStep = 0;
        const assignStep = (dacIndex, stepIndex) => {
            channelStepMap.set(dacIndex, stepIndex);
            if (stepIndex > maxStep) maxStep = stepIndex;
        };
        if (useCustomOrder) {
            const list = resolveChannelStepOrder(customOrder, assignedDacs);
            list.forEach((dacIdx, stepIndex) => assignStep(dacIdx, stepIndex));
            numChannels = list.length;
        } else {
            numChannels = (assignedDacs ? assignedDacs.length : 1) || 1;
            for (let i = 0; i < numChannels; i++) {
                let step = i;
                if (direction === 'right_to_left') step = numChannels - 1 - i;
                else if (direction === 'center_to_out') step = Math.floor(Math.abs(i - (numChannels - 1) / 2));
                else if (direction === 'out_to_center') step = Math.min(i, numChannels - 1 - i);
                assignStep(i, step);
            }
        }
        // The real cycle is the number of DISTINCT steps, not the number of
        // channels: center-out / out-to-center map symmetric channels onto the
        // same ring, so a 6-channel rig has 3 chase steps, not 6.
        const realCycleLength = Math.max(1, maxStep + 1);
        // Empty Step adds ONE virtual step after the last real one. The phase
        // runs through that blank step (the beam travels in black) before it
        // wraps to step 0. Turning it off only removes that virtual step, so the
        // chase loops directly from the last step back to the first. It does NOT
        // change the overlap/decay look.
        const cycleSpan = realCycleLength + (emptyStep === false ? 0 : 1);
        const rawPhase = chasePhaseAt(context, time, cycleSpan, clockRate, speed);
        const t = wrapChasePhase(rawPhase, cycleSpan, playstyle, realCycleLength - 1);

        const window = Number.isFinite(overlap) ? Math.max(1, overlap) : 1;

        // If the input is already a per-channel concatenation (e.g. it came from a
        // channel-mode Delay), chase should modulate each channel's OWN slice by its
        // step intensity and keep the buffer layout untouched. Duplicating the whole
        // concatenated frame per channel would make every channel re-render every
        // other channel's echoes ("double delay" / trailing shapes within a channel).
        const sourceDists = points._channelDistributions;
        if (sourceDists && sourceDists.size > 0) {
            // Copy only the logical frame: `points` may be the shared oversized
            // processing buffer when a distributed frame crossed applyEffects passes.
            const newBuffer = new Float32Array(points.subarray(0, numPoints * 8));
            for (const [dacIndex, dist] of sourceDists.entries()) {
                const stepIndex = channelStepMap.get(dacIndex) || 0;
                const intensity = chaseStepIntensity(stepIndex, t, cycleSpan, window, decay);
                for (let i = 0; i < dist.length; i += 8) {
                    const dstOff = dist.start + i;
                    newBuffer[dstOff + 3] *= intensity; newBuffer[dstOff + 4] *= intensity; newBuffer[dstOff + 5] *= intensity;
                    if (intensity < 0.05 || newBuffer[dstOff + 6] > 0.5) {
                        newBuffer[dstOff + 6] = 1;
                        newBuffer[dstOff + 3] = 0; newBuffer[dstOff + 4] = 0; newBuffer[dstOff + 5] = 0;
                    }
                }
            }
            newBuffer._channelDistributions = sourceDists;
            return newBuffer;
        }

        const totalPoints = numPoints * numChannels;
        const newBuffer = new Float32Array(totalPoints * 8);
        const distributions = new Map();
        let offset = 0;
        const dacIndices = Array.from(channelStepMap.keys());
        if (dacIndices.length === 0) dacIndices.push(0);
        for (const dacIndex of dacIndices) {
            const stepIndex = channelStepMap.get(dacIndex) || 0;
            const intensity = chaseStepIntensity(stepIndex, t, cycleSpan, window, decay);
            const startOffset = offset;
            for (let i = 0; i < numPoints; i++) {
                const srcOff = i * 8; const dstOff = offset + i * 8;
                newBuffer.set(points.subarray(srcOff, srcOff + 8), dstOff);
                newBuffer[dstOff + 3] *= intensity; newBuffer[dstOff + 4] *= intensity; newBuffer[dstOff + 5] *= intensity;
                if (intensity < 0.05 || newBuffer[dstOff + 6] > 0.5) {
                    newBuffer[dstOff + 6] = 1;
                    newBuffer[dstOff + 3] = 0; newBuffer[dstOff + 4] = 0; newBuffer[dstOff + 5] = 0;
                }
            }
            distributions.set(dacIndex, { start: startOffset, length: numPoints * 8 });
            offset += numPoints * 8;
        }
        newBuffer._channelDistributions = distributions;
        return newBuffer;
    }
}

/**
 * Insert settle samples at every lit <-> blanked transition in an already
 * processed frame.
 *
 * The optimizer performs the same job, but it runs BEFORE safety-zone blanking
 * (and before output-area crop), so it never observes the zone boundary as a
 * beam toggle. Without this pass the beam stays lit from the last point outside
 * a zone until the scanner physically reaches the first point inside it, so the
 * whole crossing segment is painted — and because that segment's length is
 * whatever the generator happened to sample, a safety area calibrated against a
 * densely sampled test line does not line up with animation content whose
 * segments are a different length.
 *
 * Cutting the beam at the last point OUTSIDE the boundary (rather than at the
 * first point inside it) makes the overshoot independent of segment length,
 * which is what keeps the zone consistent between test lines and animation.
 *
 * Returns a NEW frame; the input is never mutated. The `lastPoint`
 * end-of-frame marker stays on the final emitted point.
 *
 * @param {{points:any, isTypedArray?:boolean}} frame
 * @param {number} dwell  settle samples to insert on each side of a toggle
 */
export function applyBoundaryDwell(frame, dwell) {
    if (!frame || !frame.points) return frame;
    const n = Math.floor(dwell);
    if (!(n > 0)) return frame;

    const src = frame.points;
    const isTyped = frame.isTypedArray || src instanceof Float32Array;
    const numPoints = isTyped ? (src.length / 8) : src.length;
    if (numPoints === 0) return frame;

    // Rebuilding the array changes the point count, which would invalidate the
    // byte offsets in a per-DAC slice map. In practice the grid and timeline
    // paths both resolve their per-DAC slices before this runs (and mergeFrames
    // already rebuilds the buffer without the map), so this is a guard: refuse
    // rather than hand downstream offsets that now point at the wrong points.
    if (src._channelDistributions) return frame;

    const readBlank = (i) => (isTyped ? src[i * 8 + 6] > 0.5 : !!src[i].blanking);
    const isLit = (i) => {
        if (isTyped) return src[i * 8 + 3] > 0 || src[i * 8 + 4] > 0 || src[i * 8 + 5] > 0;
        const p = src[i];
        return (p.r || 0) > 0 || (p.g || 0) > 0 || (p.b || 0) > 0;
    };

    // A transition only counts where the beam actually toggles. Points that are
    // blanked but unlit (a genuine pen-up travel) are not toggles.
    const blankAt = new Array(numPoints);
    for (let i = 0; i < numPoints; i++) blankAt[i] = readBlank(i);

    const out = [];
    const emitBlankSettle = (i) => {
        // Copy the neighbour point but force the beam off: this is the settle
        // window, so the galvo is told to hold while the scanner catches up.
        for (let d = 0; d < n; d++) {
            if (isTyped) {
                out.push(src[i * 8], src[i * 8 + 1], src[i * 8 + 2], 0, 0, 0, 1, 0);
            } else {
                const p = src[i];
                out.push({ x: p.x, y: p.y, z: p.z || 0, r: 0, g: 0, b: 0, blanking: true, lastPoint: false });
            }
        }
    };

    for (let i = 0; i < numPoints; i++) {
        if (i > 0) {
            const prevLit = isLit(i - 1);
            const currLit = isLit(i);
            if (prevLit && !currLit) {
                // Beam goes dark here: settle at the last lit position BEFORE
                // stepping onto the blanked point, so the travel is dark.
                emitBlankSettle(i - 1);
            } else if (!prevLit && currLit) {
                // Beam comes up here: arrive dark and settle at the new
                // position before letting any light out.
                emitBlankSettle(i);
            }
        }
        if (isTyped) {
            for (let k = 0; k < 8; k++) out.push(src[i * 8 + k]);
        } else {
            const p = src[i];
            out.push({ ...p });
        }
    }

    // Preserve the end-of-frame marker on whatever is now the last point.
    if (isTyped) {
        const res = new Float32Array(out.length);
        for (let i = 0; i < out.length; i++) res[i] = out[i];
        res[res.length - 1] = 1;
        return { ...frame, points: res, isTypedArray: true };
    }
    const last = out[out.length - 1];
    out[out.length - 1] = { ...last, lastPoint: true };
    return { ...frame, points: out, isTypedArray: false };
}

/**
 * Apply per-output processing (output-area transform + safety-zone blanking)
 * and then cut the beam at every zone boundary.
 *
 * The boundary dwell MUST run after the zone blanking: it exists precisely
 * because the optimizer ran earlier and could not see these transitions.
 */
export function applyOutputProcessingWithDwell(frame, settings, dwell = 2) {
    const processed = applyOutputProcessing(frame, settings, false);
    if (!processed) return processed;
    const zones = settings && settings.safetyZones;
    const cropped = settings && settings.transformationEnabled && settings.outputArea;
    // Only needed when blanking was actually introduced here.
    if ((!zones || zones.length === 0) && !cropped) return processed;
    return applyBoundaryDwell(processed, dwell);
}

export function applyOutputProcessing(frame, settings, inPlace = false) {
    if (!settings || !frame || !frame.points) return frame;
    const { safetyZones, outputArea, transformationEnabled, transformationMode } = settings;
    let points = frame.points;
    const isTyped = frame.isTypedArray || points instanceof Float32Array;
    const numPoints = isTyped ? (points.length / 8) : points.length;

    // Optimization: If inPlace is true, we modify the points array directly to avoid allocation
    let newPoints = inPlace ? points : (isTyped ? new Float32Array(points) : points.map(p => ({ ...p })));

    for (let i = 0; i < numPoints; i++) {
        let x, y, r, g, b, blanking;
        if (isTyped) {
            x = newPoints[i * 8]; y = newPoints[i * 8 + 1];
            r = newPoints[i * 8 + 3]; g = newPoints[i * 8 + 4]; b = newPoints[i * 8 + 5];
            blanking = newPoints[i * 8 + 6];
        } else {
            x = newPoints[i].x; y = newPoints[i].y;
            r = newPoints[i].r; g = newPoints[i].g; b = newPoints[i].b;
            blanking = newPoints[i].blanking ? 1 : 0;
        }

        // 1. Apply Transformation (Scale/Crop)
        if (transformationEnabled && outputArea) {
            let u = (x + 1) / 2;
            let v = (1 - y) / 2; // Flip Y for V coordinate (0 at top)

            if (transformationMode === 'crop') {
                if (u < outputArea.x || u > outputArea.x + outputArea.w || v < outputArea.y || v > outputArea.y + outputArea.h) {
                    r = 0; g = 0; b = 0; blanking = 1;
                }
            } else if (transformationMode === 'scale') {
                u = outputArea.x + (u * outputArea.w);
                v = outputArea.y + (v * outputArea.h);
                x = u * 2 - 1;
                y = 1 - (v * 2);
            }
        }

        // 2. Apply Safety Zones (Check against TRANSFORMED coordinates)
        // Scale mode: zones are content-relative and follow the scaled
        // output area (same mapping as the canvas + laser outline), so a
        // zone dragged over the shrunk content blanks that content.
        // Crop / no transform: zones are absolute field coordinates.
        if (safetyZones && safetyZones.length > 0) {
            let u = (x + 1) / 2;
            let v = (1 - y) / 2;
            for (const zone of safetyZones) {
                let zx = zone.x, zy = zone.y, zw = zone.w, zh = zone.h;
                if (transformationEnabled && outputArea && transformationMode === 'scale') {
                    zx = outputArea.x + zx * outputArea.w;
                    zy = outputArea.y + zy * outputArea.h;
                    zw = zw * outputArea.w;
                    zh = zh * outputArea.h;
                }
                if (u >= zx && u <= zx + zw && v >= zy && v <= zy + zh) {
                    r = 0; g = 0; b = 0; blanking = 1; break;
                }
            }
        }

        // 4. Clamping - Prevent hardware wraparound/halo effects
        x = Math.max(-1, Math.min(1, x));
        y = Math.max(-1, Math.min(1, y));

        if (isTyped) {
            newPoints[i * 8] = x; newPoints[i * 8 + 1] = y;
            newPoints[i * 8 + 3] = r; newPoints[i * 8 + 4] = g; newPoints[i * 8 + 5] = b;
            newPoints[i * 8 + 6] = blanking;
        } else {
            newPoints[i].x = x; newPoints[i].y = y;
            newPoints[i].r = r; newPoints[i].g = g; newPoints[i].b = b;
            newPoints[i].blanking = blanking > 0.5;
        }
    }
    return { ...frame, points: newPoints, isTypedArray: isTyped };
}
