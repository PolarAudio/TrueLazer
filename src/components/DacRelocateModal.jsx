import React, { useEffect, useMemo, useState } from 'react';
import { flattenDiscoveredOutputs, suggestDacMatch, remapDac, dacKey } from '../utils/dacRelocate';

// Explicit-apply channel relocate/re-map wizard (IDN/DAC network change).
// Saved assignments are not auto-saved; user chooses replacements then Apply.
const DacRelocateModal = ({ show, savedDacs = [], discoveredDacs = [], onApply, onClose }) => {
  const discovered = useMemo(() => flattenDiscoveredOutputs(discoveredDacs), [discoveredDacs]);
  const [choices, setChoices] = useState({}); // savedKey -> chosen discovered key

  useEffect(() => {
    if (show) setChoices({});
  }, [show]);

  const rows = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const saved of (savedDacs || [])) {
      if (!saved) continue;
      const savedKey = `${saved.ip || ''}:${saved.channel ?? saved.serviceID ?? 0}`;
      if (seen.has(savedKey)) continue;
      seen.add(savedKey);
      const suggestion = suggestDacMatch(saved, discovered);
      const autoKey = suggestion.match ? `${suggestion.match.ip}:${suggestion.match.channel}` : '';
      out.push({ saved, savedKey, suggestion, autoKey });
    }
    return out;
  }, [savedDacs, discovered]);

  if (!show) return null;

  const discoveredKey = (d) => `${d.ip}:${d.channel}`;
  const selectedFor = (row) => choices[row.savedKey] ?? row.autoKey;

  const apply = () => {
    const remap = rows.map((row) => {
      const targetKey = selectedFor(row);
      const replacement = discovered.find((d) => discoveredKey(d) === targetKey) || null;
      return {
        savedKey: row.savedKey,
        remapped: replacement ? remapDac(row.saved, replacement) : row.saved,
        replacement,
        oldDacOutputKey: row.savedKey,
        newDacOutputKey: replacement ? dacKey(replacement.ip, replacement.channel) : null,
        matched: !!replacement,
      };
    });
    onApply?.(remap); // explicit apply; caller saves
  };

  return (
    <div className="modal-overlay" style={{ zIndex: 1200 }} onClick={onClose}>
      <div className="modal-content" style={{ width: 820, maxWidth: '92vw', maxHeight: '85vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Relocate / Re-map Channels</h3>
          <button className="close-btn" onClick={onClose}>X</button>
        </div>
        <div className="modal-body" style={{ overflowY: 'auto', flex: 1 }}>
          <p style={{ color: '#ccc', fontSize: 12, marginTop: 0 }}>
            Network/IP changes are not trusted. Suggested matches use DAC type + name + channel name, with channel id/name fallback. Review and Apply explicitly.
          </p>
          {rows.length === 0 ? (
            <div style={{ color: '#aaa', fontSize: 12, padding: '12px 0' }}>No saved DAC assignments found in this project.</div>
          ) : (
            <table style={{ width: '100%', fontSize: 11, borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: '4px' }}>Saved</th>
                  <th style={{ padding: '4px' }}></th>
                  <th style={{ textAlign: 'left', padding: '4px' }}>Discovered replacement</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const saved = row.saved;
                  const selected = selectedFor(row);
                  return (
                    <tr key={row.savedKey} style={{ borderTop: '1px solid #444' }}>
                      <td style={{ padding: 4, verticalAlign: 'top' }}>
                        <div><b>{saved.hostName || saved.name || saved.label || saved.ip}</b></div>
                        <div style={{ color: '#888' }}>{saved.type || 'idn'} / {saved.ip} / ch {saved.channel ?? saved.serviceID ?? 0}</div>
                        <div style={{ color: '#888' }}>{saved.channelName || saved.label || saved.name || ''}</div>
                      </td>
                      <td style={{ padding: '4px 8px', color: '#888', verticalAlign: 'top' }}>-&gt;</td>
                      <td style={{ padding: 4, verticalAlign: 'top' }}>
                        <select value={selected} onChange={(e) => setChoices((c) => ({ ...c, [row.savedKey]: e.target.value }))} style={{ width: '100%' }}>
                          <option value="">-- leave unmatched --</option>
                          {discovered.map((d) => (
                            <option key={discoveredKey(d)} value={discoveredKey(d)}>
                              {d.hostName || d.name || d.ip} / {d.type || 'idn'} / {d.ip} / ch {d.channel}{d.channelName ? ` - ${d.channelName}` : ''}
                            </option>
                          ))}
                        </select>
                        {row.suggestion.match && <div style={{ color: row.suggestion.confident ? '#4de1ff' : '#aaa', marginTop: 2 }}>suggested (score {row.suggestion.score})</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <div style={{ padding: 10, display: 'flex', justifyContent: 'flex-end', gap: 8, borderTop: '1px solid #444' }}>
          <button className="small-btn" onClick={onClose}>Cancel</button>
          <button className="small-btn" onClick={apply} disabled={rows.length === 0}>Apply (explicit)</button>
        </div>
      </div>
      <style>{`
        .modal-overlay {
          position: fixed;
          top: 0; left: 0; right: 0; bottom: 0;
          background: rgba(0, 0, 0, 0.7);
          display: flex;
          justify-content: center;
          align-items: center;
          z-index: 10000;
        }
        .modal-content {
          background: #222;
          color: white;
          border-radius: 8px;
          border: 1px solid #444;
          box-shadow: 0 10px 40px rgba(0,0,0,0.5);
        }
        .modal-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 10px 14px;
          border-bottom: 1px solid #444;
        }
        .modal-header h3 { margin: 0; font-size: 14px; }
        .close-btn {
          background: transparent;
          border: 1px solid #555;
          color: #ddd;
          width: 28px;
          height: 28px;
          border-radius: 4px;
          cursor: pointer;
        }
        .modal-body { padding: 12px 14px; }
      `}</style>
    </div>
  );
};

export default DacRelocateModal;
