import React, { useState, useEffect } from 'react';
import RadialKnob from './RadialKnob';
import Mappable from './Mappable';
import { discoverDacOutputs } from '../utils/dacDiscovery';
import { useTranslation } from '../i18n';

const DacPanel = ({ dacs = [], onDacSelected, onDacsDiscovered, dacSettings = {}, onUpdateDacSettings, onApplyGroup, onRelocate }) => {
  const { t } = useTranslation();
  const [isScanning, setIsScanning] = useState(false);
  const [selectedDac, setSelectedDac] = useState(null);
  const [networkInterfaces, setNetworkInterfaces] = useState([]);
  const [selectedNetworkInterface, setSelectedNetworkInterface] = useState(null);
  const [groups, setGroups] = useState({});
  const [newGroupName, setNewGroupName] = useState('');
  const [selectedForGroup, setSelectedForGroup] = useState([]); // Array of {ip, channel, type, hostName}
  const scanInProgressRef = React.useRef(false);

  useEffect(() => {
    // Load groups
    if (window.electronAPI && window.electronAPI.getDacGroups) {
        window.electronAPI.getDacGroups().then(setGroups);
    }
    // Load interfaces
    if (window.electronAPI) {
      window.electronAPI.getNetworkInterfaces().then(interfaces => {
        setNetworkInterfaces(interfaces);
        if (interfaces.length > 0) {
          setSelectedNetworkInterface(interfaces[0]);
        }
      });
    }
  }, []);

    useEffect(() => {
        if (isScanning && !scanInProgressRef.current) {
            scanInProgressRef.current = true;
            console.log('Starting DAC scan on:', selectedNetworkInterface?.address);
            if (window.electronAPI) {
                // The same scan the Timeline uses, so both pages list the same
                // DACs and the same channels. The channel list decides which
                // per-output settings keys exist, so the two must agree.
                discoverDacOutputs(selectedNetworkInterface?.address)
                .then((deduped) => {
                    if (onDacsDiscovered) {
                        onDacsDiscovered(deduped);
                    }
                })
                .catch(err => {
                    console.error('Error discovering DACs:', err);
                })
                .finally(() => {
                    setIsScanning(false);
                    scanInProgressRef.current = false;
                });
            } else {
                console.warn('electronAPI is not available. Cannot discover DACs.');
                setIsScanning(false);
                scanInProgressRef.current = false;
            }
        }
    }, [isScanning, selectedNetworkInterface, onDacsDiscovered]);

  const handleDacClick = (dac, channelId) => {
    const dacWithChannel = { ...dac, channel: channelId };
    setSelectedDac(dacWithChannel);
    if (onDacSelected) {
      onDacSelected(dacWithChannel);
    }
  };

  const handleDragStart = (e, dac, channelId) => {
    e.stopPropagation();
    const dacWithChannel = { ...dac, channel: channelId };
    e.dataTransfer.setData('application/json', JSON.stringify(dacWithChannel));
  };
  
  const handleNetworkInterfaceChange = (e) => {
    const selectedAddress = e.target.value;
    const iface = networkInterfaces.find(iface => iface.address === selectedAddress);
    setSelectedNetworkInterface(iface);
  };

  const handleGroupDragStart = (e, dac) => {
    e.stopPropagation();
    // When dragging the group, we pass all channels
    const dacWithAllChannels = { ...dac, allChannels: true };
    e.dataTransfer.setData('application/json', JSON.stringify(dacWithAllChannels));
  };

  const toggleDacSelection = (dac, channelId) => {
    const isSelected = selectedForGroup.some(item => item.ip === dac.ip && item.channel === channelId);
    if (isSelected) {
        setSelectedForGroup(selectedForGroup.filter(item => !(item.ip === dac.ip && item.channel === channelId)));
    } else {
        setSelectedForGroup([...selectedForGroup, { 
            ip: dac.ip, 
            channel: channelId, 
            type: dac.type, 
            hostName: dac.hostName,
            unitID: dac.unitID 
        }]);
    }
  };

  const saveGroup = async () => {
    if (!newGroupName.trim() || selectedForGroup.length === 0) return;
    const newGroups = { ...groups, [newGroupName.trim()]: selectedForGroup };
    setGroups(newGroups);
    if (window.electronAPI && window.electronAPI.saveDacGroups) {
        await window.electronAPI.saveDacGroups(newGroups);
    }
    setNewGroupName('');
    setSelectedForGroup([]);
  };

  const deleteGroup = async (name) => {
    const newGroups = { ...groups };
    delete newGroups[name];
    setGroups(newGroups);
    if (window.electronAPI && window.electronAPI.saveDacGroups) {
        await window.electronAPI.saveDacGroups(newGroups);
    }
  };

  const applyGroup = (groupData) => {
    if (onApplyGroup) {
        onApplyGroup(groupData);
    }
  };

  return (
    <div className="dac-panel">
      <div className="settings-card-header"><h4>{t('ui.dacs')}</h4></div>
      <div className="network-interface-selector" style={{display:'flex', gap:5, padding: '5px 10px', alignItems: 'center'}}>
        <div style={{flex:1, display:'flex', gap: '2px'}}>
            <select onChange={handleNetworkInterfaceChange} value={selectedNetworkInterface?.address || ''} style={{flex: 1, background:'#2a2a2a', color:'#aaa',borderRadius:'5px', cursor: 'pointer', fontSize: '11px', padding: '2px 5px', border: '1px solid #444'}}>
              {networkInterfaces.map(iface => (
                <option key={iface.address} value={iface.address}>
                  {iface.loopback ? `${iface.name} (${iface.address}) — loopback` : `${iface.name} (${iface.address})`}
                </option>
              ))}
            </select>
            <button 
                className="refresh-interfaces-btn"
                onClick={() => {
                     if (window.electronAPI) {
                        window.electronAPI.getNetworkInterfaces().then(interfaces => {
                            setNetworkInterfaces(interfaces);
                            if (interfaces.length > 0 && !selectedNetworkInterface) {
                                setSelectedNetworkInterface(interfaces[0]);
                            }
                        });
                     }
                }}
                style={{fontSize: '9px', padding: '2px 5px', background: '#333', border: '1px solid #555', color: '#ccc', cursor: 'pointer', borderRadius: '3px'}}
                title={t('ui.refresh_interfaces')}
            >
                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" fill="currentColor" viewBox="0 0 16 16">
					<path fillRule="evenodd" d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z"/>
					<path d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466"/>
				</svg>
            </button>
        </div>
        <button 
            className={`scan-dacs-btn ${isScanning ? 'active scanning' : ''}`}
            onClick={() => setIsScanning(true)}
            disabled={isScanning}
            style={{
                background: isScanning ? 'var(--theme-color)' : '#333',
                color: isScanning ? '#000' : '#ccc',
                border: '1px solid #555',
                borderRadius: '3px',
                padding: '2px 10px',
                fontSize: '10px',
                fontWeight: 'bold',
                cursor: isScanning ? 'default' : 'pointer',
                textTransform: 'uppercase',
                minWidth: '60px'
            }}
        >
            {isScanning ? t('dac.scanning') : t('dac.scan')}
        </button>
        <button type="button" className="scan-dacs-btn" onClick={onRelocate} title="Relocate/re-map saved channels to discovered" style={{ marginLeft: '6px' }}>RELOCATE</button>
      </div>
      <div className="dac-list">
        {dacs.map((dac) => (
          <div key={`${dac.unitID || dac.ip}-${dac.channel ?? 'main'}`}
            className={`dac-group`}
            draggable
            onDragStart={(e) => handleGroupDragStart(e, dac)}
          >
            <div className="dac-ip">{dac.hostName || dac.ip} ({dac.ip})</div>
            <div className="dac-channels">
              {dac.channels && dac.channels.length > 0 ? (
                dac.channels.map((channel) => {
                  const isSelectedForGroup = selectedForGroup.some(item => item.ip === dac.ip && item.channel === channel.serviceID);
                  return (
                    <div
                      key={`${dac.unitID || dac.ip}-${channel.serviceID}`}
                      className={`dac-channel-item ${selectedDac && (selectedDac.unitID === dac.unitID || selectedDac.ip === dac.ip) && selectedDac.channel === channel.serviceID ? 'selected' : ''}`}
                      onClick={() => handleDacClick(dac, channel.serviceID)}
                      draggable
                      onDragStart={(e) => handleDragStart(e, dac, channel.serviceID)}
                      style={{ display: 'flex', alignItems: 'center', gap: '5px' }}
                    >
                      <input 
                        type="checkbox" 
                        className="tl-checkbox"
                        checked={isSelectedForGroup} 
                        onChange={(e) => { e.stopPropagation(); toggleDacSelection(dac, channel.serviceID); }}
                        onClick={(e) => e.stopPropagation()} 
                      />
                      <span style={{ flex: 1 }} title={`Channel ${channel.name || `CH ${channel.serviceID}`}`}>{dacSettings[`${dac.ip}:${channel.serviceID}`]?.name || `Channel ${channel.serviceID} (${channel.name})`}</span>
                    </div>
                  );
                })
              ) : (
                <div className="dac-channel-item no-channels">{t('ui.no_channels_found')}</div>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="dac-groups-section" style={{ padding: '10px', borderTop: '1px solid #444', marginTop: '10px' }}>
        <h4 style={{ margin: '0 0 10px 0', fontSize: '0.9rem', color: '#888' }}>{t('ui.dac_groups')}</h4>
        
        <div className="new-group-form" style={{ display: 'flex', gap: '5px', marginBottom: '10px' }}>
            <input 
                type="text" 
                placeholder={t('ui.group_name')} 
                value={newGroupName} 
                onChange={(e) => setNewGroupName(e.target.value)}
                style={{ flex: 1, background: '#111', border: '1px solid #444', color: '#fff', fontSize: '11px', padding: '2px 5px', borderRadius: '3px' }}
            />
            <button 
                onClick={saveGroup}
                disabled={!newGroupName.trim() || selectedForGroup.length === 0}
                style={{ fontSize: '10px', padding: '2px 8px', background: '#333', color: '#fff', border: '1px solid #555', borderRadius: '3px', cursor: 'pointer' }}
            >Save</button>
        </div>

        <div className="groups-list">
            {Object.entries(groups).map(([name, groupDacs]) => (
                <div 
                    key={name} 
                    className="group-item" 
                    draggable
                    onDragStart={(e) => {
                        e.stopPropagation();
                        e.dataTransfer.setData('application/json', JSON.stringify({ isGroup: true, name, channels: groupDacs }));
                    }}
                    style={{ display: 'flex', alignItems: 'center', background: '#2a2a2a', padding: '4px 8px', borderRadius: '4px', marginBottom: '4px', fontSize: '11px', cursor: 'grab' }}
                >
                    <span style={{ flex: 1 }}>{name} ({groupDacs.length})</span>
                    <div style={{ display: 'flex', gap: '5px' }}>
                        <button 
                            onClick={() => applyGroup(groupDacs)}
                            style={{ background: 'var(--theme-color)', border: 'none', color: '#000', padding: '2px 6px', borderRadius: '3px', cursor: 'pointer', fontSize: '10px' }}
                        >Apply</button>
                        <button 
                            onClick={() => deleteGroup(name)}
                            style={{ background: '#444', border: 'none', color: '#ccc', padding: '2px 6px', borderRadius: '3px', cursor: 'pointer', fontSize: '10px' }}
                        >×</button>
                    </div>
                </div>
            ))}
            {Object.keys(groups).length === 0 && (
                        <div style={{ fontSize: '10px', color: '#666', fontStyle: 'italic' }}>{t('dac.noGroups')}</div>
            )}
        </div>
      </div>
      
      {dacs.length > 0 && (
          <div className="dac-dimmers-section">
            <h4>{t('ui.channel_dimmers')}</h4>
            <div className="dac-dimmers-grid">
                {dacs.flatMap(dac => (dac.channels || []).map(ch => ({ dac, ch }))).map(({ dac, ch }) => {
                    const id = `${dac.ip}:${ch.serviceID}`;
                    const settings = dacSettings[id] || {};
                    const dimmerVal = settings.dimmer !== undefined ? settings.dimmer : 1;
                    
                    const handleDragStart = (e) => {
                        e.dataTransfer.setData('application/x-truelazer-param', JSON.stringify({
                            type: 'range',
                            paramName: 'dimmer',
                            targetType: 'dac',
                            dacId: id,
                            label: `Ch${ch.serviceID} Dim`,
                            min: 0,
                            max: 1,
                            step: 0.01
                        }));
                    };
                    
                    return (
                        <Mappable key={`dimmer_${id}`} id={`dimmer_${id.replace(/\./g, '_')}`}>
                            <div className="dac-dimmer-item">
                                <div
                                    className="draggable-param-label dac-dimmer-drag-handle"
                                    draggable
                                    onDragStart={handleDragStart}
                                    title={t('ui.drag_to_a_quick_assign_knob')}
                                >≡</div>
                                <RadialKnob
                                    label={settings.name || `${dac.hostName || dac.ip} Ch${ch.serviceID}`}
                                    value={dimmerVal}
                                    onChange={(val) => {
                                        if (onUpdateDacSettings) {
                                            onUpdateDacSettings(id, { ...settings, dimmer: val });
                                        }
                                    }}
                                />
                            </div>
                        </Mappable>
                    );
                })}
            </div>
          </div>
      )}
    </div>
  );
};

export default DacPanel;
