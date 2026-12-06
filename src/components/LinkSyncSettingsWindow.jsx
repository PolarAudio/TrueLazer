import React from 'react';
import { formatClock } from '../utils/djLinkTracks';
import { useTranslation } from '../i18n';

const LinkSyncSettingsWindow = ({
  show,
  onClose,
  onUpdateSettings,
  bpmSource = 'prolink',
  onBpmSourceChange,
  djLinkTransport = { enabled: false, blockedDecks: [] },
  onDjLinkTransportChange,
  djLinkDecks = [],
  djLinkLinkedCountForDeck,
}) => {
  const { t } = useTranslation();
  // Default settings if none stored yet
  const defaultSettings = {
    syncProtocol: 'none',
    isSyncing: false,
  };
  // NOTE: every hook below must run on EVERY render, including when hidden.
  // App.jsx mounts this component permanently and toggles `show`, so an early
  // `return null` above the hooks would make the hook count go 0 -> 6 on open
  // and React would throw "Rendered more hooks than during the previous render".
  // The guard is therefore placed after the last hook, below.
  const [settings, setSettings] = React.useState(() => {
    try {
      const stored = window.electronAPI && window.electronAPI.getLinkSyncSettings
        ? window.electronAPI.getLinkSyncSettings()
        : null;
      return stored || defaultSettings;
    } catch {
      return defaultSettings;
    }
  });
  const [prolinkSettings, setProlinkSettings] = React.useState({ enabled: false, deviceId: '', selectedDevice: '', bpmSource: 'prolink' });
  const [prolinkStatus, setProlinkStatus] = React.useState({ started: false, activeDeviceId: '', deviceCount: 0, networkConnected: false });
  const [stagelinqSettings, setStagelinqSettings] = React.useState({ enabled: false, deviceId: '', selectedDevice: '', bpmSource: 'stagelinq' });
  const [stagelinqStatus, setStagelinqStatus] = React.useState({ started: false, activeDeckId: '', deckCount: 0, networkConnected: false });
  const [abletonlinkSettings, setAbletonlinkSettings] = React.useState({ enabled: false, quantum: 4, startStopSync: true });
  const [abletonlinkStatus, setAbletonlinkStatus] = React.useState({ enabled: false, bpm: 120, peers: 0, playing: false, beat: 0, phase: 0, quantum: 4 });

  React.useEffect(() => {
    if (window.electronAPI && window.electronAPI.getProlinkSettings) {
      window.electronAPI.getProlinkSettings().then(setProlinkSettings).catch(() => {});
    }
    if (window.electronAPI && window.electronAPI.getProlinkStatus) {
      window.electronAPI.getProlinkStatus().then(setProlinkStatus).catch(() => {});
    }
    if (window.electronAPI && window.electronAPI.getStagelinqSettings) {
      window.electronAPI.getStagelinqSettings().then(setStagelinqSettings).catch(() => {});
    }
    if (window.electronAPI && window.electronAPI.getStagelinqStatus) {
      window.electronAPI.getStagelinqStatus().then(setStagelinqStatus).catch(() => {});
    }
    if (window.electronAPI && window.electronAPI.getAbletonLinkSettings) {
      window.electronAPI.getAbletonLinkSettings().then(setAbletonlinkSettings).catch(() => {});
    }
    if (window.electronAPI && window.electronAPI.getAbletonLinkStatus) {
      window.electronAPI.getAbletonLinkStatus().then(setAbletonlinkStatus).catch(() => {});
    }
    let offProlink = null;
    if (window.electronAPI && window.electronAPI.onProlinkManagerStatus) {
      offProlink = window.electronAPI.onProlinkManagerStatus((st) => {
        if (st) setProlinkStatus(st);
      });
    }
    let offStagelinq = null;
    if (window.electronAPI && window.electronAPI.onStagelinqManagerStatus) {
      offStagelinq = window.electronAPI.onStagelinqManagerStatus((st) => {
        if (st) setStagelinqStatus(st);
      });
    }
    let offAbletonLink = null;
    if (window.electronAPI && window.electronAPI.onAbletonLinkStatus) {
      offAbletonLink = window.electronAPI.onAbletonLinkStatus((st) => {
        if (st) setAbletonlinkStatus(st);
      });
    }
    return () => { if (offProlink) offProlink(); if (offStagelinq) offStagelinq(); if (offAbletonLink) offAbletonLink(); };
  }, []);

  // Hidden AFTER the hooks — see the note above.
  if (!show) return null;

  // Normalised once: a partial `djLinkTransport` from the parent must not be able
  // to throw on `.includes` and take the whole window down.
  const djLinkArmed = !!djLinkTransport.enabled;
  const djLinkBlocked = Array.isArray(djLinkTransport.blockedDecks) ? djLinkTransport.blockedDecks : [];

  const handleUpdate = (newSettings) => {
    setSettings(newSettings);
    onUpdateSettings?.(newSettings);
  };

  const handleProlinkToggle = async () => {
    const willStart = !prolinkStatus.started;
    const next = { ...prolinkSettings, enabled: willStart };
    setProlinkSettings(next);
    if (window.electronAPI && window.electronAPI.setProlinkSettings) {
      try { await window.electronAPI.setProlinkSettings(next); } catch {}
    }
    if (willStart) {
      if (window.electronAPI && window.electronAPI.startProlinkStateListener) {
        window.electronAPI.startProlinkStateListener();
      }
    } else {
      if (window.electronAPI && window.electronAPI.stopProlinkStateListener) {
        window.electronAPI.stopProlinkStateListener();
      }
    }
  };

  const handleProlinkSettingChange = async (patch) => {
    const next = { ...prolinkSettings, ...patch };
    setProlinkSettings(next);
    if (window.electronAPI && window.electronAPI.setProlinkSettings) {
      try { await window.electronAPI.setProlinkSettings(next); } catch {}
    }
  };

  const handleStagelinqToggle = async () => {
    const willStart = !stagelinqStatus.started;
    const next = { ...stagelinqSettings, enabled: willStart };
    setStagelinqSettings(next);
    if (window.electronAPI && window.electronAPI.setStagelinqSettings) {
      try { await window.electronAPI.setStagelinqSettings(next); } catch {}
    }
    if (willStart) {
      if (window.electronAPI && window.electronAPI.startStagelinqListener) {
        window.electronAPI.startStagelinqListener();
      }
    } else {
      if (window.electronAPI && window.electronAPI.stopStagelinqListener) {
        window.electronAPI.stopStagelinqListener();
      }
    }
  };

  const handleStagelinqSettingChange = async (patch) => {
    const next = { ...stagelinqSettings, ...patch };
    setStagelinqSettings(next);
    if (window.electronAPI && window.electronAPI.setStagelinqSettings) {
      try { await window.electronAPI.setStagelinqSettings(next); } catch {}
    }
  };

  const handleAbletonLinkToggle = async () => {
    const willStart = !abletonlinkStatus.enabled;
    const next = { ...abletonlinkSettings, enabled: willStart };
    setAbletonlinkSettings(next);
    if (window.electronAPI && window.electronAPI.setAbletonLinkSettings) {
      try { await window.electronAPI.setAbletonLinkSettings(next); } catch {}
    }
    if (willStart) {
      if (window.electronAPI && window.electronAPI.startAbletonLinkListener) {
        window.electronAPI.startAbletonLinkListener();
      }
    } else {
      if (window.electronAPI && window.electronAPI.stopAbletonLinkListener) {
        window.electronAPI.stopAbletonLinkListener();
      }
    }
  };

  const handleAbletonLinkSettingChange = async (patch) => {
    const next = { ...abletonlinkSettings, ...patch };
    setAbletonlinkSettings(next);
    if (window.electronAPI && window.electronAPI.setAbletonLinkSettings) {
      try { await window.electronAPI.setAbletonLinkSettings(next); } catch {}
    }
  };

  const protocols = [
    { value: 'none', label: t('linkSync.protoNone') },
    { value: 'prolink', label: 'ProDJ Link' },
    { value: 'stagelinq', label: 'StageLinq (Denon)' },
    { value: 'abletonlink', label: 'Ableton Link' },
    { value: 'artnet', label: 'Art-Net' },
    { value: 'midi', label: t('linkSync.protoMidiClock') },
    { value: 'osc', label: 'OSC' },
  ];

  return (
    <>
      <div className="modal-overlay">
        <div className="modal-content general-settings-window" style={{ minWidth: '420px' }}>
          <div className="modal-header">
            <h3>{t('linkSync.title')}</h3>
            <button className="close-btn" onClick={onClose}>×</button>
          </div>
          <div className="modal-body">
            <div className="general-settings-section">
              <h4 style={{ marginBottom: '10px', fontSize: '13px' }}>{t('linkSync.syncProtocol')}</h4>
              <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.protocol')}</label>
                <select
                  className="param-select"
                  value={settings.syncProtocol}
                  style={{ width: '180px', fontSize: '11px' }}
                  onChange={(e) => handleUpdate({ ...settings, syncProtocol: e.target.value })}
                >
                  {protocols.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              <p className="info-text" style={{ fontSize: '9px', color: '#666', marginTop: '4px' }}>
                {t('linkSync.protocolHelp')}
              </p>
            </div>

            {settings.syncProtocol !== 'none' && (
              <div className="general-settings-section" style={{ marginTop: '12px' }}>
                <h4 style={{ marginBottom: '10px', fontSize: '13px' }}>{t('linkSync.syncMode')}</h4>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.mode')}</label>
                  <select
                    className="param-select"
                    style={{ width: '180px', fontSize: '11px' }}
                  >
                    <option value='master'>{t('linkSync.modeMaster')}</option>
                    <option value='slave'>{t('linkSync.modeSlave')}</option>
                  </select>
                </div>
                <p className="info-text" style={{ fontSize: '9px', color: '#666', marginTop: '4px' }}>
                  {t('linkSync.modeHelp')}
                </p>
              </div>
            )}

            {settings.syncProtocol !== 'none' && (
              <div className="general-settings-section" style={{ marginTop: '12px' }}>
                <h4 style={{ marginBottom: '10px', fontSize: '13px' }}>{t('linkSync.syncStatus')}</h4>
                <div style={{ display: 'flex', alignItems: 'center', marginBottom: '6px' }}>
                  <span className="param-label" style={{ fontSize: '11px', marginRight: '8px' }}>
                    {' '}{settings.isSyncing ? t('linkSync.syncing') : t('linkSync.notSyncing')}
                  </span>
                  <button
                    className="small-btn"
                    style={{ padding: '4px 8px', fontSize: '11px' }}
                    onClick={() => handleUpdate({ ...settings, isSyncing: !settings.isSyncing })}
                  >
                    {settings.isSyncing ? t('linkSync.stop') : t('linkSync.start')}
                  </button>
                </div>
                <p className="info-text" style={{ fontSize: '9px', color: '#666', marginTop: '4px' }}>
                  {t('linkSync.statusHelp')}
                </p>
              </div>
            )}

            {settings.syncProtocol === 'prolink' && (
              <div className="general-settings-section" style={{ marginTop: '12px' }}>
                <h4 style={{ marginBottom: '10px', fontSize: '13px' }}>{t('linkSync.prolinkSettings')}</h4>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.connection')}</label>
                  <span style={{ fontSize: '11px', color: prolinkStatus.started ? '#6f6' : '#f66' }}>
                    {prolinkStatus.started ? t('linkSync.connected') : t('linkSync.disconnected')}
                    {prolinkStatus.deviceCount > 0 ? t(prolinkStatus.deviceCount === 1 ? 'linkSync.deviceCountOne' : 'linkSync.deviceCountMany', { count: prolinkStatus.deviceCount }) : ''}
                  </span>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.enabled')}</label>
                  <button
                    className="small-btn"
                    style={{ padding: '4px 8px', fontSize: '11px', background: prolinkStatus.started ? '#2a7a2a' : '#555' }}
                    onClick={() => handleProlinkToggle()}
                  >
                    {prolinkStatus.started ? t('linkSync.stopListener') : t('linkSync.startListener')}
                  </button>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.selectedDevice')}</label>
                  <input
                    className="param-input"
                    type="text"
                    value={prolinkSettings.selectedDevice}
                    placeholder={t('linkSync.autoSelect')}
                    style={{ width: '180px', fontSize: '11px' }}
                    onChange={(e) => handleProlinkSettingChange({ selectedDevice: e.target.value })}
                  />
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.deckBpmSource')}</label>
                  <select
                    className="param-select"
                    value={bpmSource}
                    style={{ width: '180px', fontSize: '11px' }}
                    onChange={(e) => {
                      onBpmSourceChange?.(e.target.value);
                      handleProlinkSettingChange({ bpmSource: e.target.value });
                    }}
                  >
                    <option value="prolink">{t('linkSync.bpmProlink')}</option>
                    <option value="tcnet">{t('linkSync.bpmTcnet')}</option>
                    <option value="stagelinq">{t('ui.stagelinq_denon_deck_bpm')}</option>
                    <option value="abletonlink">{t('linkSync.bpmAbletonLink')}</option>
                    <option value="tap">{t('linkSync.bpmTap')}</option>
                  </select>
                </div>
                <p className="info-text" style={{ fontSize: '9px', color: '#666', marginTop: '4px' }}>
                  {t('linkSync.prolinkHelp')}
                </p>
              </div>
            )}

            {settings.syncProtocol === 'stagelinq' && (
              <div className="general-settings-section" style={{ marginTop: '12px' }}>
                <h4 style={{ marginBottom: '10px', fontSize: '13px' }}>{t('linkSync.stagelinqSettings')}</h4>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.connection')}</label>
                  <span style={{ fontSize: '11px', color: stagelinqStatus.started ? '#6f6' : '#f66' }}>
                    {stagelinqStatus.started ? t('linkSync.listener') : t('linkSync.idle')}
                    {stagelinqStatus.deckCount > 0 ? ` (${stagelinqStatus.deckCount} deck${stagelinqStatus.deckCount !== 1 ? 's' : ''})` : ''}
                  </span>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.enabled')}</label>
                  <button
                    className="small-btn"
                    style={{ padding: '4px 8px', fontSize: '11px', background: stagelinqStatus.started ? '#2a7a2a' : '#555' }}
                    onClick={() => handleStagelinqToggle()}
                  >
                    {stagelinqStatus.started ? 'Stop Listener' : 'Start Listener'}
                  </button>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.selectedDevice')}</label>
                  <input
                    className="param-input"
                    type="text"
                    value={stagelinqSettings.selectedDevice}
                    placeholder={t('linkSync.autoSelect')}
                    style={{ width: '180px', fontSize: '11px' }}
                    onChange={(e) => handleStagelinqSettingChange({ selectedDevice: e.target.value })}
                  />
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.deckBpmSource')}</label>
                  <select
                    className="param-select"
                    value={bpmSource}
                    style={{ width: '180px', fontSize: '11px' }}
                    onChange={(e) => {
                      onBpmSourceChange?.(e.target.value);
                      handleStagelinqSettingChange({ bpmSource: e.target.value });
                    }}
                  >
                    <option value="stagelinq">{t('ui.stagelinq_denon_deck_bpm')}</option>
                    <option value="prolink">{t('linkSync.bpmProlink')}</option>
                    <option value="tcnet">{t('linkSync.bpmTcnet')}</option>
                    <option value="abletonlink">{t('linkSync.bpmAbletonLink')}</option>
                    <option value="tap">{t('linkSync.bpmTap')}</option>
                  </select>
                </div>
                <p className="info-text" style={{ fontSize: '9px', color: '#666', marginTop: '4px' }}>
                  {t('linkSync.stagelinqHelp')}
                </p>
              </div>
            )}

            {settings.syncProtocol === 'abletonlink' && (
              <div className="general-settings-section" style={{ marginTop: '12px' }}>
                <h4 style={{ marginBottom: '10px', fontSize: '13px' }}>Ableton Link</h4>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.connection')}</label>
                  <span style={{ fontSize: '11px', color: abletonlinkStatus.enabled ? '#6f6' : '#f66' }}>
                    {abletonlinkStatus.enabled ? t('linkSync.connected') : t('linkSync.disconnected')}
                    {abletonlinkStatus.enabled ? ` (${abletonlinkStatus.peers || 0} peer${(abletonlinkStatus.peers || 0) !== 1 ? 's' : ''})` : ''}
                  </span>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.enabled')}</label>
                  <button
                    className="small-btn"
                    style={{ padding: '4px 8px', fontSize: '11px', background: abletonlinkStatus.enabled ? '#2a7a2a' : '#555' }}
                    onClick={() => handleAbletonLinkToggle()}
                  >
                    {abletonlinkStatus.enabled ? t('linkSync.stopListener') : t('linkSync.startListener')}
                  </button>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.bpmBeat')}</label>
                  <span style={{ fontSize: '11px', color: '#ccc' }}>
                    {(Number(abletonlinkStatus.bpm) || 0).toFixed(2)} BPM · beat {(Number(abletonlinkStatus.beat) || 0).toFixed(2)} · phase {(Number(abletonlinkStatus.phase) || 0).toFixed(2)}
                  </span>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>Reset</label>
                  <button
                    className="small-btn"
                    style={{ padding: '4px 8px', fontSize: '11px' }}
                    onClick={() => window.electronAPI?.resetAbletonLink?.()}
                  >
                    Reset Beat
                  </button>
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.quantum')}</label>
                  <input
                    className="param-input"
                    type="number"
                    min="1"
                    max="16"
                    step="1"
                    value={abletonlinkSettings.quantum ?? 4}
                    style={{ width: '80px', fontSize: '11px' }}
                    onChange={(e) => handleAbletonLinkSettingChange({ quantum: Math.max(1, Math.min(16, parseInt(e.target.value, 10) || 4)) })}
                  />
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.startStopSync')}</label>
                  <input
                    type="checkbox"
                    checked={abletonlinkSettings.startStopSync !== false}
                    onChange={(e) => handleAbletonLinkSettingChange({ startStopSync: e.target.checked })}
                  />
                </div>
                <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.deckBpmSource')}</label>
                  <select
                    className="param-select"
                    value={bpmSource}
                    style={{ width: '180px', fontSize: '11px' }}
                    onChange={(e) => {
                      onBpmSourceChange?.(e.target.value);
                      handleAbletonLinkSettingChange({ bpmSource: e.target.value });
                    }}
                  >
                    <option value="abletonlink">{t('linkSync.bpmAbletonLink')}</option>
                    <option value="tcnet">{t('linkSync.bpmTcnet')}</option>
                    <option value="prolink">{t('linkSync.bpmProlink')}</option>
                    <option value="stagelinq">{t('ui.stagelinq_denon_deck_bpm')}</option>
                    <option value="tap">{t('linkSync.bpmTap')}</option>
                  </select>
                </div>
                <p className="info-text" style={{ fontSize: '9px', color: '#666', marginTop: '4px' }}>
                  {t('linkSync.abletonlinkHelp')}
                </p>
              </div>
            )}

            {/* -----------------------------------------------------------
                DJ-Link Clip Transport — the master arm for deck-driven clip
                playback. Deliberately its own section rather than part of the
                protocol picker: a deck can be the BPM source and still have
                every clip link disarmed, and vice versa.
            ----------------------------------------------------------- */}
            <div className="general-settings-section" style={{ marginTop: '16px' }}>
              <h4 style={{ marginBottom: '10px', fontSize: '13px' }}>{t('linkSync.clipTransport')}</h4>
              <div className="param-editor" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                <label className="param-label" style={{ fontSize: '11px' }}>{t('linkSync.arm')}</label>
                <button
                  className="small-btn"
                  style={{ padding: '4px 8px', fontSize: '11px', background: djLinkArmed ? '#2a7a2a' : '#555' }}
                  onClick={() => onDjLinkTransportChange?.({ enabled: !djLinkArmed })}
                >
                  {djLinkArmed ? t('linkSync.armed') : t('linkSync.disarmed')}
                </button>
              </div>
              <p className="info-text" style={{ fontSize: '9px', color: '#666', margin: '2px 0 8px' }}>
                {t('linkSync.armHelp')}
              </p>

              {djLinkDecks.length === 0 ? (
                <p className="info-text" style={{ fontSize: '10px', color: '#666' }}>
                  {t('linkSync.noDecks')}
                </p>
              ) : (
                <div className="djlink-deck-list">
                  {djLinkDecks.map((deck) => {
                    const blocked = djLinkBlocked.includes(deck.deckKey);
                    const linked = djLinkLinkedCountForDeck ? djLinkLinkedCountForDeck(deck.deckKey) : 0;
                    const raw = typeof deck.deckColor === 'string' ? deck.deckColor.replace('#', '') : '';
                    const dot = /^[0-9a-f]{8}$/i.test(raw) ? `#${raw.slice(2, 8)}`
                      : /^[0-9a-f]{6}$/i.test(raw) ? `#${raw}` : null;
                    return (
                      <div key={deck.deckKey} className={`djlink-deck-row ${blocked ? 'blocked' : ''}`}>
                        <span className="djlink-deck-dot" style={dot ? { background: dot } : undefined} />
                        <div className="djlink-deck-info">
                          <div className="djlink-deck-title">
                            {deck.title || (deck.loaded ? t('linkSync.trackNoMeta') : t('linkSync.noTrackLoaded'))}
                          </div>
                          <div className="djlink-deck-sub">
                            {[
                              deck.source === 'stagelinq' ? 'StageLinq' : 'ProDJ',
                              t('linkSync.deckLabel', { id: deck.deckId }),
                              deck.playing ? t('linkSync.playing') : t('linkSync.stopped'),
                              typeof deck.seconds === 'number' ? formatClock(deck.seconds) : null,
                              deck.bpm > 0 ? `${Math.round(deck.bpm)} ${t('bpm.label')}` : null,
                            ].filter(Boolean).join(' · ')}
                          </div>
                        </div>
                        <div className="djlink-deck-right">
                          <span className="djlink-deck-count">{t(linked !== 1 ? 'linkSync.clipsMany' : 'linkSync.clipsOne', { count: linked })}</span>
                          <button
                            className="small-btn"
                            style={{ padding: '2px 6px', fontSize: '10px' }}
                            disabled={linked === 0}
                            title={linked === 0 ? t('linkSync.noClipsLinked') : blocked ? t('linkSync.armThisDeck') : t('linkSync.disarmThisDeck')}
                            onClick={() => {
                              const next = blocked
                                ? djLinkBlocked.filter((k) => k !== deck.deckKey)
                                : [...djLinkBlocked, deck.deckKey];
                              onDjLinkTransportChange?.({ blockedDecks: next });
                            }}
                          >
                            {blocked ? t('linkSync.arm') : t('linkSync.disarm')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="general-settings-section" style={{ marginTop: '16px' }}>
              <button
                className="small-btn"
                onClick={() => {
                  const updated = { ...settings, syncProtocol: 'none', isSyncing: false };
                  handleUpdate(updated);
                }}
              >
                {t('linkSync.resetToDefault')}
              </button>
              <button
                className="small-btn"
                style={{ marginLeft: '8px' }}
                onClick={onClose}
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      </div>
      <style>{`
        .modal-overlay {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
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
          padding: 0;
          overflow: hidden;
          box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }
        .modal-header {
          background: #333;
          padding: 10px 15px;
          display: flex;
          justify-content: space-between;
          align-items: center;
        }
        .modal-body {
          padding: 20px;
        }
        .close-btn {
          background: none;
          border: none;
          color: white;
          font-size: 20px;
          cursor: pointer;
        }
        .close-btn:hover {
          color: #ff6b6b;
        }
        .param-editor {
          align-items: center;
        }
        .param-label {
          marginRight: 8px;
        }
        .small-btn {
          padding: 6px 12px;
          background: #444;
          border: none;
          color: white;
          border-radius: 4px;
          cursor: pointer;
          fontSize: 12px;
        }
        .small-btn:hover {
          background: #555;
        }
        small-btn:focus {
          outline: 2px solid #666;
        }
        .param-input {
          background: #333;
          border: 1px solid #555;
          color: white;
          border-radius: 4px;
          padding: 3px 6px;
        }
      `}</style>
    </>
  );
};

export default LinkSyncSettingsWindow;