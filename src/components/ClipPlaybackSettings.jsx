import React from 'react';
import { useTranslation } from '../i18n';
import CollapsiblePanel from './CollapsiblePanel';

const ClipPlaybackSettings = ({ settings, onUpdate, uiState, onUpdateUiState }) => {
  const { t } = useTranslation();
  const {
    mode = 'fps',
    duration = 1,
    beats = 8,
    speedMultiplier = 1,
    fps = 30,
    direction = 'forward',
    style = 'loop',
    launchQuantize = 'off'
  } = settings || {};

  const collapsedPanels = uiState?.collapsedPanels || {};

  const handleToggle = (val) => {
    if (onUpdateUiState) {
      onUpdateUiState({
        collapsedPanels: {
          playback: val
        }
      });
    }
  };

  const handleModeChange = (newMode) => {
    onUpdate({ mode: newMode });
  };

  const handleDirectionChange = (newDirection) => {
    onUpdate({ direction: newDirection });
  };

  const handleStyleChange = (newStyle) => {
    onUpdate({ style: newStyle });
  };

  const adjustValue = (key, delta, isMultiply = false) => {
    let newVal = settings[key] || (key === 'beats' ? 8 : (key === 'fps' ? 30 : 1));
    if (isMultiply) {
      newVal = delta > 1 ? newVal * 2 : newVal / 2;
    } else {
      newVal += delta;
    }
    if (newVal < 0.01) newVal = 0.01;
    onUpdate({ [key]: newVal });
  };

  return (
    <CollapsiblePanel
      title={t('ui.clip_playback')}
      isCollapsed={!!collapsedPanels['playback']}
      onToggle={handleToggle}
    >
      <div className="playback-mode-selector">
        <button
          className={mode === 'fps' ? 'active' : 'button_inactive'}
          onClick={() => handleModeChange('fps')}
        >{t('clipPlayback.fps')}</button>
        <button
          className={mode === 'timeline' ? 'active' : 'button_inactive'}
          onClick={() => handleModeChange('timeline')}
        >{t('clipPlayback.timeline')}</button>
        <button
          className={mode === 'bpm' ? 'active' : 'button_inactive'}
          onClick={() => handleModeChange('bpm')}
        >{t('clipPlayback.bpmSync')}</button>
      </div>

      <div className="playback-controls">
        {mode === 'fps' && (
          <>
            <div className="control-group">
              <label>{t('clipPlayback.speedFps')}</label>
              <div className="value-adjuster">
                <button onClick={() => adjustValue('fps', -1)}>-1</button>
                <input
                  type="number"
                  value={fps}
                  onChange={(e) => onUpdate({ fps: parseInt(e.target.value) || 60 })}
                />
                <button onClick={() => adjustValue('fps', 1)}>+1</button>
                <button onClick={() => adjustValue('fps', 0.5, true)}>/2</button>
                <button onClick={() => adjustValue('fps', 2, true)}>*2</button>
              </div>
            </div>
            <div className="control-group">
              <label>{t('ui.duration_s_for_effects')}</label>
              <div className="value-adjuster">
                <input
                  type="number"
                  value={duration.toFixed(2)}
                  onChange={(e) => onUpdate({ duration: parseFloat(e.target.value) || 1 })}
                />
              </div>
            </div>
          </>
        )}

        {mode === 'timeline' && (
          <div className="control-group">
            <label>Duration (s)</label>
            <div className="value-adjuster">
              <button onClick={() => adjustValue('duration', -1)}>-1</button>
              <input
                type="number"
                value={duration.toFixed(2)}
                onChange={(e) => onUpdate({ duration: parseFloat(e.target.value) || 1 })}
              />
              <button onClick={() => adjustValue('duration', 1)}>+1</button>
              <button onClick={() => adjustValue('duration', 0.5, true)}>/2</button>
              <button onClick={() => adjustValue('duration', 2, true)}>*2</button>
            </div>
          </div>
        )}

        {mode === 'bpm' && (
          <div className="control-group">
            <label>{t('clipPlayback.beats')}</label>
            <div className="value-adjuster">
              <button onClick={() => adjustValue('beats', -1)}>-1</button>
              <input
                type="number"
                value={beats}
                onChange={(e) => onUpdate({ beats: parseInt(e.target.value) || 1 })}
              />
              <button onClick={() => adjustValue('beats', 1)}>+1</button>
              <button onClick={() => adjustValue('beats', 0.5, true)}>/2</button>
              <button onClick={() => adjustValue('beats', 2, true)}>*2</button>
            </div>
          </div>
        )}

        {(mode === 'timeline' || mode === 'bpm') && (
          <div className="control-group">
            <label>{t('clipPlayback.speedMultiplier')}</label>
            <div className="value-adjuster">
              <button onClick={() => adjustValue('speedMultiplier', -0.1)}>-0.1</button>
              <input
                type="number"
                value={speedMultiplier.toFixed(2)}
                onChange={(e) => onUpdate({ speedMultiplier: parseFloat(e.target.value) || 1 })}
              />
              <button onClick={() => adjustValue('speedMultiplier', 0.1)}>+0.1</button>
            </div>
          </div>
        )}

        <div className="control-group" style={{ marginTop: '12px' }}>
          <label>{t('clipPlayback.launchQuantize')}</label>
          <div className="value-adjuster">
            <select
              value={launchQuantize}
              onChange={(e) => onUpdate({ launchQuantize: e.target.value })}
              style={{ width: '100%' }}
            >
              <option value="off">{t('clipPlayback.quantizeOff')}</option>
              <option value="1/4">1/4 Beat</option>
              <option value="1/2">1/2 Beat</option>
              <option value="1">1 Beat</option>
              <option value="bar">1 Bar</option>
              <option value="2bar">2 Bars</option>
              <option value="4bar">4 Bars</option>
            </select>
          </div>
        </div>

        <div className="playback-direction-style" style={{ marginTop: '16px', paddingTop: '16px', borderTop: '1px solid #333' }}>
          <label>{t('ui.in_development_experimental')}</label>
          <div className="control-group">
            <label>{t('clipPlayback.direction')}</label>
            <div className="radio-group" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="direction"
                  value="forward"
                  checked={direction === 'forward'}
                  onChange={() => handleDirectionChange('forward')}
                />
                {t('clipPlayback.forward')}
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="direction"
                  value="backward"
                  checked={direction === 'backward'}
                  onChange={() => handleDirectionChange('backward')}
                />
                {t('clipPlayback.backward')}
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="direction"
                  value="pause"
                  checked={direction === 'pause'}
                  onChange={() => handleDirectionChange('pause')}
                />
                {t('clipPlayback.pause')}
              </label>
            </div>
          </div>
          <div className="control-group">
            <label>{t('clipPlayback.style')}</label>
            <div className="radio-group" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="style"
                  value="loop"
                  checked={style === 'loop'}
                  onChange={() => handleStyleChange('loop')}
                />
                {t('clipPlayback.loop')}
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="style"
                  value="once"
                  checked={style === 'once'}
                  onChange={() => handleStyleChange('once')}
                />
                {t('clipPlayback.once')}
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="style"
                  value="bounce"
                  checked={style === 'bounce'}
                  onChange={() => handleStyleChange('bounce')}
                />
                {t('clipPlayback.bounce')}
              </label>
            </div>
          </div>
        </div>
      </div>
    </CollapsiblePanel>
  );
};

export default ClipPlaybackSettings;
