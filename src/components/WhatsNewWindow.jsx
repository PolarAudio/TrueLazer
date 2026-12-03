import React from 'react';
import { WHATS_NEW } from '../data/whatsNew';

const WhatsNewWindow = ({ show, onClose, version }) => {
  if (!show) return null;

  const entries = version
    ? (WHATS_NEW.filter((e) => e.version === version).length ? WHATS_NEW.filter((e) => e.version === version) : WHATS_NEW.slice(0, 1))
    : WHATS_NEW.slice(0, 1);

  return (
    <div className="modal-overlay">
      <div className="modal-content whats-new-window" style={{ minWidth: '560px', maxWidth: '760px' }}>
        <div className="modal-header">
          <h3 style={{ margin: 0, fontSize: '15px' }}>What&apos;s New</h3>
          <button className="close-btn" onClick={onClose}>×</button>
        </div>
        <div className="modal-body" style={{ maxHeight: '70vh', overflowY: 'auto', padding: '20px' }}>
          {entries.map((entry) => (
            <div key={entry.version} style={{ marginBottom: '24px' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '10px', marginBottom: '12px' }}>
                <h4 style={{ margin: 0, fontSize: '16px', color: '#fff' }}>{entry.title || entry.version}</h4>
                <span style={{ fontSize: '12px', color: '#9aa0a6' }}>{entry.date}</span>
                <span style={{ fontSize: '11px', color: '#8ab4f8', fontFamily: 'monospace' }}>{entry.version}</span>
              </div>
              {(entry.sections || []).map((section) => (
                <div key={section.title} style={{ marginBottom: '14px' }}>
                  <div style={{
                    fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.08em',
                    color: '#80868b', marginBottom: '6px', borderBottom: '1px solid #3a3a3a', paddingBottom: '4px',
                  }}>
                    {section.title}
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '18px', color: '#e8eaed' }}>
                    {(section.items || []).map((item, i) => (
                      <li key={i} style={{ marginBottom: '6px', lineHeight: 1.45, fontSize: '13px' }}>{item}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
          <div style={{ fontSize: '11px', color: '#80868b', marginTop: '8px', borderTop: '1px solid #333', paddingTop: '10px' }}>
            To update this list for future releases, edit <code style={{ color: '#8ab4f8' }}>src/data/whatsNew.js</code>.
          </div>
        </div>
      </div>
      <style>{`
        .modal-overlay {
          position: fixed; top: 0; left: 0; right: 0; bottom: 0;
          background: rgba(0,0,0,0.7); display: flex; justify-content: center; align-items: center; z-index: 10000;
        }
        .modal-content {
          background: #222; color: white; border-radius: 8px; border: 1px solid #444;
          padding: 0; overflow: hidden; box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }
        .modal-header {
          background: #333; padding: 10px 15px; display: flex; justify-content: space-between; align-items: center;
        }
        .close-btn { background: none; border: none; color: #888; font-size: 24px; cursor: pointer; }
        .close-btn:hover { color: white; }
      `}</style>
    </div>
  );
};

export default WhatsNewWindow;
