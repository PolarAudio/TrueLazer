import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld(
  'electronAPI', {
  discoverDacs: (timeout, networkInterfaceIp) => ipcRenderer.invoke('discover-dacs', timeout, networkInterfaceIp),
  getDacServices: (ip, localIp, type) => ipcRenderer.invoke('get-dac-services', ip, localIp, type),
  locateDac: (payload) => ipcRenderer.invoke('dac-locate', payload),
  sendFrame: (ip, channel, frame, fps, type, options) => ipcRenderer.invoke('send-frame', ip, channel, frame, fps, type, options),
  startDacOutput: (ip, type) => ipcRenderer.invoke('start-dac-output', ip, type),
  stopDacOutput: (ip, type) => ipcRenderer.invoke('stop-dac-output', ip, type),
  onDacStatus: (callback) => {
    const listener = (event, data) => callback(data);
    ipcRenderer.on('dac-status', listener);
    return () => ipcRenderer.removeListener('dac-status', listener);
  },
  // The per-output settings are shared by the Show Control page and the
  // Timeline; the main process announces a change so both sides reload the
  // same map instead of each working from its own stale copy.
  onDacOutputSettingsChanged: (callback) => {
    const listener = (event, data) => callback(data);
    ipcRenderer.on('dac-output-settings-changed', listener);
    return () => ipcRenderer.removeListener('dac-output-settings-changed', listener);
  },
  onSystemStats: (callback) => {
    const listener = (event, data) => callback(data);
    ipcRenderer.on('system-stats', listener);
    return () => ipcRenderer.removeListener('system-stats', listener);
  },
  getNetworkInterfaces: () => ipcRenderer.invoke('get-network-interfaces'),
  send: (channel, data) => ipcRenderer.send(channel, data),
  on: (channel, callback) => {
    const listener = (event, ...args) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
  onMenuAction: (callback) => {
    // Keep a reference to the wrapper so removeListener can actually match it —
    // passing `callback` directly would never match and the listener would leak.
    const listener = (event, action) => callback(action);
    ipcRenderer.on('menu-action', listener);
    return () => ipcRenderer.removeListener('menu-action', listener);
  },
  setLocale: (locale) => ipcRenderer.send('set-locale', locale),
  getLocale: () => ipcRenderer.invoke('get-locale'),
  showLayerContextMenu: (index) => ipcRenderer.send('show-layer-context-menu', index),
  showLayerFullContextMenu: (index) => ipcRenderer.send('show-layer-full-context-menu', index),
  showColumnContextMenu: (index) => ipcRenderer.send('show-column-context-menu', index),
  showClipContextMenu: (...args) => ipcRenderer.send('show-clip-context-menu', ...args),
  showColumnHeaderClipContextMenu: (colIndex) => ipcRenderer.send('show-column-header-clip-context-menu', colIndex),
  showQuickAssignContextMenu: (type, index, assignments = [], momentary = false) => ipcRenderer.send('show-quick-assign-context-menu', type, index, assignments, momentary),
  sendContextMenuAction: (action) => ipcRenderer.send('context-menu-action', action),
  onContextMenuActionFromMain: (callback) => {
    // Keep the wrapper: removing `callback` would never match the function
    // actually registered with ipcRenderer. Leaked listeners make non-idempotent
    // actions (like toggling a quick button's temp mode) fire multiple times.
    const listener = (event, action) => callback(action);
    ipcRenderer.on('context-menu-action-from-main', listener);
    return () => ipcRenderer.removeListener('context-menu-action-from-main', listener);
  },
  onClipContextMenuCommand: (callback) => {
    const listener = (event, ...args) => callback(...args);
    ipcRenderer.on('clip-context-command', listener);
    return () => ipcRenderer.removeListener('clip-context-command', listener);
  },
  onColumnHeaderClipContextMenuCommand: (callback) => {
    const listener = (event, command) => callback(command);
    ipcRenderer.on('column-header-clip-context-command', listener);
    return () => ipcRenderer.removeListener('column-header-clip-context-command', listener);
  },
  onLayerFullContextMenuCommand: (callback) => {
    const listener = (event, command, layerIndex) => callback(command, layerIndex);
    ipcRenderer.on('layer-full-context-command', listener);
    return () => ipcRenderer.removeListener('layer-full-context-command', listener);
  },
  showPageContextMenu: (index) => ipcRenderer.send('show-page-context-menu', index),
  onPageContextMenuCommand: (callback) => {
    const listener = (event, command, pageIndex) => callback(command, pageIndex);
    ipcRenderer.on('page-context-command', listener);
    return () => ipcRenderer.removeListener('page-context-command', listener);
  },
  onRenderSettingsCommand: (callback) => {
    const listener = (event, command) => callback(command);
    ipcRenderer.on('render-settings-command', listener);
    return () => ipcRenderer.removeListener('render-settings-command', listener);
  },
  openFileExplorer: () => ipcRenderer.invoke('open-file-explorer'),
  readIldFiles: (directoryPath) => ipcRenderer.invoke('read-ild-files', directoryPath),
  getDefaultIldFiles: () => ipcRenderer.invoke('get-default-ild-files'),
  checkFileExists: (filePath) => ipcRenderer.invoke('check-file-exists', filePath),
  resolveAssetPath: (filePath) => ipcRenderer.invoke('resolve-asset-path', filePath),
  getFileUrl: (filePath) => ipcRenderer.invoke('get-file-url', filePath),
  readFileContent: (filePath) => ipcRenderer.invoke('read-file-content', filePath),
  readFileAsBinary: (filePath) => ipcRenderer.invoke('read-file-as-binary', filePath),
  getFileStats: (filePath) => ipcRenderer.invoke('get-file-stats', filePath),
  getCachedThumbnail: (cacheKey) => ipcRenderer.invoke('get-cached-thumbnail', cacheKey),
  clearThumbnailCache: () => ipcRenderer.invoke('clear-thumbnail-cache'),
  toggleShortcutsWindow: () => ipcRenderer.send('toggle-shortcuts-window'),
  toggleOutputSettingsWindow: () => ipcRenderer.send('toggle-output-settings-window'),
  // New IPC functions for thumbnail mode synchronization
  onUpdateThumbnailRenderMode: (callback) => { // Listener for main process to renderer
    const listener = (event, mode) => callback(mode);
    ipcRenderer.on('update-thumbnail-render-mode', listener);
    return () => ipcRenderer.removeListener('update-thumbnail-render-mode', listener);
  },
  sendRendererThumbnailModeChanged: (mode) => ipcRenderer.send('renderer-thumbnail-mode-changed', mode), // Renderer to main for mode changes
  onRequestRendererThumbnailMode: (callback) => { // Listener for main process requesting mode from renderer
    ipcRenderer.on('request-renderer-thumbnail-mode', callback);
    return () => ipcRenderer.removeListener('request-renderer-thumbnail-mode', callback);
  },
  // Settings
  getAllSettings: () => ipcRenderer.invoke('get-all-settings'),
  setRenderSettings: (settings) => ipcRenderer.invoke('set-render-settings', settings),
  getLastSeenWhatsNewVersion: () => ipcRenderer.invoke('get-last-seen-whats-new-version'),
  setLastSeenWhatsNewVersion: (version) => ipcRenderer.invoke('set-last-seen-whats-new-version', version),
  getShowbridgeChunkStagger: () => ipcRenderer.invoke('get-showbridge-chunk-stagger'),
  setShowbridgeChunkStagger: (ms) => ipcRenderer.invoke('set-showbridge-chunk-stagger', ms),
  getShowbridgeLeadIn: () => ipcRenderer.invoke('get-showbridge-lead-in'),
  setShowbridgeLeadIn: (v) => ipcRenderer.invoke('set-showbridge-lead-in', v),
  getShowbridgeHoldCount: () => ipcRenderer.invoke('get-showbridge-hold-count'),
  setShowbridgeHoldCount: (v) => ipcRenderer.invoke('set-showbridge-hold-count', v),
  getShowbridgeCloseThreshold: () => ipcRenderer.invoke('get-showbridge-close-threshold'),
  setShowbridgeCloseThreshold: (v) => ipcRenderer.invoke('set-showbridge-close-threshold', v),
  getShowbridgeInterpStep: () => ipcRenderer.invoke('get-showbridge-interp-step'),
  setShowbridgeInterpStep: (v) => ipcRenderer.invoke('set-showbridge-interp-step', v),
  getShowbridgePps: () => ipcRenderer.invoke('get-showbridge-pps'),
  setShowbridgePps: (v) => ipcRenderer.invoke('set-showbridge-pps', v),
  setFftSettings: (settings) => ipcRenderer.invoke('set-fft-settings', settings),
  setSelectedAudioInput: (deviceId) => ipcRenderer.invoke('set-selected-audio-input', deviceId),
  setTheme: (theme) => ipcRenderer.invoke('set-theme', theme),
  setThumbnailRenderMode: (mode) => ipcRenderer.invoke('set-thumbnail-render-mode', mode),
  setSelectedDac: (dac) => ipcRenderer.invoke('set-selected-dac', dac),
  saveDacOutputSettings: (settings) => ipcRenderer.invoke('set-dac-output-settings', settings),
  // Companion (Laser Zone Tool) — Step 3: LAN server toggle + status (PIN + URL).
  // Off by default; the Settings UI (Step 3) will drive these.
  companionStart: () => ipcRenderer.invoke('companion-start'),
  companionStop: () => ipcRenderer.invoke('companion-stop'),
  companionStatus: () => ipcRenderer.invoke('companion-status'),
  companionSetAvailable: (keys) => ipcRenderer.invoke('companion-set-available', { keys }),
  companionRotatePin: () => ipcRenderer.invoke('companion-rotate-pin'),
  companionQr: (address) => ipcRenderer.invoke('companion-qr', { address }),
  getDacGroups: () => ipcRenderer.invoke('get-dac-groups'),
  saveDacGroups: (groups) => ipcRenderer.invoke('save-dac-groups', groups),
  getPresets: (type, subType) => ipcRenderer.invoke('get-presets', type, subType),
  savePreset: (type, subType, preset) => ipcRenderer.invoke('save-preset', type, subType, preset),
  deletePreset: (type, subType, name) => ipcRenderer.invoke('delete-preset', type, subType, name),
  getUserIldaPath: () => ipcRenderer.invoke('get-user-ilda-path'), getUserMappingsPath: () => ipcRenderer.invoke('get-user-mappings-path'),
  getMidiMappings: () => ipcRenderer.invoke('get-midi-mappings'),
  saveMidiMappings: (mappings) => ipcRenderer.invoke('save-midi-mappings', mappings),
  getKeyboardMappings: () => ipcRenderer.invoke('get-keyboard-mappings'),
  saveKeyboardMappings: (mappings) => ipcRenderer.invoke('save-keyboard-mappings', mappings),
  getDefaultProjectPath: () => ipcRenderer.invoke('get-default-project-path'),
  readFileForWorker: (filePath, maxBytes) => ipcRenderer.invoke('read-file-for-worker', filePath, maxBytes),
  fetchUrlAsArrayBuffer: (url) => ipcRenderer.invoke('fetch-url-as-arraybuffer', url),
  showAudioFileDialog: () => ipcRenderer.invoke('show-audio-file-dialog'),
  showOpenDialog: (options) => ipcRenderer.invoke('show-open-dialog', options),
  showFontFileDialog: () => ipcRenderer.invoke('show-font-file-dialog'),
  getSystemFonts: () => ipcRenderer.invoke('get-system-fonts'),
  getProjectFonts: () => ipcRenderer.invoke('get-project-fonts'),
  setAudioDevices: (devices) => ipcRenderer.send('set-audio-devices', devices),
  onUpdateAudioDeviceId: (callback) => {
    const subscription = (event, deviceId) => callback(deviceId);
    ipcRenderer.on('update-audio-device-id', subscription);
    return () => ipcRenderer.removeListener('update-audio-device-id', subscription);
  },
  getDesktopAudioSourceId: () => ipcRenderer.invoke('get-desktop-audio-source-id'),
  saveThumbnail: (arrayBuffer, filename) => ipcRenderer.invoke('save-thumbnail', arrayBuffer, filename),
  saveIldaFile: (arrayBuffer, defaultName) => ipcRenderer.invoke('save-ilda-file', arrayBuffer, defaultName),
  saveClipFile: (content, defaultName) => ipcRenderer.invoke('save-clip-file', content, defaultName),
  deleteThumbnail: (filePath) => ipcRenderer.invoke('delete-thumbnail', filePath),                                            // ArtNet
  initializeArtnet: () => ipcRenderer.invoke('initialize-artnet'),
  getArtnetUniverses: () => ipcRenderer.invoke('get-artnet-universes'),
  sendArtnetData: (universe, channel, value) => ipcRenderer.send('send-artnet-data', universe, channel, value),
  closeArtnet: () => ipcRenderer.send('close-artnet'),
  listenArtnetUniverse: (universe) => ipcRenderer.send('artnet-listen-universe', universe),
  onArtnetDataReceived: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('artnet-data-received', listener);
    return () => ipcRenderer.removeListener('artnet-data-received', listener);
  },
  getArtnetMappings: () => ipcRenderer.invoke('get-artnet-mappings'),
  saveArtnetMappings: (mappings) => ipcRenderer.invoke('save-artnet-mappings', mappings),
  exportMappings: (mappings, type) => ipcRenderer.invoke('export-mappings', mappings, type),
  importMappings: (type) => ipcRenderer.invoke('import-mappings', type),
  saveTimelineProject: (data, defaultName, forceDialog) => ipcRenderer.invoke('save-timeline-project', data, defaultName, forceDialog),
  openTimelineProject: () => ipcRenderer.invoke('open-timeline-project'),
  exportTimelineProject: (data) => ipcRenderer.invoke('export-timeline-project', data),
  saveShapeProject: (data, defaultName, forceDialog) => ipcRenderer.invoke('save-shape-project', data, defaultName, forceDialog),
  openShapeProject: () => ipcRenderer.invoke('open-shape-project'),
  // Output Settings as a standalone `.tlo` document, so one configuration can be
  // reused across projects and machines instead of riding inside the .tlp.
  exportDacOutputSettings: (payload) => ipcRenderer.invoke('export-dac-output-settings', payload),
  importDacOutputSettings: () => ipcRenderer.invoke('import-dac-output-settings'),
  // The active page drives the application menu: entries that only apply to one
  // page are stripped, and Open/Save/New target that page's project file.
  setCurrentPage: (page) => ipcRenderer.send('ui-current-page', page),
  // New Project runs in the renderer because each page owns its own document.
  // Notify main so the window title stops naming the file that was discarded.
  notifyNewProject: (page) => ipcRenderer.send('ui-new-project', page),
  // Read-only facts for the About window. Sourced in main so the renderer does
  // not have to reach into process/electron internals.
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  // Auto-update. The updater itself lives in the main process; the renderer
  // only asks for a check, decides what to do with a downloaded update, and
  // answers the main process's "is it safe to quit?" question.
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  installUpdate: (mode) => ipcRenderer.invoke('install-update', mode),
  skipUpdate: (version) => ipcRenderer.invoke('skip-update', version),
  getUpdatePreferences: () => ipcRenderer.invoke('get-update-preferences'),
  setUpdatePreferences: (patch) => ipcRenderer.invoke('set-update-preferences', patch),
  onUpdateStatus: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('update-status', listener);
    return () => ipcRenderer.removeListener('update-status', listener);
  },
  onAppRequestQuit: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('app-request-quit', listener);
    return () => ipcRenderer.removeListener('app-request-quit', listener);
  },
  // The Show Project's save has to report back whether it actually wrote the
  // file: without that the renderer cannot tell a clean document from a
  // dirty one (a cancelled Save As looks exactly like a successful write).
  saveProject: (projectData) => ipcRenderer.invoke('save-project', projectData),
  saveProjectAs: (projectData) => ipcRenderer.invoke('save-project-as', projectData),
  // Report window (bug reports / feature requests). The diagnostics bundle is
  // assembled in main so the renderer never touches the log file or the
  // filesystem directly.
  getDiagnostics: (options) => ipcRenderer.invoke('get-diagnostics', options),
  openExternalUrl: (url) => ipcRenderer.invoke('open-external-url', url),
  copyToClipboard: (text) => ipcRenderer.invoke('copy-to-clipboard', text),
  openLogFolder: () => ipcRenderer.invoke('open-log-folder'),
  startArtnetTimecodeListener: () => ipcRenderer.invoke('start-artnet-timecode-listener'),
  stopArtnetTimecodeListener: () => ipcRenderer.send('stop-artnet-timecode-listener'),
  onArtnetTimecode: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('artnet-timecode', listener);
    return () => ipcRenderer.removeListener('artnet-timecode', listener);
  },
  // TCNet TMB LINk — UDP 60001 broadcast Time Packet (slave timecode + BPM grid)
  startTcnetTimecodeListener: () => ipcRenderer.invoke('start-tcnet-timecode-listener'),
  stopTcnetTimecodeListener: () => ipcRenderer.send('stop-tcnet-timecode-listener'),
  onTcnetTimecode: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('tcnet-timecode', listener);
    return () => ipcRenderer.removeListener('tcnet-timecode', listener);
  },
  // PRO DJ LINK — prolink-connect CDJ deviceState (LinkBridge bypass)
  startProlinkStateListener: () => ipcRenderer.invoke('start-prolink-state-listener'),
  stopProlinkStateListener: () => ipcRenderer.send('stop-prolink-state-listener'),
  onProlinkState: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('prolink-status', listener);
    return () => ipcRenderer.removeListener('prolink-status', listener);
  },
  onProlinkManagerStatus: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('prolink-manager-status', listener);
    return () => ipcRenderer.removeListener('prolink-manager-status', listener);
  },
  getProlinkSettings: () => ipcRenderer.invoke('get-prolink-settings'),
  setProlinkSettings: (settings) => ipcRenderer.invoke('set-prolink-settings', settings),
  getProlinkStatus: () => ipcRenderer.invoke('get-prolink-status'),
  // STAGELINQ — Denon DJ StageLinq (Open SoundControl-style network protocol)
  startStagelinqListener: () => ipcRenderer.invoke('start-stagelinq-listener'),
  stopStagelinqListener: () => ipcRenderer.send('stop-stagelinq-listener'),
  onStagelinqState: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('stagelinq-status', listener);
    return () => ipcRenderer.removeListener('stagelinq-status', listener);
  },
  onStagelinqManagerStatus: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('stagelinq-manager-status', listener);
    return () => ipcRenderer.removeListener('stagelinq-manager-status', listener);
  },
  getStagelinqSettings: () => ipcRenderer.invoke('get-stagelinq-settings'),
  setStagelinqSettings: (settings) => ipcRenderer.invoke('set-stagelinq-settings', settings),
  getStagelinqStatus: () => ipcRenderer.invoke('get-stagelinq-status'),
  // ABLETON LINK — peer-to-peer tempo/beat sync
  startAbletonLinkListener: () => ipcRenderer.invoke('start-abletonlink-listener'),
  stopAbletonLinkListener: () => ipcRenderer.send('stop-abletonlink-listener'),
  onAbletonLinkStatus: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('abletonlink-status', listener);
    return () => ipcRenderer.removeListener('abletonlink-status', listener);
  },
  getAbletonLinkSettings: () => ipcRenderer.invoke('get-abletonlink-settings'),
  setAbletonLinkSettings: (settings) => ipcRenderer.invoke('set-abletonlink-settings', settings),
  getAbletonLinkStatus: () => ipcRenderer.invoke('get-abletonlink-status'),
  setAbletonLinkTempo: (bpm) => ipcRenderer.invoke('set-abletonlink-tempo', bpm),
  resetAbletonLink: () => ipcRenderer.invoke('reset-abletonlink'),
  // DJ-Link display: cover art arrives on its own channel because
  // a data URL is far too big to re-send on every status packet.
  onDjLinkArtwork: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('djlink-artwork', listener);
    return () => ipcRenderer.removeListener('djlink-artwork', listener);
  },
  getDjLinkArtwork: () => ipcRenderer.invoke('get-djlink-artwork'),
  // DJ-Link deck roster: EVERY deck with a track loaded, not
  // just the one the show clock follows. Song linking needs
  // this to recognise a track cued in any player. Small and
  // coalesced to ~20 Hz by the main process.
  onDjlinkDecks: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('djlink-decks', listener);
    return () => ipcRenderer.removeListener('djlink-decks', listener);
  },
  // DJ-Link Clip Transport master arm + per-deck disarms.
  getDjLinkTransportSettings: () => ipcRenderer.invoke('get-djlink-transport-settings'),
  setDjLinkTransportSettings: (settings) => ipcRenderer.invoke('set-djlink-transport-settings', settings),
  // OSC
  initializeOsc: (config) => ipcRenderer.invoke('initialize-osc', config),
  sendOscMessage: (address, args) => ipcRenderer.send('send-osc-message', address, args),
  closeOsc: () => ipcRenderer.send('close-osc'),
  onOscMessageReceived: (callback) => {
    const listener = (event, message) => callback(message);
    ipcRenderer.on('osc-message-received', listener);
    return () => ipcRenderer.removeListener('osc-message-received', listener);
  },
  // NDI
  ndiFindSources: () => ipcRenderer.invoke('ndi-find-sources'),
  ndiUpdateSettings: (settings) => ipcRenderer.invoke('ndi-update-settings', settings),
  ndiCreateReceiver: (sourceName) => ipcRenderer.invoke('ndi-create-receiver', sourceName),
  ndiCaptureVideo: () => ipcRenderer.invoke('ndi-capture-video'),
  ndiDestroyReceiver: () => ipcRenderer.invoke('ndi-destroy-receiver'),
  ndiRendererReady: () => ipcRenderer.send('ndi-renderer-ready'),
  onNdiFrame: (callback) => {
    const listener = (event, frame) => callback(frame);
    ipcRenderer.on('ndi-frame', listener);
    return () => ipcRenderer.removeListener('ndi-frame', listener);
  },
});
