export const WHATS_NEW = [
  {
    version: '0.3.4-experimental',
    date: '2026-12-03',
    title: '0.3.4 Experimental',
    sections: [
      {
        title: 'Added',
        items: [
          'Ableton Link sync source: follow Link tempo/beat/phase from other Link-enabled apps on the local network (BPM source selector + Link Sync settings).',
          'Per-clip Launch Quantize in Clip Settings > Clip Playback (Off, 1/4, 1/2, 1 beat, 1 bar, 2 bars, 4 bars).',
          'Phase-accurate launch quantize for Ableton Link, ProDJ Link, StageLinq, and TCNet (TCNet is phase-accurate for <= 1 bar; multi-bar falls back to BPM grid).',
          'Pending launch visual feedback on clips (dashed pulse outline + Q badge) while a quantized launch is waiting.',
        ],
      },
      {
        title: 'Changed',
        items: [
          'Delay effect timing now uses 0.1s increments (0.1–10s), converted to history frames using current FPS.',
          'Quick Assign knob displays show actual mapped values instead of raw percentages where range/step are known.',
          'BPM source cycle now includes Ableton Link; tap/nudge BPM controls are hidden while an external sync source is active.',
        ],
      },
      {
        title: 'Fixed',
        items: [
          'Point optimizer no longer over-bloats small shapes by forcing min padding up to max points; default min padding set to 0 and budget-capped.',
          'Ableton Link beat counter resets/freezes correctly when stopped; added Reset Beat control.',
          'IDN DAC discovery now keeps all discovered IP endpoints on the selected network (dedupe by IP, settle timer resets per discovered device), fixing Beam multi-IP scans showing only one IP.',
        ],
      },
    ],
  },
];

export function getWhatsNewForVersion(version) {
  return WHATS_NEW.find((entry) => entry.version === version) || null;
}

export function getWhatsNewSinceVersion(lastSeenVersion) {
  if (!lastSeenVersion) return WHATS_NEW;
  const idx = WHATS_NEW.findIndex((entry) => entry.version === lastSeenVersion);
  if (idx === -1) return WHATS_NEW;
  return WHATS_NEW.slice(0, idx);
}
