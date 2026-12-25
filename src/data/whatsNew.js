export const WHATS_NEW = [
  {
    version: '0.3.5',
    date: '2026-12-25',
    title: '0.3.5',
    sections: [
      {
        title: 'Added',
        items: [
          'Envelope Curve for animatable range parameters (effects and generators): per-keyframe curves/easing, beat-snap editor, presets (Default Linear, 4 to the Floor, FASD, Digital/Saw/PWM, EasyEase, Jaws, LFO, Noise, Saw), envelope applied after sync and clamped to param range (envelope overrides quantize when enabled).',
          'Timeline effect clips: preset dropdown and recolor icon, content-clip recolor/header improvements, guide scale, edited-point preview trigger, and hover-loop preview when transport is stopped/paused.',
          'TrueGrid (output distribution, renamed from MAtrix) for channel-mode effects: Groups/Blocks/Wings ordering, mirrored wing pairing, saved output-group layouts, and per-slice phase distribution/spread shaping (Phase/Phase Size/Low/High/Form) for animated effects.',
          'Multi-MIDI device support for Showcontrol (mappings can target specific input/output devices; legacy mappings match the first available device).',
          'DAC relocate/remap workflow for network changes: match by DAC type/name/channel (not IP), bulk remap, unresolved flagged, explicit Apply before save.',
          'IDN Locate (experimental, future hardware): Output Settings Locate button sends an IDN-Hello control identify request (TLLC unit-parameter + ping compatibility) without laser output. No visible impact yet on existing IDN laser devices until firmware implements the locate/LED response.',
        ],
      },
      {
        title: 'Changed',
        items: [
          'MAtrix naming updated to TrueGrid in the UI (internal matrix parameter/storage keys kept for compatibility).',
          'Delay/Chase channel-mode distribution uses TrueGrid ordering; effect sliders own GBW values (saved group supplies output order).',
        ],
      },
      {
        title: 'Fixed',
        items: [
          'Timeline Color effect: HSV/saturation defaults no longer desaturate picked colors, and palette-mode color pickers are available in the timeline inspector/effect-clip editor.',
          'Timeline/Show Control color pickers show the effective HSV colour (default red, not white), a short Color effect clip no longer paints the whole generator clip red — per-clip colour overrides apply only while that effect is active and never override automated hue/saturation/brightness curves — and the separate solid-mode hex pickers were removed in favour of the HSV sliders (hex, RGB and HSV now resolve through one canonical colour path; rainbow/palette modes override the generator colour while active).',
          'Timeline clip colour picker now shows each clip\'s type default (amber for generators, blue for ILDA) instead of always showing blue; clip-header colour remains display-only, and generator point colour now has a picker linked to the R/G/B sliders.',
          'Timeline trim: start-handle trim no longer conflicts with move drag; ILDA trim now crops the frame window (skips trimmed frames) without compounding across pointer moves.',
          'Timeline preview clears the last frame when no clip is active (fixes frozen preview after clip end/gap).',
          'Keyboard shortcut mappings distinguish numpad keys from main-row digit keys (Numpad1 vs Digit1).',
          'Optimizer safety trim prefers real geometry over duplicate dwell points when over point budget (reduces visible point loss).',
          'Channel-mode Delay/Chase point blowup fixed (preserve channel distributions across effect passes; avoid per-slice frame-copy blowup).',
          'DAC relocate/remap opens as a popup modal and dedupes repeated saved/discovered channel rows during network-change remapping.',
          'Stacked same-type timeline effects (e.g. Chase + Chase, Color + Color) no longer collapse into one instance (#33).',
          'Timeline effect clips: same-effect clips with different curve drivers now merge as one effect instance (independent params) while same-driver clips still stack/override; keyframe context menu renders above tracks; curve-driver list filtered by current mode; Color brightness exposed across modes.',
          'Timeline automation tension handle stays within the clip/value window when endpoints move (bow strength scales near range edges instead of going off-track).',
        ],
      },
    ],
  },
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
