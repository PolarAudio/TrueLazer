import { app, BrowserWindow, Menu, ipcMain, dialog, session, shell, clipboard } from 'electron';
import url, { fileURLToPath, pathToFileURL } from 'url';
import path, { dirname } from 'path';
import fs from 'fs';
import os from 'os';
import Store from 'electron-store'; // No .default needed for ESM
import https from 'https';
import getSystemFonts from 'get-system-fonts';
import { execFile } from 'child_process';
import dgram from 'dgram';
import { redactPrivateInfo } from './src/utils/redact.js';
import { isAllowedExternalUrl } from './src/utils/externalUrl.js';
import { shouldAutoCheck, shouldOfferVersion, isPrereleaseVersion } from './src/utils/updatePolicy.js';
import { buildWindowTitle } from './src/utils/windowTitle.js';
import { translate } from './src/i18n/translate.js';
import { TRANSLATIONS } from './src/i18n/translations.js';
import { buildTimelineExportProject } from './src/utils/timelineProjectExport.js';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { decodeProlinkPacket } = require('./src/utils/prodjBeats.js');

// ES module equivalent of __dirname and __filename
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

import dacCommunication from './main/dac-communication.cjs';
const { discoverDacs, sendFrame, sendIdleFrame, getNetworkInterfaces, getDacServices, closeAll, stopSending, setDacStatusCallback, locateDac } = dacCommunication;
const showbridgeModule = require('./main/showbridge-communication.cjs');

// Companion (Laser Zone Tool) — PIN-protected LAN server for phones/tablets.
// Off by default; starts only via companion-start IPC (Settings toggle).
import companionModule from './main/companion-server.cjs';
const { createCompanionServer, generatePin, scanChannelKeys, unionAvailableKeys } = companionModule;

// Setup DAC Status Listener
setDacStatusCallback((ip, status) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dac-status', { ip, status });
  }
});

// Load Native NDI Wrapper
let ndi;
try {
  const nativeModulePath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'native', 'build', 'Release')
    : path.join(__dirname, 'native', 'build', 'Release');

  // On Windows, we need to ensure the DLL is in the search path
  if (process.platform === 'win32') {
    process.env.PATH = nativeModulePath + path.delimiter + process.env.PATH;
  }

  const ndiModule = require(path.join(nativeModulePath, 'ndi_wrapper.node'));
  ndi = new ndiModule.NdiWrapper();
  console.log('NDI Wrapper loaded successfully from:', nativeModulePath);
  if (ndi.initialize()) {
    console.log('NDI initialized');
  } else {
    console.error('Failed to initialize NDI');
  }
} catch (e) {
  console.error('Failed to load NDI wrapper:', e);
}

// Fix for "Unable to move the cache: Zugriff verweigert (0x5)"
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('disable-http-cache');
// Suppress Autofill.enable and Autofill.setAddresses errors in console
app.commandLine.appendSwitch('disable-autofill');

const isDev = process.env.NODE_ENV === 'development';
let currentLocale = 'en';
const m = (key, fallback, params) => {
    const v = translate(currentLocale, key, params);
    return v === key ? (fallback ?? key) : v;
};

// Persistent main-process log. Packaged Electron apps have no visible console,
// so on a silent crash everything is lost. Mirror console output to
// %APPDATA%/TrueLazer/logs/main.log to make future crashes diagnosable.
//
// The paths are resolved lazily: app.getPath() is not safe to call before
// the ready event on every platform, and module scope runs long before that.
let logDir = null;
let logPath = null;
const getLogPaths = () => {
    if (!logPath) {
        logDir = path.join(app.getPath('userData'), 'logs');
        logPath = path.join(logDir, 'main.log');
    }
    return { logDir, logPath };
};

// Writes are chained rather than fired in parallel: concurrent appends to the
// same file can land out of order, and a log whose entries are interleaved
// incorrectly is worse than no log at all.
let logWriteChain = Promise.resolve();
let logDirReady = null;
const ensureLogDir = () => {
    if (!logDirReady) {
        const { logDir: dir } = getLogPaths();
        logDirReady = fs.promises.mkdir(dir, { recursive: true }).catch(() => { });
    }
    return logDirReady;
};

const appendToLog = (level, line) => {
    const { logPath: target } = getLogPaths();
    const entry = `[${new Date().toISOString()}] [${String(level).toUpperCase()}] ${line}\n`;
    logWriteChain = logWriteChain
        .then(() => ensureLogDir())
        .then(() => fs.promises.appendFile(target, entry))
        .catch(() => { /* logging must never crash the app */ });
};

const startFileLog = () => {
    ensureLogDir().then(() => {
        ['error', 'warn', 'log', 'info', 'debug'].forEach(level => {
            const original = console[level];
            console[level] = (...args) => {
                original(...args);
                try {
                    const line = args.map(a => {
                        if (a instanceof Error) return a.stack || a.message;
                        try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); }
                    }).join(' ');
                    appendToLog(level, line);
                } catch { /* logging must never crash the app */ }
            };
        });
    });
};

// Defensive safety net: async errors from third-party/legacy modules (e.g. a
// native addon whose entry point goes missing) would otherwise kill the whole
// app. Log them instead of crashing.
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
});

let mainWindow; // Global variable to store the main window instance
let currentThumbnailRenderMode = 'still'; // Global variable to store the current thumbnail render mode
let audioDevices = []; // Global variable to store audio devices
let currentAudioDeviceId = 'default';

// Native OS popups (native context menus, file dialogs) can keep the window's
// activation even after they close — the renderer keeps painting but pointer
// events never reach it, so buttons/selects look dead until the user
// re-activates the window. Any native popup must be followed by a focus
// restore for the main window, or the app appears broken until the user
// clicks elsewhere and back.
const restoreWindowFocus = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const win = mainWindow;
  // Defer so the OS finishes dismissing the popup/dialog before we reclaim
  // activation (focusing while it still holds activation just no-ops).
  setTimeout(() => {
    if (!win.isDestroyed()) win.focus();
  }, 80);
};

// Open a native popup menu and hand activation back to the main window when
// it closes. Use this INSTEAD of menu.popup({ window: mainWindow }) directly.
const popupWithFocusRestore = (menu) => {
  if (!menu) return;
  menu.once('menu-will-close', restoreWindowFocus);
  menu.popup({ window: mainWindow });
};

// Same guarantee for the native file dialogs: patch the shared dialog object
// once so every showOpenDialog/showSaveDialog call (all 16 sites, present and
// future) restores window activation after the dialog resolves.
try {
  const origShowOpenDialog = dialog.showOpenDialog.bind(dialog);
  const origShowSaveDialog = dialog.showSaveDialog.bind(dialog);
  dialog.showOpenDialog = async (...args) => {
    const r = await origShowOpenDialog(...args);
    restoreWindowFocus();
    return r;
  };
  dialog.showSaveDialog = async (...args) => {
    const r = await origShowSaveDialog(...args);
    restoreWindowFocus();
    return r;
  };
} catch (e) {
  console.warn('[focus] native dialog focus restore not installed:', e);
}

// Define the schema for settings
const schema = {
  renderSettings: {
    type: 'object',
    properties: {
      showBeamEffect: { type: 'boolean', default: true },
      beamRenderMode: { type: 'string', default: 'both' },
      worldShowBeamEffect: { type: 'boolean', default: true },
      worldBeamRenderMode: { type: 'string', default: 'both' },
      previewScanRate: { type: 'number', default: 1 },
      fadeAlpha: { type: 'number', default: 0.1 },
      beamAlpha: { type: 'number', default: 0.1 }
    },
    default: {}
  },
  theme: { type: 'string', default: 'orange' },
  thumbnailRenderMode: { type: 'string', default: 'still' },
  midiMappings: { type: 'object', default: {} },
  artnetMappings: { type: 'object', default: {} },
  keyboardMappings: { type: 'object', default: {} },
  selectedMidiInputId: { type: 'string', default: '' },
  selectedAudioInputDeviceId: { type: 'string', default: 'default' },
  fftSettings: { type: 'object', default: {} },
  shortcutsState: {
    type: 'object',
    properties: {
      midi: { type: 'boolean' },
      artnet: { type: 'boolean' },
      osc: { type: 'boolean' },
      keyboard: { type: 'boolean' }
    },
    default: {
      midi: false,
      artnet: false,
      osc: false,
      keyboard: false
    }
  },
  selectedDac: {
    anyOf: [
      { type: 'object' },
      { type: 'null' }
    ],
    default: null
  },
  loadedClips: { type: 'array', default: [] }, // Reverted to original
  clipNames: { type: 'array', default: [] },
  dacGroups: { type: 'object', default: {} },
  dacOutputSettings: { type: 'object', default: {} },
  sliderValue: { type: 'object', default: {} }, // Placeholder for slider values
  dacAssignment: { type: 'object', default: {} }, // Placeholder for DAC assignments
  lastOpenedProject: {
    anyOf: [
      { type: 'string' },
      { type: 'null' }
    ],
    default: null
  },
  prolinkSettings: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', default: false },
      deviceId: { type: 'string', default: '' },
      selectedDevice: { type: 'string', default: '' },
      bpmSource: { type: 'string', default: 'prolink' },
    },
    default: {
      enabled: false,
      deviceId: '',
      selectedDevice: '',
      bpmSource: 'prolink',
    }
  },
  stagelinqSettings: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', default: false },
      deviceId: { type: 'string', default: '' },
      selectedDevice: { type: 'string', default: '' },
      bpmSource: { type: 'string', default: 'stagelinq' },
    },
    default: {
      enabled: false,
      deviceId: '',
      selectedDevice: '',
      bpmSource: 'stagelinq',
    }
  },
  abletonlinkSettings: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', default: false },
      quantum: { type: 'number', default: 4 },
      startStopSync: { type: 'boolean', default: true },
    },
    default: {
      enabled: false,
      quantum: 4,
      startStopSync: true,
    }
  },
  // DJ-Link Clip Transport — the master arm for deck-driven clip playback.
  // `blockedDecks` holds deckKeys the operator has individually disarmed, so a
  // link can be muted for one player without unlinking the clips.
  djLinkTransportSettings: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', default: false },
      blockedDecks: { type: 'array', items: { type: 'string' }, default: [] },
    },
    default: {
      enabled: false,
      blockedDecks: [],
    }
  },
  // Auto-update preferences. `pendingVersion` holds a version the user chose
  // to install on the next launch rather than restarting mid-show.
  updatePreferences: {
    type: 'object',
    properties: {
      autoCheck: { type: 'boolean', default: true },
      allowPrerelease: { type: 'boolean', default: false },
      skippedVersion: { type: 'string', default: '' },
      lastCheckAt: { type: 'number', default: 0 },
      pendingVersion: { type: 'string', default: '' },
    },
    default: {
      autoCheck: true,
      allowPrerelease: false,
      skippedVersion: '',
      lastCheckAt: 0,
      pendingVersion: '',
    }
  },
};

// Initialize electron-store
const store = new Store({ schema });
// store.clear(); // Uncomment to clear store on startup for debugging

// Apply persisted Showbridge tuning values (tunable for testing)
const applyPersisted = (key, setterName) => {
  const v = store.get(key);
  if (typeof v === 'number' && showbridgeModule[setterName]) showbridgeModule[setterName](v);
};
applyPersisted('showbridgeChunkStaggerMs', 'setChunkStaggerMs');
applyPersisted('showbridgeLeadInCount', 'setLeadInCount');
applyPersisted('showbridgeHoldCount', 'setHoldCount');
applyPersisted('showbridgeCloseShapeThreshold', 'setCloseShapeThreshold');
applyPersisted('showbridgeInterpStepSize', 'setInterpStepSize');
applyPersisted('showbridgePps', 'setShowbridgePps');

let shortcutsState = store.get('shortcutsState');

let prolinkSettings = store.get('prolinkSettings') || { enabled: false, deviceId: '', selectedDevice: '', bpmSource: 'prolink' };
let stagelinqSettings = store.get('stagelinqSettings') || { enabled: false, deviceId: '', selectedDevice: '', bpmSource: 'stagelinq' };
let abletonlinkSettings = store.get('abletonlinkSettings') || { enabled: false, quantum: 4, startStopSync: true };
let djLinkTransportSettings = store.get('djLinkTransportSettings') || { enabled: false, blockedDecks: [] };

// Global variables for ArtNet and OSC
let artnetInstance = null;
let artnetSender = null;
let artnetReceivers = new Map();
let artnetUniverseBuffers = new Map();
let artnetDirtyUniverses = new Set();
let artnetThrottler = null;
let oscUdpPort = null;

const getOrCreateReceiver = (universe) => {
  if (artnetReceivers.has(universe)) return artnetReceivers.get(universe);

  const receiver = artnetInstance.newReceiver({
    subnet: 0,
    universe: universe,
    net: 0
  });

  receiver.on('data', (data) => {
    artnetUniverseBuffers.set(universe, data);
    artnetDirtyUniverses.add(universe);
  });

  artnetReceivers.set(universe, receiver);
  return receiver;
};

const startArtnetThrottler = () => {
  if (artnetThrottler) return;
  artnetThrottler = setInterval(() => {
    if (artnetDirtyUniverses.size === 0 || !mainWindow || mainWindow.isDestroyed()) return;
    artnetDirtyUniverses.forEach(universe => {
      const data = artnetUniverseBuffers.get(universe);
      if (data) mainWindow.webContents.send('artnet-data-received', { universe, data });
    });
    artnetDirtyUniverses.clear();
  }, 30);
};

const stopArtnetThrottler = () => {
  if (artnetThrottler) {
    clearInterval(artnetThrottler);
    artnetThrottler = null;
  }
};

// IPC handlers for ArtNet
ipcMain.handle('initialize-artnet', async (event, options = {}) => {
  try {
    const { interfaceAddress } = options;
    if (!artnetInstance) {
      const dmxlib = await import('dmxnet');
      // dmxnet exports an object with a 'dmxnet' property which is the actual class
      const DMXnet = dmxlib.dmxnet || (dmxlib.default && dmxlib.default.dmxnet) || dmxlib.default || dmxlib;

      artnetInstance = new DMXnet({
        log: { level: 'error' },
        ip: interfaceAddress || undefined
      });
      // Initialize a default sender for Universe 0
      artnetSender = artnetInstance.newSender({
        ip: "255.255.255.255",
        subnet: 0,
        universe: 0,
        net: 0
      });

      // Initialize a receiver for Universe 0 by default
      getOrCreateReceiver(0);
      startArtnetThrottler();
    }
    return { success: true };
  } catch (error) {
    console.error('Failed to initialize ArtNet:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.on('artnet-listen-universe', (event, universe) => {
  if (artnetInstance) {
    getOrCreateReceiver(universe);
  }
});

ipcMain.handle('get-artnet-mappings', () => {
  return store.get('artnetMappings') || {};
});

ipcMain.handle('save-artnet-mappings', (event, mappings) => {
  store.set('artnetMappings', mappings);
  return { success: true };
});

ipcMain.handle('export-mappings', async (event, mappings, type) => {
  const documentsPath = app.getPath('documents');
  const userMappingsPath = path.join(documentsPath, 'TrueLazer', 'Mappings');
  const defaultPath = path.join(userMappingsPath, `TrueLazer_${type}_Mappings.json`);

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: `Export ${type.toUpperCase()} Mappings`,
    defaultPath,
    filters: [{ name: 'JSON Files', extensions: ['json'] }]
  });

  if (canceled || !filePath) return false;

  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, JSON.stringify(mappings, null, 2));
    return true;
  } catch (error) {
    console.error(`Failed to export ${type} mappings:`, error);
    return false;
  }
});

ipcMain.handle('import-mappings', async (event, type) => {
  const documentsPath = app.getPath('documents');
  const userMappingsPath = path.join(documentsPath, 'TrueLazer', 'Mappings');

  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: `Import ${type.toUpperCase()} Mappings`,
    defaultPath: userMappingsPath,
    filters: [{ name: 'JSON Files', extensions: ['json'] }],
    properties: ['openFile']
  });

  if (canceled || filePaths.length === 0) return { success: false };

  try {
    const data = await fs.promises.readFile(filePaths[0], 'utf-8');
    const mappings = JSON.parse(data);
    return { success: true, mappings };
  } catch (error) {
    console.error(`Failed to import ${type} mappings:`, error);
    return { success: false, error: error.message };
  }
});

// Commented out to avoid issues with schema

ipcMain.handle('get-artnet-universes', () => {
  // Return a list of 16 universes
  return Array.from({ length: 16 }, (_, i) => ({
    id: `universe-${i}`,
    name: `Universe ${i}${i === 0 ? ' (Default)' : ''}`
  }));
});

ipcMain.on('send-artnet-data', (event, universe, channel, value) => {
  if (artnetSender) {
    try {
      artnetSender.prepChannel(channel, value);
      artnetSender.transmit();
    } catch (e) {
      console.error("ArtNet Send Error:", e);
    }
  }
});

ipcMain.on('close-artnet', () => {
  if (artnetInstance) {
    stopArtnetThrottler();
    artnetReceivers.clear();
    artnetUniverseBuffers.clear();
    artnetDirtyUniverses.clear();
    artnetInstance = null;
    artnetSender = null;
  }
});
// IPC handlers for OSC
ipcMain.handle('initialize-osc', async (event, config) => {
  try {
    const osc = (await import('osc')).default;

    if (oscUdpPort) {
      oscUdpPort.close();
    }

    oscUdpPort = new osc.UDPPort({
      localAddress: "0.0.0.0",
      localPort: config.localPort || 57121,
      remoteAddress: config.remoteAddress || "127.0.0.1",
      remotePort: config.remotePort || 57120,
      metadata: true
    });

    oscUdpPort.on("message", (oscMessage) => {
      if (mainWindow) mainWindow.webContents.send('osc-message-received', { oscMessage });
    });

    oscUdpPort.on("error", (error) => {
      console.error("OSC Error:", error);
    });

    oscUdpPort.open();
    return { success: true };
  } catch (error) {
    console.error('Failed to initialize OSC:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.on('send-osc-message', (event, address, args) => {
  if (oscUdpPort) {
    oscUdpPort.send({
      address: address,
      args: args // args should be array of { type, value } or inferred
    });
  }
});

ipcMain.on('close-osc', () => {
  if (oscUdpPort) {
    oscUdpPort.close();
    oscUdpPort = null;
  }
});

// IPC handlers for settings
ipcMain.handle('get-all-settings', (event) => {
  return store.store;
});

ipcMain.handle('get-last-seen-whats-new-version', () => {
  return store.get('lastSeenWhatsNewVersion') || '';
});

ipcMain.handle('set-last-seen-whats-new-version', (event, version) => {
  store.set('lastSeenWhatsNewVersion', version || '');
  return true;
});

ipcMain.handle('set-render-settings', (event, renderSettings) => {
  store.set('renderSettings', renderSettings);
});

ipcMain.handle('set-fft-settings', (event, fftSettings) => {
  store.set('fftSettings', fftSettings);
});

// Showbridge chunk stagger (tunable inter-chunk spacing for testing)
ipcMain.handle('get-showbridge-chunk-stagger', () => {
  return showbridgeModule.getChunkStaggerMs ? showbridgeModule.getChunkStaggerMs() : 6;
});
ipcMain.handle('set-showbridge-chunk-stagger', (event, ms) => {
  const v = Number(ms);
  if (Number.isFinite(v) && v >= 0) {
    if (showbridgeModule.setChunkStaggerMs) showbridgeModule.setChunkStaggerMs(v);
    store.set('showbridgeChunkStaggerMs', v);
  }
  return showbridgeModule.getChunkStaggerMs ? showbridgeModule.getChunkStaggerMs() : 6;
});

// Showbridge tuning knobs (tunable for testing)
ipcMain.handle('get-showbridge-lead-in', () => showbridgeModule.getLeadInCount ? showbridgeModule.getLeadInCount() : 10);
ipcMain.handle('set-showbridge-lead-in', (event, v) => {
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) { if (showbridgeModule.setLeadInCount) showbridgeModule.setLeadInCount(n); store.set('showbridgeLeadInCount', n); }
  return showbridgeModule.getLeadInCount ? showbridgeModule.getLeadInCount() : 10;
});
ipcMain.handle('get-showbridge-hold-count', () => showbridgeModule.getHoldCount ? showbridgeModule.getHoldCount() : 20);
ipcMain.handle('set-showbridge-hold-count', (event, v) => {
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) { if (showbridgeModule.setHoldCount) showbridgeModule.setHoldCount(n); store.set('showbridgeHoldCount', n); }
  return showbridgeModule.getHoldCount ? showbridgeModule.getHoldCount() : 20;
});
ipcMain.handle('get-showbridge-close-threshold', () => showbridgeModule.getCloseShapeThreshold ? showbridgeModule.getCloseShapeThreshold() : 0.05);
ipcMain.handle('set-showbridge-close-threshold', (event, v) => {
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) { if (showbridgeModule.setCloseShapeThreshold) showbridgeModule.setCloseShapeThreshold(n); store.set('showbridgeCloseShapeThreshold', n); }
  return showbridgeModule.getCloseShapeThreshold ? showbridgeModule.getCloseShapeThreshold() : 0.05;
});
ipcMain.handle('get-showbridge-interp-step', () => showbridgeModule.getInterpStepSize ? showbridgeModule.getInterpStepSize() : 0.05);
ipcMain.handle('set-showbridge-interp-step', (event, v) => {
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) { if (showbridgeModule.setInterpStepSize) showbridgeModule.setInterpStepSize(n); store.set('showbridgeInterpStepSize', n); }
  return showbridgeModule.getInterpStepSize ? showbridgeModule.getInterpStepSize() : 0.05;
});
ipcMain.handle('get-showbridge-pps', () => showbridgeModule.getShowbridgePps ? showbridgeModule.getShowbridgePps() : 30);
ipcMain.handle('set-showbridge-pps', (event, v) => {
  const n = Number(v);
  if (Number.isFinite(n) && n >= 1 && n <= 255) { if (showbridgeModule.setShowbridgePps) showbridgeModule.setShowbridgePps(n); store.set('showbridgePps', n); }
  return showbridgeModule.getShowbridgePps ? showbridgeModule.getShowbridgePps() : 30;
});

ipcMain.handle('set-selected-audio-input', (event, deviceId) => {
  store.set('selectedAudioInputDeviceId', deviceId);
});

ipcMain.handle('set-theme', (event, theme) => {
  store.set('theme', theme);
});

// The per-output settings (dimmer, output area, safety zones, PPS, ...) are
// edited from two places - the Show Control page and the Timeline - and each
// side keeps its own in-memory copy. Replacing the stored map outright meant
// whichever side saved last silently reverted the other side's edits, and the
// other side never learned about them at all.
//
// So: MERGE into the stored map (a key that is not in the incoming map keeps
// its stored value) and tell every window that something changed, so both
// sides reload the same map.
ipcMain.handle('set-dac-output-settings', (event, dacOutputSettings) => {
  const incoming = (dacOutputSettings && typeof dacOutputSettings === 'object') ? dacOutputSettings : {};
  const current = store.get('dacOutputSettings') || {};
  const merged = { ...current, ...incoming };
  store.set('dacOutputSettings', merged);
  broadcastDacOutputSettings(merged);
  // Forward desktop edits live to any companion clients (phones).
  try {
    if (typeof companionServer !== 'undefined' && companionServer && companionServer.getStatus().running) {
      for (const [key, settings] of Object.entries(incoming)) {
        if (settings && typeof settings === 'object') {
          companionServer.broadcastSettingsChanged(key, settings, null, 'desktop');
        }
      }
    }
  } catch { /* companion must never break the desktop save path */ }
});

// Push the current map to every open window.
function broadcastDacOutputSettings(settings) {
  const payload = settings || store.get('dacOutputSettings') || {};
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('dac-output-settings-changed', payload);
  }
}

// ---------------------------------------------------------------------------
// Companion (Laser Zone Tool) — Step 3 IPC. Off by default. The server reads
// via store.get and writes via the same merge + broadcast so desktop windows
// and phones always converge on one map. PIN rotates on every start.
// ---------------------------------------------------------------------------
let companionServer = null;
let companionStaticDir = null;
// Which outputs the phone may see/edit. Two sources feed this, unioned:
//   companionReportedKeys — the desktop window's live DAC list (a scan or the
//     open project), pushed from App.jsx via companion-set-available
//   companionScanKeys     — what the last discovery in THIS process found,
//     recorded straight from the discover/get-services IPC below
// Keeping both means a phone does not depend on a single renderer effect
// firing at the right moment; whichever source updates first makes the
// hardware visible, and either one going stale cannot blank the list.
let companionReportedKeys = null; // Set<string>|null
let companionScanKeys = null;     // Set<string>|null
let companionScanChannels = new Map(); // ip -> Set<string> from the latest scan
let companionPublishedCount = null;

function getCompanionAvailableKeys() {
  return unionAvailableKeys(companionReportedKeys, companionScanKeys);
}

function publishCompanionAvailability(source) {
  const keys = getCompanionAvailableKeys();
  try {
    if (companionServer && companionServer.getStatus().running) {
      // null = no filter (no source has reported yet)
      companionServer.setAvailableKeys(keys ? [...keys] : null);
    }
  } catch { /* availability must never break a scan */ }
  const count = keys ? keys.size : null;
  if (count !== companionPublishedCount) {
    companionPublishedCount = count;
    console.log(`[Companion] outputs offered to phones: ${count == null ? 'all' : count} (${source})`);
  }
  return count;
}

// A scan replaces the previous scan's channels: hardware that is gone must
// disappear. The desktop-reported list is left alone until the renderer
// pushes the new one, so the phone does not flicker mid-scan.
function recordCompanionScanStart(dacs) {
  companionScanChannels = new Map();
  for (const dac of Array.isArray(dacs) ? dacs : []) {
    if (dac && typeof dac.ip === 'string' && dac.ip) companionScanChannels.set(dac.ip, new Set());
  }
  companionScanKeys = new Set();
  publishCompanionAvailability('scan');
}

function recordCompanionScanServices(ip, type, services) {
  if (typeof ip !== 'string' || !ip) return;
  companionScanChannels.set(ip, scanChannelKeys(ip, type, services));
  const all = new Set();
  for (const set of companionScanChannels.values()) {
    for (const key of set) all.add(key);
  }
  companionScanKeys = all;
  publishCompanionAvailability('scan');
}

function getCompanionStaticDir() {
  if (companionStaticDir) return companionStaticDir;
  // dist/companion ships inside the asar (see package.json files dist/**/*),
  // so resolve relative to __dirname in both dev and packaged builds.
  companionStaticDir = path.join(__dirname, 'dist', 'companion');
  return companionStaticDir;
}
function ensureCompanionServer() {
  if (!companionServer) {
    companionServer = createCompanionServer({
      getSettingsMap: () => store.get('dacOutputSettings') || {},
      getAvailableKeys: () => {
        const keys = getCompanionAvailableKeys();
        return keys ? [...keys] : null;
      },
      applySettingsPatch: (key, next, meta) => {
        // Same merge semantic as set-dac-output-settings, single key.
        const current = store.get('dacOutputSettings') || {};
        store.set('dacOutputSettings', { ...current, [key]: next });
        const merged = store.get('dacOutputSettings') || {};
        broadcastDacOutputSettings(merged);
        // Echo to phones so desktop edits appear live on the companion too.
        companionServer && companionServer.broadcastSettingsChanged(key, next, meta.revision, 'desktop');
      },
      staticDir: getCompanionStaticDir(),
    });
  }
  return companionServer;
}
ipcMain.handle('companion-start', async () => {
  const srv = ensureCompanionServer();
  // Fresh PIN per enable session: a stale printed QR can never reopen
  // a phone from an older show.
  try { srv.setPin(generatePin()); } catch {}
  const status = await srv.start();
  console.log(`[Companion] started at ${status.url} (mDNS ${status.mdns?.instance || ''})`);
  return status;
});
ipcMain.handle('companion-stop', async () => {
  if (!companionServer) return { running: false };
  const status = await companionServer.stop();
  console.log('[Companion] stopped');
  return status;
});
ipcMain.handle('companion-status', async () => {
  if (!companionServer) return { running: false };
  return companionServer.getStatus();
});
ipcMain.handle('companion-set-available', async (_event, payload) => {
  const keys = Array.isArray(payload?.keys) ? payload.keys.filter((k) => typeof k === 'string') : null;
  companionReportedKeys = keys ? new Set(keys) : null;
  const count = publishCompanionAvailability('desktop');
  return { ok: true, count: count ?? 0 };
});
ipcMain.handle('companion-rotate-pin', async () => {
  if (!companionServer || !companionServer.getStatus().running) {
    return { ok: false, error: 'Companion is not running.' };
  }
  companionServer.setPin(generatePin());
  const status = companionServer.getStatus();
  console.log(`[Companion] PIN rotated at ${status.url}`);
  return { ok: true, status };
});
ipcMain.handle('companion-qr', async (_event, payload) => {
  if (!companionServer) return { ok: false, error: 'Companion is not running.' };
  const status = companionServer.getStatus();
  if (!status.running) return { ok: false, error: 'Companion is not running.' };
  // Prefer the caller's LAN pick, else the first non-loopback address.
  const want = payload && typeof payload.address === 'string' ? payload.address : null;
  const lane = want && (status.lan || []).some((l) => l.address === want)
    ? want
    : (status.lan && status.lan[0] ? status.lan[0].address : '127.0.0.1');
  const url = `http://${lane}:${status.port}/?pin=${status.pin}`;
  try {
    const QRCode = require('qrcode');
    const dataUrl = await QRCode.toDataURL(url, { width: 200, margin: 1, errorCorrectionLevel: 'M' });
    return { ok: true, url, dataUrl };
  } catch (e) {
    return { ok: false, url, error: e.message };
  }
});

ipcMain.handle('set-thumbnail-render-mode', (event, mode) => {
  store.set('thumbnailRenderMode', mode);
});

ipcMain.handle('set-selected-dac', (event, dac) => {
  store.set('selectedDac', dac);
  if (dac && dac.ip) {
    dacCommunication.connectDac(dac.ip, dac.type);
  }
});

ipcMain.handle('get-midi-mappings', () => {
  return store.get('midiMappings') || {};
});

ipcMain.handle('save-midi-mappings', (event, mappings) => {
  store.set('midiMappings', mappings);
  return { success: true };
});

ipcMain.handle('get-keyboard-mappings', () => {
  return store.get('keyboardMappings') || {};
});

ipcMain.handle('save-keyboard-mappings', (event, mappings) => {
  store.set('keyboardMappings', mappings);
  return { success: true };
});

ipcMain.handle('save-selected-midi-input', (event, inputId) => {
  store.set('selectedMidiInputId', inputId);
  return { success: true };
});

ipcMain.handle('get-selected-midi-input', () => {
  return store.get('selectedMidiInputId') || '';
});

ipcMain.handle('get-dac-groups', () => {
  return store.get('dacGroups') || {};
});

ipcMain.handle('save-dac-groups', (event, groups) => {
  store.set('dacGroups', groups);
  return { success: true };
});

ipcMain.handle('set-loaded-clips', (event, loadedClips) => {
  console.log('Received loadedClips:', loadedClips);
  store.set('loadedClips', loadedClips);
});

// Function to get or create the default project path
async function getDefaultProjectPath() {
  const documentsPath = app.getPath('documents');
  const projectPath = path.join(documentsPath, 'TrueLazer', 'Projects');

  try {
    await fs.promises.mkdir(projectPath, { recursive: true });
    return projectPath;
  } catch (error) {
    console.error('Failed to create default project path:', error);
    return null;
  }
}

async function initializeUserData() {
  const documentsPath = app.getPath('documents');
  const userDataPath = path.join(documentsPath, 'TrueLazer');
  const userIldaPath = path.join(userDataPath, 'ILDA-FILES');
  const userMappingsPath = path.join(userDataPath, 'Mappings');

  try {
    await fs.promises.mkdir(userDataPath, { recursive: true });
    await fs.promises.mkdir(userIldaPath, { recursive: true });
    await fs.promises.mkdir(userMappingsPath, { recursive: true });

    // 1. Copy default ILDA assets
    const resourcePath = app.isPackaged
      ? path.join(process.resourcesPath, 'ILDA-FILES')
      : path.join(__dirname, 'src', 'ILDA-FILE-FORMAT-FILES');

    if (fs.existsSync(resourcePath)) {
      const sourceFiles = await fs.promises.readdir(resourcePath);
      for (const file of sourceFiles) {
        const srcFile = path.join(resourcePath, file);
        const destFile = path.join(userIldaPath, file);
        try {
          await fs.promises.access(destFile);
        } catch {
          const stat = await fs.promises.stat(srcFile);
          if (stat.isFile()) await fs.promises.copyFile(srcFile, destFile);
        }
      }
    }

    // 2. Copy default Mapping files
    let mappingSourcePath = path.join(__dirname, 'src');
    if (app.isPackaged) {
      const nextToExe = path.join(path.dirname(process.execPath), 'Mappings');
      const inResources = path.join(process.resourcesPath, 'Mappings');
      if (fs.existsSync(nextToExe)) mappingSourcePath = nextToExe;
      else if (fs.existsSync(inResources)) mappingSourcePath = inResources;
    }

    console.log(`[Init] Checking for default mappings in: ${mappingSourcePath}`);

    if (fs.existsSync(mappingSourcePath)) {
      const mappingFiles = await fs.promises.readdir(mappingSourcePath);
      for (const file of mappingFiles) {
        if (file.toLowerCase().endsWith('mappings.json')) {
          const srcFile = path.join(mappingSourcePath, file);
          const destFile = path.join(userMappingsPath, file);
          try {
            await fs.promises.access(destFile);
          } catch {
            console.log(`[Init] Copying default mapping: ${file}`);
            await fs.promises.copyFile(srcFile, destFile);
          }
        }
      }
    }

    return { userIldaPath, userMappingsPath };
  } catch (e) {
    console.warn("Could not initialize user data:", e);
    return { userIldaPath, userMappingsPath };
  }
}

ipcMain.handle('get-default-project-path', async () => {
  return await getDefaultProjectPath();
});

// Latest ILD directory listing per directory, so the renderer never waits on a
// fs.readdir round-trip again for the same folder (tab re-opens, re-mounts).
// TTL keeps it fresh if the user drops files into the folder while running.
const ildFileListCache = new Map(); // directoryPath -> { ts, files }
const ILD_LIST_TTL_MS = 10000;
let ildDefaultPath = null;

async function listIldFiles(directoryPath) {
  const cached = ildFileListCache.get(directoryPath);
  if (cached && Date.now() - cached.ts < ILD_LIST_TTL_MS) {
    return cached.files;
  }
  let files = [];
  try {
    const fullPath = path.isAbsolute(directoryPath) ? directoryPath : path.join(__dirname, directoryPath);
    const entries = await fs.promises.readdir(fullPath);
    files = entries.filter(f => f.toLowerCase().endsWith('.ild')).map(f => path.join(directoryPath, f));
  } catch (error) {
    files = [];
  }
  ildFileListCache.set(directoryPath, { ts: Date.now(), files });
  return files;
}

ipcMain.handle('get-user-ilda-path', async () => {
  if (!ildDefaultPath) ildDefaultPath = path.join(app.getPath('documents'), 'TrueLazer', 'ILDA-FILES');
  return ildDefaultPath;
});

// Single round-trip for the default directory's path + listing (LCP fast path).
ipcMain.handle('get-default-ild-files', async () => {
  if (!ildDefaultPath) ildDefaultPath = path.join(app.getPath('documents'), 'TrueLazer', 'ILDA-FILES');
  const files = await listIldFiles(ildDefaultPath);
  return { path: ildDefaultPath, files };
});

ipcMain.handle('get-user-mappings-path', async () => {
  const documentsPath = app.getPath('documents');
  return path.join(documentsPath, 'TrueLazer', 'Mappings');
});

let currentProjectpath = null;

// Which page the renderer is showing: 'main' | 'timeline' | 'shapeBuilder'.
// The renderer reports changes over `ui-current-page`. The application menu is
// rebuilt from this so entries that only make sense on a specific page (the
// clip-deck Layer/Column/Clip menus) are not offered where they do nothing, and
// so Open/Save/New target the right project file.
let currentAppPage = 'main';
const APP_PAGES = ['main', 'timeline', 'shapeBuilder'];

function setAppPage(page) {
  if (!APP_PAGES.includes(page)) return;
  if (page !== currentAppPage) {
    currentAppPage = page;
    buildApplicationMenu(currentThumbnailRenderMode);
  }
  // Also runs on the initial 'main' report, which replaces the document title
  // from index.html with the page-aware project title.
  updateWindowTitle();
}

ipcMain.on('ui-current-page', (_event, page) => setAppPage(page));

// Starting a new document on a page has to clear that page's remembered path.
// The renderer owns the New command (it runs on the active page), so it tells
// main when the document was reset rather than letting the title keep pointing
// at the file that was just discarded.
ipcMain.on('ui-new-project', (_event, page) => {
  const target = APP_PAGES.includes(page) ? page : currentAppPage;
  if (target === 'main') currentProjectpath = null;
  else if (target === 'timeline') currentTimelineProjectPath = null;
  else if (target === 'shapeBuilder') currentShapeProjectPath = null;
  updateWindowTitle();
});

// Timeline project files (Ctrl+S / Ctrl+O in the Timeline window).
//
// Like the Shape Builder handlers above these live at module scope rather than
// inside createWindow(): ipcMain.handle throws when a channel is registered
// twice, and createWindow runs again every time the app is re-activated with no
// windows open (macOS 'activate', and the 'window-all-closed' -> recreate path).
let currentTimelineProjectPath = null;

const resolveAssetPathCandidates = (filePath) => {
  if (!filePath || typeof filePath !== 'string') return [];
  if (path.isAbsolute(filePath)) return [path.normalize(filePath)];
  const candidates = [];
  const seen = new Set();
  const add = (candidate) => {
    const normalized = path.normalize(candidate);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(normalized);
  };
  if (currentTimelineProjectPath) add(path.resolve(path.dirname(currentTimelineProjectPath), filePath));
  if (currentProjectpath) add(path.resolve(path.dirname(currentProjectpath), filePath));
  add(path.resolve(__dirname, filePath));
  return candidates;
};

const resolveExistingAssetPath = async (filePath) => {
  const candidates = resolveAssetPathCandidates(filePath);
  for (const candidate of candidates) {
    try {
      await fs.promises.access(candidate, fs.constants.F_OK);
      return candidate;
    } catch { }
  }
  return candidates[0] || filePath;
};
ipcMain.handle('save-timeline-project', async (event, projectData, defaultName = null, forceDialog = false) => {
  // A saved/open project remembers its file: Ctrl+S then overwrites it
  // silently like any normal editor. A brand-new project (opened from the
  // timeline's local storage, never saved-as) falls through to the Save As
  // dialog automatically - never a null-path crash.
  if (!forceDialog && currentTimelineProjectPath) {
    try {
      await fs.promises.writeFile(currentTimelineProjectPath, JSON.stringify(projectData, null, 2), 'utf8');
      updateWindowTitle();
      return { success: true, filePath: currentTimelineProjectPath };
    } catch (error) { return { success: false, error: error.message }; }
  }
  const name = (typeof defaultName === 'string' && defaultName.trim().length > 0)
    ? defaultName
    : 'timeline-project.json';
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Timeline Project',
    defaultPath: path.join(app.getPath('documents'), 'TrueLazer', name),
    filters: [{ name: 'TrueLazer Timeline Project', extensions: ['json'] }]
  });
  if (canceled || !filePath) return { success: false, canceled: true };
  try {
    await fs.promises.writeFile(filePath, JSON.stringify(projectData, null, 2), 'utf8');
    currentTimelineProjectPath = filePath;
    updateWindowTitle();
    return { success: true, filePath };
  } catch (error) { return { success: false, error: error.message }; }
});

ipcMain.handle('open-timeline-project', async (event) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Open Timeline Project',
    defaultPath: path.join(app.getPath('documents'), 'TrueLazer'),
    filters: [{ name: 'TrueLazer Timeline Project', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths.length) return null;
  try {
    const data = JSON.parse(await fs.promises.readFile(filePaths[0], 'utf8'));
    currentTimelineProjectPath = filePaths[0];
    updateWindowTitle();
    return data;
  } catch (error) {
    return null;
  }
});

ipcMain.handle('export-timeline-project', async (event, projectData) => {
  const defaultDir = currentTimelineProjectPath
    ? path.dirname(currentTimelineProjectPath)
    : path.join(app.getPath('documents'), 'TrueLazer');
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Export Timeline Project',
    defaultPath: defaultDir,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (canceled || !filePaths.length) return { success: false, canceled: true };

  const exportDir = filePaths[0];
  const assetsDir = path.join(exportDir, 'assets');
  const sourceBaseDir = currentTimelineProjectPath ? path.dirname(currentTimelineProjectPath) : null;
  const { projectData: exportedData, assets } = buildTimelineExportProject(projectData || {}, {
    sourceBaseDir,
  });

  const missing = [];
  for (const asset of assets) {
    try {
      await fs.promises.access(asset.sourceAbsPath, fs.constants.F_OK);
    } catch {
      missing.push(asset.sourcePath);
    }
  }
  if (missing.length > 0) {
    return {
      success: false,
      error: `Missing ${missing.length} referenced file(s).`,
      missing,
    };
  }

  try {
    await fs.promises.mkdir(assetsDir, { recursive: true });
    for (const asset of assets) {
      const destAbsPath = path.join(exportDir, asset.destRelativePath);
      await fs.promises.mkdir(path.dirname(destAbsPath), { recursive: true });
      await fs.promises.copyFile(asset.sourceAbsPath, destAbsPath);
    }

    const projectFileName = 'timeline-project.json';
    const projectFilePath = path.join(exportDir, projectFileName);
    await fs.promises.writeFile(projectFilePath, JSON.stringify(exportedData, null, 2), 'utf8');

    currentTimelineProjectPath = projectFilePath;
    updateWindowTitle();
    return { success: true, filePath: projectFilePath, projectData: exportedData, copied: assets.length };
  } catch (error) {
    console.error('Failed to export timeline project:', error);
    return { success: false, error: error.message };
  }
});

// Shape Builder project files. The Shape Builder keeps its working document in
// local component state, so this is the only place it can be persisted - leaving
// the page discards it. Uses its own extension so a shape document is never
// mistaken for a timeline project or a show project.
//
// Registered at module scope, not inside createWindow(): ipcMain.handle throws
// if a channel is registered twice, and createWindow runs again whenever the app
// is re-activated with no windows open.
let currentShapeProjectPath = null;
ipcMain.handle('save-shape-project', async (event, projectData, defaultName = null, forceDialog = false) => {
  if (!forceDialog && currentShapeProjectPath) {
    try {
      await fs.promises.writeFile(currentShapeProjectPath, JSON.stringify(projectData, null, 2), 'utf8');
      updateWindowTitle();
      return { success: true, filePath: currentShapeProjectPath };
    } catch (error) { return { success: false, error: error.message }; }
  }
  const name = (typeof defaultName === 'string' && defaultName.trim().length > 0)
    ? defaultName
    : 'shape-project.tls';
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Shape Project',
    defaultPath: path.join(app.getPath('documents'), 'TrueLazer', name),
    filters: [{ name: 'TrueLazer Shape Project', extensions: ['tls'] }]
  });
  if (canceled || !filePath) return { success: false, canceled: true };
  try {
    await fs.promises.writeFile(filePath, JSON.stringify(projectData, null, 2), 'utf8');
    currentShapeProjectPath = filePath;
    updateWindowTitle();
    return { success: true, filePath };
  } catch (error) { return { success: false, error: error.message }; }
});

ipcMain.handle('open-shape-project', async (event) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Open Shape Project',
    defaultPath: path.join(app.getPath('documents'), 'TrueLazer'),
    filters: [{ name: 'TrueLazer Shape Project', extensions: ['tls', 'json'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths.length) return null;
  try {
    const data = JSON.parse(await fs.promises.readFile(filePaths[0], 'utf8'));
    currentShapeProjectPath = filePaths[0];
    updateWindowTitle();
    return data;
  } catch (error) {
    return null;
  }
});

// DAC Output Settings as a standalone document (`.tlo`).
//
// These settings normally ride along inside the Show project, so starting a new
// project clears them and they cannot be carried to another show. This lets a
// configuration be written once and loaded into any project - or into a show on
// a different machine.
//
// Registered at module scope: ipcMain.handle throws if a channel is registered
// twice, and createWindow() runs again whenever the app is re-activated with no
// windows open.
ipcMain.handle('export-dac-output-settings', async (event, payload) => {
  const defaultPath = path.join(
    app.getPath('documents'),
    'TrueLazer',
    'Outputs',
    'output-settings.tlo'
  );
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Output Settings',
    defaultPath,
    filters: [{ name: 'TrueLazer Output Settings', extensions: ['tlo', 'json'] }]
  });
  if (canceled || !filePath) return { success: false, canceled: true };

  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
    return { success: true, filePath };
  } catch (error) {
    console.error('Failed to export output settings:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('import-dac-output-settings', async (event) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Output Settings',
    defaultPath: path.join(app.getPath('documents'), 'TrueLazer', 'Outputs'),
    filters: [{ name: 'TrueLazer Output Settings', extensions: ['tlo', 'json'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths.length) return { success: false, canceled: true };

  try {
    const data = JSON.parse(await fs.promises.readFile(filePaths[0], 'utf8'));
    return { success: true, data, filePath: filePaths[0] };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Facts for the About window. Resolved here rather than in the renderer so the
// renderer stays a consumer of the preload bridge instead of reading Electron
// and filesystem internals directly.
const collectAppInfo = async () => {
  let appVersion = '';
  let appName = 'TrueLazer';
  let author = '';
  let license = '';
  try {
    const pkgPath = path.join(__dirname, 'package.json');
    const pkg = JSON.parse(await fs.promises.readFile(pkgPath, 'utf8'));
    appVersion = pkg.version || '';
    appName = pkg.productName || pkg.name || appName;
    author = typeof pkg.author === 'string' ? pkg.author : (pkg.author?.name || '');
    license = pkg.license || '';
  } catch (error) {
    console.error('Failed to read package.json for about info:', error);
  }
  return {
    name: appName,
    version: appVersion,
    author,
    license,
    electron: process.versions.electron || '',
    chrome: process.versions.chrome || '',
    node: process.versions.node || '',
    v8: process.versions.v8 || '',
    platform: process.platform,
    arch: process.arch,
    documentsPath: app.getPath('documents'),
    userDataPath: app.getPath('userData'),
  };
};

ipcMain.handle('get-app-info', async () => collectAppInfo());

// ---------------------------------------------------------------------------
// Report window support (bug reports / feature requests)
// ---------------------------------------------------------------------------

// Diagnostics are attached to a public GitHub issue, so anything that could
// identify the person reporting has to go: the Windows account name inside
// paths, e-mail addresses, and MAC addresses. IP addresses are deliberately
// KEPT - DAC troubleshooting is impossible without knowing which address the
// projector was on - and they are already visible to anyone on the LAN.
const redact = (text) => {
  let homeDir = '';
  try { homeDir = os.homedir(); } catch { /* homedir can fail in exotic sandboxes */ }
  return redactPrivateInfo(text, homeDir);
};

// The tail of main.log is the single most useful thing to attach to a bug
// report: it holds the DAC handshake, the last frame that was sent, and any
// exception that was thrown. Read only the last slice of the file so a long
// running show does not pull megabytes across the IPC boundary.
const readLogTail = async (maxLines = 200) => {
  const maxBytes = 256 * 1024;
  const { logPath: target } = getLogPaths();
  try {
    const stat = await fs.promises.stat(target);
    const start = Math.max(0, stat.size - maxBytes);
    const length = Math.min(stat.size - start, maxBytes);
    if (length <= 0) return '';
    const handle = await fs.promises.open(target, 'r');
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      const lines = buffer.toString('utf8').split(/\r?\n/).filter(line => line.trim().length > 0);
      return lines.slice(-maxLines).join('\n');
    } finally {
      await handle.close();
    }
  } catch (error) {
    console.error('Failed to read log tail:', error);
    return '';
  }
};

const appStartedAt = new Date();

ipcMain.handle('get-diagnostics', async (_event, options = {}) => {
  const includeLogs = options.includeLogs !== false;
  const shouldRedact = options.redact !== false;
  const info = await collectAppInfo();
  const cpus = os.cpus() || [];
  const { logDir: logsDir, logPath: logFile } = getLogPaths();

  const diagnostics = {
    app: {
      name: info.name,
      version: info.version,
      electron: info.electron,
      chrome: info.chrome,
      node: info.node,
      v8: info.v8,
      packaged: app.isPackaged,
      startedAt: appStartedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
    },
    system: {
      platform: info.platform,
      arch: info.arch,
      osName: os.type(),
      osRelease: os.release(),
      osVersion: os.version(),
      hostname: os.hostname(),
      cpuModel: cpus.length ? cpus[0].model.trim() : '',
      cpuCores: cpus.length,
      totalMemoryMB: Math.round(os.totalmem() / (1024 * 1024)),
      freeMemoryMB: Math.round(os.freemem() / (1024 * 1024)),
    },
    paths: {
      userData: info.userDataPath,
      documents: info.documentsPath,
      logs: logsDir,
      logFile,
    },
    logTail: '',
  };

  if (includeLogs) {
    diagnostics.logTail = await readLogTail(200);
  }

  if (shouldRedact) {
    diagnostics.paths.userData = redact(diagnostics.paths.userData);
    diagnostics.paths.documents = redact(diagnostics.paths.documents);
    diagnostics.paths.logFile = redact(diagnostics.paths.logFile);
    diagnostics.system.hostname = redact(diagnostics.system.hostname);
    diagnostics.logTail = redact(diagnostics.logTail);
  }

  return diagnostics;
});

// The Report window hands the user a link to a pre-filled GitHub issue.
// The allowlist keeps a stray value from turning the app into a general
// purpose URL opener, and `https:` is required so no local file or custom
// scheme can be launched from renderer content.
ipcMain.handle('open-external-url', async (_event, target) => {
  try {
    if (!isAllowedExternalUrl(target)) {
      return { success: false, error: 'That link is not on the allowlist.' };
    }
    await shell.openExternal(new URL(String(target)).toString());
    return { success: true };
  } catch (error) {
    console.error('Failed to open external URL:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('copy-to-clipboard', async (_event, text) => {
  try {
    clipboard.writeText(String(text ?? ''));
    return { success: true };
  } catch (error) {
    console.error('Failed to write to clipboard:', error);
    return { success: false, error: error.message };
  }
});

// Opens the folder that holds main.log. The existing "open-file-explorer"
// handler is a directory PICKER - this one actually reveals the folder.
ipcMain.handle('open-log-folder', async () => {
  const { logDir: dir } = getLogPaths();
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const error = await shell.openPath(dir);
    return error ? { success: false, error } : { success: true, path: dir };
  } catch (err) {
    console.error('Failed to open log folder:', err);
    return { success: false, error: err.message };
  }
});

function updateWindowTitle() {
  if (!mainWindow) return;
  const projectPath = currentAppPage === 'timeline'
    ? currentTimelineProjectPath
    : currentAppPage === 'shapeBuilder'
      ? currentShapeProjectPath
      : currentProjectpath;
  mainWindow.setTitle(buildWindowTitle({ page: currentAppPage, filePath: projectPath }));
}

// ---------------------------------------------------------------------------
// Quitting with unsaved work
// ---------------------------------------------------------------------------

// The renderer owns the documents, so it is the only side that can say
// whether there is anything to lose. The auto-updater restarts the app, which
// makes this a hard requirement rather than a nicety: an update that silently
// discards a half-built show is not an update anyone wants.
let quitApproved = false;
let quitRequestSeq = 0;
const pendingQuitDecisions = new Map();

const requestRendererQuitDecision = (reason) => new Promise((resolve) => {
  if (!mainWindow || mainWindow.isDestroyed()) return resolve(true);
  const requestId = `quit-${++quitRequestSeq}`;
  // Never hold the app hostage to a renderer that has gone away. The wait has
  // to be generous because the answer arrives only after the user has read
  // and answered the confirmation - and `window.confirm` blocks the renderer
  // while it is up.
  const timer = setTimeout(() => {
    pendingQuitDecisions.delete(requestId);
    console.warn('[Quit] no answer from the renderer; continuing.');
    resolve(true);
  }, 120000);
  pendingQuitDecisions.set(requestId, (proceed) => {
    clearTimeout(timer);
    resolve(!!proceed);
  });
  appendToLog('info', `[Quit] asking the renderer whether it is safe to quit (${reason}).`);
  mainWindow.webContents.send('app-request-quit', { requestId, reason });
});

ipcMain.on('app-quit-decision', (_event, payload) => {
  const { requestId, proceed } = payload || {};
  const settle = pendingQuitDecisions.get(requestId);
  if (!settle) return;
  pendingQuitDecisions.delete(requestId);
  settle(proceed);
});

// ---------------------------------------------------------------------------
// Auto-update
// ---------------------------------------------------------------------------

let autoUpdater = null;
let downloadedUpdateVersion = '';

const sendUpdateStatus = (payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', payload);
  }
};

const updatePrefs = () => {
  const raw = store.get('updatePreferences') || {};
  // Normalise any of the alias names a caller may have used into the single
  // canonical `allowPrerelease` flag.
  const allow = raw.allowPrerelease === true || raw.includePrerelease === true ||
    raw.includePrereleaseVersions === true || raw.allowPrereleaseVersions === true ||
    raw.prerelease === true || raw.checkPrerelease === true ||
    raw.includePatchAndExperimental === true || raw.allowPatchAndExperimental === true;
  return { ...raw, allowPrerelease: raw.allowPrerelease === true || allow };
};

const setUpdatePrefs = (patch) => {
  const next = { ...updatePrefs() };
  if (patch && typeof patch === 'object') {
    if (typeof patch.autoCheck === 'boolean') next.autoCheck = patch.autoCheck;
    if (typeof patch.allowPrerelease === 'boolean') next.allowPrerelease = patch.allowPrerelease;
    // Accept the same option under a few friendly names.
    if (patch.includePrerelease === true || patch.includePrereleaseVersions === true ||
        patch.allowPrereleaseVersions === true || patch.prerelease === true ||
        patch.checkPrerelease === true || patch.includePatchAndExperimental === true ||
        patch.allowPatchAndExperimental === true) next.allowPrerelease = true;
    if (patch.includePrerelease === false || patch.allowPrerelease === false ||
        patch.prerelease === false || patch.checkPrerelease === false) {
      // Only force off when explicitly set false via the canonical flag.
      if (patch.allowPrerelease === false) next.allowPrerelease = false;
    }
    if (typeof patch.skippedVersion === 'string') next.skippedVersion = patch.skippedVersion;
    if (typeof patch.lastCheckAt === 'number') next.lastCheckAt = patch.lastCheckAt;
    if (typeof patch.pendingVersion === 'string') next.pendingVersion = patch.pendingVersion;
  } else if (patch) {
    Object.assign(next, patch);
  }
  store.set('updatePreferences', next);
  return next;
};

/**
 * Load electron-updater and wire its events to the renderer.
 *
 * The module is imported dynamically and every failure is contained: an app
 * that cannot load the updater must still start and still drive lasers.
 */
const setupAutoUpdater = async () => {
  if (!app.isPackaged) {
    console.log('[Updater] development build - auto-update is disabled.');
    return;
  }
  let mod;
  try {
    mod = await import('electron-updater');
  } catch (error) {
    console.error('[Updater] electron-updater could not be loaded; updates are disabled:', error);
    return;
  }
  // electron-updater is CommonJS: the named export is not always detected by
  // Node's ESM loader, so fall back to the default export.
  const updater = mod.autoUpdater || (mod.default && mod.default.autoUpdater);
  if (!updater) {
    console.error('[Updater] electron-updater exposes no autoUpdater; updates are disabled.');
    return;
  }
  autoUpdater = updater;

  // Allow pre-release (-patch / -experimental) versions when the user opted in,
  // or when the running build is itself a pre-release (so patch users keep
  // receiving patch-channel updates).
  try {
    const prefs = updatePrefs();
    autoUpdater.allowPrerelease = isPrereleaseVersion(app.getVersion()) || prefs.allowPrerelease === true;
    autoUpdater.allowDowngrade = false;
  } catch (e) { /* ignore */ }

  // The updater logs to stdout, which a packaged app does not have. Route it
  // into the same log the report window can attach.
  autoUpdater.logger = {
    info: (message) => appendToLog('info', `[updater] ${message}`),
    warn: (message) => appendToLog('warn', `[updater] ${message}`),
    error: (message) => appendToLog('error', `[updater] ${message}`),
    debug: (message) => appendToLog('debug', `[updater] ${message}`),
  };
  // Download in the background; the user decides when to install.
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('checking-for-update', () => {
    sendUpdateStatus({ phase: 'checking' });
  });
  autoUpdater.on('update-available', (info) => {
    const version = info && info.version ? info.version : '';
    const prefs = updatePrefs();
    const allowed = prefs.allowPrerelease === true || isPrereleaseVersion(app.getVersion());
    if (!shouldOfferVersion({ version, currentVersion: app.getVersion(), skippedVersion: prefs.skippedVersion, allowPrerelease: allowed })) {
      sendUpdateStatus({ phase: 'up-to-date', version: app.getVersion() });
      return;
    }
    sendUpdateStatus({
      phase: 'available',
      version,
      prerelease: isPrereleaseVersion(version),
      requiresApproval: isPrereleaseVersion(version),
    });
  });
  autoUpdater.on('update-not-available', () => {
    sendUpdateStatus({ phase: 'up-to-date', version: app.getVersion() });
  });
  autoUpdater.on('download-progress', (progress) => {
    sendUpdateStatus({
      phase: 'downloading',
      version: downloadedUpdateVersion,
      percent: Math.round((progress && progress.percent) || 0),
      transferred: (progress && progress.transferred) || 0,
      total: (progress && progress.total) || 0,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    downloadedUpdateVersion = (info && info.version) || downloadedUpdateVersion;
    sendUpdateStatus({ phase: 'downloaded', version: downloadedUpdateVersion });
  });
  autoUpdater.on('error', (error) => {
    console.error('[Updater] update error:', error);
    sendUpdateStatus({ phase: 'error', error: (error && error.message) || String(error) });
  });

  console.log('[Updater] ready. Feed:', autoUpdater.getFeedURL ? autoUpdater.getFeedURL() : 'unknown');
};

/**
 * Check for a newer release.
 *
 * `manual` checks always run; background checks are rate limited by the
 * user's own preference and by the interval between checks.
 */
const checkForUpdates = async ({ manual = false } = {}) => {
  if (!autoUpdater) {
    sendUpdateStatus({ phase: 'error', error: 'Auto-update is not available in this build.' });
    return { success: false, error: 'Auto-update is not available in this build.' };
  }
  const prefs = updatePrefs();
  if (autoUpdater) {
    autoUpdater.allowPrerelease = isPrereleaseVersion(app.getVersion()) || prefs.allowPrerelease === true;
  }
  if (!manual && !shouldAutoCheck(prefs)) {
    return { success: true, skipped: true };
  }
  setUpdatePrefs({ lastCheckAt: Date.now() });
  sendUpdateStatus({ phase: 'checking' });
  try {
    await autoUpdater.checkForUpdates();
    return { success: true };
  } catch (error) {
    console.error('[Updater] check failed:', error);
    sendUpdateStatus({ phase: 'error', error: (error && error.message) || String(error) });
    return { success: false, error: (error && error.message) || String(error) };
  }
};

/**
 * Install a downloaded update.
 *
 * 'now' restarts the app into the new version. That is only safe once the
 * renderer has confirmed there is nothing to lose, so the decision is asked
 * for here rather than assumed.
 *
 * 'next-launch' records the version and applies it the next time the app
 * starts, which is the option for a show that is about to begin.
 */
const installUpdate = async (mode = 'now') => {
  if (!autoUpdater || !downloadedUpdateVersion) {
    return { success: false, error: 'No update has been downloaded.' };
  }
  if (mode === 'next-launch') {
    setUpdatePrefs({ pendingVersion: downloadedUpdateVersion });
    sendUpdateStatus({ phase: 'deferred', version: downloadedUpdateVersion });
    return { success: true, deferred: true };
  }
  const proceed = await requestRendererQuitDecision('update');
  if (!proceed) {
    sendUpdateStatus({ phase: 'downloaded', version: downloadedUpdateVersion });
    return { success: false, canceled: true };
  }
  // The renderer has already confirmed it is safe to go; do not ask twice.
  quitApproved = true;
  setImmediate(() => autoUpdater.quitAndInstall(false, true));
  return { success: true };
};

/**
 * Apply an update the user asked to install on the next launch.
 *
 * Runs before the window is created: the app restarts into the new version
 * and the user never sees the old one.
 */
const applyPendingUpdate = async () => {
  if (!autoUpdater) return false;
  const pending = updatePrefs().pendingVersion;
  if (!pending) return false;
  try {
    const result = await autoUpdater.checkForUpdates();
    if (result && result.updateInfo && result.updateInfo.version === pending) {
      // The flag is cleared BEFORE the quit, or the relaunch would find it
      // again and restart in a loop.
      setUpdatePrefs({ pendingVersion: '' });
      console.log(`[Updater] applying pending update ${pending}.`);
      setImmediate(() => autoUpdater.quitAndInstall(false, true));
      return true;
    }
  } catch (error) {
    console.error('[Updater] pending update could not be applied:', error);
  }
  // Nothing to apply (or the feed is unreachable): stop trying.
  setUpdatePrefs({ pendingVersion: '' });
  return false;
};

ipcMain.handle('check-for-updates', async () => checkForUpdates({ manual: true }));
ipcMain.handle('install-update', async (_event, mode) => installUpdate(mode));
ipcMain.handle('skip-update', async (_event, version) => {
  setUpdatePrefs({ skippedVersion: version || '' });
  sendUpdateStatus({ phase: 'idle' });
  return { success: true };
});
ipcMain.handle('get-update-preferences', async () => updatePrefs());
ipcMain.handle('set-update-preferences', async (_event, patch) => {
  const next = setUpdatePrefs(patch);
  return next;
});

// IPC handlers for project management
ipcMain.on('new-project', (event) => {
  // Each page owns a separate document, so reset only the active page's path.
  if (currentAppPage === 'main') currentProjectpath = null;
  else if (currentAppPage === 'timeline') currentTimelineProjectPath = null;
  else if (currentAppPage === 'shapeBuilder') currentShapeProjectPath = null;
  updateWindowTitle();
  if (mainWindow) mainWindow.webContents.send('new-project');
});

ipcMain.on('open-project', async (event) => {
  const defaultPath = await getDefaultProjectPath();
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    defaultPath,
    filters: [{ name: 'TrueLazer Projects', extensions: ['tlp'] }],
    properties: ['openFile'],
  });
  if (!canceled && filePaths.length > 0) {
    currentProjectpath = filePaths[0];
    updateWindowTitle();
    try {
      const data = await fs.promises.readFile(currentProjectpath, 'utf-8');
      const projectData = JSON.parse(data);

      // Portability: Restore embedded presets from project into local user presets
      if (projectData.projectPresets) {
        console.log("Presets: Restoring embedded presets from project...");
        for (const [type, subTypes] of Object.entries(projectData.projectPresets)) {
          for (const [subType, presets] of Object.entries(subTypes)) {
            const presetsPath = path.join(app.getPath('userData'), 'presets', type, subType);
            await fs.promises.mkdir(presetsPath, { recursive: true });
            for (const [name, preset] of Object.entries(presets)) {
              const fileName = `${name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.json`;
              const filePath = path.join(presetsPath, fileName);
              await fs.promises.writeFile(filePath, JSON.stringify(preset, null, 2));
            }
          }
        }
      }

      if (mainWindow) mainWindow.webContents.send('load-project-data', projectData);
    } catch (error) {
      console.error('Failed to open project file:', error);
    }
  }
});

// The renderer has to know whether a save actually happened, or it cannot
// tell a clean document from a dirty one. The Shape and Timeline projects
// already answer with { success, filePath }; the Show Project used to be a
// fire-and-forget `send`, which made a cancelled Save As indistinguishable
// from a successful write.
ipcMain.handle('save-project', async (event, projectData) => {
  if (currentProjectpath) {
    try {
      await fs.promises.writeFile(currentProjectpath, JSON.stringify(projectData, null, 2), 'utf8');
      updateWindowTitle();
      return { success: true, filePath: currentProjectpath };
    } catch (error) {
      console.error('Failed to save project file:', error);
      return { success: false, error: error.message };
    }
  }
  // No path yet: the renderer runs Save As instead. Pushing 'save-project-as'
  // here as well would open a second dialog on top of it.
  return { success: false, needsSaveAs: true };
});

ipcMain.handle('save-project-as', async (event, projectData) => {
  const defaultPath = await getDefaultProjectPath();
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    defaultPath,
    filters: [{ name: 'TrueLazer Projects', extensions: ['tlp'] }],
  });
  if (canceled || !filePath) return { success: false, canceled: true };
  currentProjectpath = filePath;
  updateWindowTitle();
  try {
    await fs.promises.writeFile(currentProjectpath, JSON.stringify(projectData, null, 2), 'utf8');
    return { success: true, filePath: currentProjectpath };
  } catch (error) {
    console.error('Failed to save project file:', error);
    return { success: false, error: error.message };
  }
});

function sendThumbnailModeToRenderer(mode) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-thumbnail-render-mode', mode);
  }
}

function buildApplicationMenu(mode) {
  // Everything below is rebuilt whenever the active page changes so entries
  // that only make sense on a specific page are not offered where they do
  // nothing, and Open/Save/New target the right project file.
  const isShowEditor = currentAppPage === 'main';
  const PAGE_NOUN = {
    main: 'Show Project',
    timeline: 'Timeline Project',
    shapeBuilder: 'Shape Project',
  };
  const noun = PAGE_NOUN[currentAppPage] || PAGE_NOUN.main;

  const send = (channel, ...args) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
  };
  const act = (action) => send('menu-action', action);

  // Show Projects (.tlp) are owned by this process - the path and the window
  // title live here. The other pages own their own file dialogs and formats, so
  // they are routed to the renderer, which delegates to the active page.
  const projectOpen = () => {
    if (isShowEditor) ipcMain.emit('open-project');
    else send('open-project');
  };
  const projectSave = (asNewFile) => send(asNewFile ? 'save-project-as' : 'save-project');
  const projectNew = () => send('new-project');

  const menuTemplate = [
    {
      label: m('menu.truelazer', 'TrueLazer'),
      submenu: [
        { label: m('menu.about', 'About'), click: () => act('about') },
        { type: 'separator' },
        { label: m('menu.shape_builder', 'Shape Builder'), click: () => act('shapeBuilder') },
        { type: 'separator' },
        { label: m('menu.timeline_editor', 'Timeline Editor'), click: () => act('timeline') },
        { type: 'separator' },
        // The accelerators below are DISPLAY ONLY (registerAccelerator: false). The
        // keys are handled by the renderer in App.jsx so that New/Open/Save
        // behave identically no matter what currently has focus. Registering
        // them here as well meant two handlers for one keypress, which is how
        // Ctrl+S ended up saving twice and writing a stray .tlp.
        { label: m('menu.new_project', 'New Project'), accelerator: 'CmdOrCtrl+N', registerAccelerator: false, click: projectNew },
        { label: m('menu.open_project', `Open ${noun}`, { noun }), accelerator: 'CmdOrCtrl+O', registerAccelerator: false, click: projectOpen },
        { label: m('menu.save_project', `Save ${noun}`, { noun }), accelerator: 'CmdOrCtrl+S', registerAccelerator: false, click: () => projectSave(false) },
        { label: m('menu.save_project_as', `Save ${noun} As...`, { noun }), accelerator: 'CmdOrCtrl+Shift+S', registerAccelerator: false, click: () => projectSave(true) },
        ...(currentAppPage === 'timeline' ? [{ label: m('menu.export_project', 'Export Project...'), click: () => { if (mainWindow) mainWindow.webContents.send('export-timeline-project'); } }] : []),
        { type: 'separator' },
        { label: m('menu.quit', 'Quit'), accelerator: 'CmdOrCtrl+Q', click: () => { app.quit(); } },
      ],
    },
    {
      label: m('menu.settings', 'Settings'),
      submenu: [
        { label: m('menu.general_settings', 'General Settings...'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'settings-general'); } },
        { label: m('menu.link_sync_settings', 'Link/Sync Settings...'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'link-sync-settings'); } },
        {
          label: m('menu.audio_settings', 'Audio Settings'),
          submenu: [
            {
              label: m('menu.audio_output', 'Audio Output'),
              submenu: audioDevices.length > 0
                ? [
                  ...audioDevices.map(device => ({
                    label: device.label || `Device ${device.deviceId.slice(0, 5)}`,
                    type: 'radio',
                    checked: currentAudioDeviceId === device.deviceId,
                    click: () => {
                      currentAudioDeviceId = device.deviceId;
                      if (mainWindow) mainWindow.webContents.send('update-audio-device-id', device.deviceId);
                    }
                  })),
                  { type: 'separator' },
                  { label: m('menu.audio_output_settings', 'Audio Output Settings...'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'settings-audio-output'); } }
                ]
                : [{ label: m('menu.no_devices_found', 'No devices found'), enabled: false }]
            },
            { label: m('menu.fft_settings', 'FFT Settings...'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'settings-audio-fft'); } }
          ]
        },
        { type: 'separator' },
        { label: m('menu.clear_thumbnail_cache', 'Clear Thumbnail Cache'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'clear-thumbnail-cache'); } }
      ],
    },
    // Layer / Column / Clip operate on the show editor's clip deck. The
    // Timeline and Shape Builder have neither, so these menus are omitted there
    // rather than shown as dead entries.
    ...(isShowEditor ? [
      {
        label: m('menu.layer', 'Layer'),
        submenu: [
          { label: m('menu.rename', 'Rename'), click: () => act('layer-rename') },
          { label: m('menu.clear_clips', 'Clear Clips'), click: () => act('layer-clear-clips') },
        ],
      },
      {
        label: m('menu.column', 'Column'),
        submenu: [
          { label: m('menu.duplicate', 'Duplicate'), click: () => act('column-duplicate') },
          { label: m('menu.rename', 'Rename'), click: () => act('column-rename') },
          { label: m('menu.clear_clips', 'Clear Clips'), click: () => act('column-clear-clips') },
        ],
      },
      {
        label: m('menu.clip', 'Clip'),
        submenu: [
          { label: m('menu.trigger_style', 'Trigger Style'), click: () => act('clip-trigger-style') },
          { label: m('menu.thumbnail', 'Thumbnail'), click: () => act('clip-thumbnail') },
          { label: m('menu.cut', 'Cut'), click: () => act('clip-cut') },
          { label: m('menu.copy', 'Copy'), click: () => act('clip-copy') },
          { label: m('menu.paste', 'Paste'), click: () => act('clip-paste') },
          { label: m('menu.rename', 'Rename'), click: () => act('clip-rename') },
          { label: m('menu.clear', 'Clear'), click: () => act('clip-clear') },
        ],
      },
    ] : []),
    {
      label: m('menu.output', 'Output'),
      submenu: [
        { label: m('menu.open_output_settings', 'Open Output Settings'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'output-settings'); } },
        { label: m('menu.processing_settings', 'Processing Settings...'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'output-processing'); } },
      ],
    },
    {
      label: m('menu.shortcuts', 'Shortcuts'),
      submenu: [
        {
          label: m('menu.midi', 'MIDI'),
          type: 'checkbox',
          checked: shortcutsState.midi,
          click: () => {
            shortcutsState.midi = !shortcutsState.midi;
            store.set('shortcutsState', shortcutsState);
            if (mainWindow) mainWindow.webContents.send('menu-action', `toggle-midi-${shortcutsState.midi}`);
            buildApplicationMenu(currentThumbnailRenderMode);
          }
        },
        {
          label: m('menu.midi_settings', 'MIDI Settings...'),
          visible: shortcutsState.midi,
          click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'open-midi-settings'); }
        },
        { type: 'separator' },
        {
          label: m('menu.artnet', 'ArtNet'),
          type: 'checkbox',
          checked: shortcutsState.artnet,
          click: () => {
            shortcutsState.artnet = !shortcutsState.artnet;
            store.set('shortcutsState', shortcutsState);
            if (mainWindow) mainWindow.webContents.send('menu-action', `toggle-artnet-${shortcutsState.artnet}`);
            buildApplicationMenu(currentThumbnailRenderMode);
          }
        },
        {
          label: m('menu.artnet_settings', 'ArtNet Settings...'),
          visible: shortcutsState.artnet,
          click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'open-artnet-settings'); }
        },
        { type: 'separator' },
        {
          label: m('menu.osc', 'OSC'),
          type: 'checkbox',
          checked: shortcutsState.osc,
          click: () => {
            shortcutsState.osc = !shortcutsState.osc;
            store.set('shortcutsState', shortcutsState);
            if (mainWindow) mainWindow.webContents.send('menu-action', `toggle-osc-${shortcutsState.osc}`);
            buildApplicationMenu(currentThumbnailRenderMode);
          }
        },
        {
          label: m('menu.osc_settings', 'OSC Settings...'),
          visible: shortcutsState.osc,
          click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'open-osc-settings'); }
        },
        { type: 'separator' },
        {
          label: m('menu.keyboard', 'Keyboard'),
          type: 'checkbox',
          checked: shortcutsState.keyboard,
          click: () => {
            shortcutsState.keyboard = !shortcutsState.keyboard;
            store.set('shortcutsState', shortcutsState);
            if (mainWindow) mainWindow.webContents.send('menu-action', `toggle-keyboard-${shortcutsState.keyboard}`);
            buildApplicationMenu(currentThumbnailRenderMode);
          }
        },
        {
          label: m('menu.keyboard_settings', 'Keyboard Settings...'),
          visible: shortcutsState.keyboard,
          click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'open-keyboard-settings'); }
        },
      ],
    },
    {
      label: m('menu.view', 'View'),
      submenu: [
        // Predefined layouts and the thumbnail render mode describe the show
        // editor's clip deck only.
        ...(isShowEditor ? [
          { label: m('menu.predefined_layouts', 'Predefined Layouts'), click: () => act('view-layouts') },
          { type: 'separator' },
        ] : []),
        { label: m('menu.toggle_developer_tools', 'Toggle Developer Tools'), accelerator: 'CommandOrControl+Shift+I', click: () => { if (mainWindow) mainWindow.webContents.toggleDevTools(); } },
        {
          label: m('menu.color_theme', 'Color Theme'),
          submenu: [
            { label: m('menu.orange', 'Orange'), type: 'radio', checked: true, click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-orange'); } },
            { label: m('menu.yellow', 'Yellow'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-yellow'); } },
            { label: m('menu.cyan', 'Cyan'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-cyan'); } },
            { label: m('menu.light_blue', 'Light Blue'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-light-blue'); } },
            { label: m('menu.blue', 'Blue'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-blue'); } },
            { label: m('menu.magenta', 'Magenta'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-magenta'); } },
            { label: m('menu.red', 'Red'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-red'); } },
            { label: m('menu.green', 'Green'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-green'); } },
            { label: m('menu.white', 'White'), type: 'radio', click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'set-theme-white'); } },
          ]
        },
        // Thumbnail render mode + beam display describe how the show editor
        // draws its clip-deck thumbnails and preview, not the other pages.
        ...(isShowEditor ? [
        {
          label: m('menu.render_mode', 'Render Mode'),
          submenu: [
            { label: m('menu.thumbnail_still_frame', 'Thumbnail Still Frame'), type: 'radio', checked: mode === 'still', click: () => { sendThumbnailModeToRenderer('still'); } },
            { label: m('menu.thumbnail_live_render', 'Thumbnail Live Render'), type: 'radio', checked: mode === 'active', click: () => { sendThumbnailModeToRenderer('active'); } },
            { label: m('menu.thumbnail_hover_render', 'Thumbnail Hover Render'), type: 'radio', checked: mode === 'hover', click: () => { sendThumbnailModeToRenderer('hover'); } },
            { type: 'separator' },
            { label: m('menu.show_beam_effect', 'Show Beam Effect'), type: 'checkbox', checked: true, click: (menuItem) => { send('render-settings-command', { setting: 'showBeamEffect', value: menuItem.checked }); } },
            { type: 'separator' },
            {
              label: m('menu.display_mode', 'Display Mode'),
              submenu: [
                { label: m('menu.points', 'Points'), type: 'radio', click: () => { send('render-settings-command', { setting: 'beamRenderMode', value: 'points' }); } },
                { label: m('menu.lines', 'Lines'), type: 'radio', click: () => { send('render-settings-command', { setting: 'beamRenderMode', value: 'lines' }); } },
                { label: m('menu.points_lines', 'Points & Lines'), type: 'radio', checked: true, click: () => { send('render-settings-command', { setting: 'beamRenderMode', value: 'both' }); } },
              ]
            },
            { type: 'separator' },
            {
              label: m('menu.beam_alpha', 'Beam Alpha'),
              submenu: [
                { label: m('menu.0_1', '0.1'), type: 'radio', checked: true, click: () => { send('render-settings-command', { setting: 'beamAlpha', value: 0.1 }); } },
                { label: m('menu.0_2', '0.2'), type: 'radio', click: () => { send('render-settings-command', { setting: 'beamAlpha', value: 0.2 }); } },
                { label: m('menu.0_5', '0.5'), type: 'radio', click: () => { send('render-settings-command', { setting: 'beamAlpha', value: 0.5 }); } },
                { label: m('menu.1_0', '1.0'), type: 'radio', click: () => { send('render-settings-command', { setting: 'beamAlpha', value: 1.0 }); } },
              ]
            },
          ]
        },
        ] : []),
      ],
    },
    {
      label: m('menu.help', 'Help'),
      submenu: [
        { label: m('menu.user_manual', 'User Manual'), accelerator: 'F1', click: () => act('user-manual') },
        { type: 'separator' },
        { label: m('menu.report_a_bug', 'Report a Bug...'), click: () => act('report-bug') },
        { label: m('menu.request_a_feature', 'Request a Feature...'), click: () => act('request-feature') },
        { type: 'separator' },
        { label: m('menu.check_for_updates', 'Check for Updates...'), click: () => act('check-for-updates') },
        { label: m('menu.whats_new', "What's New..."), click: () => act('whats-new') },
        { label: m('menu.open_logs_folder', 'Open Logs Folder'), click: () => act('open-logs-folder') },
        { label: m('menu.project_page_on_github', 'Project Page on GitHub'), click: () => act('open-project-page') },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(menuTemplate);
  Menu.setApplicationMenu(menu);
}

let prolinkAutoStarted = false;
let stagelinqAutoStarted = false;

function createWindow() {
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    webPreferences: {
      preload: path.join(__dirname, 'src', 'preload.js'),
      nodeIntegration: true,
      contextIsolation: true,
      webSecurity: false,
      backgroundThrottling: false,
      sandbox: false,
    },
    frame: true,
  });

  if (isDev) {
    win.webContents.openDevTools();
  }

  if (isDev) {
    win.loadURL('http://localhost:5173');
  } else {
    win.loadURL(url.format({
      pathname: path.join(__dirname, 'dist', 'index.html'),
      protocol: 'file:',
      slashes: true
    }));
  }

  mainWindow = win;

  // The renderer is where almost all of the app lives, so its console output
  // is the most useful thing to have when a user reports a crash. Only
  // warnings and errors are captured - the renderer logs plenty of routine
  // progress at info level, which would bury the failures in noise.
  //
  // Electron has moved this payload around: 35+ carries it on the event
  // itself (and warns that the positional arguments are deprecated), older
  // builds pass (level, message, line, source). Read whichever shape arrives.
  win.webContents.on('console-message', (event, legacy) => {
    const details = (event && typeof event.message === 'string')
      ? event
      : ((event && event.params) || legacy || null);
    if (!details) return;
    const level = details.level;
    const isError = level === 'error' || level === 3;
    const isWarning = level === 'warning' || level === 2;
    if (!isError && !isWarning) return;
    const where = details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : '';
    appendToLog(isError ? 'error' : 'warn', `[renderer] ${details.message}${where}`);
  });

  // A renderer that dies takes the whole UI with it, and in a packaged build
  // the crash reason is otherwise nowhere to be found.
  win.webContents.on('render-process-gone', (_event, _webContents, details) => {
    appendToLog('error', `[renderer] process gone: reason=${details?.reason} exitCode=${details?.exitCode}`);
  });

  // Closing the window must not throw away unsaved work. The renderer is
  // asked first; it answers with a yes/no, and only a yes lets the window
  // close. The auto-updater's restart goes through here too, which is why
  // quitApproved is set before it asks.
  win.on('close', (event) => {
    if (quitApproved) return;
    event.preventDefault();
    requestRendererQuitDecision('quit').then((proceed) => {
      if (!proceed) return;
      quitApproved = true;
      if (!win.isDestroyed()) win.close();
    });
  });

  win.on('closed', () => {
    mainWindow = null;
    stopDacSendLoop();
    dacCommunication.closeAll();
  });

  buildApplicationMenu(currentThumbnailRenderMode);

  ipcMain.on('renderer-thumbnail-mode-changed', (event, mode) => {
    currentThumbnailRenderMode = mode;
    buildApplicationMenu(currentThumbnailRenderMode);
  });

  ipcMain.on('update-thumbnail-render-mode', (event, mode) => {
    sendThumbnailModeToRenderer(mode);
  });

  ipcMain.on('request-renderer-thumbnail-mode', (event) => {
    event.sender.send('update-thumbnail-render-mode', currentThumbnailRenderMode);
  });

  ipcMain.handle('discover-dacs', async (event, timeout, networkInterfaceIp) => {
    const dacs = await discoverDacs(timeout, networkInterfaceIp);
    // Feed the companion straight from the scan. Phones must not depend on
    // the renderer's dacs state effect firing later (it can be missed while
    // a project is still loading); the scan itself is the ground truth.
    recordCompanionScanStart(dacs);
    return dacs;
  });

  ipcMain.handle('get-dac-services', async (event, ip, localIp, type) => {
    try {
      const services = await getDacServices(ip, localIp, 1000, type);
      recordCompanionScanServices(ip, type, services);
      return services;
    } catch (e) {
      // The renderer treats an unanswered lookup as a single channel 0
      // (dacOutputRows), so the phone must still offer that channel.
      recordCompanionScanServices(ip, type, []);
      throw e;
    }
  });

  // Identify/locate a selected hardware DAC without turning the laser on.
  // Used by Output Settings "Locate" to find the physical unit in a rig.
  ipcMain.handle('dac-locate', async (event, payload = {}) => {
    const ip = payload && payload.ip;
    const type = payload && payload.type;
    if (!ip || typeof ip !== 'string') {
      return { ok: false, error: 'Missing DAC IP' };
    }
    if (typeof locateDac !== 'function') {
      return { ok: false, ip, type, error: 'Locate is not available' };
    }
    try {
      return await locateDac(ip, type, payload.options || {});
    } catch (e) {
      return { ok: false, ip, type, error: e && e.message ? e.message : String(e) };
    }
  });

  // DAC frame store + send loop — the renderer pushes frames at 60fps via
  // dac-frame-update. We store only the latest frame per channel and send at
  // 30fps, sampling every other render frame without mixing animation states.
  let dacFrameAccumulator = {};
  let dacSendLoopTimer = null;
  let stoppedDacIps = new Set(); // DACs whose output was explicitly stopped (stale renderer frames are dropped)
  // Always-fed endpoints (Showbridge): fed a continuous 30fps datagram stream —
  // a real frame when the renderer has one, a dark idle frame otherwise — so the
  // SDK's DMA never goes quiet. Mirrors EtherDream/Truwave, whose continuous
  // blank/clear loop keeps DACs responsive the instant a clip becomes active.
  let dacTargets = [];
  const DAC_SEND_INTERVAL = 1000 / 30; // 30 fps per channel (Truwave default)
  const IDN_SEND_STAGGER_MS = 1; // spacing between channels' packets within one frame tick
  const MAX_MISSED = 5; // ~167ms without a new frame before blanking
  const SILENT_TTL_MS = 3000; // feed laser-off blank/clear frames this long, then retire the channel

  ipcMain.on('dac-set-targets', (event, targets) => {
    dacTargets = Array.isArray(targets)
      ? targets.filter((t) => t && t.ip && t.channel != null).map((t) => ({ ip: t.ip, channel: t.channel, type: t.type || 'Showbridge' }))
      : [];
  });

  ipcMain.on('dac-frame-update', (event, frames) => {
    const now = Date.now();
    // Channels that were live but are missing from this update keep their entry
    // (with no new frame) so the send loop can feed them a proper laser-off
    // blank/clear packet — instead of deleting them on the spot, which starved
    // the DAC and made Showbridge cut output abruptly without a clean blank.
    // They are retired by the send loop after SILENT_TTL_MS of blanking.
    for (const id of Object.keys(dacFrameAccumulator)) {
      if (!frames[id]) {
        dacFrameAccumulator[id].frame = null;
      }
    }
    for (const id of Object.keys(frames)) {
      const f = frames[id];
      // Drop stale frames for DACs whose output has been stopped (e.g. the renderer
      // sent one last update during the world-output toggle-off window). If we
      // stored them, the send loop would re-open a wired that stop-dac-output+
      // stopSending() just blanked and closed — defeating the clean laser-off.
      if (stoppedDacIps.has(f.ip)) continue;
      if (!dacFrameAccumulator[id]) {
        dacFrameAccumulator[id] = { frame: null, sent: null, missed: 0, blanked: false, blank: null, lastActivity: now, ip: f.ip, channel: f.channel, type: f.type, options: f.options || {}, fps: f.fps || 30 };
      }
      dacFrameAccumulator[id].options = f.options || dacFrameAccumulator[id].options || {};
      if (f.fps) dacFrameAccumulator[id].fps = f.fps;
      dacFrameAccumulator[id].frame = f.points;
      dacFrameAccumulator[id].lastActivity = now;
    }
  });

  const startDacSendLoop = () => {
    if (dacSendLoopTimer) return;
    dacSendLoopTimer = setInterval(() => {
      const now = Date.now();
      const targetIds = new Set(dacTargets.map((t) => `${t.ip}:${t.channel}`));

      // Always-fed endpoints first: each tick sends a real frame when one is
      // waiting, else a dark idle frame so the Showbridge DMA is never starved.
      // This replaces the old "start sending once there is frame data" model —
      // the loop runs from laser-on and swaps the idle stream for the compiled
      // frame buffer the moment a clip is active.
      // Resolve + consume frames synchronously, but stagger the actual UDP sends.
      // Firing every channel's packet in the same microsecond (the old behaviour)
      // bursted N datagrams at the receiver, which dropped/reordered some of
      // them and showed up as "IDN-RT: Out of sequence (N lost/early)" and as
      // jumped laser output on strict players. Spacing sends ~1ms apart keeps
      // the burst inside one frame interval (33ms) while letting the receiver's
      // socket drain between packets.
      const pendingSends = [];
      for (const t of dacTargets) {
        // Never reopen a DAC the user just stopped (laser-off window).
        if (stoppedDacIps.has(t.ip)) continue;
        const id = `${t.ip}:${t.channel}`;
        const acc = dacFrameAccumulator[id];
        if (acc && acc.frame) {
          acc.missed = 0;
          acc.blanked = false;
          acc.blank = null;
          acc.lastActivity = now;
          const frame = acc.frame;
          acc.sent = frame;
          acc.frame = null;
          pendingSends.push(() => sendFrame(t.ip, t.channel, frame, acc.fps || 30, t.type, acc.options));
        } else {
          pendingSends.push(() => sendIdleFrame(t.ip, t.channel, t.type, acc ? acc.options : undefined));
        }
      }
      pendingSends.forEach((fn, i) => {
        if (i === 0) fn();
        else setTimeout(fn, i * IDN_SEND_STAGGER_MS);
      })

      for (const id of Object.keys(dacFrameAccumulator)) {
        // Target channels are fed above; don't double-handle them in the
        // legacy silence path (which would blank right after a real frame).
        if (targetIds.has(id)) continue;
        const acc = dacFrameAccumulator[id];
        if (!acc.frame) {
          acc.missed++;
          if (acc.missed >= MAX_MISSED) {
            // Sustained silence — keep a proper laser-off blank/clear frame flowing
            // every tick rather than sending it once and going silent. Showbridge
            // holds its output via a live datagram stream, so a single packet is
            // not enough to blank cleanly — repeated blanks prevent the abrupt cut.
            if (!acc.blanked) {
              const blank = new Float32Array(16);
              blank[6] = 1;
              blank[14] = 1;
              acc.blank = blank;
              acc.blanked = true;
            }
            sendFrame(acc.ip, acc.channel, acc.blank, acc.fps || 30, acc.type, acc.options);
            // Retire the channel once it has been blanking for a while, so we don't
            // keep sending into the void to a DAC the app is no longer using.
            if (now - (acc.lastActivity || now) >= SILENT_TTL_MS) {
              delete dacFrameAccumulator[id];
            }
          } else if (acc.sent) {
            // Brief hiccup — repeat last known frame
            sendFrame(acc.ip, acc.channel, acc.sent, acc.fps || 30, acc.type, acc.options);
          }
          continue;
        }

        acc.missed = 0;
        acc.blanked = false;
        acc.blank = null;
        acc.lastActivity = now;
        acc.sent = acc.frame;
        sendFrame(acc.ip, acc.channel, acc.frame, acc.fps || 30, acc.type, acc.options);
        acc.frame = null;
      }
    }, DAC_SEND_INTERVAL);
  };

  const stopDacSendLoop = () => {
    if (dacSendLoopTimer) {
      clearInterval(dacSendLoopTimer);
      dacSendLoopTimer = null;
    }
  };

  ipcMain.on('start-dac-send-loop', startDacSendLoop);
  ipcMain.on('stop-dac-send-loop', stopDacSendLoop);

  ipcMain.handle('start-dac-output', async (event, ip, type) => {
    stoppedDacIps.delete(ip);
    dacCommunication.startOutput(ip, type);
  });

  ipcMain.handle('stop-dac-output', async (event, ip, type) => {
    // Mark this DAC as stopped so any stale dac-frame-update that is already in
    // flight from the renderer (an animate() tick that fired right at the toggle)
    // cannot recreate the accumulator entry behind our back and reopen the wires.
    stoppedDacIps.add(ip);
    // Blank every channel that was actually carrying output, BEFORE the accumulator
    // entries go away. Two reasons this has to happen here:
    //   - Once an IP is in stoppedDacIps the send loop skips it entirely, so it can
    //     never feed the idle frame.
    //   - stopSending() closes the IDN link, which drops all of its channels, but a
    //     player may still hold the last frame until that close is processed.
    // Two blanked points: a discrete IDN frame needs at least two samples, and one
    // point is rejected by strict players (leaving the last real frame lit). Each
    // packet is a complete frame with a duration, so the player then holds a blank.
    const blankTasks = [];
    for (const id of Object.keys(dacFrameAccumulator)) {
      const acc = dacFrameAccumulator[id];
      if (acc.ip !== ip) continue;
      const blank = new Float32Array(16);
      blank[6] = 1;
      blank[14] = 1;
      blankTasks.push(() => sendFrame(ip, acc.channel, blank, acc.fps || 30, acc.type, acc.options));
      delete dacFrameAccumulator[id];
    }
    blankTasks.forEach((fn, i) => setTimeout(fn, i * IDN_SEND_STAGGER_MS));
    const closeDelay = blankTasks.length ? blankTasks.length * IDN_SEND_STAGGER_MS + 5 : 0;
    if (closeDelay) setTimeout(() => stopSending(ip, type), closeDelay);
    else stopSending(ip, type);
  });

  ipcMain.handle('get-network-interfaces', async () => {
    return getNetworkInterfaces();
  });

  ipcMain.on('show-layer-context-menu', (event, index) => {
    const layerContextMenu = Menu.buildFromTemplate([
      { label: m('menu.rename_layer', 'Rename Layer'), click: () => { if (mainWindow) mainWindow.webContents.send('context-menu-action', { type: 'rename-layer', index: index }); } },
    ]);
    popupWithFocusRestore(layerContextMenu);
  });

  ipcMain.on('show-layer-full-context-menu', (event, layerIndex) => {
    const layerFullContextMenu = Menu.buildFromTemplate([
      {
        label: m('menu.set_thumbnail_mode', 'Set Thumbnail Mode'),
        submenu: [
          {
            label: m('menu.still_frame', 'Still Frame'),
            type: 'radio',
            checked: currentThumbnailRenderMode === 'still',
            click() {
              currentThumbnailRenderMode = 'still';
              sendThumbnailModeToRenderer('still');
              if (mainWindow) mainWindow.webContents.send('layer-full-context-command', 'set-layer-thumbnail-mode-still', layerIndex);
              buildApplicationMenu(currentThumbnailRenderMode);
            }
          },
          {
            label: m('menu.live_render', 'Live Render'),
            type: 'radio',
            checked: currentThumbnailRenderMode === 'active',
            click() {
              currentThumbnailRenderMode = 'active';
              sendThumbnailModeToRenderer('active');
              if (mainWindow) mainWindow.webContents.send('layer-full-context-command', 'set-layer-thumbnail-mode-active', layerIndex);
              buildApplicationMenu(currentThumbnailRenderMode);
            }
          }
        ]
      },
      { type: 'separator' },
      { label: m('menu.rename', 'Rename'), click: () => { if (mainWindow) mainWindow.webContents.send('layer-full-context-command', 'layer-rename', layerIndex); } },
      { label: m('menu.clear_clips', 'Clear Clips'), click: () => { if (mainWindow) mainWindow.webContents.send('layer-full-context-command', 'layer-clear-clips', layerIndex); } },
    ]);
    popupWithFocusRestore(layerFullContextMenu);
  });

  ipcMain.on('show-page-context-menu', (event, pageIndex) => {
    const pageContextMenu = Menu.buildFromTemplate([
      { label: m('menu.clear_clips', 'Clear Clips'), click: () => { if (mainWindow) mainWindow.webContents.send('page-context-command', 'page-clear-clips', pageIndex); } },
      { type: 'separator' },
      { label: m('menu.rename_page', 'Rename Page'), click: () => { if (mainWindow) mainWindow.webContents.send('page-context-command', 'page-rename', pageIndex); } },
    ]);
    popupWithFocusRestore(pageContextMenu);
  });

  ipcMain.on('show-column-context-menu', (event, index) => {
    const columnContextMenu = Menu.buildFromTemplate([
      { label: m('menu.duplicate', 'Duplicate'), click: () => { if (mainWindow) mainWindow.webContents.send('menu-action', 'column-duplicate'); } },
      { label: m('menu.rename_column', 'Rename Column'), click: () => { if (mainWindow) mainWindow.webContents.send('context-menu-action', { type: 'rename-column', index: index }); } },
    ]);
    popupWithFocusRestore(columnContextMenu);
  });

  ipcMain.on('show-clip-context-menu', (event, layerIndex, colIndex, currentTriggerStyle = 'normal') => {
    const clipContextMenu = Menu.buildFromTemplate([
      { label: m('menu.update_thumbnail', 'Update Thumbnail'), click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'update-thumbnail', layerIndex, colIndex); } },
      { label: m('menu.export_as_ilda', 'Export as ILDA'), click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'export-ilda', layerIndex, colIndex); } },
      { type: 'separator' },
      {
        label: m('menu.trigger_style', 'Trigger Style'),
        submenu: [
          { label: m('menu.normal', 'Normal'), type: 'radio', checked: currentTriggerStyle === 'normal', click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'set-trigger-style-normal', layerIndex, colIndex); } },
          { label: m('menu.toggle', 'Toggle'), type: 'radio', checked: currentTriggerStyle === 'toggle', click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'set-trigger-style-toggle', layerIndex, colIndex); } },
          { label: m('menu.flash', 'Flash'), type: 'radio', checked: currentTriggerStyle === 'flash', click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'set-trigger-style-flash', layerIndex, colIndex); }, toolTip: '⚠ Flash clips run continuously in background. Use sparingly.' },
          { label: m('menu.temp', 'Temp'), type: 'radio', checked: currentTriggerStyle === 'temp', click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'set-trigger-style-temp', layerIndex, colIndex); } },
        ]
      },
      { type: 'separator' },
      {
        label: m('menu.set_thumbnail_mode', 'Set Thumbnail Mode'),
        submenu: [
          {
            label: m('menu.still_frame', 'Still Frame'),
            type: 'radio',
            checked: currentThumbnailRenderMode === 'still',
            click() {
              currentThumbnailRenderMode = 'still';
              sendThumbnailModeToRenderer('still');
              if (mainWindow) mainWindow.webContents.send('clip-context-command', 'set-clip-thumbnail-mode-still', layerIndex, colIndex);
              buildApplicationMenu(currentThumbnailRenderMode);
            }
          },
          {
            label: m('menu.live_render', 'Live Render'),
            type: 'radio',
            checked: currentThumbnailRenderMode === 'active',
            click() {
              currentThumbnailRenderMode = 'active';
              sendThumbnailModeToRenderer('active');
              if (mainWindow) mainWindow.webContents.send('clip-context-command', 'set-clip-thumbnail-mode-active', layerIndex, colIndex);
              buildApplicationMenu(currentThumbnailRenderMode);
            }
          }
        ]
      },
      { type: 'separator' },
      { label: m('menu.cut', 'Cut'), click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'cut-clip', layerIndex, colIndex); } },
      { label: m('menu.copy', 'Copy'), click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'copy-clip', layerIndex, colIndex); } },
      { label: m('menu.paste', 'Paste'), click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'paste-clip', layerIndex, colIndex); } },
      { type: 'separator' },
      { label: m('menu.rename', 'Rename'), click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'rename-clip', layerIndex, colIndex); } },
      { label: m('menu.clear', 'Clear'), click: () => { if (mainWindow) mainWindow.webContents.send('clip-context-command', 'clear-clip', layerIndex, colIndex); } },
    ]);
    popupWithFocusRestore(clipContextMenu);
  });

  ipcMain.on('show-column-header-clip-context-menu', (event, colIndex) => {
    const columnHeaderClipContextMenu = Menu.buildFromTemplate([
      { label: m('menu.update_thumbnail', 'Update Thumbnail'), click: () => { if (mainWindow) mainWindow.webContents.send('column-header-clip-context-command', { command: 'update-thumbnail', colIndex }); } },
      { type: 'separator' },
      { label: m('menu.cut', 'Cut'), click: () => { if (mainWindow) mainWindow.webContents.send('column-header-clip-context-command', { command: 'cut-clip', colIndex }); } },
      { label: m('menu.copy', 'Copy'), click: () => { if (mainWindow) mainWindow.webContents.send('column-header-clip-context-command', { command: 'copy-clip', colIndex }); } },
      { label: m('menu.paste', 'Paste'), click: () => { if (mainWindow) mainWindow.webContents.send('column-header-clip-context-command', { command: 'paste-clip', colIndex }); } },
      { type: 'separator' },
      { label: m('menu.rename', 'Rename'), click: () => { if (mainWindow) mainWindow.webContents.send('column-header-clip-context-command', { command: 'rename-clip', colIndex }); } },
      { label: m('menu.clear', 'Clear'), click: () => { if (mainWindow) mainWindow.webContents.send('column-header-clip-context-command', { command: 'clear-column-clips', colIndex }); } },
    ]);
    popupWithFocusRestore(columnHeaderClipContextMenu);
  });

  ipcMain.on('set-audio-devices', (event, devices) => {
    audioDevices = devices;
    buildApplicationMenu(currentThumbnailRenderMode);
  });

  ipcMain.on('show-quick-assign-context-menu', (event, type, index, assignments = [], momentary = false) => {
    const menuItems = [];
    if (Array.isArray(assignments) && assignments.length > 0) {
      assignments.forEach((label, linkIndex) => {
        menuItems.push({
          label: `✕  ${label}`,
          click: () => { if (mainWindow) mainWindow.webContents.send('context-menu-action-from-main', { type: 'remove-quick-assign-link', controlType: type, index: index, linkIndex: linkIndex }); }
        });
      });
      menuItems.push({ type: 'separator' });
    }
    if (type === 'button') {
      menuItems.push(
        { label: momentary ? 'Disable Temp Trigger (hold)' : 'Enable Temp Trigger (hold)', click: () => { if (mainWindow) mainWindow.webContents.send('context-menu-action-from-main', { type: 'toggle-quick-assign-momentary', controlType: type, index: index }); } }
      );
    }
    menuItems.push(
      { label: m('menu.reset_value', 'Reset Value'), click: () => { if (mainWindow) mainWindow.webContents.send('context-menu-action-from-main', { type: 'reset-quick-assign', controlType: type, index: index }); } },
      { label: (assignments && assignments.length > 0) ? 'Clear All Assignments' : 'Clear Assignment', click: () => { if (mainWindow) mainWindow.webContents.send('context-menu-action-from-main', { type: 'clear-quick-assign', controlType: type, index: index }); } }
    );
    const quickAssignMenu = Menu.buildFromTemplate(menuItems);
    popupWithFocusRestore(quickAssignMenu);
  });

  ipcMain.on('context-menu-action', (event, action) => {
    if (mainWindow) mainWindow.webContents.send('context-menu-action-from-main', action);
  });

  ipcMain.handle('open-file-explorer', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return canceled ? null : filePaths[0];
  });

  ipcMain.handle('read-file-content', async (event, filePath) => {
    try {
      const fullPath = await resolveExistingAssetPath(filePath);
      return await fs.promises.readFile(fullPath);
    } catch (error) {
      console.error('Failed to read file content:', error);
      return null;
    }
  });

  ipcMain.handle('check-file-exists', async (event, filePath) => {
    try {
      const fullPath = await resolveExistingAssetPath(filePath);
      await fs.promises.access(fullPath, fs.constants.F_OK);
      return true;
    } catch (error) {
      return false;
    }
  });

  ipcMain.handle('resolve-asset-path', async (event, filePath) => {
    try {
      return await resolveExistingAssetPath(filePath);
    } catch {
      return filePath;
    }
  });

  ipcMain.handle('get-file-url', async (event, filePath) => {
    try {
      const fullPath = await resolveExistingAssetPath(filePath);
      return pathToFileURL(fullPath).href;
    } catch {
      return null;
    }
  });

  ipcMain.handle('read-ild-files', async (event, directoryPath) => {
    try {
      return await listIldFiles(directoryPath);
    } catch (error) {
      console.error('Failed to read directory:', error);
      return [];
    }
  });

  ipcMain.handle('read-file-as-binary', async (event, filePath) => {
    try {
      const fullPath = await resolveExistingAssetPath(filePath);
      const buffer = await fs.promises.readFile(fullPath);
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } catch (error) {
      console.error('Error reading file:', error);
      throw error;
    }
  });

  ipcMain.handle('get-file-stats', async (event, filePath) => {
    try {
      const fullPath = await resolveExistingAssetPath(filePath);
      const stats = await fs.promises.stat(fullPath);
      return { size: stats.size, mtime: stats.mtimeMs };
    } catch (error) {
      return null;
    }
  });

  ipcMain.handle('get-cached-thumbnail', async (event, cacheKey) => {
    try {
      const thumbnailsDir = path.join(app.getPath('userData'), 'thumbnails');
      const filePath = path.join(thumbnailsDir, cacheKey);
      const buffer = await fs.promises.readFile(filePath);
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } catch (error) {
      return null;
    }
  });

  ipcMain.handle('clear-thumbnail-cache', async () => {
    try {
      const thumbnailsDir = path.join(app.getPath('userData'), 'thumbnails');
      const files = await fs.promises.readdir(thumbnailsDir);
      await Promise.all(files.map(file => fs.promises.unlink(path.join(thumbnailsDir, file))));
      return { success: true, count: files.length };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('read-file-for-worker', async (event, filePath, maxBytes) => {
    try {
      const fullPath = await resolveExistingAssetPath(filePath);
      let buffer;
      if (maxBytes) {
        const fileHandle = await fs.promises.open(fullPath, 'r');
        const allocSize = Math.min(maxBytes, (await fileHandle.stat()).size);
        const { buffer: chunk } = await fileHandle.read(Buffer.alloc(allocSize), 0, allocSize, 0);
        await fileHandle.close();
        buffer = chunk;
      } else {
        buffer = await fs.promises.readFile(fullPath);
      }
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } catch (error) {
      console.error(`Error reading file for worker: ${filePath}`, error);
      throw error;
    }
  });

  ipcMain.handle('get-system-fonts', async () => {
    try { return await getSystemFonts(); } catch (error) { return []; }
  });

  ipcMain.handle('get-project-fonts', async () => {
    const fontsDir = app.isPackaged ? path.join(process.resourcesPath, 'fonts') : path.join(__dirname, 'src', 'fonts');
    try {
      await fs.promises.access(fontsDir);
      const files = await fs.promises.readdir(fontsDir);
      return files.filter(file => /\.(ttf|otf|ttc)$/i.test(file)).map(file => ({ name: file, path: path.join(fontsDir, file) }));
    } catch (error) { return []; }
  });

  ipcMain.handle('show-font-file-dialog', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Font',
      defaultPath: path.join(__dirname, 'src', 'fonts'),
      filters: [{ name: 'Font Files', extensions: ['ttf', 'otf', 'ttc'] }, { name: 'All Files', extensions: ['*'] }],
      properties: ['openFile', 'noResolveAliases']
    });
    return (canceled || filePaths.length === 0) ? null : filePaths[0];
  });

  ipcMain.handle('show-audio-file-dialog', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      filters: [{ name: 'Audio Files', extensions: ['mp3', 'wav', 'ogg', 'm4a'] }, { name: 'All Files', extensions: ['*'] }],
      properties: ['openFile']
    });
    return (canceled || filePaths.length === 0) ? null : filePaths[0];
  });

  ipcMain.handle('show-open-dialog', async (event, options) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, options);
    return (canceled || filePaths.length === 0) ? null : filePaths[0];
  });

  ipcMain.handle('fetch-url-as-arraybuffer', async (event, url) => {
    try {
      const buffer = await new Promise((resolve, reject) => {
        https.get(url, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            https.get(res.headers.location, (redirectRes) => {
              const chunks = [];
              redirectRes.on('data', chunk => chunks.push(chunk));
              redirectRes.on('end', () => resolve(Buffer.concat(chunks).buffer));
            });
          } else {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks).buffer));
          }
        }).on('error', reject);
      });
      return buffer;
    } catch (error) { throw error; }
  });

  ipcMain.handle('save-thumbnail', async (event, arrayBuffer, filename) => {
    try {
      const tempPath = path.join(app.getPath('userData'), 'thumbnails');
      await fs.promises.mkdir(tempPath, { recursive: true });
      const filePath = path.join(tempPath, filename);
      await fs.promises.writeFile(filePath, Buffer.from(arrayBuffer));
      return filePath;
    } catch (error) { throw error; }
  });

  ipcMain.handle('save-ilda-file', async (event, arrayBuffer, defaultName = 'export.ild') => {
    const userIldaPath = path.join(app.getPath('documents'), 'TrueLazer', 'ILDA-FILES');
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export ILDA File',
      defaultPath: path.join(userIldaPath, defaultName),
      filters: [{ name: 'ILDA Files', extensions: ['ild'] }]
    });
    if (canceled || !filePath) return { success: false, canceled: true };
    try {
      await fs.promises.writeFile(filePath, Buffer.from(arrayBuffer));
      return { success: true, filePath };
    } catch (error) { return { success: false, error: error.message }; }
  });

  ipcMain.handle('save-clip-file', async (event, content, defaultName = 'shape.clip') => {
    const userClipPath = path.join(app.getPath('documents'), 'TrueLazer', 'SHAPES');
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Save As Vector Clip',
      defaultPath: path.join(userClipPath, defaultName),
      filters: [{ name: 'TrueLazer Shape Clips', extensions: ['clip'] }]
    });
    if (canceled || !filePath) return { success: false, canceled: true };
    try {
      await fs.promises.writeFile(filePath, content, 'utf8');
      return { success: true, filePath };
    } catch (error) { return { success: false, error: error.message }; }
  });

  ipcMain.handle('delete-thumbnail', async (event, filePath) => {
    try {
      if (!filePath) return { success: false };
      const thumbnailsDir = path.join(app.getPath('userData'), 'thumbnails');
      if (!filePath.startsWith(thumbnailsDir)) return { success: false, error: 'Access denied' };
      await fs.promises.unlink(filePath);
      return { success: true };
    } catch (error) { return { success: true }; }
  });

  // Art-Net TimeCode (ArtTimeCode opcode 0x9700) listener. dmxnet already owns
  // UDP 6454 for DMX; a lone Art-Net TimeCode source is uncommon on that same
  // port, so this is best-effort: if the bind fails we log and continue.
  let artnetTcSocket = null;
  const startArtnetTimecodeListener = () => {
    if (artnetTcSocket) return;
    try {
      const dgram = require('dgram');
      artnetTcSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      artnetTcSocket.on('message', (msg) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (msg.length < 19) return;
        if (msg.toString('latin1', 0, 7) !== 'Art-Net') return;
        const opcode = msg.readUInt16LE(8);
        if (opcode !== 0x9700) return; // ArtTimeCode
        const frames = msg[14];
        const seconds = msg[15];
        const minutes = msg[16];
        const hours = msg[17];
        const type = msg[18];
        mainWindow.webContents.send('artnet-timecode', { hours, minutes, seconds, frames, type });
      });
      artnetTcSocket.bind(6454, () => {
        console.log('ArtNet TimeCode: listening on UDP 6454 (best-effort)');
      });
      artnetTcSocket.on('error', (err) => {
        console.warn('ArtNet TimeCode listener error:', err.message);
        artnetTcSocket = null;
      });
    } catch (e) {
      console.warn('ArtNet TimeCode listener unavailable:', e.message);
      artnetTcSocket = null;
    }
  };

  ipcMain.handle('start-artnet-timecode-listener', () => {
    startArtnetTimecodeListener();
    return { success: true };
  });
  ipcMain.on('stop-artnet-timecode-listener', () => {
    if (artnetTcSocket) {
      try { artnetTcSocket.close(); } catch (_) { }
      artnetTcSocket = null;
    }
  });

  // TCNet — TMB TCNet LINK Time Packet listener (UDP 60001 broadcast).
  // Mirrors the ArtNet TimeCode path so the Timeline Editor keeps its master/
  // slave semantics identical. Every master broadcasts a "Time Packet"
  // (Message Type 254) carrying both the layer-1 SMPTE timecode (BCD, for the
  // playhead) and per-layer 1-4 beat markers (for the BPM trigger-sync in
  // ShowControl). We only need to LISTEN — the timeline is always a slave.
  let tcnetTimeSocket = null;
  const startTcnetTimecodeListener = () => {
    if (tcnetTimeSocket) return;
    try {
      const dgram = require('dgram');
      // TcnetBpmTracker is a class from timecodeSync — reconstruct lazily so
      // the UDP listener stays isolated from the renderer's sync hook.
      const { TcnetBpmTracker } = require('./src/utils/timecodeSync.js');
      const bpmTracker = new TcnetBpmTracker();
      tcnetTimeSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      tcnetTimeSocket.on('message', (msg) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const { parseTcnetTimePacket, isTcnetTimePacket } = require('./src/utils/timecodeSync.js');
        if (!isTcnetTimePacket(msg)) return;
        const tc = parseTcnetTimePacket(msg);
        if (!tc) return;
        // Feed the beat tracker with the L1 beat marker so ShowControl can lock
        // its BPM trigger-sync to the TCNet grid (marker transitions → tempo).
        if (tc.beats && tc.beats.L1) bpmTracker.push({ beats: { L1: tc.beats.L1 }, timeMs: (tc.layerTimes && tc.layerTimes.L1) || 0 });
        const grid = bpmTracker.get();
        mainWindow.webContents.send('tcnet-timecode', {
          hours: tc.hours,
          minutes: tc.minutes,
          seconds: tc.seconds,
          frames: tc.frames,
          rate: tc.rate,
          beats: tc.beats || {},
          bpm: grid.bpm,
          beat: grid.beat,
          running: grid.running,
        });
      });
      tcnetTimeSocket.bind(60001, () => {
        console.log('TCNet: listening for Time Packet on UDP 60001');
        if (bpmTracker) bpmTracker.reset();
      });
      tcnetTimeSocket.on('error', (err) => {
        console.warn('TCNet Time Packet listener error:', err.message);
        tcnetTimeSocket = null;
      });
    } catch (e) {
      console.warn('TCNet Time Packet listener unavailable:', e.message);
      tcnetTimeSocket = null;
    }
  };

  ipcMain.handle('start-tcnet-timecode-listener', () => {
    startTcnetTimecodeListener();
    return { success: true };
  });
  ipcMain.on('stop-tcnet-timecode-listener', () => {
    if (tcnetTimeSocket) {
      try { tcnetTimeSocket.close(); } catch (_) { }
      tcnetTimeSocket = null;
    }
  });

  // ABLETON LINK — peer-to-peer tempo/beat sync. Uses @ktamas77/abletonlink
  // native addon. Broadcasts status on `abletonlink-status` for the renderer's
  // BPM source feeder and future transport quantize.
  let abletonLinkInstance = null;
  let abletonLinkStarted = false;
  let abletonLinkPoll = null;
  let abletonLinkLastStatus = null;

  const getAbletonLinkStatus = () => {
    const quantum = Math.max(1, Number(abletonlinkSettings?.quantum) || 4);
    if (!abletonLinkInstance || !abletonLinkStarted) {
      return { enabled: false, bpm: 120, peers: 0, playing: false, beat: 0, phase: 0, quantum };
    }
    try {
      return {
        enabled: !!abletonLinkInstance.isEnabled(),
        bpm: Number(abletonLinkInstance.getTempo()) || 120,
        peers: Number(abletonLinkInstance.getNumPeers()) || 0,
        playing: !!abletonLinkInstance.isPlaying(),
        beat: Number(abletonLinkInstance.getBeat()) || 0,
        phase: Number(abletonLinkInstance.getPhase(quantum)) || 0,
        quantum,
      };
    } catch (e) {
      return { enabled: false, bpm: 120, peers: 0, playing: false, beat: 0, phase: 0, quantum, error: e.message };
    }
  };

  const broadcastAbletonLinkStatus = (force = false) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const status = getAbletonLinkStatus();
    const key = `${status.enabled}|${status.bpm.toFixed(3)}|${status.peers}|${status.playing}|${status.beat.toFixed(2)}|${status.phase.toFixed(2)}|${status.quantum}`;
    if (!force && key === abletonLinkLastStatus) return;
    abletonLinkLastStatus = key;
    mainWindow.webContents.send('abletonlink-status', status);
  };

  const stopAbletonLinkListener = () => {
    if (abletonLinkPoll) { clearInterval(abletonLinkPoll); abletonLinkPoll = null; }
    if (abletonLinkInstance) {
      try { abletonLinkInstance.enable(false); } catch (_) { }
    }
    abletonLinkStarted = false;
    abletonLinkLastStatus = null;
    broadcastAbletonLinkStatus(true);
  };

  const startAbletonLinkListener = () => {
    if (abletonLinkStarted) {
      broadcastAbletonLinkStatus(true);
      return { success: true };
    }
    try {
      const mod = require('@ktamas77/abletonlink');
      const AbletonLink = mod?.AbletonLink || mod?.default || mod;
      if (!abletonLinkInstance) {
        abletonLinkInstance = new AbletonLink(Number(store.get('bpm')) || 120);
      }
      abletonLinkInstance.enable(true);
      if (typeof abletonLinkInstance.enableStartStopSync === 'function') {
        abletonLinkInstance.enableStartStopSync(abletonlinkSettings?.startStopSync !== false);
      }
      if (typeof abletonLinkInstance.setNumPeersCallback === 'function') {
        abletonLinkInstance.setNumPeersCallback(() => broadcastAbletonLinkStatus(true));
      }
      if (typeof abletonLinkInstance.setTempoCallback === 'function') {
        abletonLinkInstance.setTempoCallback(() => broadcastAbletonLinkStatus(true));
      }
      if (typeof abletonLinkInstance.setStartStopCallback === 'function') {
        abletonLinkInstance.setStartStopCallback(() => broadcastAbletonLinkStatus(true));
      }
      abletonLinkStarted = true;
      if (abletonLinkPoll) clearInterval(abletonLinkPoll);
      abletonLinkPoll = setInterval(() => broadcastAbletonLinkStatus(false), 100);
      broadcastAbletonLinkStatus(true);
      console.log('Ableton Link: enabled');
      return { success: true };
    } catch (e) {
      console.warn('Ableton Link: unavailable:', e.message);
      abletonLinkStarted = false;
      return { success: false, error: e.message };
    }
  };

  ipcMain.handle('start-abletonlink-listener', () => startAbletonLinkListener());
  ipcMain.on('stop-abletonlink-listener', () => stopAbletonLinkListener());
  ipcMain.handle('get-abletonlink-status', () => getAbletonLinkStatus());
  ipcMain.handle('get-abletonlink-settings', () => ({ ...abletonlinkSettings }));
  ipcMain.handle('set-abletonlink-settings', (_event, next) => {
    abletonlinkSettings = { ...abletonlinkSettings, ...(next || {}) };
    store.set('abletonlinkSettings', abletonlinkSettings);
    if (abletonLinkInstance && typeof abletonLinkInstance.enableStartStopSync === 'function') {
      try { abletonLinkInstance.enableStartStopSync(abletonlinkSettings?.startStopSync !== false); } catch (_) { }
    }
    broadcastAbletonLinkStatus(true);
    return { success: true, settings: abletonlinkSettings };
  });
  ipcMain.handle('set-abletonlink-tempo', (_event, bpm) => {
    if (abletonLinkInstance && typeof abletonLinkInstance.setTempo === 'function') {
      const v = Math.max(20, Math.min(999, Number(bpm) || 120));
      try { abletonLinkInstance.setTempo(v); } catch (_) { }
      broadcastAbletonLinkStatus(true);
    }
    return { success: true };
  });
  ipcMain.handle('reset-abletonlink', () => {
    try {
      stopAbletonLinkListener();
      abletonLinkInstance = null;
      abletonLinkStarted = false;
      if (abletonlinkSettings?.enabled) {
        startAbletonLinkListener();
      }
    } catch (_) { }
    return { success: true };
  });

  // PRO DJ LINK — prolink-connect CDJ deviceState listener. This bypasses
  // LinkBridge entirely: prolink-connect announces a virtual CDJ onto the
  // network, connects, and subscribes to every player's status stream
  // (`statusEmitter.status`). The live deck's state — `beatInMeasure` (1-4,
  // the same beat-marker cadence TCNet's L1 layer carries) — is fed through
  // the TcnetBpmTracker-style interval math and broadcast on the same
  // IPC/timecode bus as TCNet/ArtNet/MTC, on the `prolink-status` channel.
  let prolinkStarted = false;
  let prolinkNetwork = null;
  let prolinkTracker = null;
  let prolinkActiveDeviceId = null;
  const prolinkStatusLogged = new Set(); // deviceIds we've already logged a first status for
  // Serialized lifecycle queue: every start()/stop() request runs back-to-back,
  // so a stop issued while a start is still binding/autoconfiguring (which used
  // to leak the UDP sockets and poison port 50000) always runs after it, and a
  // start re-binds only after the previous stop's sockets have fully closed.
  let prolinkOp = Promise.resolve();
  const prolinkEnqueue = (op) => {
    const run = async () => {
      try { return await op(); }
      catch (err) { console.warn('Prolink: lifecycle error:', err && err.message); }
    };
    const p = prolinkOp.then(run);
    prolinkOp = p.catch(() => { });
    return p;
  };
  const prolinkDeviceStates = new Map();
  const PLAYING_PLAYSTATES = [3, 4]; // prolink CDJStatus.PlayState.Playing / Looping
  // Continuous beat-derived clock. Status packets only carry the integer beat
  // index, so snapping seconds to `beat * 60/bpm` sawtoothed the playhead
  // (0.47 s steps at 128 bpm). Instead we track the wall-clock instant each beat
  // is seen and ramp seconds 1:1 while beats keep flowing; when they stop the
  // ramp flatlines half a beat later, so pause parks near the true stop and a
  // jog/scrub that crosses beats still advances the timeline.
  let prolinkClock = { lastBeat: -1, lastBeatAt: 0 };

  // Raw Pro DJ Link packet decoding lives in src/utils/prodjBeats.js (unit
  // tested) — here we only keep the per-device latest packet state and the
  // analyzed beat grid cache for the followed deck.
  // Latest decoded packet per device: { beat: {at,nextBeatMs0}, abs: {at,playheadMs,trackLenSec} }
  const prolinkPackets = new Map();
  // First-decoded-packet diagnostics (one log per type per session so the
  // precision paths are plainly visible in the main log).
  let prolinkBeatPacketLogged = false;
  let prolinkAbsPacketLogged = false;
  const prolinkPosSourceLogged = { abs: false, grid: false };
  // Last absolute playhead per device, so "moving vs parked" can be detected
  // even when no beats are flowing (CDJ-3000 scratch / pause).
  const prolinkLastAbsMs = new Map();
  // Motion direction of the followed deck (+1 forward, -1 backward, seeded
  // forward). Only single-beat steps flip it — larger deltas are track
  // reloads / bar wraps, not reverse play. The grid/ramp fallbacks mirror
  // their ramps off this so backward playback and reverse scrubs walk the
  // timeline backward instead of sawtoothing between beat lines. The absolute
  // playhead path ignores this entirely (it is direction-exact).
  let prolinkDirection = 1;
  // Smoothed playback pitch (%) for the clock + reported BPM. The CDJ's
  // effectivePitch is slider-quantized and jitters a little; passing raw steps
  // into the grid ramp and the BPM readout makes the playhead twitch when the
  // slider moves. A short EMA over a few status packets kills the jitter but
  // still tracks a real tempo change within ~100-150 ms.
  let prolinkSmoothPitch = null;
  // Last transport state we smoothed against. The CDJ reports effectivePitch =
  // -100% while stopped, so pitch-scaling the analyzer BPM across a stop/start
  // drove the reported tempo down through zero (the UI then clamps it to its
  // 1 BPM floor) and back up again. Snapping the EMA on a transport transition
  // keeps the readout at the track's real tempo instead of ramping.
  let prolinkWasPlaying = false;
  // Which tempo estimate drives the position math right now ('eff' = pitch-
  // scaled analyzer BPM, 'grid' = measured beat cadence). Switching sources is
  // debounced so beat-to-beat tracker jitter can't flap it (flapping makes both
  // the BPM readout and the ramp deadband jump).
  let prolinkBpmSource = 'eff';
  let prolinkBpmSourceChangedAt = 0;
  // Devices that have proven they broadcast Pro DJ Link Absolute Position
  // packets (CDJ-3000+). Those decks hand us exact millisecond playheads, so
  // the analyzed beat-grid DB round-trip per track load is pure overhead — skip
  // it for them once proven.
  const prolinkAbsCapable = new Set();
  // deviceId -> { n, first, logged }: observed arrival rate of that deck's
  // absolute-position packets, logged once per deck. The playhead extrapolates
  // from the most recent one, so this rate is the smoothness ceiling.
  const prolinkAbsRate = new Map();
  // deviceId -> { n, first, logged }: observed rate of that deck's StatusPacket
  // stream, which is what gates how often the playhead is recomputed.
  const prolinkStatusRate = new Map();
  // deviceId -> { prev, deltas, backwards, logged }: quality of the published
  // playhead sequence, reported once. Plus the last value published, so the next
  // sample's delta can be measured.
  const prolinkReportQuality = new Map();
  // deviceId -> { prev, deltas, logged }: quality of the CDJ's OWN position
  // stream, sampled at the packet rate. Establishes the best smoothness the
  // playhead can possibly achieve, independent of our own sampling.
  const prolinkAbsQuality = new Map();
  let prolinkRepSec = null;
  // The most recent payload the status handler published, so the ~30 Hz playhead
  // timer can republish just the position from it without duplicating the whole
  // BPM/beat/metadata computation.
  let prolinkLastStatusPayload = null;

  // Analyzed beat grid + duration for the followed deck's loaded track. Grid
  // entries are { offset: ms-at-0%-pitch, bpm, count-within-bar } per beat,
  // fetched once per track load via prolink-connect's db service.
  let prolinkGrid = null;
  let prolinkGridDurationMs = null;
  let prolinkTrackKey = null;
  // Now-playing text for the middle-bar DJ-Link display. Populated by the same
  // db.getMetadata round-trip that fetches the beat grid, so no extra query.
  let prolinkTrackTitle = null;
  let prolinkTrackArtist = null;
  // Per-DEVICE copy of the same metadata. The singletons above only ever track
  // the followed (show-clock) deck, but song linking has to recognise a track
  // loaded in ANY deck — you cue it in one player and play it in another — so the
  // roster is built from this map instead. Entries are
  // { trackKey, title, artist, durationMs, loading }.
  const prolinkDeckMeta = new Map();
  // Analyzed beat grids, kept apart from prolinkDeckMeta so the roster payload
  // (which crosses IPC ~20x/s) can never pick up a few thousand beat rows.
  const prolinkDeckGrids = new Map(); // deviceId -> beatGrid
  // Source colour per player. Pro DJ Link puts this in the CDJ "media slot"
  // announcement — the byte the player uses to tint its USB slot and that linked
  // players adopt in the top-left display, so an operator can see at a glance
  // which machine a track was loaded from. The byte indexes MediaColor:
  // 0 Default, 1 Pink, 2 Red, 3 Orange, 4 Yellow, 5 Green, 6 Aqua, 7 Blue,
  // 8 Purple. Only non-default colours are forwarded, so the UI keeps its own
  // default instead of claiming a colour nobody assigned.
  const PROLINK_MEDIA_COLORS = {
    1: '#ff8fb0', // Pink
    2: '#ff3b30', // Red
    3: '#ff9500', // Orange
    4: '#ffd60a', // Yellow
    5: '#32d74b', // Green
    6: '#40c8e0', // Aqua
    7: '#0a84ff', // Blue
    8: '#bf5af2', // Purple
  };
  const prolinkSourceColors = new Map(); // deviceId -> '#rrggbb'
  const prolinkSourceNames = new Map();  // deviceId -> mounted media name
  const prolinkMediaSlotLogged = new Set();

  const applyProlinkMediaSlot = (info) => {
    if (!info || info.deviceId == null) return;
    const hex = PROLINK_MEDIA_COLORS[info.color] || null;
    const prev = prolinkSourceColors.get(info.deviceId) || null;
    if (hex) prolinkSourceColors.set(info.deviceId, hex);
    if (info.name) prolinkSourceNames.set(info.deviceId, info.name);
    const logKey = `${info.deviceId}:${info.slot}:${info.color}`;
    if (!prolinkMediaSlotLogged.has(logKey)) {
      prolinkMediaSlotLogged.add(logKey);
      console.log(
        'Prolink: media slot', info.slot, 'on player', info.deviceId,
        '—', JSON.stringify(info.name || ''),
        'colour', info.color, hex ? `(${hex})` : '(default)'
      );
    }
    if (hex !== prev) broadcastProlinkStatus();
  };
  // Cover art per track, as a data URL. A miss is cached as null so a track with
  // no artwork is not re-queried on every load of the same file.
  const prolinkArtwork = new Map(); // trackKey -> dataUrl | null
  const prolinkArtworkPending = new Set();

  const sendDjLinkArtwork = (source, deviceId, trackKey, dataUrl) => {
    if (!dataUrl) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('djlink-artwork', { source, deviceId, trackKey, dataUrl });
  };

  // rekordbox artwork can come back as a raw Buffer or as a wrapped object
  // depending on whether it was resolved locally (pdb) or remotely.
  // rekordbox artwork comes back as a raw Buffer, so the mime type has to come
  // from the file extension recorded in the database rather than the payload.
  const prolinkArtworkToDataUrl = (art, fallbackMime) => {
    if (!art) return null;
    const buf = Buffer.isBuffer(art) ? art : (art.data || art.buffer || art.image);
    if (!buf || !buf.length) return null;
    const mime = (art.mimeType || art.contentType || fallbackMime || 'image/jpeg').toString();
    return `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
  };

  const mimeFromArtworkPath = (p) => {
    const ext = String(p || '').split('.').pop().toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'webp') return 'image/webp';
    return 'image/jpeg';
  };

  const queueProlinkArtworkFetch = (opts, trackKey, track) => {
    if (!prolinkNetwork || !prolinkNetwork.db) return;
    if (!track || !track.artwork || !track.artwork.path) return; // no artwork in the rekordbox db
    if (prolinkArtwork.has(trackKey) || prolinkArtworkPending.has(trackKey)) return;
    prolinkArtworkPending.add(trackKey);
    // getArtwork()'s local path takes the already-resolved track object (it
    // reads track.artwork.path) rather than a trackId, then pulls the image off
    // the player's media over NFS.
    Promise.resolve()
      .then(() => prolinkNetwork.db.getArtwork({ ...opts, track }))
      .then((art) => {
        prolinkArtworkPending.delete(trackKey);
        if (prolinkTrackKey !== trackKey) return; // deck moved on to another track
        const dataUrl = prolinkArtworkToDataUrl(art, mimeFromArtworkPath(track.artwork.path));
        prolinkArtwork.set(trackKey, dataUrl);
        if (dataUrl) {
          console.log('Prolink: cover art for track', opts.trackId, `(${Math.round(dataUrl.length / 1024)} KB data URL)`);
          sendDjLinkArtwork('prolink', opts.deviceId, trackKey, dataUrl);
        }
      })
      .catch((err) => {
        prolinkArtworkPending.delete(trackKey);
        prolinkArtwork.set(trackKey, null);
        console.log('Prolink: no cover art for track', opts.trackId, '-', err && err.message);
      });
  };

  // Fetch the analyzed beat grid + duration for a loaded track so the playhead
  // can anchor to true track milliseconds. Falls back to the beat-derived ramp
  // whenever the database strategy is unavailable (unanalyzed tracks, non-CDJ
  // sources), retrying only on the next track load.
  const queueProlinkGridFetch = (status, deviceId) => {
    const ownerId = deviceId != null ? deviceId : (status.trackDeviceId || status.deviceId);
    // Per-device single-flight. The followed deck used to be the only caller, so
    // one global flag was enough; the roster needs one lookup per loaded deck.
    const entry = prolinkDeckMeta.get(ownerId) || { loading: false };
    if (entry.loading) return;
    if (!prolinkNetwork || !prolinkNetwork.isConnected || !prolinkNetwork.isConnected()) return;
    if (!prolinkNetwork.db || !prolinkNetwork.statusEmitter) return;
    entry.loading = true;
    prolinkDeckMeta.set(ownerId, entry);
    const deckTrackKey = `${ownerId}:${status.trackSlot}:${status.trackId}`;
    // Whether this lookup is for the deck the show clock follows RIGHT NOW *and*
    // for the track that deck is currently showing. The active singletons below
    // must only ever be written by that exact deck/track pair — a second
    // player's slower lookup resolving later would otherwise replace the
    // followed deck's grid/title with the wrong track's. (Comparing against this
    // deck's own key, rather than a copy of the global, is what makes the second
    // half of the test meaningful: previously it compared the global to a
    // snapshot of itself and so was always true.)
    const isFollowedDeck = () =>
      prolinkActiveDeviceId === ownerId && prolinkTrackKey === deckTrackKey;
    const opts = {
      deviceId: status.trackDeviceId || status.deviceId,
      trackType: status.trackType,
      trackSlot: status.trackSlot,
      trackId: status.trackId,
    };
    Promise.resolve()
      .then(() => prolinkNetwork.db.getMetadata(opts))
      .then((track) => {
        entry.loading = false;
        if (track) {
          // Now-playing text for the DJ-Link display. The pdb track row carries
          // `title` directly; the artist is only an `artistId` there, so accept
          // whichever artist shape this lookup path actually produced and leave
          // it null (placeholder in the UI) when it is only an id.
          const title = typeof track.title === 'string' ? track.title : null;
          const artist = track.artist;
          const artistName =
            typeof artist === 'string' ? artist
              : (artist && typeof artist.name === 'string') ? artist.name
                : (typeof track.artistName === 'string' ? track.artistName : null);
          if (isFollowedDeck()) {
            prolinkTrackTitle = title;
            prolinkTrackArtist = artistName;
          }
          // Artwork is cached and delivered per deck+track, so it must NOT be
          // gated on the followed-deck test above. It used to be, and that is why
          // a track cued before its deck ever became the show clock showed no
          // cover art for the whole set: this lookup had already completed by the
          // time the DJ pressed play, and nothing re-ran it, so the art was never
          // requested. Keying on this deck's own trackKey also stops a slow
          // second player's art landing under the active deck's key.
          if (!prolinkArtwork.has(deckTrackKey)) {
            queueProlinkArtworkFetch(opts, deckTrackKey, track);
          }
          // Feed the roster for this deck. Guarded on this deck's own track key
          // so a lookup that lost the race to a new track load is discarded.
          const meta = prolinkDeckMeta.get(ownerId) || {};
          if (meta.trackKey === deckTrackKey) {
            meta.title = title;
            meta.artist = artistName;
            prolinkDeckMeta.set(ownerId, meta);
            // The roster only becomes useful once it can NAME the track, and
            // that arrives here — after the deck already reported the load.
            enqueueDjlinkDecks();
          }
        }
        if (track && Array.isArray(track.beatGrid) && track.beatGrid.length > 0) {
          const grid = track.beatGrid;
          // prolink-connect reads the pdb Duration column raw — a 16-bit value
          // in SECONDS (a 5 min track reads back as 300). Convert to ms here so
          // it matches the grid offsets (ms) and the trackDuration payload.
          const pdbDurationMs =
            typeof track.duration === 'number' && track.duration > 0
              ? track.duration * 1000
              : null;
          // Grid-derived cross-check/fallback: last beat offset plus one beat
          // interval covers tails the analysis grid may not reach.
          const first = grid[0] ? grid[0].offset : null;
          const last = grid[grid.length - 1] ? grid[grid.length - 1].offset : null;
          const secondLast = grid[grid.length - 2] ? grid[grid.length - 2].offset : null;
          let durationMs = pdbDurationMs;
          if (last != null) {
            const gridEndMs =
              last +
              (secondLast != null && last > secondLast ? last - secondLast : 0);
            if (durationMs == null || gridEndMs > durationMs) durationMs = gridEndMs;
          }
          if (isFollowedDeck()) {
            prolinkGrid = grid;
            prolinkGridDurationMs = durationMs;
          }
          prolinkDeckGrids.set(ownerId, grid);
          const meta = prolinkDeckMeta.get(ownerId) || {};
          if (meta.trackKey === deckTrackKey) {
            meta.durationMs = durationMs;
            prolinkDeckMeta.set(ownerId, meta);
            enqueueDjlinkDecks();
          }
          console.log(
            'Prolink: loaded beat grid for track', status.trackId,
            `(${grid.length} beats, ${durationMs != null ? (durationMs / 1000).toFixed(1) : '?'}s, ` +
            `${first != null ? (first / 1000).toFixed(1) : 0}s → ${last != null ? (last / 1000).toFixed(1) : '?'}s)`
          );
        } else if (isFollowedDeck()) {
          console.warn('Prolink: no analyzed beat grid for track', status.trackId, '— sub-beat position falls back to tempo ramp');
        }
      })
      .catch((err) => {
        entry.loading = false;
        console.warn('Prolink: beat grid unavailable (sub-beat position falls back to tempo ramp):', err && err.message);
      });
  };

  // Best-guess default Pro DJ Link interface (first non-internal IPv4 adapter).
  // Passing a config into bringOnline() guarantees the network is never left
  // unconfigured — prolink-connect's disconnect() THROWS while unconfigured,
  // which leaked the bound sockets and caused EADDRINUSE on every restart.
  const pickDefaultNetworkIface = () => {
    try {
      const ifaces = require('os').networkInterfaces();
      for (const list of Object.values(ifaces)) {
        for (const iface of list || []) {
          if (iface && iface.family === 'IPv4' && !iface.internal && iface.address) {
            return { address: iface.address, netmask: iface.netmask, family: 'IPv4', mac: iface.mac, internal: false, cidr: iface.cidr };
          }
        }
      }
    } catch (_) { }
    return null;
  };

  const broadcastProlinkStatus = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('prolink-manager-status', {
      started: prolinkStarted,
      activeDeviceId: prolinkActiveDeviceId,
      deviceCount: prolinkDeviceStates.size,
      networkConnected: prolinkNetwork != null,
    });
  };

  // Coalesce the `prolink-status` IPC broadcast. CDJs broadcast status packets
  // continuously, and every packet would otherwise trigger renderer work (BPM
  // dispatch + timeline re-render). Latest-wins on a short timer, so a flood of
  // players collapses to ~30 Hz max instead of one IPC per UDP packet.
  let prolinkStatusTimer = null;
  let prolinkStatusLatest = null;
  const flushProlinkStatus = () => {
    prolinkStatusTimer = null;
    if (!prolinkStatusLatest) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const payload = prolinkStatusLatest;
    prolinkStatusLatest = null;
    mainWindow.webContents.send('prolink-status', payload);
  };
  const enqueueProlinkStatus = (payload) => {
    prolinkStatusLatest = payload;
    if (prolinkStatusTimer) return;
    prolinkStatusTimer = setTimeout(flushProlinkStatus, 33);
  };

  // ---------------------------------------------------------------------------
  // Deck roster — every deck that currently has a track loaded, not just the one
  // the show clock follows. `prolink-status` / `stagelinq-status` are the
  // followed-deck view used for BPM + the middle-bar readout; song linking has to
  // recognise a track cued in ANY player, because the normal DJ workflow is to
  // cue the next track in one deck and play it from the other.
  //
  // Coalesced latest-wins on a 50 ms timer. A 4-deck setup sends ~4x the packet
  // rate of the single-deck view, and the renderer only needs this to resolve
  // clip links — never at frame rate.
  // ---------------------------------------------------------------------------
  let djlinkDecksTimer = null;
  let djlinkDecksPending = false;

  // Playhead for a deck that is not the show clock. The full position maths in
  // the status handler only runs for the followed deck, so this reads what is
  // already being tracked per device: the raw absolute-position packet when the
  // player sends one (CDJ-3000+, exact ms including scrubs), else the beat index
  // projected at the reported tempo. Null when neither is available yet.
  const prolinkDeckSeconds = (deviceId, state) => {
    const abs = prolinkPackets.get(deviceId);
    if (abs && abs.abs && typeof abs.abs.playheadMs === 'number') {
      return abs.abs.playheadMs / 1000;
    }
    // The raw prolink-connect state carries trackBPM (effectiveBpm is derived in
    // the followed-deck handler and is not on the stored state), so this is the
    // track's analysed tempo, pitch not yet applied. Good enough to place a clip
    // linked to a non-followed deck; the followed deck still gets the exact
    // playhead through the normal `prolink-status` path.
    const bpm = state.trackBPM;
    if (bpm > 0 && Number.isFinite(state.beat) && state.beat > 0) {
      return (state.beat * 60) / bpm;
    }
    return null;
  };

  const buildProlinkDeckRoster = () => {
    const out = [];
    for (const [deviceId, state] of prolinkDeviceStates) {
      if (!state) continue;
      const meta = prolinkDeckMeta.get(deviceId);
      const loaded = state.trackId > 0;
      out.push({
        source: 'prolink',
        deckId: String(deviceId),
        deckKey: `prolink|${deviceId}`,
        deckColor: prolinkSourceColors.get(deviceId) || null,
        isMaster: !!state.isMaster,
        playing: PLAYING_PLAYSTATES.includes(state.playState),
        playState: state.playState,
        loaded,
        trackId: loaded ? String(state.trackId) : null,
        trackKey: meta ? meta.trackKey : null,
        title: meta ? meta.title : null,
        artist: meta ? meta.artist : null,
        trackDurationMs: meta ? meta.durationMs : null,
        trackBPM: state.trackBPM || null,
        seconds: prolinkDeckSeconds(deviceId, state),
        bpm: state.trackBPM || null,
        beat: Number.isFinite(state.beat) ? state.beat : null,
      });
    }
    return out;
  };

  const flushDjlinkDecks = () => {
    djlinkDecksTimer = null;
    if (!djlinkDecksPending) return;
    djlinkDecksPending = false;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('djlink-decks', {
      prolink: buildProlinkDeckRoster(),
      stagelinq: buildStagelinqDeckRoster(),
      ts: Date.now(),
    });
  };

  const enqueueDjlinkDecks = () => {
    djlinkDecksPending = true;
    if (djlinkDecksTimer) return;
    djlinkDecksTimer = setTimeout(flushDjlinkDecks, 50);
  };

  // Best-effort: identify which process holds a UDP port.
  const getPortOwner = (port) =>
    new Promise((resolve) => {
      if (process.platform === 'win32') {
        execFile('netstat', ['-ano'], { windowsHide: true }, (err, stdout) => {
          if (err) return resolve(null);
          const line = String(stdout)
            .split(/\r?\n/)
            .find((l) => l.includes('UDP') && l.includes(`:${port}`) && l.includes('0.0.0.0'));
          if (!line) return resolve(null);
          const pid = line.trim().split(/\s+/).pop();
          if (!pid || !/^\d+$/.test(pid)) return resolve(null);
          execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }, (err2, out2) => {
            if (err2) return resolve(String(pid));
            const m = String(out2).match(/"([^"]+)","(\d+)"/);
            resolve(m ? `${m[1]} (PID ${m[2]})` : String(pid));
          });
        });
        return;
      }
      // macOS / Linux
      execFile('lsof', ['-nP', `-iUDP:${port}`], (err, stdout) => {
        if (err) return resolve(null);
        const lines = String(stdout).trim().split(/\r?\n/);
        if (lines.length < 2) return resolve(null);
        const cols = lines[1].trim().split(/\s+/);
        const name = cols[0] || 'unknown';
        const pid = cols[1] || '';
        resolve(pid ? `${name} (PID ${pid})` : name);
      });
    });

  // Try to bind a UDP port briefly; resolves true if it's currently free.
  const probePortFree = (port) =>
    new Promise((resolve) => {
      const sock = dgram.createSocket('udp4');
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { sock.close(); } catch { }
        resolve(ok);
      };
      sock.once('error', () => finish(false));
      sock.bind(port, '0.0.0.0', () => finish(true));
      setTimeout(() => finish(false), 1500);
    });

  // Pro DJ Link uses FIXED UDP ports 50000-50002. If any is already taken,
  // bringOnline() throws mid-bind and LEAKS the sockets it already opened —
  // which ties up 50000 forever. So verify the ports are free first and report
  // precisely instead of failing blind (the usual culprit is AnyDesk on 50001).
  const bindProlinkPorts = async (iface) => {
    const { bringOnline } = require('prolink-connect');
    const busy = [];
    for (const port of [50000, 50001, 50002]) {
      if (!(await probePortFree(port))) busy.push(port);
    }
    if (busy.length) {
      const detail = (
        await Promise.all(busy.map(async (p) => {
          const owner = await getPortOwner(p);
          return `${p} in use by ${owner || 'another program'}`;
        }))
      ).join(', ');
      throw new Error(
        `Pro DJ Link needs UDP ports 50000-50002, but ${detail}. Close that program ` +
        `(e.g. AnyDesk or Rekordbox) and try again.`
      );
    }
    return iface ? await bringOnline({ iface, vcdjId: 5 }) : await bringOnline();
  };

  const startProlinkStateListenerOp = async () => {
    if (prolinkStarted) {
      console.log('Prolink: start skipped — listener is already running');
      return;
    }
    prolinkStarted = true;
    console.log('Prolink: starting listener…');
    try {
      const { TcnetBpmTracker } = require('./src/utils/timecodeSync.js');
      prolinkTracker = new TcnetBpmTracker();

      // bringOnline() binds sockets on ports 50000/50001/50002 immediately.
      // Register the network right away so a stop() issued mid-autoconfig can
      // still disconnect it — otherwise those sockets leak and every later
      // start fails with "port 50000 already in use".
      const chosenIface = pickDefaultNetworkIface();
      console.log(`Prolink: verifying UDP ports 50000-50002 are free (iface ${chosenIface ? chosenIface.address : 'auto'})…`);
      const network = await bindProlinkPorts(chosenIface);
      prolinkNetwork = network;
      console.log('Prolink: UDP sockets bound');

      // autoconfigFromPeers() waits for a CDJ/Rekordbox announce to learn the
      // real interface. Bounded with a timeout so a missing peer fails cleanly
      // instead of hanging (and never reaching disconnect()).
      console.log('Prolink: waiting for a Pro DJ Link peer to auto-configure (10s timeout)…');
      // If a CDJ already announced between bind and autoconfig, its 'connected'
      // event may have fired before we attached a listener — skip the wait then.
      const autoconfig =
        network.deviceManager.devices.size > 0
          ? Promise.resolve()
          : network.autoconfigFromPeers();
      await Promise.race([
        autoconfig,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('timed out waiting for a Pro DJ Link peer (CDJ or Rekordbox)')), 10000)
        ),
      ]);
      if (!network.isConfigured) {
        throw new Error('could not auto-configure the network (is Rekordbox running on this machine?)');
      }
      console.log('Prolink: peer found — network configured');
      network.connect();
      console.log('Prolink: network connected');
      if (!network.statusEmitter) {
        throw new Error('status service unavailable');
      }

      // The player sends this unprompted on the status port whenever a track is
      // loaded (measured on a CDJ-3000: the media-slot packet carrying the
      // assigned colour appears on a track change, NOT when the colour setting is
      // edited, and it is never sent in reply to a request — queryMediaSlot goes
      // unanswered on every port). So just listen.
      network.statusEmitter.on('mediaSlot', applyProlinkMediaSlot);

      // Decode the port-50001 packets prolink-connect otherwise discards, so
      // the clock can anchor to the CDJ's own beat timing / playhead. The
      // watcher hook is provided by a small patch to prolink-connect (see
      // lib/index.js bringOnline + watchBeatPackets) — without it, everything
      // keeps working on the status beat index alone.
      if (typeof network.watchBeatPackets === 'function') {
        console.log('Prolink: raw UDP-50001 packet watcher armed (patched prolink-connect)');
        network.watchBeatPackets((buf) => {
          const decoded = decodeProlinkPacket(buf);
          if (!decoded) return;
          if (decoded.kind === 'beat' && !prolinkBeatPacketLogged) {
            prolinkBeatPacketLogged = true;
            console.log(
              'Prolink: decoding beat packets — device', decoded.deviceId,
              `next beat ${decoded.nextBeatMs0}ms (0% pitch), ${decoded.bpm} bpm`
            );
          }
          if (decoded.kind === 'abs' && !prolinkAbsPacketLogged) {
            prolinkAbsPacketLogged = true;
            console.log('Prolink: absolute-position packets seen (CDJ-3000) — device', decoded.deviceId);
          }
          const entry = prolinkPackets.get(decoded.deviceId) || { beat: null, abs: null };
          const now = Date.now();
          if (decoded.kind === 'abs') {
            prolinkAbsCapable.add(decoded.deviceId);
            // How often these actually arrive sets the smoothness ceiling for the
            // playhead (it extrapolates from the last one), so measure it once
            // instead of assuming the 60 Hz the beat port nominally uses.
            const rate = prolinkAbsRate.get(decoded.deviceId) || { n: 0, first: now, logged: false };
            rate.n += 1;
            const span = now - rate.first;
            if (!rate.logged && span >= 2000) {
              rate.logged = true;
              console.log(
                'Prolink: absolute-position packet rate — device', decoded.deviceId,
                `${(rate.n / (span / 1000)).toFixed(1)}/s over ${span}ms`
              );
            }
            prolinkAbsRate.set(decoded.deviceId, rate);

            // Is the PLAYER's own position stream smooth, or is the jitter already
            // in the data? Measured at the packet rate, before any sampling by the
            // slower status stream. A steady tempo must advance by the packet
            // interval every time; the spread is therefore the floor on how smooth
            // the playhead can ever be, and no amount of interpolation in this
            // codebase can go below it.
            const q = prolinkAbsQuality.get(decoded.deviceId)
              || { prev: decoded.playheadMs, deltas: [], logged: false };
            const deltaMs = decoded.playheadMs - q.prev;
            if (q.deltas.length < 400) q.deltas.push(deltaMs);
            q.prev = decoded.playheadMs;
            if (!q.logged && q.deltas.length >= 30) {
              q.logged = true;
              const sorted = [...q.deltas].sort((a, b) => a - b);
              const mean = q.deltas.reduce((a, b) => a + b, 0) / q.deltas.length;
              console.log(
                `Prolink: CDJ position stream — device ${decoded.deviceId}`,
                `mean +${mean.toFixed(1)}ms min +${sorted[0].toFixed(1)}ms`,
                `max +${sorted[sorted.length - 1].toFixed(1)}ms`,
                `spread ${(sorted[sorted.length - 1] - sorted[0]).toFixed(1)}ms`
              );
            }
            prolinkAbsQuality.set(decoded.deviceId, q);
          }
          if (decoded.kind === 'beat') {
            entry.beat = { at: now, nextBeatMs0: decoded.nextBeatMs0 };
          } else {
            entry.abs = { at: now, playheadMs: decoded.playheadMs, trackLenSec: decoded.trackLenSec };
          }
          prolinkPackets.set(decoded.deviceId, entry);
        });
      }

      // Pick the deck whose beat grid drives the show: prefer the master, else
      // the most recently reported live (playing / on-air) player, else — when
      // nothing is playing — the most recently reported deck that merely has a
      // track cued.
      //
      // That last fallback is what makes a loaded-but-not-yet-started track show
      // up in the DJ-Link display immediately. It used to return null instead, so
      // a cued track withheld its own metadata: the title/artist were only
      // published for the followed deck, and pressing play is what made the deck
      // become the follow target, which is exactly the reported symptom.
      const pickActive = () => {
        const states = [...prolinkDeviceStates.values()];
        const master = states.find((s) => s.isMaster);
        if (master) return master;
        const byRecency = states.sort((a, b) => b.packetNum - a.packetNum);
        const live = byRecency.find(
          (s) => PLAYING_PLAYSTATES.includes(s.playState) || s.isOnAir
        );
        if (live) return live;
        return byRecency.find((s) => s.trackId > 0) || null;
      };

      // Keep the per-device metadata entry in step with what THIS deck currently
      // has loaded, and kick off a db lookup the first time we see a track. Runs
      // for every deck (not just the followed one) so the roster can name a track
      // that is cued in a player nobody is currently following.
      const syncProlinkDeckMeta = (state) => {
        if (!state || state.deviceId == null) return;
        const deviceId = state.deviceId;
        const trackKey =
          state.trackId > 0 ? `${deviceId}:${state.trackSlot}:${state.trackId}` : null;
        const prev = prolinkDeckMeta.get(deviceId);
        if (prev && prev.trackKey === trackKey) return;
        if (!trackKey) {
          prolinkDeckMeta.delete(deviceId);
          return;
        }
        prolinkDeckMeta.set(deviceId, { trackKey, title: null, artist: null, durationMs: null, loading: false });
        queueProlinkGridFetch(state, deviceId);
      };

      network.statusEmitter.on('status', (state) => {
        prolinkDeviceStates.set(state.deviceId, state);
        // The playhead is recomputed here, so the StatusPacket rate is the real
        // ceiling on how often the renderer can be told where the track is — no
        // matter how fast absolute-position packets arrive. Log it once per deck
        // so that ceiling is a measured number rather than an assumption.
        if (state.deviceId != null) {
          const sr = prolinkStatusRate.get(state.deviceId) || { n: 0, first: Date.now(), logged: false };
          sr.n += 1;
          const span = Date.now() - sr.first;
          if (!sr.logged && span >= 2000) {
            sr.logged = true;
            const perSec = sr.n / (span / 1000);
            console.log(
              'Prolink: status packet rate — device', state.deviceId,
              `${perSec.toFixed(1)}/s (playhead recomputed this often; renderer updates at ~30Hz)`
            );
          }
          prolinkStatusRate.set(state.deviceId, sr);
        }
        syncProlinkDeckMeta(state);
        enqueueDjlinkDecks();
        if (!prolinkStatusLogged.has(state.deviceId)) {
          prolinkStatusLogged.add(state.deviceId);
          console.log(
            'Prolink: first status packet from CDJ', state.deviceId,
            '— playState', state.playState,
            'trackBPM', state.trackBPM,
            'beatInMeasure', state.beatInMeasure
          );
        }
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const prevActiveId = prolinkActiveDeviceId;
        const active = pickActive();
        if (!active) return;
        // Switching decks mid-set starts a fresh beat grid — reset the
        // interval tracker and beat clock so old inter-beat intervals never
        // poison the BPM or the playhead ramp.
        if (prevActiveId !== null && prevActiveId !== active.deviceId) {
          prolinkTracker.reset();
          prolinkClock = { lastBeat: -1, lastBeatAt: 0 };
          prolinkDirection = 1;
          prolinkSmoothPitch = null;
          prolinkWasPlaying = false;
          prolinkBpmSource = 'eff';
          prolinkBpmSourceChangedAt = 0;
        }
        prolinkActiveDeviceId = active.deviceId;

        // Lightweight path: a status from a deck that is NOT the show clock
        // carries no timing — only the device map above needed refreshing. Skip
        // the playhead/BPM math for it; the active deck's own next event re-
        // derives everything. (If this event just made its deck the master,
        // active.deviceId === state.deviceId and we proceed.)
        if (state.deviceId !== active.deviceId) return;

        const playing = PLAYING_PLAYSTATES.includes(active.playState);
        const nowMs = Date.now();
        const rawPitch = active.effectivePitch || 0; // prolink-connect reports % (6 = +6%)
        // Snap on a transport transition rather than easing across it. A stop
        // reports -100% pitch and a start ramps it back to 0, so smoothing
        // through that would walk the reported BPM all the way to 1 and up
        // again — which also made every BPM-synced effect and preview recompute
        // its timing on the way, showing as jumping frames.
        if (playing !== prolinkWasPlaying) {
          prolinkWasPlaying = playing;
          prolinkSmoothPitch = rawPitch;
        }
        prolinkSmoothPitch =
          prolinkSmoothPitch == null
            ? rawPitch
            : prolinkSmoothPitch + (rawPitch - prolinkSmoothPitch) * 0.35;
        const pitchPct = prolinkSmoothPitch;
        const speed = 1 + pitchPct / 100; // track-ms consumed per real-ms
        // effectivePitch is a PERCENTAGE (+6% → 6.00) — scaling by (1 + pitch)
        // reported 3-7× the real BPM; it must be (1 + pitch/100).
        // Only scale it while the deck is actually rolling: stopped/paused there
        // is no playback rate to report, and the -100% stop pitch would otherwise
        // scale the analyzer BPM down to nothing. Paused/cued decks therefore
        // report the track's own tempo, which is what the CDJ's readout shows.
        const rollPitchPct = playing ? pitchPct : 0;
        const effectiveBpm =
          active.trackBPM && active.trackBPM > 0
            ? active.trackBPM * (1 + rollPitchPct / 100)
            : null;

        // TcnetBpmTracker-style beat math: beatInMeasure transitions (1→2→3→4)
        // are exact TCNet L1-style markers, so the same interval tracker locks
        // the real-time BPM from the CDJ's own beat cadence.
        let grid = { bpm: null, beat: 0, running: false };
        if (active.beatInMeasure > 0) {
          grid = prolinkTracker.push({ beats: { L1: active.beatInMeasure } });
        }

        // TEMPO — two estimates serve two jobs:
        //  reportedBpm is the pitch-scaled analyzer BPM rounded to one decimal,
        //    exactly what the CDJ's own readout shows (so our number matches the
        //    deck, and smoothing the pitch keeps it from jittering on the slider).
        //  physicalBpm is the tempo the POSITION math actually runs at. Prefer
        //    the measured beat cadence when it disagrees with the pitch-scaled
        //    value by >2% (deck-wide sync / Master Tempo / stale analysis),
        //    debounced so the tracker's beat-to-beat averaging can't flap it.
        const reportedBpm = effectiveBpm || grid.bpm;
        const wantGridBpm = !!(
          grid.bpm && (!effectiveBpm || Math.abs(grid.bpm - effectiveBpm) / effectiveBpm > 0.02)
        );
        const wantedSource = wantGridBpm ? 'grid' : 'eff';
        if (
          wantedSource !== prolinkBpmSource &&
          nowMs - prolinkBpmSourceChangedAt >= 1500
        ) {
          prolinkBpmSource = wantedSource;
          prolinkBpmSourceChangedAt = nowMs;
        }
        const physicalBpm =
          prolinkBpmSource === 'grid' ? grid.bpm : effectiveBpm || grid.bpm;

        // Sub-beat playhead: ramp seconds off the wall-clock instant each beat
        // was last seen so status updates don't snap the head to beat
        // boundaries. The ramp runs while beats keep arriving (playing,
        // cue-button playback, jog scrubs that cross beats) and flatlines half a
        // beat past the last beat once they stop, so pause parks within the
        // current beat and a jogwheel position change still moves the timeline.
        const secPerBeat = physicalBpm && physicalBpm > 0 ? 60 / physicalBpm : null;
        // If the measured tempo diverges from the pitch-scaled value (the same
        // >2% override above), run the grid ramp at the MEASURED tempo so the
        // playhead never drifts from the deck's real position; normally the
        // pitch math already is the physical rate and this is just `speed`.
        const adaptiveSpeed =
          physicalBpm && effectiveBpm && physicalBpm !== effectiveBpm
            ? speed * (physicalBpm / effectiveBpm)
            : speed;

        // Track identity → fetch the analyzed beat grid / duration once per load
        // so the playhead can anchor to true track milliseconds.
        const trackKey =
          active.trackId > 0
            ? `${active.deviceId}:${active.trackSlot}:${active.trackId}`
            : null;
        if (trackKey !== prolinkTrackKey) {
          prolinkTrackKey = trackKey;
          prolinkGrid = null;
          prolinkGridDurationMs = null;
          prolinkTrackTitle = null;
          prolinkTrackArtist = null;
          // The db lookup for this deck was already started by
          // syncProlinkDeckMeta when the track was first seen there, so a deck
          // that was loaded BEFORE it became the show clock (very common: cue
          // player 2, then make it master) must reuse the roster's cached result
          // instead of waiting for a fetch that will never be re-triggered.
          const meta = trackKey ? prolinkDeckMeta.get(active.deviceId) : null;
          if (meta && meta.trackKey === trackKey) {
            prolinkTrackTitle = meta.title || null;
            prolinkTrackArtist = meta.artist || null;
            prolinkGridDurationMs = meta.durationMs != null ? meta.durationMs : null;
            const cachedGrid = prolinkDeckGrids.get(active.deviceId);
            if (cachedGrid) prolinkGrid = cachedGrid;
          }
        }

        if (active.beat != null && active.beat !== prolinkClock.lastBeat) {
          if (prolinkClock.lastBeat >= 0) {
            const delta = active.beat - prolinkClock.lastBeat;
            if (Math.abs(delta) === 1) prolinkDirection = delta < 0 ? -1 : 1;
          }
          prolinkClock.lastBeat = active.beat;
          prolinkClock.lastBeatAt = nowMs;
        }
        // "Beats flowing now" = a beat landed recently (within ~1.6 beats of the
        // current tempo). TcnetBpmTracker._running goes sticky after two beats
        // and never times out, so it can't gate the ramp — beat recency can.
        const beatElapsed =
          prolinkClock.lastBeat >= 0
            ? Math.max(0, (nowMs - prolinkClock.lastBeatAt) / 1000)
            : Number.POSITIVE_INFINITY;
        const beatsFlowing = secPerBeat
          ? beatElapsed <= Math.max(0.3, secPerBeat * 1.6)
          : false;

        // Precise playhead. Precedence:
        //  1. CDJ-3000+ absolute-position packet — exact ms, scrubbing included.
        //  2. Analyzed beat grid — anchor the last beat to its true track ms and
        //     interpolate to the next grid beat (pitch-scaled), preferring the
        //     CDJ's own next-beat countdown when a beat packet is fresh.
        //  3. Beat-derived ramp — previous fallback.
        const pkt = prolinkPackets.get(active.deviceId) || { beat: null, abs: null };
        const abs = pkt.abs && nowMs - pkt.abs.at < 1500 ? pkt.abs : null;
        const prevAbsMs = prolinkLastAbsMs.get(active.deviceId);
        const absMoving = !!abs && abs.playheadMs !== prevAbsMs && Math.abs(abs.playheadMs - (prevAbsMs ?? abs.playheadMs)) > 2;
        if (abs) prolinkLastAbsMs.set(active.deviceId, abs.playheadMs);

        const positionSource = abs ? 'abs' : prolinkGrid ? 'grid' : 'ramp';
        if (positionSource !== 'ramp' && !prolinkPosSourceLogged[positionSource]) {
          prolinkPosSourceLogged[positionSource] = true;
          console.log(
            'Prolink: playhead now anchored by', positionSource,
            `(device ${active.deviceId}, beat ${active.beat})`
          );
        }
        let seconds = null;
        if (abs) {
          // Correct the packet's age, because the raw value is jittery: absolute
          // position packets arrive at 33.8/s but the status stream that consumes
          // them runs at only 9.2/s, so whichever packet is newest at a given
          // status event has an age anywhere in 0..30 ms. Reported verbatim, the
          // playhead therefore lags by a varying amount and every consecutive
          // report differs by 89..118 ms instead of a steady 109 — a ~15 ms hop
          // in each direction nine times a second, which is the residual judder.
          //
          // Advancing by the elapsed time since the packet was RECEIVED lands on
          // P_true(now) minus the (near-constant, sub-millisecond) transit delay,
          // so the reported value is monotonic and consistent. Each layer below
          // then advances from the instant its input was true, so nothing is
          // counted twice: the tick advances from the report time, the render
          // loop from the tick's anchor.
          //
          // Gated on the deck actually rolling: a cued or paused deck's packet
          // position does not advance, and extrapolating it would drift it.
          const ageMs = Math.max(0, nowMs - abs.at);
          // Correct ONLY the sampling phase, never predict. The player's position
          // advances in ~31 ms steps and our status stream samples it in bursts
          // 0..202 ms apart, so this correction exists to cancel the 0..31 ms of
          // packet age — one packet interval is the most it can honestly know.
          //
          // It is deliberately NOT scaled by adaptiveSpeed, and capped at one
          // packet interval rather than 200 ms. Both were measured to make a
          // manual jog WORSE: a tempo model derived from the beat cadence and the
          // pitch slider is meaningless while the operator is scrubbing, so a
          // long lead times a wrong rate throws the playhead forwards and back.
          // Deciding how fast the track is really moving is the transport's job,
          // where it measures the rate instead of assuming one.
          const leadMs = playing ? Math.min(ageMs, 40) : 0;
          seconds = (abs.playheadMs + leadMs) / 1000;
          // One-time quality report on the sequence we actually publish. This is
          // the direct measurement of the judder: a deck playing at a steady tempo
          // must advance by (report interval) every time, so the spread across
          // samples is the jitter the renderer inherits, and any non-positive delta
          // is a visible backward hop. Logs once per deck, then stops costing
          // anything.
          if (active.deviceId != null && playing && Number.isFinite(prolinkRepSec)) {
            const q = prolinkReportQuality.get(active.deviceId)
              || { prev: prolinkRepSec, prevAt: nowMs, deltas: [], gaps: [], backwards: 0, logged: false };
            const deltaMs = (seconds - q.prev) * 1000;
            const gapMs = nowMs - q.prevAt;
            if (deltaMs <= 0) q.backwards += 1;
            else if (q.deltas.length < 200) q.deltas.push(deltaMs);
            if (q.gaps.length < 200) q.gaps.push(gapMs);
            q.prev = seconds;
            q.prevAt = nowMs;
            if (!q.logged && q.deltas.length >= 20) {
              q.logged = true;
              const d = [...q.deltas].sort((a, b) => a - b);
              const g = [...q.gaps].sort((a, b) => a - b);
              const meanOf = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
              console.log(
                `Prolink: playhead report quality — device ${active.deviceId}`,
                `position delta mean +${meanOf(d).toFixed(1)}ms`,
                `spread ${(d[d.length - 1] - d[0]).toFixed(1)}ms`,
                `backward hops ${q.backwards}`
              );
              console.log(
                `Prolink: report interval — device ${active.deviceId}`,
                `mean +${meanOf(g).toFixed(1)}ms min +${g[0].toFixed(1)}ms`,
                `max +${g[g.length - 1].toFixed(1)}ms`,
                `spread ${(g[g.length - 1] - g[0]).toFixed(1)}ms`
              );
            }
            prolinkReportQuality.set(active.deviceId, q);
          }
          prolinkRepSec = seconds;
        } else if (prolinkClock.lastBeat >= 0) {
          const gridIdx = prolinkClock.lastBeat - 1; // grid[0] is beat 1
          const hasGridBeat =
            prolinkGrid && gridIdx >= 0 && gridIdx < prolinkGrid.length && prolinkGrid[gridIdx];
          const backward = prolinkDirection < 0;
          if (hasGridBeat && secPerBeat) {
            const curOff = prolinkGrid[gridIdx].offset; // ms at 0% pitch
            if (backward && gridIdx === 0) {
              // Dead-zone at the very first beat — nothing further back to ramp.
              seconds = curOff / 1000;
            } else if (backward) {
              // Backward play: the head walks from the just-crossed beat line
              // back toward the previous grid beat, across that real-time
              // segment. Mirror the forward ramp so reverse playback and jog
              // scrubs glide backward instead of jumping to the next beat's
              // interval each time the counter steps down.
              const prev = prolinkGrid[gridIdx - 1];
              const prevOff = prev ? prev.offset : null;
              if (prevOff != null) {
                const intervalSec = (curOff - prevOff) / 1000 / adaptiveSpeed;
                const frac = beatsFlowing ? Math.min(beatElapsed / intervalSec, 1.2) : 0;
                seconds =
                  curOff / 1000 -
                  Math.max(0, intervalSec) * Math.min(Math.max(0, frac), 1);
              } else {
                const ramp = beatsFlowing ? beatElapsed : Math.min(beatElapsed, secPerBeat * 0.5);
                seconds = curOff / 1000 - ramp;
              }
            } else {
              const next = prolinkGrid[gridIdx + 1];
              const nextOff = next ? next.offset : null;
              if (nextOff != null) {
                // Real-time interval to the next grid beat, pitch-scaled. Prefer
                // the CDJ's own next-beat countdown (ms until next beat, at 0%
                // pitch) when a beat packet is fresh — that's the real device
                // timing instead of our interval math.
                const pktNextMs =
                  pkt.beat && nowMs - pkt.beat.at < 10000 ? pkt.beat.nextBeatMs0 : null;
                const intervalSec =
                  pktNextMs != null
                    ? pktNextMs / 1000 / adaptiveSpeed
                    : (nextOff - curOff) / 1000 / adaptiveSpeed;
                const frac = beatsFlowing ? Math.min(beatElapsed / intervalSec, 1.2) : 0;
                seconds =
                  curOff / 1000 +
                  Math.max(0, intervalSec) * Math.min(Math.max(0, frac), 1);
              } else {
                const ramp = beatsFlowing ? beatElapsed : Math.min(beatElapsed, secPerBeat * 0.5);
                seconds = curOff / 1000 + ramp;
              }
            }
          } else if (secPerBeat) {
            const ramp = beatsFlowing ? beatElapsed : Math.min(beatElapsed, secPerBeat * 0.5);
            seconds =
              backward && prolinkClock.lastBeat > 1
                ? prolinkClock.lastBeat * secPerBeat - ramp
                : prolinkClock.lastBeat * secPerBeat + ramp;
          }
        } else if (secPerBeat && Number.isFinite(active.beat) && active.beat > 0) {
          seconds = active.beat * secPerBeat;
        }
        const fps = 30;
        const totalSec = seconds == null ? 0 : Math.floor(seconds);
        const frames = seconds == null ? 0 : Math.floor((seconds % 1) * fps);

        enqueueProlinkStatus((prolinkLastStatusPayload = {
          deviceId: active.deviceId,
          playerId: active.deviceId,
          trackKey: prolinkTrackKey,
          trackTitle: prolinkTrackTitle,
          trackArtist: prolinkTrackArtist,
          // Assigned source colour for this player, already normalised to #rrggbb.
          deckColor: prolinkSourceColors.get(active.deviceId) || null,
          trackId: active.trackId,
          trackLoaded: active.trackId > 0,
          playState: active.playState,
          playing,
          isMaster: active.isMaster,
          isOnAir: active.isOnAir,
          isSync: active.isSync,
          isEmergencyMode: active.isEmergencyMode,
          trackBPM: active.trackBPM,
          sliderPitch: active.sliderPitch,
          effectivePitch: active.effectivePitch,
          effectiveBpm,
          beatInMeasure: active.beatInMeasure,
          beat: active.beat,
          beatsUntilCue: active.beatsUntilCue ?? null,
          packetNum: active.packetNum,
          seconds,
          timecode: {
            hours: Math.floor(totalSec / 3600),
            minutes: Math.floor((totalSec % 3600) / 60),
            seconds: totalSec % 60,
            frames,
          },
          rate: fps,
          bpm: reportedBpm != null ? Math.round(reportedBpm * 10) / 10 : null,
          beat: grid.beat,
          running: beatsFlowing || absMoving,
          positionSource,
          trackDuration: prolinkGridDurationMs,
        }));
      });
      // The Absolute Position packet is the deck's authoritative, high-rate
      // position source and exists for exactly this purpose. Measured: it arrives
      // at ~34/s (~30 ms) with a ~31 ms position quantum, while the StatusPacket
      // stream that the handler above runs on is only ~8/s and bursts 0..225 ms
      // apart. Computing the playhead inside the status handler therefore threw
      // away three quarters of the available resolution and left the renderer
      // extrapolating across gaps of up to 225 ms.
      //
      // So republish on our own ~30 Hz timer straight from the newest abs packet.
      // Only `seconds` (and the timecode derived from it) changes between status
      // packets — BPM, playState, beat, track metadata are all still published by
      // the status handler, so this cannot disagree with the device about anything
      // except position, which is precisely the field it reads directly.
      const PROLINK_PLAYHEAD_INTERVAL_MS = 33;
      const prolinkPlayheadTimer = setInterval(() => {
        if (prolinkActiveDeviceId == null) return;
        const pkt = prolinkPackets.get(prolinkActiveDeviceId);
        const abs = pkt && pkt.abs ? pkt.abs : null;
        const last = prolinkLastStatusPayload;
        // Only take over while abs is the source the handler is using, so the
        // grid/ramp fallbacks keep their own behaviour.
        if (!abs || !last || last.positionSource !== 'abs') return;
        if (!last.playing) return;
        const nowMs = Date.now();
        // Never extrapolate from a packet that has stopped arriving (deck
        // disconnected, or the player went quiet): the age term below would then
        // walk the playhead forward forever on its own.
        if (nowMs - abs.at > 1000) return;
        const ageMs = Math.max(0, nowMs - abs.at);
        // Only the 0..one-packet-interval phase correction; see the note where
        // the status handler computes the same value. How fast the track is really
        // moving is the transport's job, measured rather than assumed.
        const leadMs = Math.min(ageMs, 40);
        const seconds = (abs.playheadMs + leadMs) / 1000;
        if (Math.abs(seconds - (last.seconds ?? -1)) < 0.0005) return;
        const totalSec = Math.floor(seconds);
        prolinkLastStatusPayload = {
          ...last,
          seconds,
          timecode: {
            hours: Math.floor(totalSec / 3600),
            minutes: Math.floor((totalSec % 3600) / 60),
            seconds: totalSec % 60,
            frames: Math.floor((seconds % 1) * 30),
          },
        };
        enqueueProlinkStatus(prolinkLastStatusPayload);
      }, PROLINK_PLAYHEAD_INTERVAL_MS);
      if (typeof prolinkPlayheadTimer.unref === 'function') prolinkPlayheadTimer.unref();
      // Runtime error safety net: UDP sockets can emit unhandled errors
      // (e.g. network interface drops) which would otherwise crash the process.
      if (network.deviceManager) {
        network.deviceManager.on('error', (err) => {
          console.warn('Prolink: deviceManager error:', err && err.message);
        });
        const onDeviceChange = () => { broadcastProlinkStatus(); enqueueDjlinkDecks(); };
        network.deviceManager.on('connect', (dev) => {
          console.log('Prolink: device connected —', dev && dev.name, `(id ${dev && dev.id})`, dev && dev.ip && dev.ip.address);
          onDeviceChange();
        });
        network.deviceManager.on('disconnect', (dev) => {
          console.log('Prolink: device disconnected —', dev && dev.name, `(id ${dev && dev.id})`);
          onDeviceChange();
        });
      }
      if (network.statusEmitter) {
        network.statusEmitter.on('error', (err) => {
          console.warn('Prolink: statusEmitter error:', err && err.message);
        });
      }
      console.log('Prolink: listening for CDJ deviceState (Pro DJ Link)');
      broadcastProlinkStatus();
    } catch (e) {
      const isAddrInUse = e && e.code === 'EADDRINUSE';
      if (isAddrInUse) {
        console.warn(
          'Prolink: port 50000 is already in use — another prolink-connect instance, ' +
          'Rekordbox, or a previous Pro DJ Link session may still be running. ' +
          'Stop the other process and retry.'
        );
      } else if (e && /timed out waiting for a Pro DJ Link peer/.test(e.message)) {
        console.warn(
          'Prolink: no Pro DJ Link peer (CDJ/Rekordbox) announced within 10s — listener stopped. ' +
          'Check the CDJ is on this subnet and exporting to Pro DJ Link.'
        );
      } else {
        console.warn('Prolink: listener unavailable:', e && e.message);
      }
      // Always release the UDP sockets on failure — skipping this previously
      // kept ports 50000-50002 bound and poisoned every later restart attempt.
      if (prolinkNetwork) {
        try {
          const p = prolinkNetwork.disconnect();
          if (p && typeof p.catch === 'function') p.catch(() => { });
        } catch (err) {
          console.warn('Prolink: cleanup error:', err && err.message);
        }
      }
      prolinkNetwork = null;
      prolinkStarted = false;
      prolinkTracker = null;
      prolinkGrid = null;
      prolinkGridDurationMs = null;
      prolinkTrackKey = null;
      prolinkPackets.clear();
      prolinkLastAbsMs.clear();
      prolinkDeckMeta.clear();
    prolinkLastStatusPayload = null;
      prolinkDeckGrids.clear();
      broadcastProlinkStatus();
      enqueueDjlinkDecks();
    }
  };
  const startProlinkStateListener = () => prolinkEnqueue(startProlinkStateListenerOp);

  ipcMain.handle('start-prolink-state-listener', () => {
    console.log('Prolink: start IPC received');
    startProlinkStateListener();
    return { success: true };
  });
  const stopProlinkStateListenerOp = async () => {
    console.log('Prolink: stopping listener…');
    prolinkStarted = false;
    prolinkTracker = null;
    // Drop any in-flight coalesced status update.
    if (prolinkStatusTimer) {
      clearTimeout(prolinkStatusTimer);
      prolinkStatusTimer = null;
      prolinkStatusLatest = null;
    }
    if (prolinkNetwork) {
      let closing = null;
      try {
        const p = prolinkNetwork.disconnect();
        if (p && typeof p.catch === 'function') closing = p.catch(() => { });
      } catch (err) {
        console.warn('Prolink: stop error:', err && err.message);
      }
      prolinkNetwork = null;
      // Wait for the sockets (50000-50002) to actually close so the next
      // queued start() can bind without "port 50000 already in use".
      if (closing) await closing;
      console.log('Prolink: stopped — UDP sockets released');
    }
    prolinkDeviceStates.clear();
    prolinkActiveDeviceId = null;
    prolinkStatusLogged.clear();
    prolinkGrid = null;
    prolinkGridDurationMs = null;
    prolinkTrackKey = null;
    prolinkWasPlaying = false;
    prolinkPackets.clear();
    prolinkDeckMeta.clear();
    prolinkLastStatusPayload = null;
    prolinkDeckGrids.clear();
    prolinkSourceColors.clear();
    prolinkSourceNames.clear();

    prolinkMediaSlotLogged.clear();
    prolinkLastAbsMs.clear();
    prolinkBeatPacketLogged = false;
    prolinkAbsPacketLogged = false;
    prolinkPosSourceLogged.abs = false;
    prolinkPosSourceLogged.grid = false;
    broadcastProlinkStatus();
  };
  ipcMain.on('stop-prolink-state-listener', () => {
    console.log('Prolink: stop IPC received');
    prolinkEnqueue(stopProlinkStateListenerOp);
  });

  // If the user left the listener "enabled" in settings, bring it back up on
  // launch so the UI's "Stop Listener" state matches the actual runtime state.
  if (!prolinkAutoStarted) {
    prolinkAutoStarted = true;
    const saved = store.get('prolinkSettings');
    if (saved && saved.enabled) {
      console.log('Prolink: auto-starting listener on launch (enabled=true in saved settings)');
      startProlinkStateListener();
    }
  }

  ipcMain.handle('get-prolink-settings', () => {
    return store.get('prolinkSettings') || { enabled: false, deviceId: '', selectedDevice: '', bpmSource: 'prolink' };
  });

  ipcMain.handle('set-prolink-settings', (event, settings) => {
    if (settings.enabled !== undefined) store.set('prolinkSettings.enabled', settings.enabled);
    if (settings.deviceId !== undefined) store.set('prolinkSettings.deviceId', settings.deviceId);
    if (settings.selectedDevice !== undefined) store.set('prolinkSettings.selectedDevice', settings.selectedDevice);
    if (settings.bpmSource !== undefined) store.set('prolinkSettings.bpmSource', settings.bpmSource);
    return { success: true };
  });

  ipcMain.handle('get-prolink-status', () => {
    return {
      started: prolinkStarted,
      activeDeviceId: prolinkActiveDeviceId,
      deviceCount: prolinkDeviceStates.size,
      networkConnected: prolinkNetwork != null,
    };
  });

  // ==========================================================================
  // STAGELINQ — Denon DJ StageLinq network listener (the DJ-Link alternative to
  // Pro DJ Link). Uses the `stagelinq` npm library (chrisle/StageLinq) to talk
  // to Denon players (SC5000/SC6000, Prime 4/2/Go, LC6000):
  //
  //   * StateMap service  -> per-deck transport + track state. TrueLazer
  //                         vendored patches subscribe SampleRate (samples->s)
  //                         and DeckIsMaster and forward both on PlayerStatus.
  //   * BeatInfo service  -> real-time beat stream. Each message carries the
  //                         deck's current beat (fractional, counts up), total
  //                         beats, BPM and the playhead's absolute position in
  //                         audio samples ("samples" — the scrolling-waveform
  //                         position). This is the Denon analogue of a CDJ-3000
  //                         Absolute Position packet: no beat grid needed.
  //
  //   Position precedence per active deck:
  //     1. samples / sampleRate (beats moving)  -> exact playhead in track sec.
  //     2. beat-ramp (bpm * Δbeats)             -> integration fallback when a
  //                                                device omits samples.
  //   The master deck is auto-picked: the deck with DeckIsMaster while playing,
  //   else the first playing deck, else a master deck, else the newest loaded.
  //
  //   The whole StageLinq database/album-art path is intentionally unavailable:
  //   `stagelinq` eagerly requires better-sqlite3-multiple-ciphers, which is
  //   NOT loadable under Electron's ABI. A vended stub replaces it (see
  //   node_modules/stagelinq/dist/sqlite-stub.js); downloadDbSources and
  //   enableFileTranfer stay false so the stub is never invoked.
  //
  //   VENDORED PATCHES — applied automatically. They live in
  //   patches/stagelinq+3.5.5.patch and are re-applied by `npm run patches`,
  //   which `postinstall` runs on every `npm install` / `npm ci`, so a normal
  //   install never leaves the library unpatched. If a patch is ever missing
  //   (e.g. an install with --ignore-scripts), verifyStagelinqPatches() below
  //   names the exact cause on startup instead of surfacing as an opaque
  //   "Failed to requestServices" timeout.
  //     1. network/NetworkDevice.js  — require better-sqlite3 -> ../sqlite-stub
  //     2. Databases/DbConnection.js — require better-sqlite3 -> ../sqlite-stub
  //     3. services/StateMap.js      — allowlist /Engine/Deck[1-4]/Track/SampleRate
  //     4. devices/Player.js         — forward SampleRate + DeckIsMaster
  //     5. network/announce.js       — DO NOT skip 169.254.x.x interfaces.
  //        Upstream drops link-local NICs when choosing broadcast targets, so on
  //        a direct-Ethernet rack (no DHCP, both ends 169.254.x.x) the Login
  //        announce never leaves this PC; the player still answers discovery,
  //        then RSTs our TCP connect and the log shows
  //        "Failed to requestServices". Including link-local targets fixes it.
  //   patches/prolink-connect+0.11.0.patch carries the Pro DJ Link
  //   watchBeatPackets patch under the same mechanism.
  // ==========================================================================
  let stagelinqStarted = false;
  let stagelinqClient = null;             // StageLinqInstance
  let stagelinqActiveDeckId = null;       // "<address>|<layer>" of the followed deck
  let stagelinqDirection = 1;             // +1 forward / -1 backward (from samples Δ)
  let stagelinqSmoothBpm = null;          // EMA over the deck's reported BPM
  let stagelinqOp = Promise.resolve();
  const stagelinqEnqueue = (op) => {
    const run = async () => {
      try {
        await op();
      } catch (err) {
        console.warn('StageLinq: lifecycle error:', err && err.message);
      }
    };
    const p = stagelinqOp.then(run);
    stagelinqOp = p.catch(() => { });
  };
  // Per-deck state keyed by "<address>|<layer>". Kept for the whole session so
  // deck switches never lose the follow target's playhead.
  const stagelinqDeckStates = new Map(); // key -> { address, layer, player, deck, playState, play, currentBpm, sampleRate, trackLength, title, artist, trackNetworkPath, songLoaded, deckIsMaster, masterStatus, masterTempo, seconds }
  const stagelinqSamples = new Map();    // key -> { samples, at } absolute playhead tracking
  const stagelinqBeats = new Map();      // key -> { beat, seconds, at } beat-ramp integration
  const stagelinqStatusLogged = new Set(); // deck keys we've logged a first status for
  const stagelinqPosSourceLogged = { samples: false, beat: false };
  const stageLinqDeckKey = (address, layer) => `${address}|${layer}`;
  const stageLinqDeckId = (d) => `${d.player}${d.layer}`; // matches PlayerStatus.deck

  // Denon reports everything a roster entry needs on the StateMap itself
  // (SongName, ArtistName, TrackLength in samples, currentBpm, playState,
  // jogColor), so this is a straight map over the per-deck state — no extra
  // db/analysis round trip like the Pro DJ Link side needs.
  const buildStagelinqDeckRoster = () => {
    const out = [];
    for (const [key, deck] of stagelinqDeckStates) {
      if (!deck) continue;
      const sampleRate = deck.sampleRate || 44100;
      const lengthSamples = deck.trackLength;
      const durationMs =
        typeof lengthSamples === 'number' && lengthSamples > 0
          ? (lengthSamples / sampleRate) * 1000
          : null;
      const loaded = !!(deck.songLoaded || deck.trackNetworkPath);
      out.push({
        source: 'stagelinq',
        deckId: deck.deck || stageLinqDeckId(deck),
        deckKey: `stagelinq|${key}`,
        deckColor: deck.jogColor || null,
        isMaster: !!deck.deckIsMaster,
        playing: !!deck.playState,
        playState: deck.playState ? 3 : 1,
        loaded,
        trackId: deck.trackNetworkPath || null,
        trackKey: deck.trackNetworkPath ? `${deck.deviceId || ''}|${deck.trackNetworkPath}` : null,
        title: deck.title || null,
        artist: deck.artist || null,
        trackDurationMs: durationMs,
        trackBPM: deck.currentBpm || null,
        seconds: typeof deck.seconds === 'number' ? deck.seconds : null,
        bpm: deck.currentBpm || null,
        beat: Number.isFinite(deck.beat) ? Math.floor(deck.beat) : null,
      });
    }
    return out;
  };
  // Embedded cover art per loaded track. Title/artist already arrive free on the
  // StateMap (/Track/SongName, /Track/ArtistName); only artwork needs the
  // FileTransfer service to read the file header. Cached per track so the header
  // is read once, not on every state packet.
  const stagelinqArtwork = new Map();   // "deviceId|networkPath" -> dataUrl | null
  const stagelinqArtworkPending = new Set();

  // Pulls embedded cover art out of the loaded file's header. `cachePath` is the
  // stable track identity used for caching; `filePath` is what FileTransfer's
  // stat call actually accepts — measured on a SC5000 (JP07), `trackNetworkPath`
  // stats as size 0 and silently yields no metadata, while `trackPathAbsolute`
  // (the /Engine Library/../... form the device reports) returns the real size.
  const fetchStagelinqArtwork = (deviceId, cachePath, filePath) => {
    if (!deviceId || !cachePath) return;
    if (!filePath) return;                       // nothing addressable to read
    if (cachePath.startsWith('streaming://')) return;
    const trackKey = `${deviceId}|${cachePath}`;
    if (stagelinqArtwork.has(trackKey) || stagelinqArtworkPending.has(trackKey)) return;
    stagelinqArtworkPending.add(trackKey);
    Promise.resolve()
      .then(() => {
        if (!stagelinqClient) return null;
        const entry = stagelinqClient.devices.devices.get(deviceId);
        const fileTransfer = entry && entry.fileTransferService;
        if (!fileTransfer) return null;
        const { extractMetadataFromDevice } = require('stagelinq');
        return extractMetadataFromDevice(fileTransfer, filePath);
      })
      .then((meta) => {
        stagelinqArtworkPending.delete(trackKey);
        if (!meta || !meta.artwork || !meta.artwork.length) {
          stagelinqArtwork.set(trackKey, null);
          return;
        }
        const mime = meta.artworkMimeType || 'image/jpeg';
        const dataUrl = `data:${mime};base64,${Buffer.from(meta.artwork).toString('base64')}`;
        stagelinqArtwork.set(trackKey, dataUrl);
        console.log('StageLinq: cover art for', cachePath.split('/').pop(), `(${Math.round(meta.artwork.length / 1024)} KB)`);
        sendDjLinkArtwork('stagelinq', deviceId, trackKey, dataUrl);
      })
      .catch((err) => {
        stagelinqArtworkPending.delete(trackKey);
        stagelinqArtwork.set(trackKey, null);
        console.log('StageLinq: no cover art for', cachePath.split('/').pop(), '-', err && err.message);
      });
  };

  // Manager status (settings-panel Connection row) broadcaster.
  const broadcastStagelinqStatus = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('stagelinq-manager-status', {
      started: stagelinqStarted,
      activeDeckId: stagelinqActiveDeckId,
      deckCount: stagelinqDeckStates.size,
      networkConnected: stagelinqClient != null,
    });
  };

  // Coalesce the `stagelinq-status` IPC broadcast (beats land at musical rate).
  let stagelinqStatusTimer = null;
  let stagelinqStatusLatest = null;
  const flushStagelinqStatus = () => {
    stagelinqStatusTimer = null;
    if (!stagelinqStatusLatest) return;
    const payload = stagelinqStatusLatest;
    stagelinqStatusLatest = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('stagelinq-status', payload);
    }
  };
  const enqueueStagelinqStatus = (payload) => {
    stagelinqStatusLatest = payload;
    if (stagelinqStatusTimer) return;
    stagelinqStatusTimer = setTimeout(flushStagelinqStatus, 33);
  };

  // Pick the deck the show clock follows (the prolink pickActive equivalent).
  const pickStageLinqActive = () => {
    const decks = [...stagelinqDeckStates.values()].filter(
      (d) => d.songLoaded || d.trackNetworkPath
    );
    if (decks.length === 0) return null;
    const sel = stagelinqSettings.selectedDevice;
    if (sel) {
      const picked =
        decks.find((d) => stageLinqDeckId(d) === sel || stageLinqDeckKey(d.address, d.layer) === sel);
      if (picked) return picked;
    }
    const masterPlaying = decks.find((d) => d.deckIsMaster && d.playState);
    if (masterPlaying) return masterPlaying;
    const playing = decks.filter((d) => d.playState);
    if (playing.length > 0) return playing[0];
    const anyMaster = decks.find((d) => d.deckIsMaster);
    if (anyMaster) return anyMaster;
    return decks[0];
  };

  // StateMap -> PlayerStatus. Stores the deck and re-picks / re-emits the show
  // clock. Transport flips (play/pause) re-emit the frozen playhead so pause
  // stops advancing the timeline fast, before the beat watchdog times out.
  const handleStageLinqState = (status) => {
    if (!status || !status.address || !status.layer) return;
    const key = stageLinqDeckKey(status.address, status.layer);
    const prev = stagelinqDeckStates.get(key) || {};
    const deck = { ...prev, ...status, key };
    stagelinqDeckStates.set(key, deck);
    enqueueDjlinkDecks();
    // New track on this deck -> pull its embedded cover once (cached by path).
    if (status.trackNetworkPath && status.trackNetworkPath !== prev.trackNetworkPath) {
      fetchStagelinqArtwork(status.deviceId, status.trackNetworkPath, status.trackPathAbsolute);
    }
    if (!stagelinqStatusLogged.has(key)) {
      stagelinqStatusLogged.add(key);
      console.log(
        'StageLinq: deck', stageLinqDeckId(deck),
        `(${deck.layer} @ ${deck.address})`,
        '— playState', !!deck.playState,
        'currentBpm', deck.currentBpm,
        'songLoaded', !!deck.songLoaded,
        'isMaster', !!deck.deckIsMaster
      );
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const prevActiveId = stagelinqActiveDeckId;
    const active = pickStageLinqActive();
    if (!active) return;
    if (prevActiveId !== null && prevActiveId !== active.key) {
      // New follow target — start a fresh BPM/phase baseline.
      stagelinqDirection = 1;
      stagelinqSmoothBpm = null;
      console.log('StageLinq: following deck', stageLinqDeckId(active), `(${active.key})`);
    }
    stagelinqActiveDeckId = active.key;
    // Lightweight path: non-active decks only need the map refresh above.
    if (key !== active.key) return;

    const playing = !!active.playState;
    // Default sample rate if the deck's SampleRate state hasn't landed yet.
    const sr = active.sampleRate || 44100;
    const nowMs = Date.now();
    let seconds = typeof active.seconds === 'number' ? active.seconds : null;
    const bp = active.currentBpm || null;
    if (bp && bp !== stagelinqSmoothBpm) {
      stagelinqSmoothBpm = stagelinqSmoothBpm == null ? bp : stagelinqSmoothBpm + (bp - stagelinqSmoothBpm) * 0.35;
    }
    const effectiveBpm = stagelinqSmoothBpm || bp;
    const reportedBpm = effectiveBpm != null ? Math.round(effectiveBpm * 10) / 10 : null;
    // Pause: flatline the playhead at the last known position.
    if (!playing) enqueueStageLinqReport(active, seconds, false, effectiveBpm, reportedBpm, sr, active.positionSource || 'beat');
  };

  // BeatInfo -> per-deck beat/sample stream. Only the active deck drives the
  // playhead; everything else just keeps its own beat/sample trackers fresh.
  const handleStageLinqBeat = (connInfo, data) => {
    if (!connInfo || !data || !Array.isArray(data.decks) || !mainWindow || mainWindow.isDestroyed()) return;
    const active = stagelinqDeckStates.get(stagelinqActiveDeckId);
    if (!active) return;
    for (let i = 0; i < data.decks.length; i++) {
      const layer = 'ABCD'[i];
      const key = stageLinqDeckKey(connInfo.address, layer);
      const dk = data.decks[i];
      if (!dk) continue;
      const nowMs = Date.now();
      // Snapshot the previous trackers BEFORE overwriting them. Reading an entry
      // back after writing the current value into it compares the value against
      // itself: the sample delta and dBeats both come out 0, so `running` stays
      // false forever and the renderer treats every update as a pause — gliding
      // the playhead toward the target instead of hard-seeking on a jump.
      const prevSmp = stagelinqSamples.get(key) || null;
      const prevBeat = stagelinqBeats.get(key) || null;
      // Fresh sample position — 0 on these devices means "not reported".
      if (typeof dk.samples === 'number' && dk.samples > 0) {
        stagelinqSamples.set(key, { samples: dk.samples, at: nowMs });
      }
      if (typeof dk.beat === 'number') {
        stagelinqBeats.set(key, { beat: dk.beat, at: nowMs, seconds: prevBeat ? prevBeat.seconds : null });
        const rec = stagelinqDeckStates.get(key);
        if (rec) {
          rec.beat = dk.beat;
          stagelinqDeckStates.set(key, rec);
        }
      }
      if (key !== stagelinqActiveDeckId) continue;

      // ----- ACTIVE DECK -> rebuild the show-clock playhead -----
      const deck = stagelinqDeckStates.get(key);
      const sr = deck.sampleRate || 44100;
      const bp = dk.bpm > 0 ? dk.bpm : deck.currentBpm;
      if (bp && bp !== stagelinqSmoothBpm) {
        stagelinqSmoothBpm = stagelinqSmoothBpm == null ? bp : stagelinqSmoothBpm + (bp - stagelinqSmoothBpm) * 0.35;
      }
      const effectiveBpm = stagelinqSmoothBpm || bp;
      const reportedBpm = effectiveBpm != null ? Math.round(effectiveBpm * 10) / 10 : null;

      let seconds = null;
      let running = false;
      let positionSource = 'ramp';
      const hasSamples = typeof dk.samples === 'number' && dk.samples > 0;
      if (hasSamples) {
        // Absolute playhead in samples (the "scrolling waveform" position).
        // The deck's own PlayState is the authoritative "is it rolling" signal
        // here: we already have an absolute position, so change detection is
        // unnecessary, and a beat jump / cue return has to register as a real
        // discontinuity so the renderer hard-seeks instead of gliding.
        if (prevSmp && typeof prevSmp.samples === 'number' && prevSmp.samples !== dk.samples) {
          stagelinqDirection = dk.samples > prevSmp.samples ? 1 : -1;
        }
        seconds = dk.samples / sr;
        running = !!deck.playState;
        positionSource = 'samples';
        if (!stagelinqPosSourceLogged.samples) {
          stagelinqPosSourceLogged.samples = true;
          console.log('StageLinq: playhead anchored by absolute sample position — device', connInfo.address, `@ ${sr} Hz`);
        }
      } else {
        // Beat-ramp integration fallback for devices that omit samples.
        const secPerBeat = bp && bp > 0 ? 60 / bp : null;
        if (secPerBeat && prevBeat && typeof prevBeat.seconds === 'number') {
          const dBeats = dk.beat - prevBeat.beat;
          if (Math.abs(dBeats) > 0) stagelinqDirection = dBeats < 0 ? -1 : 1;
          seconds = prevBeat.seconds + dBeats * secPerBeat;
          running = Math.abs(dBeats) > 1e-9 && !!deck.playState;
        } else if (secPerBeat && typeof dk.beat === 'number' && dk.beat > 0) {
          // No reliable origin yet — start integration at the current beat.
          seconds = 0;
        }
        positionSource = 'beat';
        if (!stagelinqPosSourceLogged.beat) {
          stagelinqPosSourceLogged.beat = true;
          console.log('StageLinq: no absolute sample position from device', connInfo.address, '— playhead uses beat-integration');
        }
        // Beat recency gate mirrors prolink's beats-flowing ramp: once beats
        // stop arriving (pause/cue park), flatline inside the current beat.
        const beatAt = prevBeat ? prevBeat.at : 0;
        const elapsed = nowMs - beatAt;
        running = running && secPerBeat ? elapsed <= Math.max(0.3, secPerBeat * 1.6) : false;
      }
      // Persist the frozen playhead so a later stateChanged (pause etc.) re-emits it.
      if (seconds != null && deck) {
        deck.seconds = seconds;
        deck.positionSource = positionSource;
        stagelinqDeckStates.set(key, deck);
        // Seed the beat-ramp anchor with the computed playhead so the next beat
        // integrates from here (not from a null anchor).
        const anchor = stagelinqBeats.get(key);
        if (anchor) stagelinqBeats.set(key, { beat: anchor.beat, at: anchor.at, seconds });
      }
      enqueueStageLinqReport(deck, seconds, running, effectiveBpm, reportedBpm, sr, positionSource);
    }
  };

  const enqueueStageLinqReport = (deck, seconds, running, effectiveBpm, reportedBpm, sampleRate, positionSource) => {
    if (!deck) return;
    const fps = 30;
    const totalSec = seconds == null ? 0 : Math.floor(seconds);
    const frames = seconds == null ? 0 : Math.floor((seconds % 1) * fps);
    enqueueStagelinqStatus({
      deviceId: deck.key,
      playerId: deck.deck || stageLinqDeckId(deck),
      trackKey: deck.trackNetworkPath ? `${deck.deviceId || ''}|${deck.trackNetworkPath}` : null,
      trackId: deck.trackNetworkPath || null,
      trackTitle: deck.title || null,
      trackArtist: deck.artist || null,
      // The deck's assigned colour, as the player reports it for its jog ring
      // ("#AARRGGBB"). Lets the UI label each player in the colour the operator
      // assigned to it, which is how the decks are told apart on the floor.
      deckColor: deck.jogColor || null,
      trackLoaded: !!(deck.songLoaded || deck.trackNetworkPath),
      playState: deck.playState ? 3 : 1,
      playing: !!deck.playState && running,
      isMaster: !!deck.deckIsMaster,
      isOnAir: false,
      isSync: false,
      isEmergencyMode: false,
      trackBPM: deck.currentBpm || effectiveBpm || null,
      sliderPitch: null,
      effectivePitch: null,
      effectiveBpm: effectiveBpm != null ? Math.round(effectiveBpm * 10) / 10 : null,
      beatInMeasure: 0,
      beat: typeof deck.beat === 'number' ? Math.floor(deck.beat) : 0,
      beatsUntilCue: null,
      packetNum: 0,
      seconds,
      timecode: {
        hours: Math.floor(totalSec / 3600),
        minutes: Math.floor((totalSec % 3600) / 60),
        seconds: totalSec % 60,
        frames,
      },
      rate: fps,
      bpm: reportedBpm,
      running: !!running,
      positionSource,
      // Denon reports TrackLength in SAMPLES, not milliseconds (a 4:22 track at
      // 44.1 kHz reads back as 11574144). Convert with the deck's own sample rate
      // so this payload is milliseconds like the ProDJ one — otherwise a consumer
      // that assumes ms renders the duration as 3:12:54 instead of 4:22.
      trackDuration: deck.trackLength && sampleRate
        ? (deck.trackLength / sampleRate) * 1000
        : null,
      sampleRate,
    });
  };

  // The library is patched in place (see patches/stagelinq+3.5.5.patch, applied
  // by `npm run patches` on every install). If that ever got skipped -- e.g.
  // `npm ci --ignore-scripts` -- the failure modes are opaque: the unpatched
  // sqlite require throws an ABI error, and the unpatched announce drops
  // link-local NICs so a direct-Ethernet player RSTs the TCP connect and the
  // log only ever says "Failed to requestServices". Name the real cause here.
  const verifyStagelinqPatches = () => {
    const problems = [];
    let pkgDir = null;
    try {
      pkgDir = path.dirname(require.resolve('stagelinq/package.json'));
    } catch (e) {
      problems.push('the `stagelinq` package is not installed');
      return problems;
    }
    if (!fs.existsSync(path.join(pkgDir, 'dist', 'sqlite-stub.js'))) {
      problems.push('dist/sqlite-stub.js is missing (better-sqlite3 ABI patch)');
    }
    try {
      const announce = fs.readFileSync(path.join(pkgDir, 'dist', 'network', 'announce.js'), 'utf8');
      if (announce.includes("startsWith('169.254.')")) {
        problems.push('dist/network/announce.js still skips 169.254.x.x interfaces (link-local Login announce patch)');
      }
    } catch (e) {
      problems.push('dist/network/announce.js could not be read');
    }
    try {
      const stateMap = fs.readFileSync(path.join(pkgDir, 'dist', 'services', 'StateMap.js'), 'utf8');
      if (!/EngineDeck[1-4]TrackSampleRate/.test(stateMap)) {
        problems.push('dist/services/StateMap.js is missing the SampleRate allowlist entries');
      }
    } catch (e) {
      problems.push('dist/services/StateMap.js could not be read');
    }
    return problems;
  };

  const startStagelinqListenerOp = async () => {
    if (stagelinqStarted) {
      console.log('StageLinq: start skipped — listener is already running');
      return;
    }
    const patchProblems = verifyStagelinqPatches();
    if (patchProblems.length > 0) {
      console.error('StageLinq: the installed library is missing TrueLazer patches:');
      for (const p of patchProblems) console.error('  - ' + p);
      console.error('StageLinq: run `npm run patches` (or a normal `npm install`) to re-apply patches/stagelinq+3.5.5.patch');
    }
    stagelinqStarted = true;
    console.log('StageLinq: starting listener (UDP 51337 discovery)…');
    try {
      const { StageLinqInstance } = require('stagelinq');
      // Database download needs better-sqlite3-multiple-ciphers, which cannot load
      // under Electron's ABI — the vended sqlite-stub throws only if that disabled
      // path is ever touched. File Transfer is left ON: it is a separate service
      // that needs no native module, and TrueLazer uses it to read the embedded
      // cover art out of the loaded file's header.
      const slLogger = {
        trace: () => { }, debug: () => { }, info: (...a) => console.log('StageLinq:', ...a),
        warn: (...a) => console.warn('StageLinq:', ...a), error: (...a) => console.error('StageLinq:', ...a),
      };
      const client = new StageLinqInstance({
        downloadDbSources: false,
        enableFileTranfer: true,
        maxRetries: 2,
        logger: slLogger,
      });
      const devices = client.devices;
      devices.on('connected', (info) => {
        console.log('StageLinq: device connected —', info && info.source, '@', info && info.address, ':', info && info.port);
        broadcastStagelinqStatus();
      });
      devices.on('ready', () => {
        console.log('StageLinq: devices ready');
        broadcastStagelinqStatus();
      });
      devices.on('stateChanged', handleStageLinqState);
      devices.on('beatMessage', handleStageLinqBeat);
      devices.on('error', (err) => {
        console.warn('StageLinq: device error:', err && err.message);
      });
      stagelinqClient = client;
      await client.connect();
      console.log('StageLinq: listening for Denon players (StateMap + BeatInfo)');
      broadcastStagelinqStatus();
    } catch (e) {
      console.warn('StageLinq: listener unavailable:', e && e.message);
      if (stagelinqClient) {
        try {
          await stagelinqClient.disconnect();
        } catch (err) {
          console.warn('StageLinq: cleanup error:', err && err.message);
        }
      }
      stagelinqClient = null;
      stagelinqStarted = false;
      stagelinqDeckStates.clear();
      stagelinqActiveDeckId = null;
      stagelinqSamples.clear();
      stagelinqBeats.clear();
      stagelinqDirection = 1;
      stagelinqSmoothBpm = null;
      broadcastStagelinqStatus();
      enqueueDjlinkDecks();
    }
  };
  const startStagelinqListener = () => stagelinqEnqueue(startStagelinqListenerOp);

  ipcMain.handle('start-stagelinq-listener', () => {
    console.log('StageLinq: start IPC received');
    startStagelinqListener();
    return { success: true };
  });
  const stopStagelinqListenerOp = async () => {
    console.log('StageLinq: stopping listener…');
    stagelinqStarted = false;
    if (stagelinqStatusTimer) {
      clearTimeout(stagelinqStatusTimer);
      stagelinqStatusTimer = null;
      stagelinqStatusLatest = null;
    }
    if (stagelinqClient) {
      try {
        await stagelinqClient.disconnect();
      } catch (err) {
        console.warn('StageLinq: stop error:', err && err.message);
      }
      stagelinqClient = null;
      console.log('StageLinq: stopped — UDP/TCP sockets released');
    }
    stagelinqDeckStates.clear();
    stagelinqActiveDeckId = null;
    stagelinqSamples.clear();
    stagelinqBeats.clear();
    stagelinqDirection = 1;
    stagelinqSmoothBpm = null;
    stagelinqStatusLogged.clear();
    stagelinqArtwork.clear();
    stagelinqArtworkPending.clear();
    stagelinqPosSourceLogged.samples = false;
    stagelinqPosSourceLogged.beat = false;
    broadcastStagelinqStatus();
    enqueueDjlinkDecks();
  };
  ipcMain.on('stop-stagelinq-listener', () => {
    console.log('StageLinq: stop IPC received');
    stagelinqEnqueue(stopStagelinqListenerOp);
  });

  // Restore the listener if the user left it enabled in settings.
  if (!stagelinqAutoStarted) {
    stagelinqAutoStarted = true;
    const saved = store.get('stagelinqSettings');
    if (saved && saved.enabled) {
      console.log('StageLinq: auto-starting listener on launch (enabled=true in saved settings)');
      startStagelinqListener();
    }
  }

  ipcMain.handle('get-stagelinq-settings', () => {
    return store.get('stagelinqSettings') || { enabled: false, deviceId: '', selectedDevice: '', bpmSource: 'stagelinq' };
  });

  ipcMain.handle('set-stagelinq-settings', (event, settings) => {
    if (settings.enabled !== undefined) store.set('stagelinqSettings.enabled', settings.enabled);
    if (settings.deviceId !== undefined) store.set('stagelinqSettings.deviceId', settings.deviceId);
    if (settings.selectedDevice !== undefined) store.set('stagelinqSettings.selectedDevice', settings.selectedDevice);
    if (settings.bpmSource !== undefined) store.set('stagelinqSettings.bpmSource', settings.bpmSource);
    return { success: true };
  });

  // DJ-Link Clip Transport arming. The roster itself is pushed on 'djlink-decks';
  // this is only the operator's on/off state for it.
  ipcMain.handle('get-djlink-transport-settings', () => {
    return djLinkTransportSettings;
  });

  ipcMain.handle('set-djlink-transport-settings', (event, settings) => {
    if (settings && settings.enabled !== undefined) {
      store.set('djLinkTransportSettings.enabled', !!settings.enabled);
      djLinkTransportSettings.enabled = !!settings.enabled;
    }
    if (settings && Array.isArray(settings.blockedDecks)) {
      const clean = settings.blockedDecks.filter((k) => typeof k === 'string');
      store.set('djLinkTransportSettings.blockedDecks', clean);
      djLinkTransportSettings.blockedDecks = clean;
    }
    return djLinkTransportSettings;
  });

  ipcMain.handle('get-stagelinq-status', () => {
    return {
      started: stagelinqStarted,
      activeDeckId: stagelinqActiveDeckId,
      deckCount: stagelinqDeckStates.size,
      networkConnected: stagelinqClient != null,
    };
  });

  // Cover art is pushed once per track, ~130ms after the track is first seen. A
  // renderer that mounts (or reloads) after that push never receives it, so it
  // would sit on the placeholder forever. This lets the renderer pull whatever
  // has already been fetched, keyed exactly as the push channel keys it.
  ipcMain.handle('get-djlink-artwork', () => {
    const all = {};
    for (const [key, dataUrl] of stagelinqArtwork) {
      if (dataUrl) all[`stagelinq|${key}`] = dataUrl;
    }
    for (const [key, dataUrl] of prolinkArtwork) {
      if (dataUrl) all[`prolink|${key}`] = dataUrl;
    }
    return all;
  });

  // NDI IPC Handlers
  let ndiCaptureSettings = { width: 480, height: 480 };
  let ndiPerformanceData = { totalTime: 0, count: 0, lastReport: Date.now() };
  let isRendererReadyForNdi = true;

  ipcMain.handle('ndi-update-settings', (event, settings) => {
    if (settings.width) ndiCaptureSettings.width = settings.width;
    if (settings.height) ndiCaptureSettings.height = settings.height;
    // Immediately update active capture resolution
    if (ndi) {
      ndi.startCapture(ndiCaptureSettings.width, ndiCaptureSettings.height);
    }
    return true;
  });

  ipcMain.handle('ndi-find-sources', async () => {
    if (!ndi) return [];
    return ndi.findSources();
  });

  ipcMain.handle('ndi-create-receiver', async (event, sourceName) => {
    if (!ndi) return false;
    const success = ndi.createReceiver(sourceName);
    if (success) {
      ndi.startCapture(ndiCaptureSettings.width, ndiCaptureSettings.height);
      isRendererReadyForNdi = true;
    }
    return success;
  });

  ipcMain.handle('ndi-capture-video', async () => {
    if (!ndi) return null;
    return ndi.captureVideo();
  });

  ipcMain.handle('ndi-destroy-receiver', async () => {
    if (!ndi) return;
    ndi.stopCapture();
    ndi.destroyReceiver();
    isRendererReadyForNdi = true;
    ndiPerformanceData = { totalTime: 0, count: 0, lastReport: Date.now() };
  });

  ipcMain.on('ndi-renderer-ready', () => {
    isRendererReadyForNdi = true;
  });

  ipcMain.handle('get-presets', async (event, type, subType) => {
    try {
      // type: 'effect' or 'generator', subType: 'color', 'circle', etc.
      const presetsPath = path.join(app.getPath('userData'), 'presets', type, subType);
      await fs.promises.mkdir(presetsPath, { recursive: true });
      const files = await fs.promises.readdir(presetsPath);
      const presets = await Promise.all(files.filter(f => f.endsWith('.json')).map(async (file) => {
        const content = await fs.promises.readFile(path.join(presetsPath, file), 'utf8');
        return JSON.parse(content);
      }));
      return presets;
    } catch (error) {
      console.error('Error getting presets:', error);
      return [];
    }
  });

  ipcMain.handle('save-preset', async (event, type, subType, preset) => {
    try {
      const presetsPath = path.join(app.getPath('userData'), 'presets', type, subType);
      await fs.promises.mkdir(presetsPath, { recursive: true });
      const fileName = `${preset.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.json`;
      const filePath = path.join(presetsPath, fileName);
      await fs.promises.writeFile(filePath, JSON.stringify(preset, null, 2));
      return { success: true, filePath };
    } catch (error) {
      console.error('Error saving preset:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('delete-preset', async (event, type, subType, presetName) => {
    try {
      const fileName = `${presetName.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.json`;
      const filePath = path.join(app.getPath('userData'), 'presets', type, subType, fileName);
      await fs.promises.unlink(filePath);
      return { success: true };
    } catch (error) {
      console.error('Error deleting preset:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('get-desktop-audio-source-id', async () => {
    const { desktopCapturer } = require('electron');
    const sources = await desktopCapturer.getSources({ types: ['screen'] });
    // Usually the first screen is what we want for system audio
    return sources.length > 0 ? sources[0].id : null;
  });

  // Background System Stats Loop
  //
  // Uses app.getAppMetrics(), the same source Chromium's own Task Manager
  // reads: per-process CPU and memory for every process this app owns (Browser,
  // GPU, Tab/renderer, Utility). Nothing is spawned to collect it.
  //
  // The previous implementation walked the process tree with ps-tree and
  // queried each PID through wmic. That was wrong in two ways:
  //   - It spawned wmic on every tick, and wmic is removed on newer Windows
  //     (which is why it had a PowerShell fallback behind a probe).
  //   - It summed the *working set* of every Chromium process. Working set
  //     includes pages shared between the Browser, GPU and renderer processes,
  //     so each shared page was counted once per process: measured on this
  //     build that read 662 MB for an app whose real footprint was 153 MB.
  //
  // Semantics, measured on this build rather than assumed:
  //   - cpu.percentCPUUsage is ALREADY a percentage of whole-machine capacity
  //     (four saturated cores on an eight-core host read ~45%, not ~400%), so
  //     it must NOT be divided by the core count.
  //   - Per-process values can come back slightly negative; clamp at zero.
  //   - The first call after startup always returns 0, so prime once and skip
  //     it rather than showing a misleading 0.0%.
  //   - memory.workingSetSize and memory.privateBytes are KILOBYTES.
  //   - privateBytes is memory not shared with other processes (Chromium's
  //     "memory footprint"), so it is the honest figure to display. Fall back
  //     to workingSetSize if a platform does not report it.
  const SYSTEM_STATS_INTERVAL_MS = 2000;
  let systemStatsPrimed = false;
  const sendSystemStats = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    let metrics;
    try {
      metrics = app.getAppMetrics();
    } catch (e) {
      console.warn('Error collecting system stats:', e && e.message ? e.message : e);
      return;
    }
    if (!Array.isArray(metrics) || metrics.length === 0) return;

    // Chromium only fills in the CPU delta from the second call onwards.
    if (!systemStatsPrimed) {
      systemStatsPrimed = true;
      return;
    }

    let cpuPercent = 0;
    let everyProcessHasPrivateBytes = true;
    let privateKB = 0;
    let workingSetKB = 0;
    for (const metric of metrics) {
      const cpu = metric.cpu && metric.cpu.percentCPUUsage;
      if (typeof cpu === 'number' && cpu > 0) cpuPercent += cpu;
      const memory = metric.memory || {};
      if (typeof memory.privateBytes === 'number') privateKB += memory.privateBytes;
      else everyProcessHasPrivateBytes = false;
      if (typeof memory.workingSetSize === 'number') workingSetKB += memory.workingSetSize;
    }

    const ramKB = everyProcessHasPrivateBytes ? privateKB : workingSetKB;
    mainWindow.webContents.send('system-stats', {
      cpu: Math.min(100, cpuPercent).toFixed(1),
      ram: (ramKB / 1024).toFixed(0)
    });
  };
  setInterval(sendSystemStats, SYSTEM_STATS_INTERVAL_MS);

  let ndiFlowControlTimeout = null;

  const ndiCaptureLoop = async () => {
    if (ndi && mainWindow && !mainWindow.isDestroyed() && isRendererReadyForNdi) {
      const start = performance.now();
      const frame = ndi.captureVideo(ndiCaptureSettings.width, ndiCaptureSettings.height);
      const end = performance.now();
      if (frame) {
        isRendererReadyForNdi = false;
        if (ndiFlowControlTimeout) clearTimeout(ndiFlowControlTimeout);
        ndiFlowControlTimeout = setTimeout(() => { isRendererReadyForNdi = true; }, 200);
        const duration = end - start;
        ndiPerformanceData.totalTime += duration;
        ndiPerformanceData.count++;
        if (Date.now() - ndiPerformanceData.lastReport > 5000 && ndiPerformanceData.count > 0) {
          const avg = ndiPerformanceData.totalTime / ndiPerformanceData.count;
          console.log(`[NDI Performance] Avg Capture Time: ${avg.toFixed(2)}ms (over ${ndiPerformanceData.count} frames) @ ${frame.width}x${frame.height}`);
          mainWindow.webContents.send('ndi-telemetry', { avgCaptureTime: avg });
          ndiPerformanceData.totalTime = 0;
          ndiPerformanceData.count = 0;
          ndiPerformanceData.lastReport = Date.now();
        }
        mainWindow.webContents.send('ndi-frame', frame);
      }
    }
    const delay = isRendererReadyForNdi ? 2 : 16;
    setTimeout(ndiCaptureLoop, delay);
  };
  ndiCaptureLoop();
}

// Only one TrueLazer may run at a time.
//
// Two instances would both talk to the same DACs, and - the reason this
// matters now - the auto-updater restarts the app by running the new
// installer over the old install directory. A second instance still holding
// TrueLazer.exe open makes that installer fail with "cannot replace a locked
// file", and the user is left with a half-installed app.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });
}

// Locale sync for the native application menu.
ipcMain.handle('get-locale', () => currentLocale);
ipcMain.on('set-locale', (event, locale) => {
    currentLocale = TRANSLATIONS && TRANSLATIONS[locale] ? locale : 'en';
    try { buildApplicationMenu(currentThumbnailRenderMode); } catch (e) { /* ignore */ }
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  startFileLog();
  console.log(`[Init] App started (v${app.getVersion()}) on ${os.platform()}-${os.arch()}`);
  // Web MIDI in Electron is gated behind a main-process permission grant. Without
  // these handlers, navigator.requestMIDIAccess() (awaited by webmidi's
  // WebMidi.enable()) never resolves and the renderer stays on "Initializing
  // MIDI...". Grant midi/midiSysex explicitly and keep Electron's default
  // allow-everything behavior for all other permissions (e.g. media so the
  // audio visualizer's getUserMedia() still works).
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(true);
  });
  session.defaultSession.setPermissionCheckHandler(() => true);

  await initializeUserData();

  // The updater is loaded before the window so an update the user asked to
  // install on the next launch is applied before they see the old version.
  await setupAutoUpdater();
  await applyPendingUpdate();

  createWindow();

  // A background check, once the app has settled. A show machine that is
  // about to go live should not be told to restart, so the update is only
  // DOWNLOADED in the background - installing is always the user's choice.
  setTimeout(() => {
    checkForUpdates({ manual: false });
  }, 15000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', async () => {
  if (ndi) {
    ndi.destroyReceiver();
  }
  // LAN companion must never outlive the app: phones would otherwise hold
  // a PIN for a dead host. Stopped here and on explicit IPC stop.
  try {
    if (typeof companionServer !== 'undefined' && companionServer) await companionServer.stop();
  } catch {}
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
