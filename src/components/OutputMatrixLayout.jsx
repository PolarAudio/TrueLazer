import React, { useMemo, useState } from 'react';
import { matrixChannelSteps } from '../utils/matrixEffects';

const STORAGE_KEY = 'truelazer.matrix.groups';
const GRID_W = 1520;
const GRID_H = 660;
const GRID = 20;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const normPos = (v) => clamp(Number.isFinite(Number(v)) ? Number(v) : 0.5, 0, 1);

const loadGroups = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') || []; } catch { return []; } };
const saveGroups = (groups) => {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(groups)); } catch { }
  try { window.dispatchEvent(new CustomEvent('tl-matrix-groups-changed')); } catch { }
};

const OutputMatrixLayout = ({ outputs = [], dacSettings = {}, onMoveOutput, onSelectOutput, selectedOutputId }) => {
  const [selectedOrder, setSelectedOrder] = useState([]); // output ids in pick order
  const [groupCount, setGroupCount] = useState(1);
  const [blockSize, setBlockSize] = useState(1);
  const [wingCount, setWingCount] = useState(1);
  const [groups, setGroups] = useState(loadGroups);
  const [groupName, setGroupName] = useState('');

  const selectedOutputs = useMemo(() => selectedOrder.map((id) => outputs.find((o) => o.id === id)).filter(Boolean), [selectedOrder, outputs]);

  const posFor = (o) => {
    const s = dacSettings[o.id] || {};
    return { x: normPos(s.matrixX ?? 0.5), y: normPos(s.matrixY ?? 0.5) };
  };
  const visualization = useMemo(() => {
    const NODE_W = 92; const NODE_H = 32; const PAD = 8;
    const posById = new Map(outputs.map((o) => [o.id, { x: posFor(o).x * GRID_W, y: posFor(o).y * GRID_H }]));
    const centerOf = (o) => posById.get(o.id) || { x: 0, y: 0 };
    const rectFor = (list, kind, label) => {
      const pts = (list || []).map(centerOf);
      if (pts.length === 0) return null;
      const minX = Math.min(...pts.map((p) => p.x - NODE_W / 2));
      const maxX = Math.max(...pts.map((p) => p.x + NODE_W / 2));
      const minY = Math.min(...pts.map((p) => p.y - NODE_H / 2));
      const maxY = Math.max(...pts.map((p) => p.y + NODE_H / 2));
      return { kind, label, x: minX - PAD, y: minY - PAD, w: maxX - minX + PAD * 2, h: maxY - minY + PAD * 2 };
    };

    // Groups -> contiguous groups
    const G = Math.max(1, Math.floor(groupCount) || 1);
    const grouped = [];
    const list = selectedOutputs.slice();
    if (list.length) {
      const count = Math.min(list.length, G);
      const base = Math.floor(list.length / count); let rem = list.length % count; let idx = 0;
      for (let g = 0; g < count; g++) { const size = base + (rem > 0 ? 1 : 0); if (rem > 0) rem--; grouped.push(list.slice(idx, idx + size)); idx += size; }
    }

    const groupBoxes = [];
    const blockBoxes = [];
    const wingArrows = [];
    const B = Math.max(1, Math.floor(blockSize) || 1);
    const W = Math.max(1, Math.floor(wingCount) || 1);

    grouped.forEach((group, gi) => {
      groupBoxes.push(rectFor(group, 'group', `Group ${gi + 1}`));
      // Blocks per group
      const blocks = [];
      for (let i = 0; i < group.length; i += B) blocks.push(group.slice(i, i + B));
      blocks.forEach((block, bi) => { const r = rectFor(block, 'block', `G${gi + 1} B${bi + 1}`); if (r) blockBoxes.push(r); });

      // Wings per group, after blocks. Steps come from the same folding the
      // engine uses (matrixChannelSteps): mirrored wing partners share a
      // step, so with Wings=2 the preview draws a pairing line for each
      // shared step (ch1-ch16, ch2-ch15, ...). With Wings=1 it falls back
      // to sequential arrows along the block order.
      if (blocks.length) {
        const stepsInfo = matrixChannelSteps(list.length, { groupCount: G, blockSize: B, wingCount: W });
        const selectedIndexById = new Map(list.map((o, i) => [o.id, i]));
        const stepForOutput = (o) => {
          const idx2 = o ? selectedIndexById.get(o.id) : undefined;
          return idx2 === undefined ? 0 : (stepsInfo.steps[idx2] || 0);
        };
        if (W > 1) {
          const blocksByStep = new Map();
          blocks.forEach((block) => {
            const step = stepForOutput(block[0]);
            if (!blocksByStep.has(step)) blocksByStep.set(step, []);
            blocksByStep.get(step).push(block);
          });
          blocksByStep.forEach((stepBlocks, step) => {
            const firsts = stepBlocks
              .map((block) => block[0]).filter(Boolean)
              .sort((a, b) => (selectedIndexById.get(a.id) || 0) - (selectedIndexById.get(b.id) || 0));
            for (let i = 0; i < firsts.length - 1; i++) {
              const a = centerOf(firsts[i]); const b = centerOf(firsts[i + 1]);
              wingArrows.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, label: `S${step + 1}`, key: `${gi}-pair-${step}-${i}` });
            }
          });
        } else {
          const orderedOutputs = blocks.map((block) => block[0]).filter(Boolean);
          for (let i = 0; i < orderedOutputs.length - 1; i++) {
            const a = centerOf(orderedOutputs[i]); const b = centerOf(orderedOutputs[i + 1]);
            wingArrows.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, label: `S${i + 1}`, key: `${gi}-seq-${i}` });
          }
        }
      }
    });
    return { groupBoxes: groupBoxes.filter(Boolean), blockBoxes, wingArrows };
  }, [outputs, selectedOutputs, groupCount, blockSize, wingCount, dacSettings]);

  const onPointerDown = (e, o) => {
    e.preventDefault(); e.stopPropagation();
    onSelectOutput?.(o.id);
    const rect = e.currentTarget.parentElement.getBoundingClientRect();
    const startX = e.clientX; const startY = e.clientY;
    const orig = posFor(o);
    const move = (ev) => {
      const dx = (ev.clientX - startX) / rect.width;
      const dy = (ev.clientY - startY) / rect.height;
      let x = clamp(orig.x + dx, 0, 1); let y = clamp(orig.y + dy, 0, 1);
      // snap to grid
      x = clamp(Math.round((x * GRID_W) / GRID) * GRID / GRID_W, 0, 1);
      y = clamp(Math.round((y * GRID_H) / GRID) * GRID / GRID_H, 0, 1);
      onMoveOutput?.(o.id, x, y);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  const toggleSelected = (o) => {
    onSelectOutput?.(o.id);
    setSelectedOrder((cur) => cur.includes(o.id) ? cur.filter((id) => id !== o.id) : [...cur, o.id]);
  };

  const saveCurrentGroup = () => {
    if (!groupName.trim()) return;
    const group = { name: groupName.trim(), outputs: selectedOrder, groupCount, blockSize, wingCount };
    const next = [...groups.filter((g) => g.name !== group.name), group];
    setGroups(next); saveGroups(next); setGroupName('');
  };
  const applyGroup = (name) => {
    const g = groups.find((x) => x.name === name); if (!g) return;
    setSelectedOrder((g.outputs || []).filter((id) => outputs.some((o) => o.id === id)));
    setGroupCount(g.groupCount || 1); setBlockSize(g.blockSize || 1); setWingCount(g.wingCount || 1);
  };
  const removeGroup = (name) => { const next = groups.filter((g) => g.name !== name); setGroups(next); saveGroups(next); };

  return (
    <div className="output-matrix-layout">
      <div className="output-matrix-toolbar">
        <label>Groups <input type="number" min={1} value={groupCount} onChange={(e) => setGroupCount(Math.max(1, Number(e.target.value) || 1))} /></label>
        <label>Blocks <input type="number" min={1} value={blockSize} onChange={(e) => setBlockSize(Math.max(1, Number(e.target.value) || 1))} /></label>
        <label>Wings <input type="number" min={1} value={wingCount} onChange={(e) => setWingCount(Math.max(1, Number(e.target.value) || 1))} /></label>

      </div>

      <div className="output-matrix-grid" style={{ width: GRID_W, height: GRID_H, backgroundSize: `${GRID}px ${GRID}px`, position: 'relative' }}>
        {outputs.map((o, i) => {
          const p = posFor(o);
          const orderIndex = selectedOrder.indexOf(o.id);
          return (
            <button key={o.id} className={`output-matrix-node${orderIndex >= 0 ? ' selected' : ''}${selectedOutputId === o.id ? ' active' : ''}`} style={{ left: p.x * GRID_W, top: p.y * GRID_H }} onPointerDown={(e) => onPointerDown(e, o)} onClick={(e) => { e.stopPropagation(); toggleSelected(o); }} title={o.displayName}>
              {orderIndex >= 0 && <span className="output-matrix-order">{orderIndex + 1}</span>}
              <span className="output-matrix-name">{o.displayName || `CH ${i + 1}`}</span>
              <span className="output-matrix-sub">{o.id}</span>
            </button>
          );
        })}
        <svg className="output-matrix-overlay" width={GRID_W} height={GRID_H} viewBox={`0 0 ${GRID_W} ${GRID_H}`} aria-hidden="true">
          <defs>
            <marker id="matrixArrowhead" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto" markerUnits="strokeWidth">
              <path d="M0,0 L6,3 L0,6 Z" fill="#4de1ff" />
            </marker>
          </defs>
          {visualization.groupBoxes.length > 1 && visualization.groupBoxes.map((r, i) => (
            <g key={`g${i}`} className="output-matrix-group-box">
              <rect x={r.x} y={r.y} width={r.w} height={r.h} />
              <text x={r.x + 4} y={r.y + 10}>{r.label}</text>
            </g>
          ))}
          {visualization.blockBoxes.length > 1 && visualization.blockBoxes.map((r, i) => (
            <g key={`b${i}`} className="output-matrix-block-box">
              <rect x={r.x + 3} y={r.y + 3} width={Math.max(0, r.w - 6)} height={Math.max(0, r.h - 6)} />
              <text x={r.x + 6} y={r.y + r.h - 5}>{r.label}</text>
            </g>
          ))}
          {visualization.wingArrows.map((a) => (
            <g key={a.key} className="output-matrix-wing">
              <line x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} markerEnd="url(#matrixArrowhead)" />
              <text x={(a.x1 + a.x2) / 2 + 3} y={(a.y1 + a.y2) / 2 - 3}>{a.label}</text>
            </g>
          ))}
        </svg>
      </div>

      <div className="output-matrix-save">
        <input value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="Group name" />
        <button className="small-btn" onClick={saveCurrentGroup}>Save Group</button>
      </div>
      {groups.length > 0 && <div className="output-matrix-groups">
        {groups.map((g) => <span key={g.name}><button className="small-btn" onClick={() => applyGroup(g.name)}>{g.name}</button><button className="small-btn" onClick={() => removeGroup(g.name)}>×</button></span>)}
      </div>}
      <div className="output-matrix-preview"><b>Ordered</b> Groups→Blocks→Wings per group · {visualization.groupBoxes.length} groups · {selectedOrder.length} outputs</div>
    </div>
  );
};

export default OutputMatrixLayout;
