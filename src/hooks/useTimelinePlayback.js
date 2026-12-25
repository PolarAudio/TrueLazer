import { useCallback, useEffect, useRef, useState } from 'react';
import { useTimeline, getTimelineDuration, getChannelOutputs, isChannelAudible } from '../contexts/TimelineContext';
import { useIldaParserWorker } from '../contexts/IldaParserWorkerContext';
import { useAudio } from '../contexts/AudioContext.jsx';
import { applyLanesToPoints, buildChannelEffects, buildGeneratorOverrides, applyCueEffectOverrides, automationClipAt } from '../utils/timelineAutomation';
import { applyEffects, applyOutputProcessingWithDwell } from '../utils/effects';
import { mergeSourceFrames, composeChannelFrame, MERGE_MODE, BLEND, trimTrailingBlanks, hasLitPoints } from '../utils/layerMerge';
import { optimizePoints } from '../utils/optimizer';
import { resampleFrameToStep, DEFAULT_MAX_STEP } from '../utils/pointResample';
import { resolveTransportTime } from '../utils/timelineTransport';
import { getPreset, DEFAULT_PRESET, resolvePointBudget } from '../utils/hardwarePresets';
import { selectActiveCue, getActiveCues, buildGeneratorFrame, blankFrame } from '../utils/timelineCompile';
import { useTimelineSync } from './useTimelineSync';

/**
 * Transport + compile-to-DAC engine for the Timeline window.
 *
 * Clock: rAF while playing advances a wall-clock playhead (loop-aware). When a
 * timeline audio track is loaded the element follows the playhead (drift
 * corrected), never the other way around — the transport always advances.
 * When an external sync source is selected the playhead follows its signal
 * (also while paused), falling back to the wall clock during playback while no
 * signal is arriving so Play never freezes the head.
 * Frame: at settings.fps the "active cue" on every routed, audible channel is
 *   compiled to canonical 8-float points, automation lanes are baked in, and
 *   the result is pushed via the app's normal `dac-frame-update` path (the
 *   main process re-sends at 30fps and auto-blanks on silence).
 *
 * ILDA frames are pulled from the shared parse worker (cached by workerId);
 * generator cues render synchronously with the shape generators here. This
 * keeps the engine dependency-free of the grid's live render path.
 */

function scaleRgb(points, factor) {
    if (factor === 1) return points;
    const out = new Float32Array(points);
    const n = points.length / 8;
    for (let i = 0; i < n; i++) {
        out[i * 8 + 3] = points[i * 8 + 3] * factor;
        out[i * 8 + 4] = points[i * 8 + 4] * factor;
        out[i * 8 + 5] = points[i * 8 + 5] * factor;
    }
    return out;
}

// How many frames ahead of the playhead the ILDA prefetch keeps warm. The
// pull-through cache would otherwise stutter for the first seconds of the very
// first play after a fresh restart (every touched index needs an async
// get-frame round-trip before it is smooth).
const ILDA_PREFETCH_FRAMES = 12;

// If an ILDA parse stays unresolved for this long, assume it is stuck and
// re-request the file (see the parse watchdog below).
const PARSE_WATCHDOG_MS = 8000;
// Maximum times a file is re-queued before giving up (missing-file handling is
// left to the RelocateModal).
const MAX_PARSE_RETRIES = 3;

// Channels whose outputs were logged once for differing frame lengths (avoids
// repeating the diagnostic every frame of playback).
const paddedChannelsLogged = new Set();
// Merged outputs logged once per session (avoids log spam) so a broken merge is
// visible in the dev console without running at 30 Hz.
const mergedOutputsLogged = new Set();
// Channels whose outputs asked for different point rates (logged once).
const unifiedPpsLogged = new Set();

// Channel-level axis invert: negate X and/or Y around 0 (native coordinates).
export function flipPoints(points, flipX, flipY) {
    if (!flipX && !flipY) return points;
    const out = new Float32Array(points);
    const n = points.length / 8;
    for (let i = 0; i < n; i++) {
        if (flipX) out[i * 8] = -out[i * 8];
        if (flipY) out[i * 8 + 1] = -out[i * 8 + 1];
    }
    return out;
}

// Showbridge builds every wire frame to its fixed PTS_FULL length in the main
// process. Pre-padding its source here would add a large blanked hold tail that
// the hardware budget decimator has to preserve before it reaches the lit
// points, so most ILDA geometry would be dropped on the wire.
export function isShowbridgeOutput(type) {
    return String(type || '').toLowerCase() === 'showbridge';
}

// Pad a frame with blanked hold points at its last position so every output of
// a track can be handed the same number of points. A DAC turns a frame into
// playback time from the frame itself (point count and/or duration), so equal
// lengths are what keeps two channels of one device advancing together.
// Showbridge is exempt because its backend already performs the fill/padding.
export function padFrameForOutput(points, outputType, count) {
    if (!(count > 0) || isShowbridgeOutput(outputType)) return points;
    return padFrameToCount(points, count);
}

export function padFrameToCount(points, count) {
    if (!points || !(count > 0)) return points;
    const typed = points instanceof Float32Array;
    const have = typed
        ? Math.floor(points.length / 8)
        : (Array.isArray(points) ? points.length : 0);
    if (have >= count) return points;

    if (typed) {
        const out = new Float32Array(count * 8);
        out.set(points);
        const last = Math.max(0, have - 1) * 8;
        const x = have > 0 ? points[last] : 0;
        const y = have > 0 ? points[last + 1] : 0;
        for (let i = have; i < count; i++) {
            const o = i * 8;
            out[o] = x;
            out[o + 1] = y;
            out[o + 6] = 1;
        }
        return out;
    }

    const out = points.slice();
    const lastPoint = have > 0 ? points[have - 1] : null;
    for (let i = have; i < count; i++) {
        out.push({
            x: lastPoint?.x ?? 0,
            y: lastPoint?.y ?? 0,
            z: 0,
            r: 0,
            g: 0,
            b: 0,
            blanking: true,
        });
    }
    return out;
}

// The net mirror for one DAC output.
//
// Two corrections can mirror an output: the track's own x/y buttons and the
// Output Settings flip (a hardware correction for a mirrored projector, which
// the Show Editor applies as well). They are the same operation on the same
// content, so they compose - two mirrors cancel. Exported so the composition
// can be tested on its own.
export function resolveOutputFlip(trackFlipX, trackFlipY, settings) {
    const globalFlipX = !!(settings && settings.flipX);
    const globalFlipY = !!(settings && settings.flipY);
    return {
        flipX: (!!trackFlipX) !== globalFlipX,
        flipY: (!!trackFlipY) !== globalFlipY,
    };
}

// External-clock follower tuning (PLL-lite). Instead of snapping the playhead to
// every raw sample, our rAF wall clock runs 1:1 and is gently pulled toward the
// source, so beat-quantized updates (a step every ~0.47 s at 128 bpm) become a
// smooth glide rather than a sawtooth. A drift larger than EXT_RESYNC_S is a
// genuine discontinuity (new track / seek) and hard-snaps. On pause the head
// eases onto the frozen sample and holds, so the transport parks where the CDJ did.
const EXT_RESYNC_S = 1.0;    // drift beyond this = real jump, snap to the source
const EXT_PULL_RATE = 0.2;   // fraction of remaining drift corrected per frame
const EXT_MAX_PULL = 0.18;   // per-frame correction cap (s) keeps the glide smooth
const EXT_PAUSE_GLIDE = 0.4; // ease fraction toward the frozen stop position
const EXT_PARK_EPS = 0.003;  // once this close to the parked sample, hold hard

// Resolve the ILDA frame window a cue plays: [frameStart] to
// [frameStart + frameCount) (frameCount null/absent = the whole file). "Input
// Trim" resizing crops this window so the clip keeps its file frame rate, and
// the warmer/buildCueFrame only ever request frames inside it.
function ildaFrameWindow(cue) {
    const realTotal = (cue && cue.totalFrames) || 0;
    const total = Math.max(1, realTotal);
    let start = Math.max(0, Math.min(Math.floor((cue && cue.frameStart) || 0), total - 1));
    let end = cue && cue.frameCount != null && cue.frameCount > 0
        ? Math.min(start + Math.floor(cue.frameCount), total)
        : total;
    // Ratio-based trim fallback when absolute frame indices are missing/mismatched.
    // Only apply when real totalFrames is known; otherwise keep full window.
    if (realTotal > 0 && cue && Number.isFinite(cue.trimStartRatio) && Number.isFinite(cue.trimDurationRatio)) {
        const rStart = Math.max(0, Math.min(total - 1, Math.round(total * cue.trimStartRatio)));
        const rEnd = Math.max(rStart + 1, Math.min(total, rStart + Math.round(total * cue.trimDurationRatio)));
        const absStart = Math.floor(cue.frameStart || 0);
        const absCount = (cue.frameCount != null && cue.frameCount > 0) ? Math.floor(cue.frameCount) : 0;
        const absLooksWrong = absCount <= 0 || absStart >= total || (absStart + absCount) > total * 1.01;
        if (absLooksWrong) { start = rStart; end = rEnd; }
    }
    const count = Math.max(1, end - start);
    return { start, end, count, total };
}

export function useTimelinePlayback() {
    const { state, actions, dacOutputSettings } = useTimeline();
    const ildaParserWorker = useIldaParserWorker();
    const sync = useTimelineSync();
    const { audioCtx, connectMediaElement, globalVolume, selectedDeviceId } = useAudio();

    const [isPlaying, setIsPlaying] = useState(false);
    const [playheadSec, setPlayheadSec] = useState(0);
    const [laserOn, setLaserOnState] = useState(false);

    const stateRef = useRef(state);
    stateRef.current = state;
    const lastPushedT = useRef(-1e100);
    // While following an external source, the playhead UI only needs to refresh
    // at ~30 Hz — every rAF otherwise re-renders the whole editor.
    const lastFollowPublishRef = useRef(-1e9);
    // External-source velocity tracking (unit = seconds per wall-second, so
    // ~+1 forward, ~-1 backward). The follower advances at this velocity and
    // gently pulls toward the latest sample, so CDJ backward play and reverse
    // scrubs glide instead of the forward-only ramp grinding into a snap.
    const lastExtTargetRef = useRef(null);
    const lastExtTargetAtRef = useRef(-1e9);
    const extVelRef = useRef(1);
    const lastFollowingRef = useRef(false);

    // Mirror of the main app's per-output DAC settings (name/dimmer/outputArea/
    // safetyZones/PPS target) so the fan-out in `compile` can honor them without
    // rebinding on every settings change mid-play.
    const dacOutputSettingsRef = useRef(dacOutputSettings || {});
    useEffect(() => { dacOutputSettingsRef.current = dacOutputSettings || {}; }, [dacOutputSettings]);

    const playheadRef = useRef(0);
    // The last frame index (playhead time x fps) that was pushed to the DAC.
    const lastPushedFrameRef = useRef(-1);
    // The last frame index whose playhead was published to the editor UI.
    const lastPublishIndexRef = useRef(-1);
    // The last compiled frame per channel (before the per-output fan-out).
    // The editor preview reuses it instead of compiling the same content a
    // second time: the preview alone used more CPU than the whole renderer
    // budget, which starved the 30fps DAC push - the picture stuttered and the
    // DAC fell behind the audio.
    const channelFrameCacheRef = useRef(new Map());
    // Replay anchor: the last place the playhead was parked while stopped.
    // Spacebar/play starts from here and pause returns the head to it.
    const anchorRef = useRef(0);
    const laserOnRef = useRef(false);
    const isPlayingRef = useRef(false);
    // Per-channel automation effect state (delay/chase history + continuous
    // phase accumulators across ticks). Keyed by `auto.<channelId>.<effectId>`.
    const effectStatesRef = useRef(new Map());
    const syncRef = useRef(sync);
    syncRef.current = sync;

    // Timeline audio track: an <audio> element mirroring the transport so the
    // show plays locked to the loaded track.
    const audioRef = useRef(null); // HTMLAudioElement (or null)
    const audioClockRef = useRef(false); // don't let the wall clock fight audio
    const audioSrcConnectedRef = useRef(false);
    // The element's own clock, and how long it has refused to advance. The
    // transport follows the element while it runs, so the picture is exactly
    // what is heard; a stalled element is detected here so it can never freeze
    // the show.
    const lastAudioTimeRef = useRef(-1);
    const audioStallRef = useRef(0);
    // True between asking the element to start and it actually running. Only
    // then may a 'canplay' place the element at the playhead.
    const audioStartPendingRef = useRef(false);
    const audioCtxRef = useRef(audioCtx);
    audioCtxRef.current = audioCtx;

    /**
     * How far behind the element's clock the sound actually reaches the
     * speaker.
     *
     * The element is rendered into the AudioContext graph, and the graph has
     * an output latency, so what is HEARD now is what the element was playing
     * a moment ago. Without this the playhead sits that far ahead of the
     * sound.
     */
    const audioOutputLatency = () => {
        const ctx = audioCtxRef.current;
        if (!ctx) return 0;
        const out = Number(ctx.outputLatency);
        if (Number.isFinite(out) && out > 0) return out;
        const base = Number(ctx.baseLatency);
        return Number.isFinite(base) && base > 0 ? base : 0;
    };

    // (Re)build the timeline audio element when the track path changes.
    const audioPath = state.settings?.audio?.path || null;
    useEffect(() => {
        let cancelled = false;
        let el = null;

        const old = audioRef.current;
        if (old) {
            try { old.pause(); } catch (_) {}
            audioRef.current = null;
        }
        audioSrcConnectedRef.current = false;
        if (!audioPath) return () => { cancelled = true; };

        const onCanPlay = () => {
            if (cancelled || !el) return;
            if (!isPlayingRef.current) return;
            if (!audioStartPendingRef.current) return;   // already started
            try {
                if (isFinite(el.duration)) {
                    el.currentTime = Math.min(playheadRef.current, el.duration);
                }
                lastAudioTimeRef.current = el.currentTime;
                audioStallRef.current = 0;
                audioStartPendingRef.current = false;
                const p = el.play();
                if (p) p.catch(() => { /* the transport handles a failed start */ });
            } catch (_) { /* the element is not seekable yet */ }
        };

        (async () => {
            try {
                let fileUrl = null;
                if (window.electronAPI?.getFileUrl) {
                    fileUrl = await window.electronAPI.getFileUrl(audioPath);
                }
                if (!fileUrl) {
                    const normalized = String(audioPath).replace(/\\/g, '/');
                    fileUrl = 'file:///' + normalized.split('/').map((seg, idx) => idx === 0 ? seg : encodeURIComponent(seg)).join('/');
                }
                if (cancelled) return;
                el = new Audio(fileUrl);
                el.preload = 'auto';
            } catch (e) {
                console.warn('Timeline audio create failed:', e);
                return;
            }
            if (cancelled) {
                try { el.pause(); } catch (_) {}
                return;
            }
            audioRef.current = el;
            audioStartPendingRef.current = false;
            el.addEventListener('canplay', onCanPlay);
            // If the element became ready while we were setting up.
            if (el.readyState >= 2) onCanPlay();
        })();

        return () => {
            cancelled = true;
            if (el) {
                el.removeEventListener('canplay', onCanPlay);
                try { el.pause(); } catch (_) {}
            }
            audioRef.current = null;
        };
    }, [audioPath]);

    // Route the track through the analyser + destination once the AudioContext
    // exists (it is created on the first user gesture), so FFT/LTC sync and the
    // app output both see the music. The element itself is never rebuilt here —
    // only the media-source graph node is attached once. Windows Electron
    // creates the context suspended on the first gesture and resumes it async,
    // so the effect re-arms on the state transition to 'running' too.
    useEffect(() => {
        const el = audioRef.current;
        if (!el || !audioCtx || audioCtx.state !== 'running') return;
        if (audioSrcConnectedRef.current) return;
        try {
            connectMediaElement(el);
            audioSrcConnectedRef.current = true;
        } catch (e) {
            console.warn('Timeline audio route failed:', e);
        }
    }, [audioPath, audioCtx, audioCtx?.state, connectMediaElement]);

    // Keep volume + sink in step with the app-wide audio settings.
    useEffect(() => {
        const el = audioRef.current;
        if (el) el.volume = globalVolume || 1;
    }, [globalVolume, audioPath]);

    useEffect(() => {
        const el = audioRef.current;
        if (el && selectedDeviceId && el.setSinkId) {
            el.setSinkId(selectedDeviceId).catch(() => {});
        }
    }, [selectedDeviceId, audioPath]);

    const ildaLiveRef = useRef(new Map()); // `${workerId}@${idx}` -> { idx, frame }
    const ildaRequestedRef = useRef(new Map()); // `${workerId}@${idx}` -> index already requested
    const parsingSentRef = useRef(new Set()); // filePath -> load-and-parse posted
    const parsingSentAtRef = useRef(new Map()); // filePath -> timestamp of last parse request
    const parsingAttemptsRef = useRef(new Map()); // filePath -> retry count
    // filePath -> workerId parsed earlier THIS session. Persisted workerIds from
    // a previous session are stale (the worker's store is runtime-only), so a
    // reload must re-parse once and then every cue pointing at the file reuses
    // the live handle.
    const fileWorkerIdRef = useRef(new Map()); // filePath -> workerId
    const fileTotalFramesRef = useRef(new Map()); // filePath -> totalFrames

    // Collect unique DAC endpoints from routed channels so we can open/close
    // the wired connections and start/stop the main-process send loop.
    const getDacIps = useCallback(() => {
        const s = stateRef.current;
        const ips = new Map(); // ip -> type
        for (const chId of (s.channelOrder || [])) {
            const ch = s.channels[chId];
            for (const out of getChannelOutputs(ch)) {
                if (out?.ip) ips.set(out.ip, out.type || 'EtherDream');
            }
        }
        return ips;
    }, []);

    // Every routed DAC endpoint (ip+channel+type). Sent to the main process as
    // the "always-fed targets" list: while the laser toggle is on, Showbridge
    // endpoints receive a continuous 30fps datagram stream — the idle dark frame
    // even when no clip is active — so the DMA never idles and the first frame
    // of a clip fires immediately (EtherDream/Truwave-style).
    const getDacTargets = useCallback(() => {
        const s = stateRef.current;
        const seen = new Set();
        const targets = [];
        for (const chId of (s.channelOrder || [])) {
            const ch = s.channels[chId];
            for (const out of getChannelOutputs(ch)) {
                if (!out?.ip || out.channel == null) continue;
                const key = `${out.ip}:${out.channel}`;
                if (seen.has(key)) continue;
                seen.add(key);
                targets.push({ ip: out.ip, channel: out.channel, type: out.type || 'EtherDream' });
            }
        }
        return targets;
    }, []);

    // Keep the main-process target list in sync as routing changes while the
    // laser is on (channels/outputs can be edited during output).
    const dacTargetsJsonRef = useRef('');
    useEffect(() => {
        const next = JSON.stringify(getDacTargets());
        if (next === dacTargetsJsonRef.current) return;
        dacTargetsJsonRef.current = next;
        if (laserOnRef.current && window.electronAPI) {
            window.electronAPI.send('dac-set-targets', JSON.parse(next));
        }
    }, [getDacTargets, state]);

    // --- ILDA bridge: adopt parse results + cache requested frames ---------
    useEffect(() => {
        if (!ildaParserWorker) return;
        const handler = (e) => {
            const d = e.data;
            if (!d) return;
            if (d.type === 'parse-ilda' && d.success) {
                fileWorkerIdRef.current.set(d.filePath, d.workerId);
                if (d.totalFrames > 0) fileTotalFramesRef.current.set(d.filePath, d.totalFrames);
                // A successful parse clears the pending/retry bookkeeping.
                parsingSentRef.current.delete(d.filePath);
                parsingSentAtRef.current.delete(d.filePath);
                parsingAttemptsRef.current.delete(d.filePath);
                // Adopt the fresh session handle for EVERY cue on this file
                // (originals, pasted duplicates, and reopened projects).
                for (const c of Object.values(stateRef.current.cues)) {
                    if (c.type === 'ILDA' && c.filePath === d.filePath) {
                        const totalFrames = d.totalFrames || c.totalFrames || fileTotalFramesRef.current.get(d.filePath) || 0;
                        const next = {};
                        if (c.workerId !== d.workerId) next.workerId = d.workerId;
                        if (totalFrames > 0 && (c.totalFrames || 0) !== totalFrames) next.totalFrames = totalFrames;
                        if (c.duration === 0 && totalFrames > 0) {
                            next.duration = Math.max(0.1, totalFrames / (stateRef.current.settings.fps || 30));
                        }
                        if (Object.keys(next).length > 0) {
                            actions.updateCue(c.id, next, true);
                        }
                    }
                }
                return;
            }
            if (d.type === 'error' && d.filePath) {
                // A file that failed to load (missing/locked) must be retried,
                // otherwise parsingSentRef blocks it forever and the cue
                // silently stops working until the timeline view is reopened.
                console.warn(`[TimelinePlayback] ILDA parse failed for ${d.filePath}: ${d.message || d.error}`);
                parsingSentRef.current.delete(d.filePath);
                parsingSentAtRef.current.delete(d.filePath);
                if (!parsingAttemptsRef.current.has(d.filePath)) {
                    // Give the file a few retry slots on subsequent cue changes.
                    parsingAttemptsRef.current.set(d.filePath, 0);
                }
                return;
            }
            if (d.type === 'get-frame' && d.success && d.workerId != null) {
                if (d.frame != null) {
                    // Keyed by workerId + frame index so clips that share ONE
                    // source document (the parse handler adopts a single live
                    // workerId for every cue on the same file) each keep their
                    // own playback position. Before, two same-source clips at
                    // different start offsets overwrote the same cache slot and
                    // both lasers followed whichever clip requested last.
                    if (ildaLiveRef.current.size > 1024) {
                            ildaLiveRef.current.clear(); // bounded: re-requests hit the worker cache
                            ildaRequestedRef.current.clear();
                        }
                    ildaLiveRef.current.set(`${d.workerId}@${d.frameIndex}`, { idx: d.frameIndex, frame: d.frame });
                }
                return;
            }
            if (d.type === 'frame-count' && d.workerId != null) {
                // The worker reports the file's REAL frame count when a get-frame
                // lands out of bounds. A persisted cue.totalFrames can lie (older
                // saves, stale pastes), and the renderer keeps requesting the
                // ever-growing index - logging errors every frame. Clamp every
                // cue on that workerId so the warmer/buildCueFrame stop walking
                // past the end of the file.
                const n = Math.max(1, d.totalFrames || 0);
                for (const c of Object.values(stateRef.current.cues)) {
                    if (c.type === 'ILDA' && c.workerId === d.workerId) {
                        if (c.filePath) fileTotalFramesRef.current.set(c.filePath, n);
                        if ((c.totalFrames || 0) !== n) actions.updateCue(c.id, { totalFrames: n });
                    }
                }
                return;
            }if (d.type === 'frame-count' && d.workerId != null) {
                // The worker reports the file's REAL frame count when a get-frame
                // lands out of bounds. A persisted cue.totalFrames can lie (older
                // saves, stale pastes), and the renderer keeps requesting the
                // ever-growing index — logging errors every frame. Clamp every
                // cue on that workerId so the warmer/buildCueFrame stop walking
                // past the end of the file.
                const n = Math.max(1, d.totalFrames || 0);
                for (const c of Object.values(stateRef.current.cues)) {
                    if (c.type === 'ILDA' && c.workerId === d.workerId && (c.totalFrames || 0) !== n) {
                        actions.updateCue(c.id, { totalFrames: n });
                    }
                }
                return;
            }
        };
        ildaParserWorker.addEventListener('message', handler);
        return () => ildaParserWorker.removeEventListener('message', handler);
    }, [ildaParserWorker, actions]);

    // --- ILDA bridge: request parses + rebind stale/pasted cues ------------
    // A cue whose workerId is not the live session handle for its file either
    // rebinds instantly (file already parsed this session) or triggers one
    // parse per file. Persisted workerIds always fail the live check, so they
    // re-parse exactly once per reload instead of erroring in get-frame.
    useEffect(() => {
        if (!ildaParserWorker) return;
        for (const cue of Object.values(state.cues)) {
            if (cue.type !== 'ILDA' || !cue.filePath) continue;
            const live = fileWorkerIdRef.current.get(cue.filePath);
            if (live) {
                const knownTotalFrames = fileTotalFramesRef.current.get(cue.filePath) || 0;
                const sibling = Object.values(state.cues).find((other) => other.id !== cue.id && other.filePath === cue.filePath && (other.totalFrames || 0) > 0);
                const totalFrames = cue.totalFrames || knownTotalFrames || (sibling ? sibling.totalFrames : 0) || 0;
                const next = {};
                if (cue.workerId !== live) next.workerId = live;
                if (totalFrames > 0 && (cue.totalFrames || 0) !== totalFrames) next.totalFrames = totalFrames;
                if (cue.duration === 0 && totalFrames > 0) next.duration = Math.max(0.1, totalFrames / (stateRef.current.settings.fps || 30));
                if (Object.keys(next).length > 0) {
                    console.log('[TL][parse-bind] adopting live worker', { cueId: cue.id, filePath: cue.filePath, next, totalFrames, knownTotalFrames, siblingTotalFrames: sibling?.totalFrames || 0, cueTotalFrames: cue.totalFrames, cueDuration: cue.duration });
                    actions.updateCue(cue.id, next);
                }
                continue;
            }
            if (!parsingSentRef.current.has(cue.filePath)) {
                // A failed file already consumed its retry budget: do not keep
                // hammering it from here every few seconds; the RelocateModal
                // (missing files) handles the actual remediation.
                if (parsingAttemptsRef.current.get(cue.filePath) >= MAX_PARSE_RETRIES) continue;
                if (parsingAttemptsRef.current.has(cue.filePath)) {
                    parsingAttemptsRef.current.set(cue.filePath, parsingAttemptsRef.current.get(cue.filePath) + 1);
                }
                parsingSentRef.current.add(cue.filePath);
                parsingSentAtRef.current.set(cue.filePath, Date.now());
                ildaParserWorker.postMessage({
                    type: 'load-and-parse-ilda',
                    fileName: cue.fileName || cue.filePath.split(/[\\/]/).pop(),
                    filePath: cue.filePath,
                    browserFile: true,
                    stopAtFirstFrame: false,
                });
            }
        }
    }, [state.cues, ildaParserWorker]);

    // --- ILDA parse watchdog -------------------------------------------------
    // Some load failures never surface a worker error (e.g. a request that the
    // renderer could not answer). Without this, such a clip silently stays dead
    // until the timeline view is reopened. Re-request files whose parse has been
    // pending too long, up to a bounded number of attempts.
    useEffect(() => {
        if (!ildaParserWorker) return;
        const id = setInterval(() => {
            const now = Date.now();
            for (const cue of Object.values(stateRef.current.cues)) {
                if (cue.type !== 'ILDA' || !cue.filePath) continue;
                if (fileWorkerIdRef.current.has(cue.filePath)) continue;
                const sentAt = parsingSentAtRef.current.get(cue.filePath);
                if (sentAt === undefined || now - sentAt < PARSE_WATCHDOG_MS) continue;
                const attempts = parsingAttemptsRef.current.get(cue.filePath) || 0;
                if (attempts >= MAX_PARSE_RETRIES) {
                    parsingSentRef.current.delete(cue.filePath);
                    parsingSentAtRef.current.delete(cue.filePath);
                    continue;
                }
                parsingAttemptsRef.current.set(cue.filePath, attempts + 1);
                parsingSentRef.current.delete(cue.filePath);
                parsingSentAtRef.current.set(cue.filePath, now);
                ildaParserWorker.postMessage({
                    type: 'load-and-parse-ilda',
                    fileName: cue.fileName || cue.filePath.split(/[\\/]/).pop(),
                    filePath: cue.filePath,
                    browserFile: true,
                    stopAtFirstFrame: false,
                });
            }
        }, PARSE_WATCHDOG_MS);
        return () => clearInterval(id);
    }, [ildaParserWorker]);

    // --- ILDA cache warmer --------------------------------------------------
    // Runs continuously (idle AND playing). Keeps the live frame cache filled
    // slightly ahead of the playhead so the first play after a fresh restart —
    // or a new scrub position — doesn't stutter while get-frame responses are
    // still in flight. Mirrors the active-cue pick + frame-index math used by
    // compileChannelFrame/buildCueFrame so it preheats exactly what playback
    // will ask for.
    useEffect(() => {
        if (!ildaParserWorker) return;
        let raf;
        const loop = () => {
            raf = requestAnimationFrame(loop);
            const store = stateRef.current;
            const fps = store.settings.fps || 30;
            const t = playheadRef.current;
            for (const chId of store.channelOrder || []) {
                const ch = store.channels[chId];
                if (!ch) continue;
                const active = (ch.cues || [])
                    .map((id) => store.cues[id])
                    .filter(Boolean);
                const pick = selectActiveCue(active, t);
                if (!pick || pick.type !== 'ILDA') continue;
                const wId = pick.workerId;
                if (!wId || !pick.totalFrames) continue;
                const { start, end, count } = ildaFrameWindow(pick);
                const interval = pick.totalFrames ? pick.duration / Math.max(1, count) : 1 / fps;
                const rel = t - pick.startTime;
                let rawIdx = Math.floor(rel / Math.max(1e-4, interval));
                let idx;
                if (pick.isLooping) {
                    idx = start + (((rawIdx % count) + count) % count);
                } else {
                    idx = Math.max(start, Math.min(start + rawIdx, end - 1));
                }
                for (let k = 0; k < ILDA_PREFETCH_FRAMES; k++) {
                    const i = start + (((idx - start) + k) % count);
                    const key = `${wId}@${i}`;
                    if (ildaLiveRef.current.has(key) || ildaRequestedRef.current.get(key) === i) continue;
                    if (ildaRequestedRef.current.size > 4096) ildaRequestedRef.current.clear();
                    ildaRequestedRef.current.set(key, i);
                    ildaParserWorker.postMessage({ type: 'get-frame', workerId: wId, frameIndex: i, pageId: -1 });
                }
            }
        };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, [ildaParserWorker]);

    // --- Cue frame builder --------------------------------------------------
        const buildCueFrame = useCallback((cue, t, genOverrides = null) => {
        if (cue.type === 'ILDA') {
            const wId = cue.workerId;
            if (!wId) return null;
            const { start, end, count } = ildaFrameWindow(cue);
            const fps = stateRef.current.settings.fps || 30;
            const interval = cue.totalFrames ? cue.duration / Math.max(1, count) : 1 / fps;
            const rel = t - cue.startTime;
            let idx = Math.floor(rel / Math.max(1e-4, interval));
            if (cue.isLooping) {
                idx = start + (((idx % count) + count) % count);
            } else {
                idx = Math.max(start, Math.min(start + idx, end - 1));
            }
            const liveKey = `${wId}@${idx}`;
            const live = ildaLiveRef.current.get(liveKey);
            // The worker's get-frame response wraps points in a metadata object
            // { points: Float32Array, isTypedArray, segments }. Unwrap so we hand
            // the compile/send path a canonical 8-float-per-point Float32Array -
            // shipping the wrapper down the DAC send path made Showbridge's
            // buildFrameChunks compute totalPoints = wrapper.length = undefined,
            // yielding NaN buffer sizes and a main-process RangeError crash.
            if (live && live.idx === idx) return live.frame && live.frame.points ? live.frame.points : live.frame;
            if (ildaParserWorker && ildaRequestedRef.current.get(liveKey) !== idx) {
                ildaRequestedRef.current.set(liveKey, idx);
                ildaParserWorker.postMessage({ type: 'get-frame', workerId: wId, frameIndex: idx, pageId: -1 });
            }
            return live ? (live.frame && live.frame.points ? live.frame.points : live.frame) : null; // last known frame while loading
        }
        // GENERATOR
        if (genOverrides && Object.keys(genOverrides).length > 0) {
            // Automation curves override the clip's own slider values per frame,
            // so the generator definition re-runs with the animated params and
            // the result stays in sync with everything else on the channel.
            const merged = {
                ...cue,
                generatorParams: { ...(cue.generatorParams || {}), ...genOverrides },
            };
            return buildGeneratorFrame(merged);
        }
        return buildGeneratorFrame(cue);
    }, [ildaParserWorker]);

    // --- Compile one channel at `t` into raw points ------------------------
    // Shared by the DAC fan-out and the editor preview so both always resolve
    // the exact same pixels (cue select + automation lanes + intensity +
    // master blackout), independent of the transport / laser state.
    //
    // opts.allowUnrouted: preview embeds. Let a track compile even when it has
    // no DAC output assigned yet, so the Inspector canvas shows the cue instead
    // of "no active cue". The DAC push path never passes this flag, so output
    // is still gated on routing there.
    const compileChannelFrame = useCallback((chId, t, opts) => {
        const store = stateRef.current;
        const ch = store.channels[chId];
        if (!ch || !isChannelAudible(store, ch)) return null;
        const allowUnrouted = !!(opts && opts.allowUnrouted);
        if (!allowUnrouted && getChannelOutputs(ch).length === 0) return null;

        const chLanes = (ch.automationLanes || [])
            .map((id) => store.lanes[id])
            .filter(Boolean);

        const active = (ch.cues || [])
            .map((id) => store.cues[id])
            .filter(Boolean);
        const activeCues = getActiveCues(active, t);
        const pick = activeCues.length > 0 ? activeCues[activeCues.length - 1].c : null;
        let frame = null;
        if (pick) {
            // Generator clips are animated by per-channel gen lanes: curves
            // override the clip's range params (circle radius, square size,
            // offset, ...) at this time — woven into buildCueFrame so preview
            // and DAC output both use it.
            const genOverrides =
                pick.type === 'GENERATOR'
                    ? buildGeneratorOverrides(chLanes, t, pick.generatorId, pick.generatorParams)
                    : null;
            frame = buildCueFrame(pick, t, genOverrides);
        }
        if (!frame) return null;

        // Two or more cues active at once on one channel (e.g. a chase running
        // while a wave fades in): compose their frames instead of letting only
        // the top-priority cue reach the DAC — the other shapes were silently
        // dropped. Single-cue channels keep the untouched winner path above.
        if (activeCues.length > 1) {
            const clips = [];
            for (const { c: cue } of activeCues) {
                // Content frames only — legacy lanes / effects / intensity are
                // applied ONCE to the composed frame below, so they cannot run
                // twice over a merge.
                let f = buildCueFrame(cue, t, cue.type === 'GENERATOR'
                    ? buildGeneratorOverrides(chLanes, t, cue.generatorId, cue.generatorParams)
                    : null);
                if (f) {
                    clips.push({ points: f, layerIndex: -(cue.layerPriority || 0), blend: BLEND.NORMAL });
                }
            }
            const composed = composeChannelFrame(clips, resolvePointBudget(null, store.settings.fps || 30) || 1000, store.settings?.layerMergeMode || MERGE_MODE.OVERLAY);
            // Never drop a channel to a blank frame because composition came
            // back empty: fall back to the top source's frame.
            frame = composed && composed.length > 0 ? composed : (clips.length > 0 ? clips[clips.length - 1].points : null);
        }

        // Legacy scalar lanes (saved with a bare targetProperty) keep the old
        // fixed transform path. Modern effect-linked lanes are collected into a
        // per-channel effect stack and applied through the main app's engine.
        const legacyLanes = chLanes.filter((l) => !(l && (l.effectId || (l.genId && l.genParamId))));
        if (legacyLanes.length > 0) frame = applyLanesToPoints(frame, legacyLanes, t);
        // Params driven by active automation curves must not be overwritten by
        // a clip's legacy static colour override (which carries hue/sat/brightness
        // derived from a hex colour).
        const curveDrivenParams = new Set();
        for (const lane of chLanes) {
            const clip = automationClipAt(lane, t);
            if (clip && clip.effectId === 'color' && clip.paramId && !clip.muted) {
                curveDrivenParams.add(clip.paramId);
            }
        }
        const effects = applyCueEffectOverrides(
            buildChannelEffects(chLanes, t, ch.id),
            pick?.effectOverrides,
            curveDrivenParams,
        );
        if (effects.length > 0) {
            const res = applyEffects({ points: frame, isTypedArray: true }, effects, {
                time: t * 1000,
                // Chase runs from the cue's start, not from the absolute timeline
                // position: otherwise the same cue showed a different chase step
                // every time it was placed later on the timeline.
                chaseTime: pick ? Math.max(0, t - pick.startTime) : t,
                effectStates: effectStatesRef.current,
                // Channel-mode Delay/Chase distribute across the zone's actually
                // assigned DAC channels — the timeline's equivalent of the main
                // app's "Track layers assigned DAC Channels".
                assignedDacs: getChannelOutputs(ch),
                // Chase's selectable clock (time/fps/bpm) reads the timeline's
                // transport values so steps lock to movie frames or beats.
                fps: store.settings.fps || 30,
                bpm: store.settings.bpm || 120,
            });
            if (res && res.points) frame = res.points;
        }
        if (ch.intensity !== 1) frame = scaleRgb(frame, ch.intensity);

        const s = store.settings;
        if (s.blackout || (s.masterIntensity || 1) <= 0) frame = blankFrame();
        else if (s.masterIntensity && s.masterIntensity !== 1) frame = scaleRgb(frame, s.masterIntensity);

        return frame;
    }, [buildCueFrame]);

    // --- Compile the whole timeline at `t` into framesToSend ---------------
    const compile = useCallback((t) => {
        const store = stateRef.current;
        const s = store.settings;
        const frames = {};
        const order = [...new Set(store.channelOrder || [])];
        const optimizeOnPlayback = !!s.optimizeOnPlayback;

        for (const chId of order) {
            // One channel's compile must never take down the whole frame: if the
            // merge or any per-channel step throws, skip just that channel and
            // keep the rest flowing — an unguarded throw here killed the entire
            // DAC push and every channel went dark at once.
            let frame;
            try {
                frame = compileChannelFrame(chId, t);
            } catch (e) {
                console.error('[TimelinePlayback] channel compile failed — skipping channel', chId, e);
                continue;
            }
            if (!frame) continue;
            // Keep the channel frame (before the per-output fan-out) so the
            // editor preview can show the very same picture the DAC gets
            // instead of compiling it a second time.
            channelFrameCacheRef.current.set(chId, { frame, t });
            const outputs = getChannelOutputs(store.channels[chId]);
            // Dedupe repeated assignments; a zone may be given the same
            // output twice by drag ops.
            const seen = new Set();
            const uniq = outputs.filter((o) => {
                const k = `${o.ip}:${o.channel}`;
                if (seen.has(k)) return false;
                seen.add(k);
                return true;
            });

            // One compiled frame, fanned out to every DAC channel of the zone.
            // Invert is per output so a wing (e.g. right laser) can flip while
            // its mirror-zone twin (left laser) stays native. Each output then
            // receives the main app's per-output DAC settings (dimmer, output
            // area scale/crop, safety-zone blanking, PPS target) — the same
            // `applyOutputProcessing`/PPS resolution the grid path uses, so the
            // timeline drives the same hardware behavior the main app promises.
            // Layer priority of this channel's winning cue, in the layerMerge
            // convention (lower layerIndex = on top). Sources that merge into
            // the same DAC output use it to decide who draws over whom.
            const chCues = (store.channels[chId]?.cues || [])
                .map((id) => store.cues[id])
                .filter(Boolean);
            const activeForMerge = getActiveCues(chCues, t);
            const topCue = activeForMerge.length > 0 ? activeForMerge[activeForMerge.length - 1].c : null;
            const channelLayerIndex = topCue ? -(topCue.layerPriority || 0) : 0;
            const outFrames = [];
            for (const out of uniq) {
                // A channel-mode Delay/Chase produces a concatenated buffer plus a
                // per-DAC slice map (keyed by the output's position in the assigned
                // order) — each DAC must receive only its own share, exactly like the
                // main app's per-channel fan-out. Outputs outside the map get a blank
                // frame instead of the whole concatenation.
                let chanFrame = frame;
                if (frame && frame._channelDistributions && frame._channelDistributions.size > 0) {
                    const idx = uniq.indexOf(out);
                    const dist = frame._channelDistributions.get(idx);
                    chanFrame = dist
                        ? frame.subarray(dist.start, dist.start + dist.length)
                        : new Float32Array(0);
                }
                const settings = dacOutputSettingsRef.current ? dacOutputSettingsRef.current[`${out.ip}:${out.channel}`] : null;

                // Two corrections can mirror this output: the Output Settings
                // flip (a hardware correction for the projector, which the
                // Show Editor applies too) and the track's own x/y buttons.
                // They are the same operation on the same content, so they
                // compose: two mirrors cancel. The net flip is applied HERE,
                // in the renderer and BEFORE the safety zones, so the editor
                // shows the same picture the flipped laser draws. The main
                // process flip stays off below, or the output would be
                // mirrored twice.
                const { flipX, flipY } = resolveOutputFlip(out.flipX, out.flipY, settings);
                let outFrame = flipX || flipY
                    ? flipPoints(chanFrame, flipX, flipY)
                    : chanFrame;

                // Preset / PPS resolution first — the optimizer needs the point
                // budget, and the budget is per output (each wing of a zone can
                // sit on a different preset).
                const preset = settings?.ppsPreset && getPreset(settings.ppsPreset)
                    ? getPreset(settings.ppsPreset)
                    : getPreset(DEFAULT_PRESET);
                const targetPpsValue = settings?.ppsOverride && settings.ppsOverride > 0
                    ? settings.ppsOverride
                    : (preset && preset.targetPps ? preset.targetPps : 30000);
                const targetFpsValue = (settings?.targetFps && settings.targetFps > 0)
                    ? settings.targetFps
                    : (s.fps || 30);

                // A DAC physically cannot draw a line between two points: the
                // galvo flies from one sample to the next, so a path with long
                // segments renders as a chain of discrete dots, and a very
                // sparse path is lit for only a handful of samples per frame -
                // which reads as "the output is off". Resampling to the
                // scanner's step resolution is a correctness requirement of the
                // output, not an optimization, so it always runs. It must run
                // BEFORE output processing so the zone boundaries it creates
                // get their boundary dwell below.
                // Point budget for this output: the scanner's rate divided by
                // the show's frame rate. Also the fixed frame LENGTH every frame
                // of this output is padded to below - see there.
                const budget = resolvePointBudget(settings, targetFpsValue) || 1000;
                if (outFrame && (outFrame.length || 0) > 0) {
                    try {
                        outFrame = resampleFrameToStep(outFrame, {
                            maxStep: DEFAULT_MAX_STEP,
                            maxPoints: budget,
                        });
                    } catch (e) {
                        // Never let a resampling fault silence a live output.
                        console.warn('[TimelinePlayback] point resampling failed, sending raw frame', e);
                    }

                    // Optional point optimization. Off by default so existing
                    // Timeline playback is unchanged; when enabled this mirrors
                    // the Grid path (corner dwell + budget) so a safety area
                    // calibrated there behaves the same here.
                    if (optimizeOnPlayback) {
                        try {
                            outFrame = optimizePoints(outFrame, {
                                maxDist: 0.02,
                                pathDwell: 2,
                                maxPoints: budget,
                            });
                        } catch (e) {
                            // Never let an optimizer fault silence a live output.
                            console.warn('[TimelinePlayback] optimizePoints failed, sending raw frame', e);
                        }
                    }
                }

                if (settings) {
                    if (settings.dimmer !== undefined && settings.dimmer < 1) {
                        outFrame = scaleRgb(outFrame, Math.max(0, settings.dimmer));
                    }
                    if (settings.transformationEnabled || (settings.safetyZones && settings.safetyZones.length > 0)) {
                        const processed = applyOutputProcessingWithDwell(
                            { points: outFrame, isTypedArray: !Array.isArray(outFrame) },
                            settings,
                            2
                        );
                        if (processed && processed.points) outFrame = processed.points;
                    }
                }

                const options = {
                    skipOptimization: false,
                    flipX: false,
                    flipY: false,
                    pps: targetPpsValue,
                    targetPps: targetPpsValue,
                    targetFps: targetFpsValue,
                    // The timeline samples at settings.fps, so that is the rate
                    // every output must PLAY at. The Output Settings targetFps
                    // only sizes the point budget; letting it decide the frame
                    // duration made one output play at, say, 25 Hz while its
                    // twin played at 30 Hz - the two channels of one device then
                    // drifted apart within seconds.
                    frameFps: s.fps || 30,
                    targetMode: 'varFpsFixedPps',
                };
                if (settings?.targetMode) options.targetMode = settings.targetMode;

                outFrames.push({ out, outFrame, options, budget, layerIndex: channelLayerIndex });
            }

            // A channel-mode Delay/Chase intentionally gives each DAC a shifted
            // slice of the buffer, so its per-output lengths are part of the
            // effect. The budget padding below still applies: padFrameForOutput
            // only APPENDS blanked hold points to the tail (never shrinks or
            // shifts content), so short slices (e.g. a 34-point ILDA frame
            // chopped into per-DAC shares) get the same fixed budget as any
            // full frame. Without it, those slices reached the IDN unpadded and
            // the laser never lit with a chase active.

            // A frame's LENGTH is its playback time. An IDN player consumes the
            // points of a frame at the scanner rate, so a frame of 480 points
            // lasts 16 ms while a frame of 640 lasts 21 ms - and an animated
            // generator changes the shape (and therefore the resampled point
            // count) on every frame. That is why ILDA clips, whose frames all
            // carry the same points, stay in sync while animated generators
            // slowly walk out of time. Pad every frame to the same fixed
            // budget so each frame lasts the same 1/fps, whatever the content.
            for (const entry of outFrames) {
                entry.outFrame = padFrameForOutput(entry.outFrame, entry.out.type, entry.budget);
            }

            // Every output of one track must receive the SAME number of points
            // per frame. The DAC derives each channel's playback time from the
            // frame it was handed (IDN plays the points over the frame duration,
            // Showbridge loops the wire frame), so two outputs of the same track
            // that end up with different lengths - a crop, a safety zone or a
            // resample on one wing but not the other - advance at different
            // rates and visibly drift apart within seconds. Pad the shorter
            // frames with blanked hold points at the last position so all
            // channels play for exactly the same time.
            // Showbridge frames are always built to PTS_FULL in the main
            // process, so they do not need renderer-side length matching.
            const padTargets = outFrames.filter(({ out }) => !isShowbridgeOutput(out.type));
            const counts = padTargets.map(({ outFrame }) =>
                outFrame ? Math.floor((outFrame.length || 0) / (Array.isArray(outFrame) ? 1 : 8)) : 0
            );
            const targetCount = counts.length > 1 ? Math.max(0, ...counts) : 0;
            if (targetCount > 0 && counts.some((c) => c !== targetCount) && !paddedChannelsLogged.has(chId)) {
                paddedChannelsLogged.add(chId);
                console.log(`[TimelinePlayback] channel ${chId}: outputs produced different frame lengths [${counts.join(', ')}] points - padding to ${targetCount} so they stay in sync`);
            }

            // One track is one image on several projectors, so every output of it
            // must play a frame for the same time. Two outputs set to different
            // point rates would consume their (now equal) frames at different
            // speeds - the exact way two channels of one DAC drift apart - so the
            // slowest rate (the common denominator) wins for the whole track.
            if (outFrames.length > 1) {
                const rates = outFrames
                    .map(({ options }) => options.targetPps || options.pps || 0)
                    .filter((v) => v > 0);
                const trackPps = rates.length > 1 ? Math.min(...rates) : 0;
                if (trackPps > 0 && rates.some((v) => v !== trackPps)) {
                    for (const entry of outFrames) {
                        entry.options.targetPps = trackPps;
                        entry.options.pps = trackPps;
                    }
                    if (!unifiedPpsLogged.has(chId)) {
                        unifiedPpsLogged.add(chId);
                        console.log(`[TimelinePlayback] channel ${chId}: outputs asked for different point rates [${rates.join(', ')}] - using ${trackPps} pps on all so they stay in sync`);
                    }
                }
            }

            for (const { out, outFrame, options, budget, layerIndex: srcLayerIndex } of outFrames) {
                const key = `${out.ip}:${out.channel}`;
                const entry = {
                    points: padFrameForOutput(outFrame, out.type, targetCount),
                    ip: out.ip,
                    channel: out.channel,
                    type: out.type || 'EtherDream',
                    options,
                    layerIndex: srcLayerIndex ?? channelLayerIndex,
                    blend: BLEND.NORMAL,
                };
                const prev = frames[key];
                frames[key] = prev
                    ? {
                        ...entry,
                        // A second timeline track resolved to the same DAC output
                        // (two shapes aimed at one channel). MERGE the frames here
                        // instead of letting the later one overwrite and drop the
                        // earlier track's shape — the same composition the grid /
                        // Show-Control path already does for stacked clips. If the
                        // composition ever comes back empty we keep the first source
                        // so the channel is never left without content.
                        points: (() => {
                            try {
                                // The source frames are padded to their full frame
                                // length BEFORE this merge (blank hold tails). Feeding
                                // those padded frames into the composer would fill the
                                // budget with dead air — the reducer keeps blanks
                                // unconditionally and then deletes every lit point,
                                // leaving a fully dark frame. Merge the content only;
                                // the result is padded back up below.
                                const trimmedPrev = trimTrailingBlanks(prev.points);
                                const trimmedEntry = trimTrailingBlanks(entry.points);
                                const merged = mergeSourceFrames(
                                    [
                                        { points: trimmedPrev, layerIndex: prev.layerIndex, blend: prev.blend },
                                        { points: trimmedEntry, layerIndex: entry.layerIndex, blend: entry.blend },
                                    ],
                                    budget,
                                    store.settings?.layerMergeMode || MERGE_MODE.OVERLAY,
                                );
                                // If composition came back empty or fully blanked we
                                // keep the first track's frame — better one shape than
                                // none.
                                const base = merged && hasLitPoints(merged) ? merged : prev.points;
                                // Composition re-layers points and can change the point
                                // count outright (overlay culling drops covered samples),
                                // so the merged frame must be re-padded to the frame
                                // length the sources had before composing. Shipping a
                                // composed frame that is shorter than a regular frame
                                // desynchronizes the DAC's frame timing and the channel
                                // ends up dark — the "merged channels go blank" case.
                                const sourceCount = Math.max(1, Math.floor(prev.points.length / 8));
                                const finalFrame = padFrameForOutput(base, out.type, sourceCount);
                                if (!mergedOutputsLogged.has(key)) {
                                    mergedOutputsLogged.add(key);
                                    let lit = 0;
                                    for (let i = 0; i < finalFrame.length / 8; i++) {
                                        if (finalFrame[i * 8 + 6] === 0) lit++;
                                    }
                                    console.log(`[TimelinePlayback] merged output ${key}: ${lit} lit points / ${finalFrame.length / 8} total (mode=${store.settings?.layerMergeMode || 'overlay'}, budget=${budget})`);
                                }
                                return finalFrame;
                            } catch (e) {
                                // Never let a merge failure take the output down: fall back
                                // to the first track's frame.
                                console.error('[TimelinePlayback] merge failed for output', key, e);
                                return prev.points;
                            }
                        })(),
                    }
                    : entry;
            }
        }
        return frames;
    }, [compileChannelFrame]);

    const push = useCallback((t) => {
        // A failure anywhere in frame compilation must never kill the render
        // loop — without this the DAC push died silently and every channel went
        // dark until the page was reloaded.
        let frames;
        try {
            frames = compile(t);
        } catch (e) {
            console.error('[TimelinePlayback] compile failed — skipping frame', e);
            return;
        }
        if (!window.electronAPI) return;
        if (Object.keys(frames).length > 0) {
            window.electronAPI.send('dac-frame-update', frames);
        }
    }, [compile]);

    // --- Clock --------------------------------------------------------------
    // Internal: the rAF wall clock owns the playhead, so it always advances
    // while playing even if the timeline audio element stalls or is paused. The
    // track's own clock is re-seeked to the playhead each frame it drifts —
    // audio follows the transport, it never owns it. External: while a signal
    // is present the playhead tracks the sync source (with sub-frame
    // extrapolation between updates), even when paused — so the ruler/preview
    // always reflects the show clock. If an external source is selected but no
    // signal is arriving yet, the wall clock keeps the transport running while
    // playing (the head snaps to the show clock the moment a signal appears).
    // Pushes stay gated on play + laser.
    useEffect(() => {
        const external = sync.source !== 'internal';
        const following = external && sync.signal;
        const active = isPlaying || following;
        if (!active) return;
        // Re-entering follow after a gap: clear the stale velocity/sample so we
        // don't keep drifting a leftover backward direction when forward play
        // resumes on a different clock.
        if (following && !lastFollowingRef.current) {
            extVelRef.current = 1;
            lastExtTargetRef.current = null;
            lastExtTargetAtRef.current = -1e9;
        }
        lastFollowingRef.current = following;
        let raf;
        let last = performance.now();
        const tick = (now) => {
            const dt = Math.min(0.1, (now - last) / 1000);
            last = now;
            let t;
            if (following) {
                // PLL-lite follower: advance on the rAF wall clock at the
                // source's own velocity (measured from successive samples) and
                // gently pull toward the latest external sample so beat-stepped
                // sources glide instead of sawtoothing. A drift larger than
                // EXT_RESYNC_S is a genuine discontinuity (new track / seek) and
                // hard-snaps. On pause the head eases onto the frozen sample and
                // holds, so the transport parks where the CDJ did.
                const s = syncRef.current;
                const target = s.seconds;
                if (typeof target === 'number' && isFinite(target)) {
                    // Velocity = moving average of (target delta / wall time
                    // between samples). ~30 Hz absolute-position packets yield the
                    // true motion (including reverse); the beat-stepped fallback
                    // lands at roughly ±1. Slow samples carry the whole step, so
                    // trust the estimate more the longer between publishes.
                    if (target !== lastExtTargetRef.current) {
                        const tMs = performance.now();
                        if (lastExtTargetRef.current != null) {
                            const age = Math.max(1 / 120, (tMs - lastExtTargetAtRef.current) / 1000);
                            const inst = (target - lastExtTargetRef.current) / age;
                            const trust = Math.min(1, age / 0.5);
                            extVelRef.current = extVelRef.current * (1 - 0.35 * trust) + inst * 0.35 * trust;
                        }
                        lastExtTargetRef.current = target;
                        lastExtTargetAtRef.current = tMs;
                    }
                    const cur = playheadRef.current;
                    if (s.running) {
                        const vel = Math.abs(extVelRef.current) < 0.05
                            ? 1
                            : Math.max(-3, Math.min(3, extVelRef.current));
                        let next = cur + dt * vel;
                        const drift = target - next;
                        if (Math.abs(drift) > EXT_RESYNC_S) {
                            next = target;
                        } else {
                            next += Math.max(-EXT_MAX_PULL, Math.min(EXT_MAX_PULL, drift * EXT_PULL_RATE));
                        }
                        t = Math.max(0, next);
                    } else {
                        // Source paused/stopped: hold at the frozen sample so the
                        // transport parks where the player did. A drift past
                        // EXT_RESYNC_S is a real discontinuity, not a settle:
                        // stopping a deck parks its playhead back on the cue, and
                        // gliding there would visibly rewind the timeline over
                        // several seconds, so snap and keep the ease sub-second.
                        const drift = target - cur;
                        if (Math.abs(drift) < EXT_PARK_EPS || Math.abs(drift) > EXT_RESYNC_S) {
                            t = target;
                        } else {
                            t = cur + Math.max(-EXT_MAX_PULL, Math.min(EXT_MAX_PULL, drift * EXT_PAUSE_GLIDE));
                        }
                    }
                } else {
                    t = playheadRef.current + dt;
                }
            } else {
                // The AUDIO element is the master clock while it is running, so
                // the picture shows exactly what is heard.
                //
                // It used to be the other way round: the playhead ran on the
                // wall clock and the element was only dragged into agreement
                // once it was already 200 ms out. So the sound could sit a
                // fifth of a second behind the waveform - which is what "the
                // audio is delayed" was - and the correction was a hard seek,
                // so it arrived as a jump rather than a smooth re-sync.
                //
                // The wall clock is still the fallback: an element that has
                // stopped advancing (buffering, a stalled decoder) must never
                // freeze the transport, so the show keeps running and the
                // element is re-seeked to catch up.
                t = playheadRef.current + dt;
                const el = audioRef.current;
                if (el && audioClockRef.current) {
                    if (el.paused && el.readyState >= 1) {
                        // The element stopped on its own - a stall it could not
                        // recover from. Restart it, or the show would run on in
                        // silence while the transport believes the audio is
                        // there.
                        try { const p = el.play(); if (p) p.catch(() => {}); } catch (_) {}
                    }
                    if (!el.paused && el.readyState >= 1 && isFinite(el.duration)) {
                        const decision = resolveTransportTime({
                            wallTime: t,
                            audioTime: el.currentTime,
                            lastAudioTime: lastAudioTimeRef.current,
                            stallSeconds: audioStallRef.current,
                            outputLatency: audioOutputLatency(),
                            duration: el.duration,
                            dt,
                        });
                        t = decision.time;
                        lastAudioTimeRef.current = decision.lastAudioTime;
                        audioStallRef.current = decision.stallSeconds;
                        if (decision.reseekTo !== null) {
                            try { el.currentTime = decision.reseekTo; } catch (_) {}
                        }
                    }
                }
                const s = stateRef.current.settings;
                const end = getTimelineDuration(stateRef.current);
                const loop = s.loopEnabled && s.loop && s.loop.end > s.loop.start
                    ? s.loop
                    : null;
                if (loop) {
                    const span = loop.end - loop.start;
                    if (t >= loop.end) {
                        t = loop.start + ((t - loop.start) % span);
                        // Keep the audio element inside the loop too.
                        if (el && el.currentTime > loop.end) {
                            try { el.currentTime = t; } catch (_) {}
                        }
                    }
                    if (t < loop.start) {
                        t = loop.end - ((loop.start - t) % span);
                        if (el && el.currentTime < loop.start) {
                            try { el.currentTime = t; } catch (_) {}
                        }
                    }
                } else if (t >= end) {
                    playheadRef.current = end;
                    setPlayheadSec(end);
                    setIsPlaying(false);
                    const audioEl = audioRef.current;
                    if (audioEl) { try { audioEl.pause(); } catch (_) {} }
                    audioClockRef.current = false;
                    return;
                }
            }
            playheadRef.current = t;
            if (isPlayingRef.current && laserOnRef.current) {
                // boundary keyframe push: if playhead crossed a cue start since last push,
                // compile and send the frame immediately so the clip activates at its exact placed time.
                if (t > lastPushedT.current) {
                    const cues = Object.values(stateRef.current.cues || {}).filter(Boolean);
                    const crossed = cues.some(cue => cue.startTime > lastPushedT.current && cue.startTime <= t);
                    if (crossed) {
                        push(t);
                        lastPushedT.current = t;
                    }
                }
                const fps = stateRef.current.settings.fps || 30;
                // The push rate must be the TIMELINE's frame rate, whatever the
                // render loop happens to run at. It used to be an accumulator
                // that was reset to zero on every push, so the leftover was
                // thrown away: at 50 render frames per second the timeline
                // pushed 25 frames per second and the DAC ran 17% slow, which
                // the picture drifted away from the audio over a show. The
                // frame index is taken from the PLAYHEAD time instead, so the
                // DAC gets exactly fps frames per second of show time.
                const frameIndex = Math.floor(t * fps);
                if (frameIndex !== lastPushedFrameRef.current) {
                    lastPushedFrameRef.current = frameIndex;
                    push(t);
                }
            }
            // UI refresh: publish the playhead on the SAME frame grid the DAC
            // is fed on, so the editor re-renders fps times per second instead
            // of every animation frame. Re-rendering the whole editor at
            // display rate (every cue, lane, keyframe and the preview) was a
            // large part of what left the renderer with no headroom - the
            // preview stuttered and the DAC push lost frames. An external
            // master keeps its own ~30 Hz throttle so following a CDJ does not
            // force a full editor re-render at display rate either.
            if (following) {
                if (now - lastFollowPublishRef.current >= 33) {
                    lastFollowPublishRef.current = now;
                    setPlayheadSec(t);
                }
            } else {
                const publishIndex = Math.floor(t * (stateRef.current.settings.fps || 30));
                if (publishIndex !== lastPublishIndexRef.current) {
                    lastPublishIndexRef.current = publishIndex;
                    setPlayheadSec(t);
                }
            }
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, [sync.source, sync.signal, isPlaying, push]);

    // --- Transport API ------------------------------------------------------
    const seek = useCallback((t) => {
        const clamped = Math.max(0, t);
        playheadRef.current = clamped;
        setPlayheadSec(clamped);
        lastPushedT.current = clamped - 0.001;
        // Parking the head while stopped establishes the replay anchor;
        // moving it mid-playback never moves the anchor.
        if (!isPlayingRef.current) anchorRef.current = clamped;
        const el = audioRef.current;
        if (el && el.readyState >= 1 && isFinite(el.duration)) {
            try { el.currentTime = Math.min(clamped, el.duration); } catch (_) {}
        }
    }, []);

    const play = useCallback(() => {
        const end = getTimelineDuration(stateRef.current);
        const external = stateRef.current.settings.sync?.source !== 'internal';
        const following = external && syncRef.current.signal;
        // Parked at the end (seek or auto-stop): replay from the anchor, not
        // the timeline start. A live show clock always knows where it is, so
        // never rewind it.
        if (!following && playheadRef.current >= end) seek(anchorRef.current);
        // When using external timecode, only start playback if the timecode
        // signal is actively running — timecode is the master control.
        // For internal sync, start immediately as before.
        const shouldPlay = !external || following;
        if (!shouldPlay) {
            // Timecode is not running yet; seek to anchor so when signal
            // arrives playback can start from the right position.
            seek(anchorRef.current);
            return;
        }
        isPlayingRef.current = true;
        setIsPlaying(true);
        // A fresh play start: the push-rate gate below (floor(t * fps) vs the
        // last pushed frame index) must be re-armed, otherwise the first one
        // or two frames are skipped when you press play at a playhead whose
        // frame index was already pushed — e.g. pressing play right on top of
        // a short clip.
        lastPushedFrameRef.current = -1;
        lastPushedT.current = Math.max(-1e100, playheadRef.current - 0.001);

        // Start (or restart) the timeline audio from the playhead. The rAF
        // wall clock owns the transport, so a slow/stalled element can't stall
        // playback — it's only re-seeked when it drifts.
        const el = audioRef.current;
        if (el) {
            audioClockRef.current = true;
            // The element is about to start. Until it is running, a 'canplay'
            // may still place it at the playhead - but only that one.
            audioStartPendingRef.current = true;
            if (audioCtx) {
                if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
                // Route once the context is available and running (created on
                // the first user gesture, which this play usually is).
                if (!audioSrcConnectedRef.current && audioCtx.state !== 'suspended') {
                    try {
                        connectMediaElement(el);
                        audioSrcConnectedRef.current = true;
                    } catch (_) {}
                }
            }
            if (el.readyState >= 1 && isFinite(el.duration)) {
                try { el.currentTime = Math.min(playheadRef.current, el.duration); } catch (_) {}
                // The element is seekable, so it is placed at the playhead
                // here. A later 'canplay' (a buffer refill) must not touch it.
                audioStartPendingRef.current = false;
            }
            // The element is about to start. Remember where it is, so the
            // transport can tell "advancing" from "stalled" from the very
            // first frame instead of treating the start-up as a stall.
            lastAudioTimeRef.current = el.currentTime;
            audioStallRef.current = 0;
            const p = el.play();
            if (p) p.catch((err) => {
                console.warn('Timeline audio play failed:', err);
                audioClockRef.current = false;
            });
        }
    }, [seek, audioCtx, connectMediaElement]);

    const pause = useCallback(() => {
        isPlayingRef.current = false;
        setIsPlaying(false);
        const el = audioRef.current;
        if (el) { el.pause(); }
        audioClockRef.current = false;
        lastAudioTimeRef.current = -1;
        audioStallRef.current = 0;
        // Replay anchor: pause returns the playhead to the last position it was
        // parked at, so play/pause always resumes from the same spot (and
        // seeking there also snaps the timeline audio back).
        seek(anchorRef.current);
    }, [seek]);

    const stop = useCallback(() => {
        isPlayingRef.current = false;
        setIsPlaying(false);
        playheadRef.current = 0;
        setPlayheadSec(0);
        audioClockRef.current = false;
        lastAudioTimeRef.current = -1;
        audioStallRef.current = 0;
        const el = audioRef.current;
        if (el) {
            el.pause();
            try { el.currentTime = 0; } catch (_) {}
        }
        // Clear delay/chase history and continuous-phase accumulators so the
        // next play starts clean instead of replaying stale state. Without this,
        // wave/rotate phases carried over from the previous run and the effect
        // appeared frozen on the second playback. Mirrors the main app's stop().
        effectStatesRef.current.clear();
        // Blank everything this engine has been feeding.
        if (window.electronAPI) window.electronAPI.send('dac-frame-update', {});
    }, []);

    // Master output switch: flips the laser on/off independently of the
    // transport. Turning it off blanks the DAC immediately; turning it on
    // re-enables output for the next / in-flight push cycle.
    const setLaserOn = useCallback(async (on) => {
        laserOnRef.current = !!on;
        setLaserOnState(!!on);

        const api = window.electronAPI;
        if (!api) return;

        const dacs = getDacIps();
        if (on) {
            // Register the always-fed endpoints and start the main-process 30fps
            // send loop (idempotent). The loop starts NOW — before any clip is
            // active — and immediately streams dark idle frames (Showbridge) so
            // the DACs are warm and responsive the moment frame data arrives.
            api.send('dac-set-targets', getDacTargets());
            api.send('start-dac-send-loop');
            // Open wired connections + clear the stopped-DAC set so the
            // accumulator doesn't drop our frames.
            for (const [ip, type] of dacs) {
                try { await api.startDacOutput(ip, type); } catch (_) {}
            }
        } else {
            // Stop feeding always-fed endpoints + cleanly blank + close each DAC
            // we were feeding.
            api.send('dac-set-targets', []);
            for (const [ip, type] of dacs) {
                try { await api.stopDacOutput(ip, type); } catch (_) {}
            }
            api.send('stop-dac-send-loop');
        }
    }, [getDacIps, getDacTargets]);

    // Clean up on unmount (e.g. navigating away from the Timeline page).
    useEffect(() => {
        return () => {
            const audioEl = audioRef.current;
            if (audioEl) {
                try { audioEl.pause(); } catch (_) {}
                audioClockRef.current = false;
            }
            if (!laserOnRef.current || !window.electronAPI) return;
            const dacs = getDacIps();
            for (const [ip, type] of dacs) {
                try { window.electronAPI.stopDacOutput(ip, type); } catch (_) {}
            }
            window.electronAPI.send('dac-set-targets', []);
            window.electronAPI.send('stop-dac-send-loop');
        };
    }, [getDacIps]);

    // Live preview: compile just the given channel at `t` (no DAC send). The
    // editor's preview canvas calls this every animation frame. allowUnrouted
    // means a track with no DAC assigned (or the laser toggle off) still gets a
    // compiled frame — preview reflects the cue, not the routing/hardware state.
    // Note: audibility (mute/solo) is still honored so a muted track previews dark.
    const previewFrame = useCallback(
        (channelId, t) => compileChannelFrame(channelId, t, { allowUnrouted: true }),
        [compileChannelFrame],
    );

    // The frame the DAC path last compiled for a channel, with the playhead
    // time it was compiled for. The preview reuses it when it is current
    // enough, so the canvas shows the DAC's own picture without compiling the
    // same content twice.
    const getCompiledFrame = useCallback(
        (channelId) => channelFrameCacheRef.current.get(channelId) || null,
        [],
    );

    // True while following a live external source that is actually running —
    // lets the transport UI reflect the master clock (e.g. the CDJ's play state).
    const externalRunning =
        sync.source !== 'internal' && !!sync.signal && !!sync.running;

    return { isPlaying, playheadSec, laserOn, setLaserOn, play, pause, stop, seek, sync, previewFrame, getCompiledFrame, anchor: anchorRef.current, externalRunning };
}