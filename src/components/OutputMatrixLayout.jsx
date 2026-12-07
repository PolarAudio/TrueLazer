import React, { useMemo, useState } from 'react';
import { matrixOrder } from '../utils/matrixEffects';

const STORAGE_KEY = 'truelazer.matrix.groups';
const GRID_W = 520;
const GRID_H = 360;
const GRID = 20;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const normPos = (v) => clamp(Number.isFinite(Number(v)) ? Number(v) : 0.5, 0, 1);

const loadGroups = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') || []; } catch { return []; } };
const saveGroups = (groups) => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(groups)); } catch {} };

const OutputMatrixLayout = ({ outputs = [], dacSettings = {}, onMoveOutput, onSelectOutput, selectedOutputId }) => {
  const [selectedOrder, setSelectedOrder] = useState([]); // output ids in pick order
  const [direction, setDirection] = useState('L->R');
  const [groupCount, setGroupCount] = useState(1);
  const [blockSize, setBlockSize] = useState(1);
  const [wingCount, setWingCount] = useState(1);
  const [groups, setGroups] = useState(loadGroups);
  const [groupName, setGroupName] = useState('');

  const selectedOutputs = useMemo(() => selectedOrder.map((id) => outputs.find((o) => o.id === id)).filter(Boolean), [selectedOrder, outputs]);
  const orderedPreview = useMemo(() => matrixOrder(selectedOutputs, { groupCount, blockSize, wingCount }), [selectedOutputs, groupCount, blockSize, wingCount]);

  const posFor = (o) => {
    const s = dacSettings[o.id] || {};
    return { x: normPos(s.matrixX ?? 0.5), y: normPos(s.matrixY ?? 0.5) };
  };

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
    const group = { name: groupName.trim(), outputs: selectedOrder, direction, groupCount, blockSize, wingCount };
    const next = [...groups.filter((g) => g.name !== group.name), group];
    setGroups(next); saveGroups(next); setGroupName('');
  };
  const applyGroup = (name) => {
    const g = groups.find((x) => x.name === name); if (!g) return;
    setSelectedOrder((g.outputs || []).filter((id) => outputs.some((o) => o.id === id)));
    setDirection(g.direction || 'L->R');
    setGroupCount(g.groupCount || 1); setBlockSize(g.blockSize || 1); setWingCount(g.wingCount || 1);
  };
  const removeGroup = (name) => { const next = groups.filter((g) => g.name !== name); setGroups(next); saveGroups(next); };

  return (
    <div className="output-matrix-layout">
      <div className="output-matrix-toolbar">
        <label>Groups <input type="number" min={1} value={groupCount} onChange={(e) => setGroupCount(Math.max(1, Number(e.target.value) || 1))} /></label>
        <label>Blocks <input type="number" min={1} value={blockSize} onChange={(e) => setBlockSize(Math.max(1, Number(e.target.value) || 1))} /></label>
        <label>Wings <input type="number" min={1} value={wingCount} onChange={(e) => setWingCount(Math.max(1, Number(e.target.value) || 1))} /></label>
        <label>Direction
          <select value={direction} onChange={(e) => setDirection(e.target.value)}>
            <option>L->R</option><option>R->L</option><option>Center-Out</option><option>Out-In</option><option>Forward</option><option>Backward</option>
          </select>
        </label>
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
      </div>

      <div className="output-matrix-save">
        <input value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="Group name" />
        <button className="small-btn" onClick={saveCurrentGroup}>Save Group</button>
      </div>
      {groups.length > 0 && <div className="output-matrix-groups">
        {groups.map((g) => <span key={g.name}><button className="small-btn" onClick={() => applyGroup(g.name)}>{g.name}</button><button className="small-btn" onClick={() => removeGroup(g.name)}>×</button></span>)}
      </div>}
      <div className="output-matrix-preview"><b>Ordered</b> Groups→Blocks→Wings · per group · {orderedPreview.length} groups · {selectedOrder.length} outputs</div>
    </div>
  );
};

export default OutputMatrixLayout;
