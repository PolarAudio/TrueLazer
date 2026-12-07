import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { WebMidi } from 'webmidi';
import { initializeMidi, getMidiInputs, listenToMidiInput, stopListeningToMidiInput, sendSysex, sendNote, listenToStateChange, pollMidiInputs } from '../utils/midi';
import { THEME_COLORS } from '../utils/midiColors';

const MidiContext = createContext(null);

export const useMidi = () => {
  return useContext(MidiContext);
};

const migrateMappings = (loadedMappings) => {
    if (!loadedMappings || typeof loadedMappings !== 'object') return {};
    
    // Check if it's already in the new format
    // New format keys look like "note:1:60" or "cc:1:10" and values are arrays
    const keys = Object.keys(loadedMappings);
    if (keys.length === 0) return {};
    
    const firstVal = loadedMappings[keys[0]];
    if (Array.isArray(firstVal)) return loadedMappings; // Already new format

    console.log("MIDI: Migrating old mapping format to new multi-assignment structure...");
    const migrated = {};
    Object.entries(loadedMappings).forEach(([controlId, mapping]) => {
        if (!mapping || !mapping.type || mapping.channel === undefined || mapping.address === undefined) return;
        
        const key = `${mapping.type}:${mapping.channel}:${mapping.address}`;
        if (!migrated[key]) migrated[key] = [];
        
        migrated[key].push({
            controlId,
            requiresShift: !!mapping.requiresShift,
            targetType: 'position',
            label: mapping.label || `${mapping.requiresShift ? '⇧' : ''}CH${mapping.channel}:${mapping.address}`
        });
    });
    return migrated;
};

/**
 * Generates an optimized lookup map for MIDI feedback.
 * Maps controlId -> Array of { key, assignment }
 * @param {Object} mappings 
 * @returns {Map}
 */
export const generateFeedbackMap = (mappings) => {
    const map = new Map();
    Object.entries(mappings).forEach(([key, assignments]) => {
        if (!Array.isArray(assignments)) return;
        assignments.forEach(assignment => {
            if (!assignment.controlId) return;
            if (!map.has(assignment.controlId)) {
                map.set(assignment.controlId, []);
            }
            map.get(assignment.controlId).push({ key, assignment });
        });
    });
    return map;
};

export const MidiProvider = ({ children, onMidiCommand, theme = 'orange', enabledShortcuts = {} }) => {
  const [midiInitialized, setMidiInitialized] = useState(false);
  const [midiInputs, setMidiInputs] = useState([]);
  const [selectedMidiInputId, setSelectedMidiInputId] = useState('');
  const [isMapping, setIsMapping] = useState(false); // Global flag for "Mapping Mode"
  const [learningId, setLearningId] = useState(null); // ID of the specific element waiting for input
  const [mappings, setMappings] = useState({}); // { controlId: { type: 'note'|'cc', channel, address, requiresShift, label } }
  const [lastMidiEvent, setLastMidiEvent] = useState(null);
  const [isShiftDown, setIsShiftDown] = useState(false);
  const isShiftDownRef = useRef(false);

  // Keep latest references to avoid stale closures and unnecessary re-binds
  const onMidiCommandRef = useRef(onMidiCommand);
  useEffect(() => {
    onMidiCommandRef.current = onMidiCommand;
  }, [onMidiCommand]);

  const mappingsRef = useRef(mappings);
  useEffect(() => {
    mappingsRef.current = mappings;
  }, [mappings]);

  const isMappingRef = useRef(isMapping);
  useEffect(() => {
    isMappingRef.current = isMapping;
  }, [isMapping]);

  const learningIdRef = useRef(learningId);
  useEffect(() => {
    learningIdRef.current = learningId;
  }, [learningId]);

  // Initialize MIDI and Load Mappings
  useEffect(() => {
    // This effect must re-run whenever the MIDI shortcut is toggled. Previously it
    // ran only once on mount (when MIDI is off by default), so enabling MIDI later
    // never started WebMidi — the UI stayed on "Initializing MIDI...".
    if (!enabledShortcuts.midi) {
      console.log("MIDI: MIDI shortcuts disabled - resetting state");
      setMidiInitialized(false);
      setMidiInputs([]);
      setSelectedMidiInputId('');
      return;
    }

    let isMounted = true;
    let cleanupStateChange = () => {};
    let cleanupPoll = () => {};
    const init = async () => {
      try {
        console.log("MIDI: Starting initialization...");
        await initializeMidi();
        
        if (!isMounted) return;

        setMidiInitialized(true);
        const inputs = getMidiInputs();
        console.log(`MIDI: Initialized with ${inputs.length} inputs.`);
        setMidiInputs(inputs);
        
        const refreshInputs = () => {
            if (!isMounted) return;
            setMidiInputs(getMidiInputs());
        };

        // Fast path: Web MIDI API statechange events
        cleanupStateChange = listenToStateChange(() => {
            if (!isMounted) return;
            console.log("MIDI Device change detected, refreshing inputs...");
            refreshInputs();
        });

        // Reliable fallback: poll every 2 s — the statechange event can be
        // unreliable in Electron (e.g. after window focus changes).
        cleanupPoll = pollMidiInputs((current) => {
            if (!isMounted) return;
            console.log("MIDI: Poll detected device change");
            setMidiInputs(current);
        }, 2000);

        // Load saved mappings from store
        if (window.electronAPI && window.electronAPI.getMidiMappings) {
            const savedMappings = await window.electronAPI.getMidiMappings();
            if (savedMappings) {
                const migrated = migrateMappings(savedMappings);
                console.log("Loaded and migrated MIDI mappings:", migrated);
                setMappings(migrated);
            }
        }
      } catch (err) {
        console.error("MIDI Init Failed:", err);
        if (isMounted) setMidiInitialized(false);
      }
    };

    init();

    return () => {
        isMounted = false;
        cleanupStateChange();
        cleanupPoll();
    };
  }, [enabledShortcuts.midi]);

  // Reactive Auto-Selection for MIDI Inputs
  useEffect(() => {
      const autoSelect = async () => {
          if (!midiInitialized || midiInputs.length === 0) return;
          
          let targetId = selectedMidiInputId;
          
          // 1. If none selected, try to load saved preference
          if (!targetId && window.electronAPI?.getSelectedMidiInput) {
              const savedId = await window.electronAPI.getSelectedMidiInput();
              if (savedId && midiInputs.some(i => i.id === savedId)) {
                  targetId = savedId;
              }
          }
          
          // 2. If still none, or the current selected is missing from hardware, pick first available
          if (!targetId || !midiInputs.some(i => i.id === targetId)) {
              targetId = midiInputs[0].id;
          }
          
          if (targetId !== selectedMidiInputId) {
              console.log(`MIDI: Auto-selecting input: ${targetId}`);
              setSelectedMidiInputId(targetId);
          }
      };
      autoSelect();
  }, [midiInitialized, midiInputs, selectedMidiInputId]);

  const saveMappings = useCallback(async () => {
      if (window.electronAPI && window.electronAPI.saveMidiMappings) {
          await window.electronAPI.saveMidiMappings(mappings);
          console.log("MIDI mappings saved to default.");
      }
  }, [mappings]);

  const exportMappings = useCallback(async () => {
      if (window.electronAPI && window.electronAPI.exportMappings) {
          await window.electronAPI.exportMappings(mappings, 'midi');
      }
  }, [mappings]);

  const importMappings = useCallback(async () => {
      if (window.electronAPI && window.electronAPI.importMappings) {
          const result = await window.electronAPI.importMappings('midi');
          if (result.success && result.mappings) {
              const migrated = migrateMappings(result.mappings);
              setMappings(migrated);
              console.log("MIDI mappings imported and migrated.");
          }
      }
  }, []);

  // APC40 Handshake / Initialization
  const initializeApc40 = useCallback((inputId) => {
    const input = midiInputs.find(i => i.id === inputId);
    if (input && input.name.toLowerCase().includes('apc40')) {
        console.log("Detected APC40, sending initialization SysEx...");
        // SysEx for APC40 Mk2 Mode Change:
        // F0 47 7F 29 60 00 04 41 [VersionHigh] [VersionLow] [VersionBugfix] F7
        // 0x41 is Mode 1 (Ableton Live Mode)
        const initData = [0x7F, 0x29, 0x60, 0x00, 0x04, 0x41, 0x01, 0x01, 0x01];
        sendSysex(inputId, initData);
    }
  }, [midiInputs]);

  useEffect(() => {
    if (selectedMidiInputId && window.electronAPI && window.electronAPI.saveSelectedMidiInput) {
        window.electronAPI.saveSelectedMidiInput(selectedMidiInputId);
    }
    if (midiInitialized) {
        for (const input of (midiInputs || [])) {
            if (input && input.id) initializeApc40(input.id);
        }
    }
  }, [selectedMidiInputId, midiInitialized, midiInputs]);

  const feedbackMap = useMemo(() => generateFeedbackMap(mappings), [mappings]);

  const sendFeedback = useCallback((controlId, value, status = 'inactive', overrideChannel = null) => {
    if (!midiInitialized) return;

    const colors = THEME_COLORS[theme] || THEME_COLORS['orange'];

    // Resolve numerical velocity based on status and feedback settings
    const resolveVelocity = (assignment, val, stat) => {
        const mode = assignment.feedbackMode || 'toggle';
        const cfg = assignment.feedbackConfig || {};

        if (mode === 'clip') {
            if (stat === 'active') return cfg.activeVelocity ?? colors.full;
            if (stat === 'previewing') return cfg.previewVelocity ?? 64;
            if (stat === 'inactive') return cfg.inactiveVelocity ?? colors.dim;
            if (stat === 'empty') return cfg.emptyVelocity ?? 0;
            return 0;
        } else if (mode === 'slider') {
            return Math.round(val * 127);
        } else if (mode === 'dropdown') {
            return val ? (cfg.onVelocity ?? colors.full) : (cfg.offVelocity ?? 0);
        } else {
            // Default: Toggle
            const is_on = typeof val === 'boolean' ? val : val > 0;
            return is_on ? (cfg.onVelocity ?? colors.full) : (cfg.offVelocity ?? colors.dim);
        }
    };

    // O(1) Lookup using the pre-computed Feedback Map
    const assignments = feedbackMap.get(controlId);
    if (!assignments) return;

    assignments.forEach(({ key, assignment }) => {
        const [midiType, channelStr, address] = key.split(':');
        if (midiType === 'note') {
            // Use blinkMode + 1 as the channel (WebMidi is 1-indexed)
            const targetChannel = overrideChannel !== null ? overrideChannel : (assignment.blinkMode !== undefined ? (assignment.blinkMode + 1) : parseInt(channelStr));
            const outputId = assignment.outputDeviceId || selectedMidiInputId || midiInputs[0]?.id;
            
            if (outputId && outputId !== 'any') {
                const velocity = resolveVelocity(assignment, value, status);
                sendNote(outputId, address, velocity, targetChannel);
            }
        }
    });
  }, [selectedMidiInputId, midiInitialized, feedbackMap, theme, midiInputs]);

  // Listen to ALL available MIDI inputs simultaneously.
  // selectedMidiInputId is still used for output/feedback + saved preference,
  // but it no longer gates which devices can trigger mappings.
  useEffect(() => {
    const cleanups = [];
    for (const input of (midiInputs || [])) {
      if (!input || !input.id) continue;
      console.log(`MIDI: Binding listener for: ${input.id}`);
      const off = listenToMidiInput(input.id, (event) => {
        if (isMappingRef.current) {
            setLastMidiEvent(event);
        }
        handleIncomingMidi(event);
      });
      cleanups.push(off);
    }
    return () => { for (const off of cleanups) off(); };
  }, [midiInputs]); // rebind on hotplug; uses refs for volatile state

  const getMappingKey = (type, channel, address) => {
      const midiType = (type === 'noteon' || type === 'noteoff') ? 'note' : 'cc';
      return `${midiType}:${channel}:${address}`;
  };

  const handleIncomingMidi = (event) => {
    // Check for Shift Key (APC40: CH1 Note D7)
    const isApcShiftKey = event.channel === 1 && event.note === 'D7';
    if (isApcShiftKey) {
        const active = (event.type === 'noteon');
        setIsShiftDown(active);
        isShiftDownRef.current = active;
        return;
    }

    // 1. If in "Learn Mode" for a specific ID
    if (isMappingRef.current && learningIdRef.current) {
      if (event.type === 'noteoff') return;

      const addressLabel = event.note || event.controller;
      const requiresShift = isShiftDownRef.current;
      const key = getMappingKey(event.type, event.channel, addressLabel);
      
      // Determine Context-Aware Defaults
      let feedbackMode = 'toggle';
      let feedbackConfig = {}; // Start empty to use theme fallbacks

      const learningId = learningIdRef.current;

      if (learningId.startsWith('clip_')) {
          feedbackMode = 'clip';
          feedbackConfig = { previewVelocity: 64, emptyVelocity: 0 };
      } else if (learningId.includes('intensity') || learningId.includes('speed') || learningId.includes('dimmer') || learningId.includes('knob')) {
          feedbackMode = 'slider';
      } else if (learningId.includes('_item_')) {
          feedbackMode = 'dropdown';
      }

      const newAssignment = {
        controlId: learningId,
        requiresShift: requiresShift,
        targetType: 'position', // Default: 'position', 'selectedLayer', 'thisClip'
        inputDeviceId: event.deviceId || selectedMidiInputId || 'any',
        outputDeviceId: event.deviceId || selectedMidiInputId || 'any',
        label: `${requiresShift ? '⇧' : ''}CH${event.channel}:${addressLabel}`,
        feedbackMode,
        feedbackConfig,
        blinkMode: 0 // Static
      };
      
      setMappings(prev => {
          const currentForKey = prev[key] || [];
          // Avoid duplicate assignments for the SAME controlId on the SAME key
          if (currentForKey.some(a => a.controlId === learningId && (a.inputDeviceId || 'any') === (newAssignment.inputDeviceId || 'any'))) return prev;
          return {
              ...prev,
              [key]: [...currentForKey, newAssignment]
          };
      });
      setLearningId(null);
      return;
    }

    // 2. Normal Operation: Iterate through all assignments for this hardware key
    const key = getMappingKey(event.type, event.channel, event.note || event.controller);
    const assignments = mappingsRef.current[key];

    if (assignments && assignments.length > 0) {
        assignments.forEach(assignment => {
            // Match shift state only for notes
            const isNote = key.startsWith('note:');
            const shiftMatch = !isNote || (!!assignment.requiresShift === isShiftDownRef.current);
            
            // Device filtering (if specified)
            const deviceMatch = !assignment.inputDeviceId || assignment.inputDeviceId === 'any' || assignment.inputDeviceId === event.deviceId;

            if (shiftMatch && deviceMatch) {
                if (onMidiCommandRef.current) {
                    let val;
                    if (event.type === 'controlchange') {
                        val = event.value ?? 0;
                    } else if (event.type === 'noteoff') {
                        val = 0;
                    } else {
                        val = event.velocity ?? 0;
                    }
                    onMidiCommandRef.current(assignment.controlId, val, 127, event.type, assignment);
                }
            }
        });
    }
  };

  const startMapping = useCallback(() => setIsMapping(true), []);
  const stopMapping = useCallback(() => {
      setIsMapping(false);
      setLearningId(null);
  }, []);

  const removeMapping = useCallback((controlId) => {
      setMappings(prev => {
          const next = { ...prev };
          Object.keys(next).forEach(key => {
              next[key] = next[key].filter(a => a.controlId !== controlId);
              if (next[key].length === 0) delete next[key];
          });
          return next;
      });
  }, []);

  const removeAssignment = useCallback((key, controlId) => {
      setMappings(prev => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          next[key] = next[key].filter(a => a.controlId !== controlId);
          if (next[key].length === 0) delete next[key];
          return next;
      });
  }, []);

  const value = useMemo(() => ({
    midiInitialized,
    midiInputs,
    selectedMidiInputId,
    setSelectedMidiInputId,
    isMapping,
    startMapping,
    stopMapping,
    learningId,
    setLearningId,
    mappings,
    setMappings,
    removeMapping,
    removeAssignment,
    saveMappings,
    exportMappings,
    importMappings,
    initializeApc40,
    sendFeedback,
    lastMidiEvent,
    isShiftDown
  }), [
    midiInitialized,
    midiInputs,
    selectedMidiInputId,
    isMapping,
    learningId,
    mappings,
    lastMidiEvent,
    isShiftDown,
    sendFeedback,
    saveMappings,
    exportMappings,
    importMappings,
    initializeApc40,
    startMapping,
    stopMapping,
    removeMapping,
    removeAssignment
  ]);

  return (
    <MidiContext.Provider value={value}>
      {children}
    </MidiContext.Provider>
  );
};
