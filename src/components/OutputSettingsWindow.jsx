import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from '../i18n';
import OutputMatrixLayout from './OutputMatrixLayout';
import { PRESET_ORDER, DEFAULT_PRESET, getPreset } from '../utils/hardwarePresets';
import { TARGET_MODES } from '../utils/speedTarget';
import {
    buildOutputSettingsFile,
    parseOutputSettingsFile,
    matchOutputs,
    describeOutputKey,
} from '../utils/dacOutputSettingsFile';
import {
    createHistory,
    pushHistory,
    undoHistory,
    redoHistory,
    cloneOutputSettings,
    outputSettingsEqual,
    shouldCoalesceEdit,
} from '../utils/outputSettingsHistory';

export const DEFAULT_OUTPUT_SETTINGS = Object.freeze({
  name: '',
  safetyZones: [],
  zoneOutlineEnabled: false,
  outputArea: Object.freeze({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 }),
  transformationEnabled: false,
  transformationMode: 'crop',
  testLineEnabled: false,
  testLineY: 0.5,
  verticalTestLineEnabled: false,
  testLineX: 0.5,
  testLineLagComp: 0,
  testLineLagCompStart: 0,
  testLineLagCompEnd: 0,
  testLineShiftX: 0,
  testLineShiftY: 0,
  flipX: false,
  flipY: false,
  targetMode: TARGET_MODES.VAR_FPS_FIXED_PPS,
  ppsPreset: DEFAULT_PRESET,
  ppsOverride: 0,
  targetFps: 0
});

// Merge a channel's stored settings over the defaults so partially stored
// documents still render and snapshot consistently.
const normalizeOutputSettings = (rawSettings) => ({
    ...DEFAULT_OUTPUT_SETTINGS,
    ...(rawSettings || {}),
    safetyZones: Array.isArray(rawSettings?.safetyZones)
        ? rawSettings.safetyZones
        : [],
    outputArea: (rawSettings?.outputArea && typeof rawSettings.outputArea === 'object')
        ? { ...DEFAULT_OUTPUT_SETTINGS.outputArea, ...rawSettings.outputArea }
        : { ...DEFAULT_OUTPUT_SETTINGS.outputArea }
});

// Fields whose Ctrl+Z is owned by the browser's own text editing. Ranges,
// checkboxes and selects have no useful native undo, so the window's history
// handles those instead.
const isNativeTextUndoTarget = (target) => {
    if (!target) return false;
    if (target.isContentEditable) return true;
    if (target.tagName === 'TEXTAREA') return true;
    if (target.tagName !== 'INPUT') return false;
    const type = (target.type || 'text').toLowerCase();
    return !['range', 'checkbox', 'radio', 'button', 'color'].includes(type);
};

// Canvas component for the safety zones and output area interaction
const OutputCanvas = ({ 
  safetyZones = [], 
  outputArea = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, 
  testLineY, 
  testLineX = 0.5,
  testLineEnabled,
  verticalTestLineEnabled = false,
  transformationEnabled,
  transformationMode,
  flipX,
  flipY,
  onUpdateSafetyZones, 
  onUpdateOutputArea, 
  selectedZoneIndex, 
  onSelectZone,
  gridSize = 20,
  snapToGrid = false,
  showZoneOutlines = false,
  sentFramesRef,
  channelId,
  onInteractionStart,
  onInteractionEnd
}) => {
  const { t } = useTranslation();
  const canvasRef = useRef(null);
  const [dragging, setDragging] = useState(null); // { type, index, handle, startX, startY, originalRect }
  // Keep the latest callback without re-binding the global mouseup listener on
  // every parent render during a drag.
  const onInteractionEndRef = useRef(onInteractionEnd);
  onInteractionEndRef.current = onInteractionEnd;

  const drawGrid = (ctx, width, height) => {
    ctx.strokeStyle = '#333';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= gridSize; i++) {
      const pos = i / gridSize;
      const x = pos * width;
      const y = pos * height;
      
      ctx.moveTo(x, 0); ctx.lineTo(x, height);
      ctx.moveTo(0, y); ctx.lineTo(width, y);
    }
    ctx.stroke();

    // Highlight center
    ctx.strokeStyle = '#666'; 
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(width / 2, 0); ctx.lineTo(width / 2, height);
    ctx.moveTo(0, height / 2); ctx.lineTo(width, height / 2);
    ctx.stroke();

    // Coordinates
    ctx.fillStyle = '#aaa';
    ctx.font = '10px monospace';
    ctx.fillText('0,0', 5, 12);
    ctx.fillText('1,0', width - 25, 12);
    ctx.fillText('0,1', 5, height - 5);
    ctx.fillText('1,1', width - 25, height - 5);

    // Label the physical center (DAC cartesian 0,0) so the corner "0,0" label
    // isn't mistaken for it.
    ctx.fillStyle = '#ddd';
    ctx.fillText(t('outputSettings.physicalZero'), width / 2 - 42, height / 2 + 14);
  };

  const drawRect = (ctx, rect, color, isSelected = false, isOutputArea = false) => {
    const { x, y, w, h } = rect;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = isSelected ? '#fff' : (isOutputArea ? '#0089ff' : '#ff0000');
    ctx.lineWidth = isSelected ? 2 : 1;
    ctx.strokeRect(x, y, w, h);

    if (isSelected || isOutputArea) {
      // Draw handles
      const handleSize = 6;
      ctx.fillStyle = '#fff';
      const drawHandle = (hx, hy) => ctx.fillRect(hx - handleSize/2, hy - handleSize/2, handleSize, handleSize);
      // Corners
      drawHandle(x, y);
      drawHandle(x + w, y);
      drawHandle(x, y + h);
      drawHandle(x + w, y + h);
      
      // Edges (Visual cue optional, but good for discovery)
      const edgeSize = 4;
      ctx.fillStyle = '#ccc';
      const drawEdgeHandle = (hx, hy) => ctx.fillRect(hx - edgeSize/2, hy - edgeSize/2, edgeSize, edgeSize);
      drawEdgeHandle(x + w/2, y); // Top
      drawEdgeHandle(x + w/2, y + h); // Bottom
      drawEdgeHandle(x, y + h/2); // Left
      drawEdgeHandle(x + w, y + h/2); // Right
    }
  };

  const drawSentFrame = (ctx, width, height) => {
    if (!sentFramesRef || !sentFramesRef.current || !channelId) return;
    const entry = sentFramesRef.current[channelId];
    if (!entry || !entry.points) return;
    const pts = entry.points;
    const isT = pts instanceof Float32Array;
    const n = isT ? Math.floor(pts.length / 8) : pts.length;
    if (n === 0) return;

    // Colors may be 0..255 or 0..1 depending on the frame source.
    let maxC = 0;
    const probe = Math.min(n, 100);
    for (let i = 0; i < probe; i++) {
      if (isT) {
        maxC = Math.max(maxC, pts[i * 8 + 3], pts[i * 8 + 4], pts[i * 8 + 5]);
      } else {
        maxC = Math.max(maxC, pts[i].r, pts[i].g, pts[i].b);
      }
    }
    const cScale = maxC > 1.5 ? 1 / 255 : 1;

    const getPt = (i) => {
      if (isT) {
        return {
          x: pts[i * 8], y: pts[i * 8 + 1],
          r: pts[i * 8 + 3], g: pts[i * 8 + 4], b: pts[i * 8 + 5],
          blank: pts[i * 8 + 6] > 0.5
        };
      }
      const p = pts[i];
      return { x: p.x, y: p.y, r: p.r, g: p.g, b: p.b, blank: !!p.blanking };
    };

    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.35;

    // Beam path between consecutive lit points.
    ctx.beginPath();
    let penDown = false;
    for (let i = 0; i < n; i++) {
      const p = getPt(i);
      const px = (p.x + 1) / 2 * width;
      const py = (1 - p.y) / 2 * height;
      if (p.blank) { penDown = false; continue; }
      if (penDown) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
      penDown = true;
    }
    ctx.strokeStyle = 'rgba(0, 255, 128, 0.9)';
    ctx.stroke();

    // Lit points as small colored dots.
    ctx.globalAlpha = 0.85;
    for (let i = 0; i < n; i++) {
      const p = getPt(i);
      if (p.blank) continue;
      const px = (p.x + 1) / 2 * width;
      const py = (1 - p.y) / 2 * height;
      ctx.fillStyle = `rgb(${Math.round(p.r * cScale * 255)}, ${Math.round(p.g * cScale * 255)}, ${Math.round(p.b * cScale * 255)})`;
      ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
    }
    ctx.restore();
  };

  const render = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const { width, height } = canvas;

    ctx.clearRect(0, 0, width, height);
    drawSentFrame(ctx, width, height);
    drawGrid(ctx, width, height);

    // Draw Output Area FIRST so it is behind Safety Zones
    if (transformationEnabled && outputArea) {
       drawRect(ctx, {
         x: outputArea.x * width,
         y: outputArea.y * height,
         w: outputArea.w * width,
         h: outputArea.h * height
       }, 'rgba(0, 137, 255, 0.2)', false, true);
    }

    // Draw Safety Zones ON TOP
    // Scale mode: zones are content-relative and follow the scaled output
    // area (same mapping as applyOutputProcessing + the laser outline),
    // so the red fill sits over the shrunk content it actually blanks.
    const mapZone = (zone) => {
        if (transformationEnabled && outputArea && transformationMode === 'scale') {
            return {
                x: outputArea.x + zone.x * outputArea.w,
                y: outputArea.y + zone.y * outputArea.h,
                w: zone.w * outputArea.w,
                h: zone.h * outputArea.h,
            };
        }
        return zone;
    };
    const zones = Array.isArray(safetyZones) ? safetyZones : [];
    const mappedZones = zones.map(mapZone);
    zones.forEach((zone, index) => {
        const m = mappedZones[index];
        drawRect(ctx, {
          x: m.x * width,
          y: m.y * height,
          w: m.w * width,
          h: m.h * height
        }, 'rgba(255, 0, 0, 0.3)', index === selectedZoneIndex);

        // Optional crisp dashed outline so the zone boundary stays visible over
        // busy frame-trace content (and on top of the translucent fill).
        if (showZoneOutlines) {
            ctx.save();
            ctx.strokeStyle = '#ff4444';
            ctx.lineWidth = index === selectedZoneIndex ? 2.5 : 1.5;
            ctx.setLineDash([4, 3]);
            ctx.strokeRect(m.x * width, m.y * height, m.w * width, m.h * height);
            ctx.restore();
        }
    });

    // Draw Test Line
    if (testLineEnabled) {
      let finalLineY = testLineY;
      let startX = 0;
      let endX = 1;

      if (transformationEnabled && outputArea) {
          if (transformationMode === 'scale') {
              startX = outputArea.x;
              endX = outputArea.x + outputArea.w;
              finalLineY = outputArea.y + (finalLineY * outputArea.h);
          } else if (transformationMode === 'crop') {
              if (finalLineY < outputArea.y || finalLineY > outputArea.y + outputArea.h) {
                  finalLineY = -1;
              } else {
                  startX = Math.max(0, outputArea.x);
                  endX = Math.min(1, outputArea.x + outputArea.w);
              }
          }
      }

      if (finalLineY >= 0) {
          const yPx = finalLineY * height;
          const startPx = startX * width;
          const endPx = endX * width;
          let segments = [[startPx, endPx]];

          if (zones && zones.length > 0) {
              mappedZones.forEach(zone => {
                  const zY = zone.y * height;
                  const zH = zone.h * height;
                  const zX = zone.x * width;
                  const zW = zone.w * width;
                  if (yPx >= zY && yPx <= zY + zH) {
                      const newSegments = [];
                      segments.forEach(seg => {
                          const [s, e] = seg;
                          const holeStart = zX;
                          const holeEnd = zX + zW;
                          if (holeEnd <= s || holeStart >= e) {
                              newSegments.push(seg);
                          } else {
                              if (holeStart > s) newSegments.push([s, holeStart]);
                              if (holeEnd < e) newSegments.push([holeEnd, e]);
                          }
                      });
                      segments = newSegments;
                  }
              });
          }

          ctx.strokeStyle = '#00ff00';
          ctx.lineWidth = 2;
          ctx.beginPath();
          segments.forEach(seg => {
              ctx.moveTo(seg[0], yPx);
              ctx.lineTo(seg[1], yPx);
          });
          ctx.stroke();

          // Cyan marker at the line's settled center dwell (commanded x=0),
          // matching the center dwell dot the sent test-line frame places there.
          const centerPX = (transformationEnabled && outputArea && transformationMode === 'scale')
              ? (outputArea.x + 0.5 * outputArea.w) * width
              : width / 2;
          ctx.fillStyle = '#00ffff';
          ctx.beginPath();
          ctx.arc(centerPX, yPx, 3, 0, Math.PI * 2);
          ctx.fill();
      }
    }

    // Draw Vertical Test Line
    if (verticalTestLineEnabled) {
      let finalLineX = testLineX;
      let startY = 0;
      let endY = 1;

      if (transformationEnabled && outputArea) {
          if (transformationMode === 'scale') {
              startY = outputArea.y;
              endY = outputArea.y + outputArea.h;
              finalLineX = outputArea.x + (finalLineX * outputArea.w);
          } else if (transformationMode === 'crop') {
              if (finalLineX < outputArea.x || finalLineX > outputArea.x + outputArea.w) {
                  finalLineX = -1;
              } else {
                  startY = Math.max(0, outputArea.y);
                  endY = Math.min(1, outputArea.y + outputArea.h);
              }
          }
      }

      if (finalLineX >= 0) {
          const xPx = finalLineX * width;
          const startPx = startY * height;
          const endPx = endY * height;
          let segments = [[startPx, endPx]];

          if (zones && zones.length > 0) {
              mappedZones.forEach(zone => {
                  const zY = zone.y * height;
                  const zH = zone.h * height;
                  const zX = zone.x * width;
                  const zW = zone.w * width;
                  if (xPx >= zX && xPx <= zX + zW) {
                      const newSegments = [];
                      segments.forEach(seg => {
                          const [s, e] = seg;
                          const holeStart = zY;
                          const holeEnd = zY + zH;
                          if (holeEnd <= s || holeStart >= e) {
                              newSegments.push(seg);
                          } else {
                              if (holeStart > s) newSegments.push([s, holeStart]);
                              if (holeEnd < e) newSegments.push([holeEnd, e]);
                          }
                      });
                      segments = newSegments;
                  }
              });
          }

          ctx.strokeStyle = '#00ff00';
          ctx.lineWidth = 2;
          ctx.beginPath();
          segments.forEach(seg => {
              ctx.moveTo(xPx, seg[0]);
              ctx.lineTo(xPx, seg[1]);
          });
          ctx.stroke();

          // Cyan marker at the line's settled center dwell (commanded y=0),
          // matching the center dwell dot the sent vertical test-line frame
          // places there.
          const centerPY = (transformationEnabled && outputArea && transformationMode === 'scale')
              ? (outputArea.y + 0.5 * outputArea.h) * height
              : height / 2;
          ctx.fillStyle = '#00ffff';
          ctx.beginPath();
          ctx.arc(xPx, centerPY, 3, 0, Math.PI * 2);
          ctx.fill();
      }
    }
  };

  useEffect(() => {
    render();
  }, [safetyZones, outputArea, testLineY, testLineX, testLineEnabled, verticalTestLineEnabled, transformationEnabled, transformationMode, selectedZoneIndex, gridSize, flipX, flipY, showZoneOutlines]);

  // Live frame-preview background: poll the sent-frames ref (updated by the DAC
  // loop without React re-renders) and redraw when the channel's frame changes.
  const renderRef = useRef(null);
  renderRef.current = render;
  useEffect(() => {
    let lastPoints = null;
    let raf;
    const tick = () => {
      const entry = sentFramesRef && sentFramesRef.current && channelId ? sentFramesRef.current[channelId] : null;
      const pts = entry ? entry.points : null;
      if (pts !== lastPoints) {
        lastPoints = pts;
        if (renderRef.current) renderRef.current();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [sentFramesRef, channelId]);

  // Interaction Helpers
  const getMousePos = (e) => {
    const rect = canvasRef.current.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / rect.width,
      y: (e.clientY - rect.top) / rect.height
    };
  };

  const isOverHandle = (x, y, rect) => {
      if (!rect) return null;
      const handleRadius = 0.03; 
      // Corners
      if (Math.abs(x - rect.x) < handleRadius && Math.abs(y - rect.y) < handleRadius) return 'nw';
      if (Math.abs(x - (rect.x + rect.w)) < handleRadius && Math.abs(y - rect.y) < handleRadius) return 'ne';
      if (Math.abs(x - rect.x) < handleRadius && Math.abs(y - (rect.y + rect.h)) < handleRadius) return 'sw';
      if (Math.abs(x - (rect.x + rect.w)) < handleRadius && Math.abs(y - (rect.y + rect.h)) < handleRadius) return 'se';
      
      // Edges
      if (Math.abs(y - rect.y) < handleRadius && x >= rect.x && x <= rect.x + rect.w) return 'n';
      if (Math.abs(y - (rect.y + rect.h)) < handleRadius && x >= rect.x && x <= rect.x + rect.w) return 's';
      if (Math.abs(x - rect.x) < handleRadius && y >= rect.y && y <= rect.y + rect.h) return 'w';
      if (Math.abs(x - (rect.x + rect.w)) < handleRadius && y >= rect.y && y <= rect.y + rect.h) return 'e';

      return null;
  };

  const isInside = (x, y, rect) => {
    if (!rect) return false;
    return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
  };

  // Scale mode: zones follow the scaled area, so hit-testing happens in
  // content (zone) space while output-area hit-testing uses canvas space.
  const toZoneSpace = (cx, cy) => {
      if (transformationEnabled && outputArea && transformationMode === 'scale') {
          return {
              x: (cx - outputArea.x) / outputArea.w,
              y: (cy - outputArea.y) / outputArea.h,
          };
      }
      return { x: cx, y: cy };
  };

  const handleMouseDown = (e) => {
    const { x, y } = getMousePos(e);
    const z = toZoneSpace(x, y);
    
    const zones = Array.isArray(safetyZones) ? safetyZones : [];

    // One drag = one undo step: the parent snapshots the channel when a drag
    // begins and records it when the drag ends.
    const beginDrag = (dragInfo) => {
        setDragging(dragInfo);
        if (onInteractionStart) onInteractionStart();
    };

    // 1. PRIORITY: Check Safety Zones Handles (Selected first)
    if (selectedZoneIndex !== null && zones[selectedZoneIndex]) {
        const zone = zones[selectedZoneIndex];
        const handle = isOverHandle(z.x, z.y, zone);
        if (handle) {
            beginDrag({ type: 'zone', index: selectedZoneIndex, handle, startX: z.x, startY: z.y, originalRect: { ...zone } });
            return;
        }
    }

    // 2. PRIORITY: Check Safety Zones Body (Select/Move)
    for (let i = zones.length - 1; i >= 0; i--) {
        const zone = zones[i];
        if (zone && isInside(z.x, z.y, zone)) {
            onSelectZone(i);
            const handle = isOverHandle(z.x, z.y, zone); 
            beginDrag({ type: 'zone', index: i, handle: handle || 'move', startX: z.x, startY: z.y, originalRect: { ...zone } });
            return;
        }
    }
    
    // 3. PRIORITY: Check Output Area (Handles then Body)
    if (transformationEnabled && outputArea) {
       const handle = isOverHandle(x, y, outputArea);
       if (handle) {
           beginDrag({ type: 'output', handle, startX: x, startY: y, originalRect: { ...outputArea } });
           onSelectZone(null); 
           return;
       }
       if (isInside(x, y, outputArea)) {
           beginDrag({ type: 'output', handle: 'move', startX: x, startY: y, originalRect: { ...outputArea } });
           onSelectZone(null); 
           return;
       }
    }
    
    onSelectZone(null);
  };

  const snap = (val) => {
      if (!snapToGrid) return val;
      const step = 1 / gridSize;
      return Math.round(val / step) * step;
  };

  const handleMouseMove = (e) => {
    if (!dragging) return;
    const { x, y } = getMousePos(e);
    
    // Zone drags live in content space under scale; output drags in canvas space.
    const cur = dragging.type === 'zone' ? toZoneSpace(x, y) : { x, y };
    const dx = cur.x - dragging.startX;
    const dy = cur.y - dragging.startY;
    
    const updateRect = (original, handle, dx, dy) => {
        let r = { ...original };
        
        if (handle === 'move') {
            r.x = snap(original.x + dx);
            r.y = snap(original.y + dy);
        } else {
            // Resizing
            if (handle.includes('w')) {
                const newX = snap(original.x + dx);
                r.w = (original.x + original.w) - newX;
                r.x = newX;
            }
            if (handle.includes('e')) {
                const newR = snap(original.x + original.w + dx);
                r.w = newR - r.x;
            }
            if (handle.includes('n')) {
                const newY = snap(original.y + dy);
                r.h = (original.y + original.h) - newY;
                r.y = newY;
            }
            if (handle.includes('s')) {
                const newB = snap(original.y + original.h + dy);
                r.h = newB - r.y;
            }
        }
        
        // Sanity checks
        if (r.w < 0.01) r.w = 0.01;
        if (r.h < 0.01) r.h = 0.01;
        
        return r;
    };

    if (dragging.type === 'zone') {
        const newRect = updateRect(dragging.originalRect, dragging.handle, dx, dy);
        onUpdateSafetyZones(dragging.index, newRect);
    } else if (dragging.type === 'output') {
        const newRect = updateRect(dragging.originalRect, dragging.handle, dx, dy);
        onUpdateOutputArea(newRect);
    }
  };

  const handleMouseUp = () => {
    const wasDragging = !!dragging;
    setDragging(null);
    // Always report the end: the parent handler is idempotent and this clears
    // an open history transaction even if its mouseup was lost to the window.
    if (wasDragging && onInteractionEndRef.current) onInteractionEndRef.current();
  };

  // A drag that is released outside the canvas (or after the window loses
  // focus) must still close its history transaction, otherwise the next edits
  // would be folded into it.
  useEffect(() => {
    if (!dragging) return undefined;
    const end = () => {
      setDragging(null);
      if (onInteractionEndRef.current) onInteractionEndRef.current();
    };
    window.addEventListener('mouseup', end);
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('mouseup', end);
      window.removeEventListener('blur', end);
    };
  }, [dragging]);

  return (
    <div className="output-canvas-container" style={{ width: '100%', height: '100%' }}>
      <canvas 
        ref={canvasRef}
        width={600}
        height={600}
        style={{ width: '100%', height: '100%', display: 'block' }}
        className="output-canvas"
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
      />
    </div>
  );
};

const OutputSettingsWindow = ({ show, onClose, dacs = [], dacSettings = {}, onUpdateDacSettings, sentFramesRef, initialOutputId = null }) => {
  const { t } = useTranslation();
  const [selectedOutputId, setSelectedOutputId] = useState(initialOutputId);
  const [matrixMode, setMatrixMode] = useState(false);
  const [selectedZoneIndex, setSelectedZoneIndex] = useState(null);
  const [gridSize, setGridSize] = useState(20);
  const [snapToGrid, setSnapToGrid] = useState(false);
  const [saveStatus, setSaveStatus] = useState(null);
  const saveStatusTimerRef = useRef(null);
  // Feedback for the standalone .tlo export/import. Declared with the other
  // state, BEFORE the `if (!show) return null` below - hooks must run
  // unconditionally or React throws "Rendered more hooks than during the
  // previous render" the first time the window is opened.
  const [fileStatus, setFileStatus] = useState(null);
  const fileStatusTimerRef = useRef(null);
  const [locateStatus, setLocateStatus] = useState(null); // null | { state: 'sending'|'ok'|'error', message: string }
  const locateTimerRef = useRef(null);

  // Per-channel undo history. The window applies settings live, so a snapshot
  // is taken before each change; drags are recorded once via the canvas
  // interaction callbacks instead of on every mouse move.
  const historyRef = useRef(new Map());
  const presentRef = useRef({});
  const lastEditRef = useRef({ key: null, time: 0 });
  const dragSnapshotRef = useRef(null);
  const undoRef = useRef(() => {});
  const redoRef = useRef(() => {});
  const [, setHistoryTick] = useState(0);
  const bumpHistory = () => setHistoryTick((v) => v + 1);

  const handleSave = () => {
      const payload = dacSettings;
      if (window.electronAPI && window.electronAPI.saveDacOutputSettings) {
          window.electronAPI.saveDacOutputSettings(payload);
      }
      setSaveStatus('saved');
      if (saveStatusTimerRef.current) clearTimeout(saveStatusTimerRef.current);
      saveStatusTimerRef.current = setTimeout(() => setSaveStatus(null), 2000);
  };

  useEffect(() => () => { if (saveStatusTimerRef.current) clearTimeout(saveStatusTimerRef.current); }, []);
  useEffect(() => () => { if (fileStatusTimerRef.current) clearTimeout(fileStatusTimerRef.current); }, []);
  useEffect(() => () => { if (locateTimerRef.current) clearTimeout(locateTimerRef.current); }, []);
  useEffect(() => { setLocateStatus(null); }, [selectedOutputId, show]);

  // Flatten DACs to Outputs (Channels)
  const outputs = useMemo(() => {
    const list = [];
    (dacs || []).forEach(dac => {
      if (!dac) return;
      const dacType = dac.type || (dac.isIdn ? 'idn' : undefined);
      // If the DAC has a 'channels' property (from getDacServices), use it.
      // Otherwise, treat it as a single-channel device (Channel 0).
      if (Array.isArray(dac.channels) && dac.channels.length > 0) {
        dac.channels.forEach(ch => {
           if (!ch) return;
           const id = `${dac.ip}:${ch.serviceID}`;
           const custom = dacSettings && dacSettings[id]?.name;
           list.push({
             id,
             displayName: custom || `${dac.hostName || dac.unitID || 'DAC'} : ${ch.name || `CH ${ch.serviceID}`}`,
             ip: dac.ip,
             channel: ch.serviceID,
             dacName: dac.hostName || dac.unitID,
             type: dacType,
           });
        });
      } else {
         const id = `${dac.ip}:0`;
         const custom = dacSettings && dacSettings[id]?.name;
         list.push({
             id,
             displayName: custom || dac.hostName || dac.unitID || `DAC ${dac.ip}`,
             ip: dac.ip,
             channel: 0,
             dacName: dac.hostName || dac.unitID,
             type: dacType,
         });
      }
    });
    return list;
  }, [dacs, dacSettings]);

  const selectedOutput = useMemo(
    () => outputs.find((o) => o.id === selectedOutputId) || null,
    [outputs, selectedOutputId]
  );

  const handleLocateSelected = async () => {
    if (!selectedOutput) return;
    if (!window.electronAPI || typeof window.electronAPI.locateDac !== 'function') {
      setLocateStatus({ state: 'error', message: t('outputSettings.locateUnavailable') });
      if (locateTimerRef.current) clearTimeout(locateTimerRef.current);
      locateTimerRef.current = setTimeout(() => setLocateStatus(null), 3500);
      return;
    }
    if (locateStatus && locateStatus.state === 'sending') return;
    setLocateStatus({ state: 'sending', message: t('outputSettings.locating') });
    if (locateTimerRef.current) clearTimeout(locateTimerRef.current);
    try {
      const result = await window.electronAPI.locateDac({
        ip: selectedOutput.ip,
        type: selectedOutput.type,
        channel: selectedOutput.channel,
      });
      if (result && result.ok) {
        setLocateStatus({
          state: 'ok',
          message: result.received ? t('outputSettings.locateSuccessPing', { count: result.received }) : t('outputSettings.locateSuccess'),
        });
      } else {
        const err = (result && (result.error || result.message)) || t('outputSettings.locateFailed');
        setLocateStatus({ state: 'error', message: String(err) });
      }
    } catch (e) {
      setLocateStatus({ state: 'error', message: e && e.message ? String(e.message) : t('outputSettings.locateFailed') });
    } finally {
      if (locateTimerRef.current) clearTimeout(locateTimerRef.current);
      locateTimerRef.current = setTimeout(() => setLocateStatus(null), 3500);
    }
  };

  useEffect(() => {
    if (outputs.length > 0 && !selectedOutputId) {
        setSelectedOutputId(outputs[0].id);
    }
  }, [outputs, selectedOutputId]);

  // History belongs to a single visit to the window: reopening it must not let
  // Ctrl+Z restore settings from a session the user has already left.
  useEffect(() => {
    if (show) return;
    historyRef.current.clear();
    presentRef.current = {};
    lastEditRef.current = { key: null, time: 0 };
    dragSnapshotRef.current = null;
  }, [show]);

  // Keep the snapshot cache in step with settings the window did not write
  // (project load, settings imported elsewhere). Such a replacement invalidates
  // stored snapshots, so drop that channel's history.
  useEffect(() => {
    if (!show || !selectedOutputId) return;
    const incoming = cloneOutputSettings(normalizeOutputSettings(dacSettings?.[selectedOutputId]));
    const cached = presentRef.current[selectedOutputId];
    if (cached && outputSettingsEqual(cached, incoming)) return;

    presentRef.current[selectedOutputId] = incoming;
    if (cached) {
        historyRef.current.delete(selectedOutputId);
        bumpHistory();
    }
  }, [show, selectedOutputId, dacSettings]);

  // Ctrl+Z / Ctrl+Shift+Z (or Ctrl+Y) while the window is open. Capture phase
  // so the Timeline's own Ctrl+Z cannot undo a show edit behind the modal.
  useEffect(() => {
    if (!show) return undefined;

    const onKeyDown = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = (event.key || '').toLowerCase();
      const code = event.code || '';
      const isZ = key === 'z' || code === 'KeyZ';
      const isY = key === 'y' || code === 'KeyY';
      const wantsUndo = isZ && !event.shiftKey;
      const wantsRedo = (isZ && event.shiftKey) || isY;
      if (!wantsUndo && !wantsRedo) return;
      // Leave Ctrl+Z to the browser inside text fields; it already undoes
      // typing there and still reports the change through onChange.
      if (isNativeTextUndoTarget(event.target)) return;

      event.preventDefault();
      event.stopPropagation();
      if (wantsRedo) redoRef.current();
      else undoRef.current();
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [show]);

  if (!show) return null;

  // Get current settings merged over defaults, guaranteeing safetyZones is always an Array
  // even if the stored settings for this channel are partial or missing fields.
  const rawSettings = (selectedOutputId && dacSettings) ? dacSettings[selectedOutputId] : null;
  const currentSettings = normalizeOutputSettings(rawSettings);

  const historyFor = (channelId) => {
      if (!historyRef.current.has(channelId)) {
          historyRef.current.set(channelId, createHistory());
      }
      return historyRef.current.get(channelId);
  };

  const readPresent = (channelId) => {
      const cached = presentRef.current[channelId];
      if (cached) return cached;
      const seeded = cloneOutputSettings(normalizeOutputSettings(dacSettings?.[channelId]));
      presentRef.current[channelId] = seeded;
      return seeded;
  };

  const applySettings = (channelId, settings) => {
      if (!channelId || !onUpdateDacSettings) return;
      const next = cloneOutputSettings(settings);
      presentRef.current[channelId] = next;
      onUpdateDacSettings(channelId, next);
  };

  const recordHistory = (channelId, snapshot, options = {}) => {
      const fieldKey = options.coalesce === false
          ? null
          : `${channelId}|${options.coalesceKey || 'settings'}`;
      const now = Date.now();

      if (shouldCoalesceEdit(lastEditRef.current, fieldKey, now)) {
          lastEditRef.current = { key: fieldKey, time: now };
          return false;
      }

      const changed = pushHistory(historyFor(channelId), snapshot);
      lastEditRef.current = { key: fieldKey, time: now };
      return changed;
  };

  const updateCurrentSettings = (updates, options = {}) => {
      if (!selectedOutputId) return;
      const channelId = selectedOutputId;
      const before = readPresent(channelId);
      const next = { ...before, ...updates };
      if (outputSettingsEqual(before, next)) return;

      // A drag records one transaction in handleDragEnd instead of an entry per
      // mouse move. The flag comes from the canvas callbacks explicitly, so a
      // lost transaction can never suppress later edits.
      const changed = options.duringDrag ? false : recordHistory(channelId, before, {
          ...options,
          coalesceKey: options.coalesceKey || Object.keys(updates).sort().join('|'),
      });
      applySettings(channelId, next);
      if (changed) bumpHistory();
  };

  // A drag updates the settings on every mouse move. Snapshot once at the
  // start and record it as a single undo step when the drag ends.
  const handleDragStart = () => {
      if (!selectedOutputId) return;
      dragSnapshotRef.current = {
          channelId: selectedOutputId,
          settings: cloneOutputSettings(readPresent(selectedOutputId)),
      };
  };

  const handleDragEnd = () => {
      const transaction = dragSnapshotRef.current;
      dragSnapshotRef.current = null;
      if (!transaction) return;

      const current = readPresent(transaction.channelId);
      if (outputSettingsEqual(transaction.settings, current)) return;

      lastEditRef.current = { key: null, time: 0 };
      pushHistory(historyFor(transaction.channelId), transaction.settings);
      bumpHistory();
  };

  const clampSelectedZone = (settings) => {
      const count = Array.isArray(settings?.safetyZones) ? settings.safetyZones.length : 0;
      setSelectedZoneIndex((current) => {
          if (current === null) return null;
          if (count === 0) return null;
          return Math.min(current, count - 1);
      });
  };

  const undo = () => {
      if (!selectedOutputId) return;
      const previous = undoHistory(historyFor(selectedOutputId), readPresent(selectedOutputId));
      if (!previous) return;

      lastEditRef.current = { key: null, time: 0 };
      applySettings(selectedOutputId, previous);
      clampSelectedZone(previous);
      bumpHistory();
  };

  const redo = () => {
      if (!selectedOutputId) return;
      const next = redoHistory(historyFor(selectedOutputId), readPresent(selectedOutputId));
      if (!next) return;

      lastEditRef.current = { key: null, time: 0 };
      applySettings(selectedOutputId, next);
      clampSelectedZone(next);
      bumpHistory();
  };

  // Handlers handed to the capture-phase listener above.
  undoRef.current = undo;
  redoRef.current = redo;

  const selectedHistory = selectedOutputId ? historyRef.current.get(selectedOutputId) : null;
  const canUndo = !!(selectedHistory && selectedHistory.undo.length > 0);
  const canRedo = !!(selectedHistory && selectedHistory.redo.length > 0);

  const handleAddZone = () => {
      const newZone = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
      const currentZones = Array.isArray(currentSettings.safetyZones) ? currentSettings.safetyZones : [];
      updateCurrentSettings({ safetyZones: [...currentZones, newZone] }, { coalesce: false });
      setSelectedZoneIndex(currentZones.length);
  };

  const handleRemoveZone = () => {
      if (selectedZoneIndex === null) return;
      const currentZones = Array.isArray(currentSettings.safetyZones) ? currentSettings.safetyZones : [];
      const newZones = currentZones.filter((_, i) => i !== selectedZoneIndex);
      updateCurrentSettings({ safetyZones: newZones }, { coalesce: false });
      setSelectedZoneIndex(null);
  };

  const handleClearZones = () => {
      updateCurrentSettings({ safetyZones: [] }, { coalesce: false });
      setSelectedZoneIndex(null);
  };

  const handleUpdateZone = (index, rect) => {
      const currentZones = Array.isArray(currentSettings.safetyZones) ? currentSettings.safetyZones : [];
      const newZones = [...currentZones];
      newZones[index] = rect;
      updateCurrentSettings({ safetyZones: newZones }, { duringDrag: true });
  };

  // --- Standalone Output Settings file (.tlo) ---
  // Output Settings normally ride inside the Show project, so a new project
  // clears them. Export/import writes and reads them as a standalone document so
  // one configuration can be reused across shows and machines.
  // These are plain functions, not hooks, so they are safe to declare here.
  const showFileStatus = (msg) => {
      setFileStatus(msg);
      if (fileStatusTimerRef.current) clearTimeout(fileStatusTimerRef.current);
      fileStatusTimerRef.current = setTimeout(() => setFileStatus(null), 7000);
  };

  const handleExportFile = async () => {
      const api = window.electronAPI;
      if (!api?.exportDacOutputSettings) return;
      const count = Object.keys(dacSettings || {}).length;
      if (count === 0) {
          showFileStatus(t('outputSettings.nothingToExport'));
          return;
      }
      const result = await api.exportDacOutputSettings(buildOutputSettingsFile(dacSettings));
      if (!result || result.canceled) return;
      if (result.success) showFileStatus(t(count === 1 ? 'outputSettings.exportedOne' : 'outputSettings.exportedMany', { count }));
      else showFileStatus(t('outputSettings.exportFailed', { error: result.error || t('outputSettings.unknownError') }));
  };

  const handleImportFile = async () => {
      const api = window.electronAPI;
      if (!api?.importDacOutputSettings) return;
      const result = await api.importDacOutputSettings();
      if (!result || result.canceled) return;
      if (!result.success) {
          showFileStatus(t('outputSettings.importFailed', { error: result.error || t('outputSettings.couldNotReadFile') }));
          return;
      }
      const parsed = parseOutputSettingsFile(result.data);
      if (!parsed.ok) {
          showFileStatus(t('outputSettings.importFailed', { error: parsed.error }));
          return;
      }
      if (outputs.length === 0) {
          showFileStatus(t('outputSettings.importNoOutputs'));
          return;
      }
      const { matched, unmatched } = matchOutputs(parsed.outputs, outputs.map((o) => o.id), outputs);
      const matchedCount = Object.keys(matched).length;
      if (matchedCount === 0) {
          showFileStatus(
              t('outputSettings.importNothingMatched', { list: unmatched.slice(0, 3).map(describeOutputKey).join(', ') }) +
              (unmatched.length > 3 ? t('outputSettings.importMore', { count: unmatched.length - 3 }) : '') + '.'
          );
          return;
      }
      const parts = [t(matchedCount === 1 ? 'outputSettings.applyOne' : 'outputSettings.applyMany', { count: matchedCount })];
      if (unmatched.length) {
          parts.push(
              '\n\n' + t(unmatched.length === 1 ? 'outputSettings.skippedOne' : 'outputSettings.skippedMany', { count: unmatched.length }) + '\n' +
              unmatched.slice(0, 5).map((k) => `  · ${describeOutputKey(k)}`).join('\n') +
              (unmatched.length > 5 ? '\n  ' + t('outputSettings.andMore', { count: unmatched.length - 5 }) : '')
          );
      }
      parts.push('\n\n' + t('outputSettings.overwriteNotice'));
      if (!window.confirm(parts.join(''))) return;

      // Merge rather than replace: outputs absent from the file are left alone.
      const next = { ...dacSettings };
      for (const [id, settings] of Object.entries(matched)) {
          const before = readPresent(id);
          next[id] = settings;
          applySettings(id, settings);
          if (!outputSettingsEqual(before, settings)) {
              pushHistory(historyFor(id), before);
          }
      }
      lastEditRef.current = { key: null, time: 0 };
      bumpHistory();
      // Persist the merged result so it survives a restart.
      api.saveDacOutputSettings?.(next);
      showFileStatus(
          t(matchedCount === 1 ? 'outputSettings.importedOne' : 'outputSettings.importedMany', { count: matchedCount }) +
          (unmatched.length ? t('outputSettings.skippedSuffix', { count: unmatched.length }) : '.')
      );
  };

  return (
    <div className="output-settings-modal-overlay">
      <div className="output-settings-modal-content">
        <div className="output-settings-header">
          <h2>{t('outputSettings.title')}</h2>
            <button className="save-btn" onClick={() => setMatrixMode((m) => !m)} title="TrueGrid 2D layout">{matrixMode ? 'List' : 'TrueGrid'}</button>
          <div className="output-settings-header-actions">
            {saveStatus && <span className="output-settings-save-status">{t('outputSettings.' + saveStatus)}</span>}
            <button className="save-btn" onClick={undo} disabled={!canUndo} title={t('outputSettings.undoTitle')}>{t('common.undo')}</button>
            <button className="save-btn" onClick={redo} disabled={!canRedo} title={t('outputSettings.redoTitle')}>{t('common.redo')}</button>
            <button className="save-btn" onClick={handleSave}>{t('outputSettings.save')}</button>
            <button className="save-btn" onClick={handleExportFile}
                title={t('outputSettings.exportTitle')}>
              {t('outputSettings.export')}
            </button>
            <button className="save-btn" onClick={handleImportFile}
                title={t('outputSettings.importTitle')}>
              {t('outputSettings.import')}
            </button>
            <button className="close-btn" onClick={onClose}>{t('common.close')}</button>
          </div>
        </div>
        {fileStatus && <div className="output-settings-file-status">{fileStatus}</div>}
        
        <div className={`output-settings-body${matrixMode ? ' matrix-layout-mode' : ''}`}>
          {matrixMode ? (
              <OutputMatrixLayout
                  outputs={outputs}
                  dacSettings={dacSettings || {}}
                  selectedOutputId={selectedOutputId}
                  onSelectOutput={(id) => setSelectedOutputId(id)}
                  onMoveOutput={(id, x, y) => { const current = (dacSettings && dacSettings[id]) || {}; applySettings(id, { ...current, matrixX: x, matrixY: y }); }}
              />
          ) : null}
          {/* Left Column: Output List */}
          <div className="output-settings-col">
            <div className="settings-group">
                <h4>{t('outputSettings.availableOutputs')}</h4>
                <ul className="dac-list">
                    {outputs.length === 0 ? <li style={{color:'#666', fontStyle:'italic'}}>{t('outputSettings.noOutputs')}</li> : null}
                    {outputs.map((out) => (
                        <li 
                            key={out.id} 
                            className={`dac-list-item ${selectedOutputId === out.id ? 'selected' : ''}`}
                            onClick={() => {
                                setSelectedOutputId(out.id);
                                setSelectedZoneIndex(null);
                            }}
                        >
                            <span style={{fontWeight:'bold', fontSize:'0.9em'}}>{out.displayName}</span>
                            <span style={{fontSize:'0.7em', color:'#888'}}>{out.ip}</span>
                        </li>
                    ))}
                </ul>
            </div>
          </div>

          {/* Middle Column: Canvas */}
          <div className="output-settings-col canvas-col">
            <div className="canvas-toolbar">
                <button className="tool-btn" onClick={handleAddZone} title={t('outputSettings.addSafetyZone')}>
					<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" className="bi bi-plus-square" viewBox="0 0 16 16">
						<path d="M14 1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1zM2 0a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2z"/>
						<path d="M8 4a.5.5 0 0 1 .5.5v3h3a.5.5 0 0 1 0 1h-3v3a.5.5 0 0 1-1 0v-3h-3a.5.5 0 0 1 0-1h3v-3A.5.5 0 0 1 8 4"/>
					</svg>
				</button>
                <button className={`tool-btn ${currentSettings.transformationEnabled ? 'active' : ''}`} onClick={() => updateCurrentSettings({ transformationEnabled: !currentSettings.transformationEnabled })} title={t('outputSettings.toggleTransformation')}>
					<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" className="bi bi-border-outer" viewBox="0 0 16 16">
						<path d="M7.5 1.906v.938h1v-.938zm0 1.875v.938h1V3.78h-1zm0 1.875v.938h1v-.938zM1.906 8.5h.938v-1h-.938zm1.875 0h.938v-1H3.78v1zm1.875 0h.938v-1h-.938zm2.813 0v-.031H8.5V7.53h-.031V7.5H7.53v.031H7.5v.938h.031V8.5zm.937 0h.938v-1h-.938zm1.875 0h.938v-1h-.938zm1.875 0h.938v-1h-.938zM7.5 9.406v.938h1v-.938zm0 1.875v.938h1v-.938zm0 1.875v.938h1v-.938z"/>
						<path d="M0 0v16h16V0zm1 1h14v14H1z"/>
					</svg>
				</button>
                <button className={`tool-btn ${currentSettings.testLineEnabled ? 'active' : ''}`} onClick={() => updateCurrentSettings({ testLineEnabled: !currentSettings.testLineEnabled })} title={t('outputSettings.toggleTestLine')}>
					<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" className="bi bi-eye" viewBox="0 0 16 16">
						<path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8M1.173 8a13 13 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5s3.879 1.168 5.168 2.457A13 13 0 0 1 14.828 8q-.086.13-.195.288c-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5s-3.879-1.168-5.168-2.457A13 13 0 0 1 1.172 8z"/>
						<path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0"/>
					</svg>
				</button>
                <button
                    className={`tool-btn ${locateStatus && locateStatus.state === 'sending' ? 'active' : ''}`}
                    onClick={handleLocateSelected}
                    disabled={!selectedOutput || (locateStatus && locateStatus.state === 'sending')}
                    title={t('outputSettings.locateHelp')}
                >
                    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16"/>
                        <path d="M8 11a3 3 0 1 1 0-6 3 3 0 0 1 0 6m0 1a4 4 0 1 0 0-8 4 4 0 0 0 0 8"/>
                        <path d="M9.5 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0"/>
                    </svg>
                </button>
                
                <span style={{width: 1, background: '#555', margin: '0 5px'}}></span>
                
                <button className={`tool-btn ${currentSettings.zoneOutlineEnabled ? 'active' : ''}`} onClick={() => updateCurrentSettings({ zoneOutlineEnabled: !currentSettings.zoneOutlineEnabled })} title={t('outputSettings.toggleZoneOutlines')}>
					<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" className="bi bi-square-dashed" viewBox="0 0 16 16">
						<path d="M5.466 1.17q.262.001.533.03h.004a1 1 0 0 1 .031.253V2.5a.5.5 0 0 1-1 0v-1a.5.5 0 0 1 .432-.33ZM7.5 1q.251.005.5.022a.5.5 0 0 1 .028.672l-.031.468a.5.5 0 0 1-1-.055v-1A.5.5 0 0 1 7.5 1ZM10.5 1.15a.5.5 0 0 1 .297.368l.03.201a.5.5 0 0 1-.97.179l-.032-.201a.5.5 0 0 1 .464-.58q.105-.006.211.033ZM15 10.5a.5.5 0 0 1-.478.5l-.371.02a.5.5 0 0 1 .044-.999l.37-.02a.5.5 0 0 1 .435.499ZM15 7.6a.5.5 0 0 1-.48.5l-.36.018a.5.5 0 0 1 .044-1l.36-.02a.5.5 0 0 1 .436.501ZM15 4.65a.5.5 0 0 1-.478.5l-.374.02a.5.5 0 0 1 .044-.998l.374-.02a.5.5 0 0 1 .434.498ZM8.5 4.5a.5.5 0 0 1 .5.5V5a.5.5 0 0 1-.969.147A.5.5 0 0 1 8 5a.5.5 0 0 1 .5-.5ZM12.5 1.7a.5.5 0 0 1 .474.615l-.38 1.751a.5.5 0 0 1-.968-.246l.38-1.75a.5.5 0 0 1 .494-.37ZM14.828 4.6a.5.5 0 0 1 .162.56l-.723 1.7a.5.5 0 0 1-.922-.388l.724-1.7a.5.5 0 0 1 .68-.246.5.5 0 0 1 .08-.057ZM14.828 7.6a.5.5 0 0 1 .16.562l-.715 1.66a.5.5 0 1 1-.924-.382l.715-1.66a.5.5 0 0 1 .599-.288.5.5 0 0 1 .165.108ZM14.828 10.6a.5.5 0 0 1 .158.565l-.697 1.62a.5.5 0 1 1-.93-.372l.698-1.62a.5.5 0 0 1 .854.135.5.5 0 0 1 .083-.327ZM12.5 14.3a.5.5 0 0 1-.46.355l-1.852.097a.5.5 0 0 1 .058-.998l1.84-.096a.5.5 0 0 1 .414.642ZM7.76 14.61a.5.5 0 0 1 .1-.95l2.006-.105a.5.5 0 0 1 .056.999l-2.006.105a.5.5 0 0 1-.156.947ZM4.5 14.7a.5.5 0 0 1-.464.33l-1.724.09a.5.5 0 0 1-.018-1l1.724-.09a.5.5 0 0 1 .486.67ZM1.5 13.82a.5.5 0 0 1-.46-.577l.216-1.73a.5.5 0 0 1 .984.176l-.18 1.44a.5.5 0 0 1-.56.69ZM1.172 7.6a.5.5 0 0 1 .503.53l-.02.4a.5.5 0 0 1-1-.053l.02-.4a.5.5 0 0 1 .497-.477ZM5.5 1.17a.5.5 0 0 1 .465.337l.088.31a.5.5 0 0 1-.94.339l-.088-.31A.5.5 0 0 1 5.5 1.17ZM10.5 14.8a.5.5 0 0 1-.465.337l-.088.31a.5.5 0 0 1-.94-.339l.088-.31a.5.5 0 0 1 .94.002ZM1.17 4.65a.5.5 0 0 1 .5-.48l.37.03a.5.5 0 0 1-.044.998l-.37-.03a.5.5 0 0 1-.456-.518ZM3.9 1.5a.5.5 0 0 1-.252.63l-.5.24a.5.5 0 0 1-.447-.894l.498-.24a.5.5 0 0 1 .401.264Z"/>
						<path d="M2 1h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1Zm0 4h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 4h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Zm4-8h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1Zm0 4h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 4h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Zm4-8h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1Zm0 4h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 4h2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z"/>
					</svg>
				</button>
                
                <span style={{width: 1, background: '#555', margin: '0 5px'}}></span>
                
                <button className={`tool-btn ${snapToGrid ? 'active' : ''}`} onClick={() => setSnapToGrid(!snapToGrid)} title={t('outputSettings.snapToGrid')}>
					<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" className="bi bi-magnet-fill" viewBox="0 0 16 16">
						<path d="M15 12h-4v3h4zM5 12H1v3h4zM0 8a8 8 0 1 1 16 0v8h-6V8a2 2 0 1 0-4 0v8H0z"/>
					</svg>
				</button>
                
                <div style={{display:'flex', alignItems:'center', gap:5, marginLeft:5}}>
                    <span style={{fontSize:10, color:'#aaa'}}>{t('outputSettings.grid')}</span>
                    <input type="number" min="5" max="100" value={gridSize} onChange={(e) => setGridSize(parseInt(e.target.value))} className="param-number-input" style={{width:40}} />
                </div>
            </div>
            <OutputCanvas 
                safetyZones={currentSettings.safetyZones}
                outputArea={currentSettings.outputArea}
                testLineY={currentSettings.testLineY}
                testLineX={currentSettings.testLineX ?? 0.5}
                testLineEnabled={currentSettings.testLineEnabled}
                verticalTestLineEnabled={currentSettings.verticalTestLineEnabled ?? false}
                transformationEnabled={currentSettings.transformationEnabled}
                transformationMode={currentSettings.transformationMode}
                flipX={currentSettings.flipX}
                flipY={currentSettings.flipY}
                onUpdateSafetyZones={handleUpdateZone}
                onUpdateOutputArea={(rect) => updateCurrentSettings({ outputArea: rect }, { duringDrag: true })}
                selectedZoneIndex={selectedZoneIndex}
                onSelectZone={setSelectedZoneIndex}
                gridSize={gridSize}
                snapToGrid={snapToGrid}
                showZoneOutlines={!!currentSettings.zoneOutlineEnabled}
                sentFramesRef={sentFramesRef}
                channelId={selectedOutputId}
                onInteractionStart={handleDragStart}
                onInteractionEnd={handleDragEnd}
            />
          </div>

          {/* Right Column: Properties */}
          <div className="output-settings-col">
             {selectedOutputId ? (
                 <>
                    <div className="settings-group">
                        <h4>{t('outputSettings.channel')}</h4>
                        <div className="control-row" style={{marginBottom: 5}}>
                            <label style={{flex: 1}}>{t('outputSettings.name')}</label>
                            <input
                                type="text"
                                className="param-text-input"
                                value={currentSettings.name || ''}
                                placeholder={(() => { const o = outputs.find(x => x.id === selectedOutputId); return o ? o.displayName : ''; })()}
                                onChange={(e) => updateCurrentSettings({ name: e.target.value })}
                                style={{ flex: 2, minWidth: 0 }}
                            />
                        </div>
                        <p className="info-text" style={{ fontSize: '9px', color: '#666', margin: '2px 0 0' }}>
                            {t('outputSettings.nameHelp')}
                        </p>
                    </div>

                    <div className="settings-group">
                        <h4>{t('outputSettings.transformation')}</h4>
                        <div className="control-row" style={{marginBottom:10}}>
                             <label style={{flex:1}}>{t('outputSettings.enableEditing')}</label>
                             <input type="checkbox" checked={currentSettings.transformationEnabled} onChange={(e) => updateCurrentSettings({ transformationEnabled: e.target.checked })} />
                        </div>
                        <div className="control-row" style={{marginBottom:10}}>
                             <label style={{flex:1}}>{t('outputSettings.flipX')}</label>
                             <input type="checkbox" checked={currentSettings.flipX || false} onChange={(e) => updateCurrentSettings({ flipX: e.target.checked })} />
                        </div>
                        <div className="control-row" style={{marginBottom:10}}>
                             <label style={{flex:1}}>{t('outputSettings.flipY')}</label>
                             <input type="checkbox" checked={currentSettings.flipY || false} onChange={(e) => updateCurrentSettings({ flipY: e.target.checked })} />
                        </div>
                        {currentSettings.transformationEnabled && (
                            <div className="control-row">
                                <label style={{flex:1}}>{t('outputSettings.mode')}</label>
                                <select 
                                    className="param-select"
                                    value={currentSettings.transformationMode} 
                                    onChange={(e) => updateCurrentSettings({ transformationMode: e.target.value })}
                                >
                                    <option value="crop">{t('outputSettings.modeCrop')}</option>
                                    <option value="scale">{t('outputSettings.modeScale')}</option>
                                </select>
                            </div>
                        )}
                    </div>

                    <div className="settings-group">
                        <h4>{t('outputSettings.timingTarget')}</h4>
                        <div className="control-row" style={{marginBottom:10}}>
                            <label style={{flex:1}}>{t('outputSettings.targetMode')}</label>
                            <select
                                className="param-select"
                                value={currentSettings.targetMode || TARGET_MODES.VAR_FPS_FIXED_PPS}
                                onChange={(e) => updateCurrentSettings({ targetMode: e.target.value })}
                            >
                                <option value={TARGET_MODES.VAR_FPS_FIXED_PPS}>{t('outputSettings.varFpsFixedPps')}</option>
                                <option value={TARGET_MODES.VAR_PPS_FIXED_FPS}>{t('outputSettings.varPpsFixedFps')}</option>
                            </select>
                        </div>
                        <div className="control-row" style={{marginBottom:10}}>
                            <label style={{flex:1}}>{t('outputSettings.hardwarePreset')}</label>
                            <select
                                className="param-select"
                                value={currentSettings.ppsPreset || DEFAULT_PRESET}
                                onChange={(e) => updateCurrentSettings({ ppsPreset: e.target.value })}
                            >
                                {PRESET_ORDER.map(p => (
                                    <option key={p.id} value={p.id}>{p.label}</option>
                                ))}
                            </select>
                        </div>
                        <p className="info-text" style={{ fontSize: '9px', color: '#666', margin: '6px 0' }}>
                            {t('outputSettings.targetPpsLine', { pps: getPreset(currentSettings.ppsPreset || DEFAULT_PRESET).targetPps.toLocaleString(), band:
                            (currentSettings.ppsPreset || DEFAULT_PRESET) === 'slow' ? '15-20k' : (currentSettings.ppsPreset || DEFAULT_PRESET) === 'fast' ? '35k+' : '25-35k' })}
                        </p>
                        <div className="control-row" style={{marginBottom:10}}>
                            <label style={{flex:1}}>{t('outputSettings.ppsOverride')}</label>
                            <input
                                type="number"
                                min="0" max="120000" step="1000"
                                value={currentSettings.ppsOverride ?? 0}
                                onChange={(e) => updateCurrentSettings({ ppsOverride: parseInt(e.target.value) || 0 })}
                                style={{ width: '85px', fontSize: '11px' }}
                            />
                        </div>
                        <div className="control-row" style={{marginBottom:10}}>
                            <label style={{flex:1}}>{t('outputSettings.targetFps')}</label>
                            <input
                                type="number"
                                min="1" max="360" step="1"
                                value={currentSettings.targetFps ?? 0}
                                onChange={(e) => updateCurrentSettings({ targetFps: parseInt(e.target.value) || 0 })}
                                style={{ width: '85px', fontSize: '11px' }}
                            />
                            <span style={{ fontSize: '9px', color: '#888' }}>{t('outputSettings.zeroUseUiRate')}</span>
                        </div>
                        <p className="info-text" style={{ fontSize: '9px', color: '#666', marginTop: '6px' }}>
                            {t('outputSettings.timingHelp')}
                        </p>
                    </div>

                    <div className="settings-group">
                        <h4>{t('outputSettings.safetyZones')}</h4>
                        <div className="control-row" style={{justifyContent: 'space-between', marginBottom: 5}}>
                            <label style={{flex:1}}>{t('outputSettings.zoneOutlines')}</label>
                            <input type="checkbox" checked={!!currentSettings.zoneOutlineEnabled} onChange={(e) => updateCurrentSettings({ zoneOutlineEnabled: e.target.checked })} title={t('outputSettings.zoneOutlinesTitle')} />
                        </div>
                        <div className="control-row" style={{justifyContent: 'space-between', marginBottom: 5}}>
                            <button className="small-btn" onClick={handleAddZone}>{t('outputSettings.addNew')}</button>
                            <button className="small-btn clear" onClick={handleClearZones}>{t('outputSettings.clearAll')}</button>
                        </div>
                        <div className="zone-list">
                            {(currentSettings.safetyZones || []).map((z, i) => (
                                <div key={i} className={`zone-item ${selectedZoneIndex === i ? 'selected' : ''}`} onClick={() => setSelectedZoneIndex(i)}>
                                    <span>{t('outputSettings.zoneN', { index: i + 1 })}</span>
                                    <button className="delete-zone-btn" onClick={(e) => {
                                        e.stopPropagation();
                                        if (selectedZoneIndex === i) setSelectedZoneIndex(null);
                                        const currentZones = Array.isArray(currentSettings.safetyZones) ? currentSettings.safetyZones : [];
                                        const nz = currentZones.filter((_, idx) => idx !== i);
                                        updateCurrentSettings({ safetyZones: nz }, { coalesce: false });
                                    }}>×</button>
                                </div>
                            ))}
                        </div>
                        {selectedZoneIndex !== null && (
                            <div style={{marginTop: 10, borderTop:'1px solid #333', paddingTop:5}}>
                                <label>{t('outputSettings.selectedZoneProperties')}</label>
                                <div style={{fontSize:'0.8em', color:'#aaa'}}>
                                    {t('outputSettings.zoneResizeHint')}
                                </div>
                            </div>
                        )}
                    </div>

                    <div className="settings-group">
                        <h4>{t('outputSettings.testOutput')}</h4>
                        <div className="control-row" style={{marginBottom:10, alignItems:'center', gap:8}}>
                            <label style={{flex:1}} title={t('outputSettings.locateHelp')}>{t('outputSettings.locate')}</label>
                            <button
                                className="tool-btn"
                                onClick={handleLocateSelected}
                                disabled={!selectedOutput || (locateStatus && locateStatus.state === 'sending')}
                                title={t('outputSettings.locateHelp')}
                                style={{ minWidth: 72, opacity: (!selectedOutput || (locateStatus && locateStatus.state === 'sending')) ? 0.6 : 1 }}
                            >
                                {locateStatus && locateStatus.state === 'sending' ? t('outputSettings.locating') : t('outputSettings.locate')}
                            </button>
                        </div>
                        {locateStatus && locateStatus.state !== 'sending' && locateStatus.message && (
                            <div style={{ marginTop: -4, marginBottom: 10, fontSize: '0.75em', color: locateStatus.state === 'error' ? '#ff8a8a' : '#8ad0a0' }}>
                                {locateStatus.message}
                            </div>
                        )}
                        <div className="control-row" style={{marginBottom:10}}>
                            <label style={{flex:1}}>{t('outputSettings.horizontalTestLine')}</label>
                             <input type="checkbox" checked={currentSettings.testLineEnabled} onChange={(e) => updateCurrentSettings({ testLineEnabled: e.target.checked })} />
                        </div>
                        {currentSettings.testLineEnabled && (
                            <div className="control-row">
                                <label>{t('outputSettings.yPosition')}</label>
                                <input 
                                    type="range" 
                                    min="0" max="1" step="0.01" 
                                    value={currentSettings.testLineY} 
                                    onChange={(e) => updateCurrentSettings({ testLineY: parseFloat(e.target.value) })} 
                                    className="param-slider"
                                />
                            </div>
                        )}
                        {currentSettings.testLineEnabled && (
                            <div className="control-row">
                                <label>{t('outputSettings.centerShiftX')}</label>
                                <input 
                                    type="range" 
                                    min="-0.1" max="0.1" step="0.001" 
                                    value={currentSettings.testLineShiftX ?? 0} 
                                    onChange={(e) => updateCurrentSettings({ testLineShiftX: parseFloat(e.target.value) })} 
                                    className="param-slider"
                                />
                                <span style={{width:42, textAlign:'right', fontSize:'0.8em', color:'#aaa'}}>{currentSettings.testLineShiftX ?? 0}</span>
                            </div>
                        )}
                        <div className="control-row" style={{marginBottom:10}}>
                            <label style={{flex:1}}>{t('outputSettings.verticalTestLine')}</label>
                             <input type="checkbox" checked={currentSettings.verticalTestLineEnabled ?? false} onChange={(e) => updateCurrentSettings({ verticalTestLineEnabled: e.target.checked })} />
                        </div>
                        {(currentSettings.verticalTestLineEnabled ?? false) && (
                            <div className="control-row">
                                <label>{t('outputSettings.xPosition')}</label>
                                <input 
                                    type="range" 
                                    min="0" max="1" step="0.01" 
                                    value={currentSettings.testLineX ?? 0.5} 
                                    onChange={(e) => updateCurrentSettings({ testLineX: parseFloat(e.target.value) })} 
                                    className="param-slider"
                                />
                            </div>
                        )}
                        {(currentSettings.verticalTestLineEnabled ?? false) && (
                            <div className="control-row">
                                <label>{t('outputSettings.centerShiftY')}</label>
                                <input 
                                    type="range" 
                                    min="-0.1" max="0.1" step="0.001" 
                                    value={currentSettings.testLineShiftY ?? 0} 
                                    onChange={(e) => updateCurrentSettings({ testLineShiftY: parseFloat(e.target.value) })} 
                                    className="param-slider"
                                />
                                <span style={{width:42, textAlign:'right', fontSize:'0.8em', color:'#aaa'}}>{currentSettings.testLineShiftY ?? 0}</span>
                            </div>
                        )}
                        <div className="control-row" style={{marginBottom:10, marginTop:5}}>
                            <label style={{flex:1}}>{t('outputSettings.endLagComp')}</label>
                            <input 
                                type="range" 
                                min="-0.1" max="0.1" step="0.001" 
                                value={currentSettings.testLineLagCompEnd !== undefined ? currentSettings.testLineLagCompEnd : (currentSettings.testLineLagComp ?? 0)} 
                                onChange={(e) => updateCurrentSettings({ testLineLagCompEnd: parseFloat(e.target.value) })} 
                                className="param-slider"
                            />
                            <span style={{width:42, textAlign:'right', fontSize:'0.8em', color:'#aaa'}}>{currentSettings.testLineLagCompEnd !== undefined ? currentSettings.testLineLagCompEnd : (currentSettings.testLineLagComp ?? 0)}</span>
                        </div>
                        <div className="control-row" style={{marginBottom:5}}>
                            <label style={{flex:1}}>{t('outputSettings.startLagComp')}</label>
                            <input 
                                type="range" 
                                min="-0.1" max="0.1" step="0.001" 
                                value={currentSettings.testLineLagCompStart ?? 0} 
                                onChange={(e) => updateCurrentSettings({ testLineLagCompStart: parseFloat(e.target.value) })} 
                                className="param-slider"
                            />
                            <span style={{width:42, textAlign:'right', fontSize:'0.8em', color:'#aaa'}}>{currentSettings.testLineLagCompStart ?? 0}</span>
                        </div>
                    </div>
                 </>
             ) : (
                 <div style={{padding:20, textAlign:'center', color:'#666'}}>{t('outputSettings.selectOutput')}</div>
             )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default OutputSettingsWindow;