import React, { useMemo, useRef, useState } from 'react';
import {
  DEFAULT_ENVELOPE_SNAP,
  ENVELOPE_CURVE_TYPES,
  ENVELOPE_EASINGS,
  ENVELOPE_PRESETS,
  clamp01,
  normalizeEnvelopeKeyframes,
  snapPhase,
  evaluateEnvelope,
} from '../utils/envelopeCurve';

// Focused envelope editor for parameter speed-sync (not ShapeBuilder ADSR).
// Double-click line to add; double-click point to remove; drag; arrows + Shift; numeric X/Y.
const W = 240;
const H = 110;

const ParameterEnvelopeEditor = ({ envelope, onChange }) => {
  const env = envelope || {};
  const keyframes = useMemo(() => normalizeEnvelopeKeyframes(env.keyframes || env.points), [env.keyframes, env.points]);
  const snap = env.snap ?? DEFAULT_ENVELOPE_SNAP;
  const svgRef = useRef(null);
  const dragRef = useRef(null);
  const [selected, setSelected] = useState(0);

  const emit = (next) => onChange?.({ ...env, ...next });
  const setKeyframes = (next) => emit({ keyframes: next.sort((a, b) => a.phase - b.phase) });

  const snapP = (p) => snapPhase(p, snap);

  const pointXY = (k) => ({ x: k.phase * W, y: (1 - k.value) * H });

  const normCoords = (clientX, clientY) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { phase: 0, value: 0 };
    const phase = clamp01((clientX - rect.left) / rect.width);
    const value = clamp01(1 - (clientY - rect.top) / rect.height);
    return { phase: snapP(phase), value };
  };

  const updateKeyframe = (index, patch) => {
    const next = keyframes.map((k, i) => (i === index ? { ...k, ...patch } : k));
    setKeyframes(next);
  };

  const removeKeyframe = (index) => {
    if (keyframes.length <= 2) return; // keep at least 2
    const next = keyframes.filter((_, i) => i !== index);
    setKeyframes(next);
    setSelected(Math.max(0, Math.min(selected, next.length - 1)));
  };

  const addKeyframeAt = (clientX, clientY) => {
    const { phase, value } = normCoords(clientX, clientY);
    // don't add on top of an existing point
    if (keyframes.some((k) => Math.abs(k.phase - phase) < 0.02)) return;
    const next = [...keyframes, { phase, value, curve: 'linear', ease: 'inout' }].sort((a, b) => a.phase - b.phase);
    setKeyframes(next);
    setSelected(next.findIndex((k) => k.phase === phase && k.value === value));
  };

  const onPointerDownPoint = (e, index) => {
    e.stopPropagation();
    e.preventDefault();
    dragRef.current = index;
    setSelected(index);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e) => {
    const idx = dragRef.current;
    if (idx == null) return;
    const { phase, value } = normCoords(e.clientX, e.clientY);
    const sorted = keyframes.map((k, i) => (i === idx ? { ...k, phase, value } : k)).sort((a, b) => a.phase - b.phase);
    // recompute selected after sort
    const newIdx = sorted.findIndex((k) => k.phase === phase && k.value === value && k.curve === keyframes[idx].curve);
    setKeyframes(sorted);
    setSelected(newIdx >= 0 ? newIdx : idx);
    dragRef.current = newIdx >= 0 ? newIdx : idx;
  };

  const onPointerUp = () => { dragRef.current = null; };

  const nudge = (index, dPhase, dValue, shift) => {
    const k = keyframes[index];
    if (!k) return;
    const stepP = shift ? 0.1 : 0.01;
    const stepV = shift ? 0.1 : 0.01;
    const snappedPhase = snap === 'off' ? clamp01(k.phase + dPhase * stepP) : snapP(clamp01(k.phase + dPhase * stepP));
    updateKeyframe(index, { phase: snappedPhase, value: clamp01(k.value + dValue * stepV) });
  };

  const onKeyDown = (e) => {
    const k = keyframes[selected];
    if (!k) return;
    const shift = e.shiftKey;
    let handled = true;
    if (e.key === 'ArrowLeft') nudge(selected, -1, 0, shift);
    else if (e.key === 'ArrowRight') nudge(selected, 1, 0, shift);
    else if (e.key === 'ArrowUp') nudge(selected, 0, 1, shift);
    else if (e.key === 'ArrowDown') nudge(selected, 0, -1, shift);
    else handled = false;
    if (handled) e.preventDefault();
  };

  const samples = useMemo(() => {
    const pts = [];
    const N = 96;
    for (let i = 0; i <= N; i++) {
      const p = i / N;
      const v = evaluateEnvelope({ keyframes }, p);
      pts.push(`${p * W},${(1 - v) * H}`);
    }
    return pts.join(' ');
  }, [keyframes]);

  const sel = keyframes[selected] || keyframes[0];

  return (
    <div className="param-envelope-editor" style={{ marginTop: 6, padding: 6, background: 'rgba(0,0,0,0.25)', borderRadius: 4 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
        <label style={{ fontSize: 10, color: '#aaa' }}>Preset</label>
        <select
          value={env.preset || ''}
          onChange={(e) => {
            const preset = ENVELOPE_PRESETS.find((p) => p.id === e.target.value);
            if (!preset) { emit({ preset: '' }); return; }
            emit({ preset: preset.id, snap: preset.snap || snap, keyframes: preset.keyframes });
            setSelected(0);
          }}
          style={{ fontSize: 10, background: '#333', border: '1px solid #555', color: 'white', flex: 1 }}
        >
          <option value="">—</option>
          {ENVELOPE_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>

        <label style={{ fontSize: 10, color: '#aaa' }}>Snap</label>
        <select
          value={snap}
          onChange={(e) => emit({ snap: e.target.value })}
          style={{ fontSize: 10, background: '#333', border: '1px solid #555', color: 'white' }}
        >
          <option value="off">Off</option>
          <option value="4/4">4/4</option>
          <option value="1/4">1/4</option>
          <option value="1/2">1/2</option>
          <option value="1">1</option>
          <option value="bar">Bar</option>
        </select>
      </div>

      <svg
        ref={svgRef}
        width="100%"
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        tabIndex={0}
        onDoubleClick={(e) => { e.stopPropagation(); addKeyframeAt(e.clientX, e.clientY); }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
        onKeyDown={onKeyDown}
        style={{ display: 'block', width: '100%', height: H, background: '#151515', border: '1px solid #333', borderRadius: 4, cursor: 'crosshair', touchAction: 'none' }}
      >
        {/* grid */}
        {[0.25, 0.5, 0.75].map((x) => <line key={`gx${x}`} x1={x * W} y1={0} x2={x * W} y2={H} stroke="#2a2a2a" strokeWidth={1} />)}
        {[0.25, 0.5, 0.75].map((y) => <line key={`gy${y}`} x1={0} y1={y * H} x2={W} y2={y * H} stroke="#2a2a2a" strokeWidth={1} />)}
        <line x1={0} y1={H / 2} x2={W} y2={H / 2} stroke="#3a3a3a" strokeWidth={1} />
        <polyline points={samples} fill="none" stroke="var(--theme-color)" strokeWidth={1.5} />
        {keyframes.map((k, i) => {
          const { x, y } = pointXY(k);
          return (
            <circle
              key={`${k.phase}-${k.value}-${i}`}
              cx={x}
              cy={y}
              r={i === selected ? 5 : 4}
              fill={i === 0 || i === keyframes.length - 1 ? '#4de1ff' : 'var(--theme-color)'}
              stroke="#000"
              strokeWidth={1}
              style={{ cursor: 'pointer' }}
              onPointerDown={(e) => onPointerDownPoint(e, i)}
              onDoubleClick={(e) => { e.stopPropagation(); removeKeyframe(i); }}
            />
          );
        })}
      </svg>

      {/* selected keyframe numeric + curve */}
      {sel && (
        <div style={{ marginTop: 6, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, fontSize: 10 }}>
          <label style={{ color: '#aaa', display: 'flex', alignItems: 'center', gap: 4 }}>
            Phase
            <input
              type="number"
              step={snap === 'off' ? 0.01 : 0.05}
              min={0}
              max={1}
              value={sel.phase}
              onChange={(e) => updateKeyframe(selected, { phase: snapP(Number(e.target.value) || 0) })}
              style={{ width: '100%', fontSize: 10, background: '#333', border: '1px solid #555', color: 'white' }}
            />
          </label>
          <label style={{ color: '#aaa', display: 'flex', alignItems: 'center', gap: 4 }}>
            Value
            <input
              type="number"
              step={0.01}
              min={0}
              max={1}
              value={sel.value}
              onChange={(e) => updateKeyframe(selected, { value: clamp01(Number(e.target.value) || 0) })}
              style={{ width: '100%', fontSize: 10, background: '#333', border: '1px solid #555', color: 'white' }}
            />
          </label>
          <label style={{ color: '#aaa', display: 'flex', alignItems: 'center', gap: 4 }}>
            Curve
            <select
              value={sel.curve}
              onChange={(e) => updateKeyframe(selected, { curve: e.target.value })}
              style={{ width: '100%', fontSize: 10, background: '#333', border: '1px solid #555', color: 'white' }}
            >
              {ENVELOPE_CURVE_TYPES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label style={{ color: '#aaa', display: 'flex', alignItems: 'center', gap: 4 }}>
            Ease
            <select
              value={sel.ease}
              onChange={(e) => updateKeyframe(selected, { ease: e.target.value })}
              style={{ width: '100%', fontSize: 10, background: '#333', border: '1px solid #555', color: 'white' }}
            >
              {ENVELOPE_EASINGS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        </div>
      )}

      <div style={{ marginTop: 4, fontSize: 9, color: '#777' }}>
        Double-click line to add · double-click point to remove · arrows + Shift · clamped 0–1
      </div>
    </div>
  );
};

export default ParameterEnvelopeEditor;
