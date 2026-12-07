import React, { useMemo, useState } from 'react';
import { flattenDiscoveredOutputs, suggestDacMatch, remapDac, dacKey } from '../utils/dacRelocate';

// Explicit-apply channel relocate/re-map wizard (IDN/DAC network change).
// Saved assignments are not auto-saved; user chooses replacements then Apply.
const DacRelocateModal = ({ show, savedDacs = [], discoveredDacs = [], onApply, onClose }) => {
  const discovered = useMemo(() => flattenDiscoveredOutputs(discoveredDacs), [discoveredDacs]);
  const [choices, setChoices] = useState({}); // savedKey -> chosen discovered key

  const rows = useMemo(() => (savedDacs || []).map((saved, idx) => {
    const savedKey = `${saved.ip || ''}:${saved.channel ?? saved.serviceID ?? 0}`;
    const suggestion = suggestDacMatch(saved, discovered);
    const autoKey = suggestion.match ? `${suggestion.match.ip}:${suggestion.match.channel}` : '';
    return { saved, idx, savedKey, suggestion, autoKey };
  }), [savedDacs, discovered]);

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
    <div className="modal-overlay" onClick={(e) => e.stopPropagation()}>
      <div className="modal-content" style={{ width: 760, maxHeight: '85vh', display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <h3>Relocate / Re-map Channels</h3>
          <button className="close-btn" onClick={onClose}>×</button>
        </div>
        <div className="modal-body" style={{ overflowY: 'auto', flex: 1 }}>
          <p style={{ color: '#ccc', fontSize: 12 }}>
            Network/IP changes are not trusted. Suggested matches use DAC type + name + channel name, with channel id/name fallback. Review and Apply explicitly.
          </p>
          <table style={{ width: '100%', fontSize: 11, borderCollapse: 'collapse' }}>
            <thead><tr><th>Saved</th><th>→</th><th>Discovered replacement</th></tr></thead>
            <tbody>
              {rows.map((row) => {
                const saved = row.saved;
                const selected = selectedFor(row);
                return (
                  <tr key={row.savedKey + row.idx} style={{ borderTop: '1px solid #444' }}>
                    <td style={{ padding: 4 }}>
                      <div><b>{saved.hostName || saved.name || saved.label || saved.ip}</b></div>
                      <div style={{ color: '#888' }}>{saved.type || 'idn'} · {saved.ip} · ch {saved.channel ?? saved.serviceID ?? 0}</div>
                      <div style={{ color: '#888' }}>{saved.channelName || saved.label || saved.name || ''}</div>
                    </td>
                    <td>→</td>
                    <td style={{ padding: 4 }}>
                      <select value={selected} onChange={(e) => setChoices((c) => ({ ...c, [row.savedKey]: e.target.value }))} style={{ width: '100%' }}>
                        <option value="">— leave unmatched —</option>
                        {discovered.map((d) => (
                          <option key={discoveredKey(d)} value={discoveredKey(d)}>
                            {d.hostName || d.name || d.ip} · {d.type || 'idn'} · {d.ip} · ch {d.channel}{d.channelName ? ` · ${d.channelName}` : ''}
                          </option>
                        ))}
                      </select>
                      {row.suggestion.match && <div style={{ color: row.suggestion.confident ? '#4de1ff' : '#aaa' }}>suggested (score {row.suggestion.score})</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div style={{ padding: 10, display: 'flex', justifyContent: 'flex-end', gap: 8, borderTop: '1px solid #444' }}>
          <button className="small-btn" onClick={onClose}>Cancel</button>
          <button className="small-btn" onClick={apply}>Apply (explicit)</button>
        </div>
      </div>
    </div>
  );
};

export default DacRelocateModal;
