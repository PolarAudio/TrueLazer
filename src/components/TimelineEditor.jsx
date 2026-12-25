import { useTranslation } from '../i18n';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTimeline, getTimelineDuration, getSortedCues, getOverlappingCueIds } from '../contexts/TimelineContext';
import { useTimelinePlayback } from '../hooks/useTimelinePlayback';
import { useTimelineShortcuts } from '../hooks/useTimelineShortcuts';
import { timeToPx, pxToTime, snapToGrid, beatGridLines, beatDuration } from '../utils/timelineTime';
import { clampZoomValue, playheadScrollCorrection } from '../utils/timelineZoom';
import TimelineTransport from './timeline/TimelineTransport';
import TimelineRuler from './timeline/TimelineRuler';
import TimelineTrackHeader from './timeline/TimelineTrackHeader';
import TimelineBlock from './timeline/TimelineBlock';
import TimelineAutomationLane from './timeline/TimelineAutomationLane';
import TimelineInspector from './timeline/TimelineInspector';
import TimelineDacDock from './timeline/TimelineDacDock';
import TimelineWaveform from './timeline/TimelineWaveform';
import FileBrowser from './FileBrowser';
import { HEADER_W, RULER_H, BLOCK_ROW_H, AUTO_ROW_H, END_PAD, ZOOM_MIN, ZOOM_MAX } from './timeline/layout';

/**
 * A channel's clip lane. The drag-select marquee lives ONE level up on
 * `.timeline-content` (see TimelineEditor) so a box can sweep across every
 * channel's clips AND automation clips at once. This lane keeps the plain
 * empty-click (clear selection) and double-click (add generator) gestures.
 * Block presses stopPropagation so they never start a marquee.
 */
const TimelineBlockLane = ({
    channel, cues, rowH, gridW, pxPerSecond, snapMode, bpm, fps, selectedCueIds, trimMode, suppressClickRef, onDrop, onDoubleClick }) => {
    const { t } = useTranslation();
    const { state, actions } = useTimeline();
    const overlapIds = useMemo(() => getOverlappingCueIds(state), [state]);
    return (
        <div
            className="timeline-block-lane"
            data-channel-id={channel.id}
            style={{ width: gridW, height: rowH }}
            onDrop={(e) => onDrop(e, channel.id)}
            onDragOver={(e) => e.preventDefault()}
            onDoubleClick={(e) => {
                if (Date.now() - suppressClickRef.current < 400) return;
                onDoubleClick(e, channel.id);
            }}
            onClick={(e) => {
                if (e.target !== e.currentTarget) return;
                if (Date.now() - suppressClickRef.current < 400) return;
                actions.select(null, channel.id);
            }}
        >
            {cues.map((cue) => (
                <TimelineBlock
                    key={cue.id}
                    cue={cue}
                    selected={selectedCueIds.includes(cue.id)}
                    pxPerSecond={pxPerSecond}
                    snapMode={snapMode}
                    bpm={bpm}
                    fps={fps}
                    trimMode={trimMode}
                    overlapping={overlapIds.has(cue.id)}
                />
            ))}
        </div>
    );
};

const TimelineEditor = ({ onBack }) => {
    const { state, actions, loadTimelineAudio } = useTimeline();
    const { t } = useTranslation();
    const pb = useTimelinePlayback();
    const [effectPreview, setEffectPreview] = useState(null);

    // Hover-loop for a single effect clip when global transport is stopped/paused.
    useEffect(() => {
        if (!effectPreview || pb.isPlaying || pb.externalRunning || effectPreview.pointMode) return;
        let raf;
        const t0 = performance.now();
        const start = effectPreview.start || 0;
        const dur = Math.max(0.001, effectPreview.duration || 1);
        const loop = (now) => {
            const local = ((now - t0) / 1000) % dur;
            setEffectPreview((cur) => cur ? { ...cur, time: start + local } : cur);
            raf = requestAnimationFrame(loop);
        };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, [effectPreview?.laneId, effectPreview?.clipId, effectPreview?.start, effectPreview?.duration, effectPreview?.pointMode, pb.isPlaying, pb.externalRunning]);
    useEffect(() => {
        const onSeek = (e) => {
            const time = Number(e?.detail?.time);
            if (!Number.isFinite(time)) return;
            if (!pb.isPlaying && !pb.externalRunning) pb.seek(time);
            setEffectPreview((cur) => cur ? { ...cur, time } : cur);
        };
        const onHover = (e) => {
            const d = e?.detail || {};
            if (!d.active) { setEffectPreview(null); return; }
            if (pb.isPlaying || pb.externalRunning) return; // don't mix with global play
            setEffectPreview({ channelId: d.channelId || null, laneId: d.laneId || null, clipId: d.clipId || null, start: d.start || 0, duration: d.duration || 1, time: d.start || 0 });
        };
        const onPoint = (e) => {
            const d = e?.detail || {};
            if (pb.isPlaying || pb.externalRunning) return;
            if (!d.active) {
                // leaving a point restores whole-effect hover loop
                setEffectPreview((cur) => cur ? { ...cur, pointMode: false, time: cur.start || cur.time || 0 } : cur);
                return;
            }
            setEffectPreview((cur) => ({
                ...(cur || {}),
                channelId: d.channelId || cur?.channelId || null,
                laneId: d.laneId || cur?.laneId || null,
                clipId: d.clipId || cur?.clipId || null,
                start: d.start ?? cur?.start ?? 0,
                duration: d.duration ?? cur?.duration ?? 1,
                pointMode: true,
                time: d.time,
            }));
        };
        window.addEventListener('tl-effect-preview-seek', onSeek);
        window.addEventListener('tl-effect-hover', onHover);
        window.addEventListener('tl-effect-hover-point', onPoint);
        return () => { window.removeEventListener('tl-effect-preview-seek', onSeek); window.removeEventListener('tl-effect-hover', onHover); window.removeEventListener('tl-effect-hover-point', onPoint); };
    }, [pb]);

    const gridRef = useRef(null);
    const [viewportW, setViewportW] = useState(1000);
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [fbViewMode, setFbViewMode] = useState('list');
    const [fbPath, setFbPath] = useState(null);

    // Drag-select marquee lives on `.timeline-content` so the box can sweep
    // across every channel's clip lane AND every automation lane at once. The
    // start must land on a lane surface (empty lane space) — clips/blocks stop
    // propagation so their own gestures never begin a box.
    const contentRef = useRef(null);
    const marqueeDragRef = useRef(null);
    const [marqueeBox, setMarqueeBox] = useState(null);
    // Shared with TimelineBlockLane so an empty-click after a committed marquee
    // doesn't wipe the freshly painted selection.
    const suppressClickRef = useRef(0);

    const MARQUEE_SURFACES = '.timeline-block-lane, .timeline-automation-body, .timeline-add-lane-body';

    const commitMarquee = useCallback((d, curX, curY) => {
        suppressClickRef.current = Date.now();
        setMarqueeBox(null);
        const content = contentRef.current;
        if (!content) return;
        const marL = Math.min(d.startX, curX);
        const marR = Math.max(d.startX, curX);
        const marT = Math.min(d.startY, curY);
        const marB = Math.max(d.startY, curY);
        const cueIds = [];
        const clips = [];
        content.querySelectorAll('[data-cue-id], [data-auto-clip-id]').forEach((el) => {
            const r = el.getBoundingClientRect();
            if (!(r.right > marL && r.left < marR && r.bottom > marT && r.top < marB)) return;
            const cueId = el.getAttribute('data-cue-id');
            if (cueId && !cueIds.includes(cueId)) cueIds.push(cueId);
            const clipId = el.getAttribute('data-auto-clip-id');
            const laneId = el.getAttribute('data-lane-id');
            if (clipId && laneId && !clips.some((x) => x.laneId === laneId && x.clipId === clipId)) {
                clips.push({ laneId, clipId });
            }
        });
        // Automation clips win when the box touches any; a box that ALSO sweeps
        // cue blocks selects both kinds together so the two can be copied as
        // one group (Ctrl+C/V handles the mixed clipboard). Otherwise intersect
        // cues.
        if (clips.length > 0) {
            if (cueIds.length > 0) {
                actions.selectMixed(cueIds, clips, d.channelId, d.additive);
            } else {
                actions.selectAutoClips(clips, d.additive);
            }
        } else if (cueIds.length > 0 || !d.additive) {
            actions.selectCues(cueIds, d.channelId, d.additive);
        }
    }, [actions]);

    const onContentPointerDown = useCallback((e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        const surface = e.target.closest(MARQUEE_SURFACES);
        if (!surface) return;
        const laneEl = surface.closest('[data-channel-id]');
        marqueeDragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            committed: false,
            additive: e.shiftKey || e.ctrlKey || e.metaKey,
            channelId: laneEl ? laneEl.getAttribute('data-channel-id') : null,
            pointerId: e.pointerId,
        };
        // The pointer is deliberately NOT captured here. A captured pointer
        // makes the browser retarget the following pointerup AND click to the
        // capturing element, so a lane's plain empty-click (clear the
        // selection) never reached the lane at all - it fired on
        // `.timeline-content` instead. The pointer is captured on the first
        // real drag instead, where the retargeting does no harm.
    }, []);

    const onContentPointerMove = useCallback((e) => {
        const d = marqueeDragRef.current;
        if (!d) return;
        const moved = Math.abs(e.clientX - d.startX) >= 4 || Math.abs(e.clientY - d.startY) >= 4;
        if (!d.committed) {
            if (!moved) return;
            d.committed = true;
            // Now that it is a real drag, capture the pointer so the marquee
            // keeps tracking it even when the cursor leaves the lane.
            try { e.currentTarget.setPointerCapture(d.pointerId); } catch (_) { /* released */ }
        }
        const rect = e.currentTarget.getBoundingClientRect();
        const left = Math.min(d.startX, e.clientX) - rect.left;
        const top = Math.min(d.startY, e.clientY) - rect.top;
        setMarqueeBox({
            left,
            top,
            width: Math.abs(e.clientX - d.startX),
            height: Math.max(4, Math.abs(e.clientY - d.startY)),
        });
        e.preventDefault();
    }, []);

    const finishMarquee = useCallback((e) => {
        const d = marqueeDragRef.current;
        if (!d) return;
        marqueeDragRef.current = null;
        try { e.currentTarget.releasePointerCapture && e.currentTarget.releasePointerCapture(e.pointerId); } catch (_) { /* not captured */ }
        if (d.committed) commitMarquee(d, e.clientX, e.clientY);
        else setMarqueeBox(null);
    }, [commitMarquee]);

    // Wheel + keyboard shortcuts (vertical zoom, scroll, framing, clipboard,
    // save/new/undo/redo). Attached to the scroll element via gridRef.
    const handleRulerSeek = useCallback((t) => pb.seek(t), [pb]);

    // The playhead position, kept in a ref so the zoom anchor always uses the
    // CURRENT one. It used to be read out of a useCallback that did not
    // depend on it, so the anchor was the playhead position at the PREVIOUS
    // zoom - fine while the transport was running (the playhead moved, so the
    // error was a frame wide) and badly wrong while it was stopped.
    const playheadSecRef = useRef(0);
    playheadSecRef.current = pb.playheadSec;

    // A zoom that has been applied but whose scroll correction is still
    // pending. The correction is applied after the new content width has been
    // committed: the browser clamps scrollLeft to the new maximum, so a
    // correction written straight away is thrown away when zooming out.
    const pendingZoomRef = useRef(null);

    const handleZoom = useCallback((z) => {
        const oldZoom = state.settings.zoom;
        const newZoom = clampZoomValue(z, { min: ZOOM_MIN, max: ZOOM_MAX });
        actions.setSettings({ zoom: newZoom });
        pendingZoomRef.current = {
            oldZoom,
            newZoom,
            playheadSec: playheadSecRef.current,
        };
    }, [actions, state.settings.zoom]);

    // Keep the playhead at the same place on screen across the zoom.
    useLayoutEffect(() => {
        const pending = pendingZoomRef.current;
        if (!pending) return;
        pendingZoomRef.current = null;
        const el = gridRef.current;
        if (!el) return;
        el.scrollLeft = Math.max(0, playheadScrollCorrection({
            playheadSec: pending.playheadSec,
            oldZoom: pending.oldZoom,
            newZoom: pending.newZoom,
            scrollLeft: el.scrollLeft,
        }));
    }, [state.settings.zoom]);

    const handleFit = useCallback(() => {
        const avail = Math.max(300, viewportW - HEADER_W - 4 - END_PAD);
        const z = getTimelineDuration(state) > 0 ? avail / getTimelineDuration(state) : ZOOM_MIN;
        handleZoom(z);
    }, [viewportW, state, handleZoom]);

    useTimelineShortcuts({ scrollRef: gridRef, state, actions, pb, onZoom: handleZoom });

    const s = state.settings;
    const selectedCueIds = s.selectedCueIds || [];
    const pxPerSecond = s.zoom;
    // Floor the block row so the full header (name, M/S/X/Y, DAC chips) always
    // renders — even when old saved settings carry a too-small value.
    const blockRowH = Math.max(84, s.blockRowH || BLOCK_ROW_H);
    const autoRowH = Math.max(30, s.autoRowH || AUTO_ROW_H);
    const ADD_LANE_ROW_H = 20;
    const duration = useMemo(() => getTimelineDuration(state), [state]);

    // Keep the scroll area width in sync (resizes from window / inspector toggle).
    useEffect(() => {
        const el = gridRef.current;
        if (!el) return;
        const update = () => setViewportW(el.clientWidth);
        update();
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => ro.disconnect();
    }, [drawerOpen]);

    const gridW = Math.max(viewportW - HEADER_W - 4, timeToPx(duration, pxPerSecond) + END_PAD);
    const contentWidth = HEADER_W + gridW;

    const handleGridClick = useCallback(
        (e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const gridX = e.clientX - rect.left; // rect starts at HEADER_W
            const t = Math.max(0, pxToTime(gridX, pxPerSecond));
            pb.seek(t);
        },
        [pxPerSecond, pb]
    );

    const defaultChannelId = (s.selectedChannelId && state.channels[s.selectedChannelId])
        ? s.selectedChannelId
        : (state.channelOrder[0] || null);

    const addGeneratorCueAt = useCallback(
        (channelId, time) => {
            const id = channelId || defaultChannelId;
            if (!id) {
                const chanId = `ch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
                actions.addChannel({ id: chanId, name: `Channel ${state.channelOrder.length + 1}` });
                actions.addCue(chanId, {
                    type: 'GENERATOR', generatorId: 'circle',
                    name: 'Circle', startTime: Math.max(0, time), duration: 8,
                });
                return;
            }
            actions.addCue(id, {
                type: 'GENERATOR', generatorId: 'circle',
                name: 'Circle', startTime: Math.max(0, time), duration: 8,
            });
        },
        [defaultChannelId, state.channelOrder.length, actions]
    );

    const addGeneratorAtPlayhead = useCallback(
        (t) => addGeneratorCueAt(defaultChannelId, t != null ? t : pb.playheadSec),
        [addGeneratorCueAt, defaultChannelId, pb.playheadSec]
    );

    const handleDropOnLane = useCallback(
        (e, channelId) => {
            e.preventDefault();
            e.stopPropagation();
            let data = null;
            try {
                data = JSON.parse(e.dataTransfer.getData('application/json'));
            } catch (_) { return; }
            if (!data || !data.filePath) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const x = e.clientX - rect.left;
            const t = Math.max(0, snapToGrid(pxToTime(x, pxPerSecond), s.snapMode, { bpm: s.bpm, fps: s.fps }));
            actions.addCue(channelId, {
                type: 'ILDA',
                name: data.fileName || 'ILDA Cue',
                filePath: data.filePath,
                fileName: data.fileName || data.filePath.split(/[\\/]/).pop(),
                startTime: t,
                // duration: 0 = auto. It is resolved to totalFrames / fps (30fps
                // timeline playback) once the ILDA file is parsed; the user can
                // then lengthen the clip freely.
                duration: 0,
            });
        },
        [pxPerSecond, s, actions]
    );

    const handleLaneDoubleClick = useCallback(
        (e, channelId) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const x = e.clientX - rect.left;
            const t = Math.max(0, snapToGrid(pxToTime(x, pxPerSecond), s.snapMode, { bpm: s.bpm, fps: s.fps }));
            addGeneratorCueAt(channelId, t);
        },
        [pxPerSecond, s, addGeneratorCueAt]
    );

    // Delete/Backspace removes the selected automation keyframe first (click a
    // point, press Delete), then the selected automation clip(s), then falls
    // back to removing all selected cues.
    useEffect(() => {
        const onKey = (e) => {
            if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT')) return;
            if (e.key === 'Delete' || e.key === 'Backspace') {
                const selKf = s.selectedKeyframe;
                if (selKf && selKf.laneId && selKf.keyframeId && state.lanes?.[selKf.laneId]) {
                    e.preventDefault();
                    actions.removeKeyframe(selKf.laneId, selKf.keyframeId);
                    return;
                }
                const selAutoClips = s.selectedAutoClipIds;
                if (Array.isArray(selAutoClips) && selAutoClips.length > 0) {
                    e.preventDefault();
                    for (const sc of selAutoClips) {
                        if (state.lanes?.[sc.laneId]) actions.removeAutoClip(sc.laneId, sc.clipId);
                    }
                    return;
                }
                const selClip = s.selectedAutoClip;
                if (selClip && selClip.laneId && selClip.clipId && state.lanes?.[selClip.laneId]) {
                    e.preventDefault();
                    actions.removeAutoClip(selClip.laneId, selClip.clipId);
                    return;
                }
                if (selectedCueIds.length > 0) {
                    e.preventDefault();
                    for (const id of selectedCueIds) actions.removeCue(id);
                }
            }
            if (e.key === 'Enter' && selectedCueIds.length === 0) {
                e.preventDefault();
                addGeneratorAtPlayhead();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [selectedCueIds, s.selectedKeyframe, s.selectedAutoClip, s.selectedAutoClipIds, actions, addGeneratorAtPlayhead, state.lanes]);

    const beatOverlays = useMemo(() => {
        const span = gridW / pxPerSecond;
        const beatPx = timeToPx(beatDuration(s.bpm), pxPerSecond);
        const lines = beatGridLines(0, span, { bpm: s.bpm, timeSignature: s.timeSignature })
            .filter((l) => l.time >= 0 && !(l.beatInBar !== 0 && beatPx < 9));
        // Guard against pathological timeline lengths — never paint a DOM
        // explosion of grid lines.
        if (lines.length <= 1200) {
            return lines.map((l) => (
                <div
                    key={`bg${l.time}`}
                    className={`timeline-gline ${l.isBarStart ? 'bar' : 'beat'}`}
                    style={{ left: HEADER_W + timeToPx(l.time, pxPerSecond) }}
                />
            ));
        }
        return [];
    }, [pxPerSecond, gridW, s.bpm, s.timeSignature]);

    const audioPeaks = s.audio?.peaks || [];
    const audioDuration = s.audio?.duration || 0;

    return (
        <div className="timeline-page">
            <TimelineTransport
                onBack={onBack}
                isPlaying={pb.isPlaying || !!pb.externalRunning}
                onPlay={(pb.isPlaying || pb.externalRunning) ? pb.pause : pb.play}
                onStop={pb.stop}
                playheadSec={pb.playheadSec}
                onSeek={pb.seek}
                onToggleFileDrawer={() => setDrawerOpen((v) => !v)}
                fileDrawerOpen={drawerOpen}
                onAddGenerator={() => addGeneratorAtPlayhead()}
                onFit={handleFit}
                onZoom={handleZoom}
                laserOn={pb.laserOn}
                onToggleLaser={pb.setLaserOn}
                sync={pb.sync}
            />

            <div className="timeline-body">
                <div className="timeline-scroll" ref={gridRef}>
                    <div
                        className="timeline-content"
                        ref={contentRef}
                        style={{ width: contentWidth }}
                        onPointerDown={onContentPointerDown}
                        onPointerMove={onContentPointerMove}
                        onPointerUp={finishMarquee}
                        onPointerCancel={finishMarquee}
                        onLostPointerCapture={finishMarquee}
                    >
                        <div className="timeline-row timeline-ruler-row">
                            <div className="timeline-header-cell corner">
                                <div className="timeline-corner-label" style={{ height: RULER_H }}>
                                    {s.audio ? (
                                        <>
                                            <span className="timeline-corner-audio">♪ Audio</span>
                                            <button
                                                className="timeline-btn-sm danger"
                                                title={t('ui.remove_audio_track')}
                                                onClick={() => actions.clearAudio()}
                                            >✕</button>
                                        </>
                                    ) : (
                                        <button className="timeline-btn-sm" title={t('ui.load_timeline_audio')}
                                            onClick={async () => {
                                                if (window.electronAPI?.showAudioFileDialog) {
                                                    const fp = await window.electronAPI.showAudioFileDialog();
                                                    if (fp) loadTimelineAudio(fp).catch(console.warn);
                                                }
                                            }}>+ Audio</button>
                                    )}
                                </div>
                            </div>
                            <TimelineRuler
                                width={gridW}
                                pxPerSecond={pxPerSecond}
                                bpm={s.bpm}
                                timeSignature={s.timeSignature}
                                fps={s.fps}
                                snapMode={s.snapMode}
                                onSeek={handleRulerSeek}
                                onZoom={handleZoom}
                            />
                        </div>

                        {state.channelOrder.map((chId) => {
                            const channel = state.channels[chId];
                            if (!channel) return null;
                            const cues = getSortedCues(state, chId);
                            const lanes = (channel.automationLanes || [])
                                .map((lid) => state.lanes[lid])
                                .filter(Boolean);
                            const rowH = blockRowH + (channel.expanded ? lanes.length * autoRowH + ADD_LANE_ROW_H : 0);
                            return (
                                <section key={chId} className="timeline-channel" style={{ height: rowH }}>
                                    <div className="timeline-row">
                                        <div className="timeline-header-cell">
                                            <TimelineTrackHeader channel={channel} height={blockRowH} />
                                        </div>
                                        <TimelineBlockLane
                                            channel={channel}
                                            cues={cues}
                                            rowH={blockRowH}
                                            gridW={gridW}
                                            pxPerSecond={pxPerSecond}
                                            snapMode={s.snapMode}
                                            bpm={s.bpm}
                                            fps={s.fps}
                                            selectedCueIds={selectedCueIds}
                                            trimMode={s.clipEditTrim}
                                            suppressClickRef={suppressClickRef}
                                            onDrop={handleDropOnLane}
                                            onDoubleClick={handleLaneDoubleClick}
                                        />
                                    </div>

                                    {channel.expanded && lanes.map((lane) => (
                                        <TimelineAutomationLane
                                            key={lane.id}
                                            lane={lane}
                                            gridW={gridW}
                                            pxPerSecond={pxPerSecond}
                                            snapMode={s.snapMode}
                                            bpm={s.bpm}
                                            fps={s.fps}
                                            rowH={autoRowH}
                                            trimMode={s.clipEditTrim}
                                        />
                                    ))}

                                    {channel.expanded && (
                                        <div className="timeline-row" style={{ height: ADD_LANE_ROW_H }}>
                                            <div className="timeline-header-cell timeline-add-lane-cell">
                                                <button className="timeline-lane-add"
                                                    title={t('ui.add_another_automation_lane_multiple_per_channel_zone')}
                                                    onClick={() => actions.addLane(chId, {})}>
                                                    + Automation lane
                                                </button>
                                            </div>
                                            <div className="timeline-add-lane-body" style={{ width: gridW, height: ADD_LANE_ROW_H }} />
                                        </div>
                                    )}
                                </section>
                            );
                        })}

                        {/* Waveform backdrop + beat/aware grid lines */}
                        <div className="timeline-grid-bg" style={{ left: HEADER_W, width: gridW }} onClick={handleGridClick} />
                        {beatOverlays}
                        <div className="timeline-wave-layer" style={{ left: HEADER_W, width: gridW }}>
                            {(state.channelOrder.length > 0 || audioPeaks.length > 0) && (
                                <TimelineWaveform
                                    peaks={audioPeaks}
                                    duration={audioDuration || duration}
                                    pxPerSecond={pxPerSecond}
                                    height={RULER_H + state.channelOrder.reduce((acc, chId) => {
                                        const ch = state.channels[chId];
                                        const nLanes = ch && ch.expanded ? (ch.automationLanes || []).length : 0;
                                        const addRow = ch && ch.expanded ? ADD_LANE_ROW_H : 0;
                                        return acc + blockRowH + nLanes * autoRowH + addRow;
                                    }, 0) + 24}
                                    width={gridW}
                                    color="rgba(255,255,255,0.35)"
                                />
                            )}
                        </div>

                        {/* Playhead */}
                        <div className="timeline-playhead" style={{ left: HEADER_W + timeToPx(pb.playheadSec, pxPerSecond) }} />

                        {/* Drag-select marquee (content-space; sweeps all tracks/lanes) */}
                        {marqueeBox && <div className="timeline-marquee" style={marqueeBox} />}
                    </div>
                </div>

                <TimelineInspector
                    onSeek={pb.seek}
                    previewFrame={pb.previewFrame}
                    getCompiledFrame={pb.getCompiledFrame}
                    playheadSec={effectPreview?.time ?? pb.playheadSec}
                    previewChannelId={effectPreview?.channelId || null}
                />

                {drawerOpen && (
                    <div className="timeline-file-drawer">
                        <FileBrowser
                            viewMode={fbViewMode}
                            onViewModeChange={setFbViewMode}
                            path={fbPath}
                            onPathChange={setFbPath}
                        />
                    </div>
                )}
            </div>

            <TimelineDacDock />
        </div>
    );
};

export default TimelineEditor;