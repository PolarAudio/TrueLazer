// Shared TrueGrid phase-distribution params for animated effects (Phase 2).
// When matrixMode is on, the engine spreads the frame to one slice per
// assigned DAC and offsets each slice's animation phase by its TrueGrid step
// (Groups -> Blocks -> Wings + saved group order). Chase/Delay keep their
// own channel-scoped variants below.
const matrixDefaultParams = {
  matrixMode: false,
  matrixGroupCount: 1,
  matrixBlockSize: 1,
  matrixWingCount: 1,
  matrixDirection: 'left_to_right',
  matrixGroupName: '',
  matrixForm: 'linear',
  // Spread shaping for the per-slice phase offset (fraction of the effect
  // cycle): offset = Phase + Low + (High - Low) * stepFraction * PhaseSize.
  // Defaults reproduce the full 0..1 spread across the group cycle.
  matrixPhase: 0,
  matrixPhaseSize: 1,
  matrixLow: 0,
  matrixHigh: 1,
};

const matrixParamControls = [
  { id: 'matrixMode', label: 'TrueGrid', type: 'checkbox' },
  { id: 'matrixGroupCount', label: 'Groups', type: 'range', min: 1, max: 64, step: 1, showIf: { matrixMode: true } },
  { id: 'matrixBlockSize', label: 'Blocks', type: 'range', min: 1, max: 64, step: 1, showIf: { matrixMode: true } },
  { id: 'matrixWingCount', label: 'Wings', type: 'range', min: 1, max: 32, step: 1, showIf: { matrixMode: true } },
  { id: 'matrixDirection', label: 'Direction', type: 'select', options: ['left_to_right', 'right_to_left', 'center_to_out', 'out_to_center'], showIf: { matrixMode: true } },
  { id: 'matrixForm', label: 'Form', type: 'select', options: ['linear', 'sine', 'triangle', 'ramp_down', 'square', 'bounce'], showIf: { matrixMode: true } },
  { id: 'matrixPhase', label: 'Phase', type: 'range', min: 0, max: 1, step: 0.01, showIf: { matrixMode: true } },
  { id: 'matrixPhaseSize', label: 'Phase Size', type: 'range', min: 0, max: 1, step: 0.01, showIf: { matrixMode: true } },
  { id: 'matrixLow', label: 'Low', type: 'range', min: 0, max: 1, step: 0.01, showIf: { matrixMode: true } },
  { id: 'matrixHigh', label: 'High', type: 'range', min: 0, max: 1, step: 0.01, showIf: { matrixMode: true } },
];

export const effectDefinitions = [
  {
    id: 'rotate',
    name: 'Rotate',
    type: 'transform',
    description: 'Rotates the shape around its center.',
    defaultParams: {
      ...matrixDefaultParams,
      angle: 0,
      speed: 0,
      direction: 'CW', // 'CW' or 'CCW'
    },
    paramControls: [
      { id: 'angle', label: 'Angle', type: 'range', min: 0, max: 360, step: 1 },
      { id: 'speed', label: 'Speed', type: 'range', min: 0, max: 10, step: 0.1 },
      { id: 'direction', label: 'Direction', type: 'select', options: ['CW', 'CCW'] },
      ...matrixParamControls,
    ],
  },
  {
    id: 'scale',
    name: 'Scale',
    type: 'transform',
    description: 'Scales the shape.',
    defaultParams: {
      scaleX: 1,
      scaleY: 1,
      linkXY: true,
    },
    paramControls: [
      { id: 'scaleX', label: 'Scale X', type: 'range', min: 0.01, max: 5.0, step: 0.01 },
      { id: 'scaleY', label: 'Scale Y', type: 'range', min: 0.01, max: 5.0, step: 0.01 },
    ],
    linkPairs: [['scaleX', 'scaleY']],
  },
  {
    id: 'translate',
    name: 'Translate',
    type: 'transform',
    description: 'Moves the shape.',
    defaultParams: {
      translateX: 0,
      translateY: 0,
      linkXY: true,
    },
    paramControls: [
      { id: 'translateX', label: 'Translate X', type: 'range', min: -1.0, max: 1.0, step: 0.01 },
      { id: 'translateY', label: 'Translate Y', type: 'range', min: -1.0, max: 1.0, step: 0.01 },
    ],
    linkPairs: [['translateX', 'translateY']],
  },
  {
    id: 'color',
    name: 'Color',
    type: 'color',
    description: 'Changes the color of the shape with solid, rainbow or custom palette modes.',
    defaultParams: {
      ...matrixDefaultParams,
      mode: 'solid',
      // Must match the HSV defaults below (hue 0, saturation 1, brightness 1 = red),
      // otherwise pickers show white while the laser outputs red.
      color: '#ff0000',
      r: 255,
      g: 255,
      b: 255,
      cycleSpeed: 0,
      rainbowSpread: 1.0,
      rainbowOffset: 0,
      rainbowPalette: 'rainbow',
      paletteColors: ['#ff0000', '#00ff00', '#0000ff', '#ffff00'],
      paletteSize: 4,
      paletteSpread: 1.0,
      hue: 0,
      saturation: 1.0,
      brightness: 1.0,
      enabled: true,
    },
    paramControls: [
      { id: 'mode', label: 'Mode', type: 'select', options: ['solid', 'rainbow', 'palette'] },
      // Solid colour is edited through the HSV sliders (hue/saturation/brightness);
      // `color` hex in defaultParams is kept in sync as the canonical hex mirror.
      { id: 'brightness', label: 'Brightness', type: 'range', min: 0, max: 1, step: 0.001 },
      { id: 'hue', label: 'Hue', type: 'range', min: 0, max: 1, step: 0.001, showIf: { mode: 'solid' } },
      { id: 'saturation', label: 'Saturation', type: 'range', min: 0, max: 1, step: 0.001, showIf: { mode: 'solid' } },
      { id: 'paletteSize', label: 'Palette Size', type: 'range', min: 2, max: 16, step: 1, showIf: { mode: 'palette' } },
      { id: 'paletteSpread', label: 'Spread', type: 'range', min: 0.1, max: 10.0, step: 0.1, showIf: { mode: 'palette' } },
      { id: 'cycleSpeed', label: 'Cycle Speed', type: 'range', min: 0, max: 10, step: 0.1, showIf: { mode: ['rainbow', 'palette'] } },
      { id: 'rainbowSpread', label: 'Rainbow Spread', type: 'range', min: 0.1, max: 10.0, step: 0.1, showIf: { mode: 'rainbow' } },
      { id: 'rainbowOffset', label: 'Offset', type: 'range', min: 0, max: 360, step: 1, showIf: { mode: ['rainbow', 'palette'] } },
      { id: 'rainbowPalette', label: 'Preset', type: 'select', options: ['rainbow', 'fire', 'ice', 'cyber'], showIf: { mode: 'rainbow' } },
      ...matrixParamControls,
    ],
  },
  {
    id: 'wave',
    name: 'Wave',
    type: 'animation',
    description: 'Applies a wave distortion to the shape.',
    defaultParams: {
      ...matrixDefaultParams,
      amplitude: 0.1,
      frequency: 10,
      speed: 1,
      direction: 'x', // 'x' or 'y'
    },
    paramControls: [
      { id: 'amplitude', label: 'Amplitude', type: 'range', min: 0.01, max: 1.0, step: 0.01 },
      { id: 'frequency', label: 'Frequency', type: 'range', min: 1, max: 50, step: 1 },
      { id: 'speed', label: 'Speed', type: 'range', min: 0.1, max: 10, step: 0.1 },
      { id: 'direction', label: 'Direction', type: 'select', options: ['x', 'y'] },
      ...matrixParamControls,
    ],
  },
  {
    id: 'warp',
    name: 'Warp',
    type: 'transform',
    description: 'Black hole – pulls or pushes points toward/away from its position across a distance falloff.',
    defaultParams: {
      amount: 0.5,
      posX: 0,
      posY: 0,
      radius: 0.5,
      decay: 2,
      linkXY: true,
    },
    paramControls: [
      { id: 'amount', label: 'Strength', type: 'range', min: -2.0, max: 2.0, step: 0.01 },
      { id: 'posX', label: 'Position X', type: 'range', min: -1.0, max: 1.0, step: 0.01 },
      { id: 'posY', label: 'Position Y', type: 'range', min: -1.0, max: 1.0, step: 0.01 },
      { id: 'radius', label: 'Radius', type: 'range', min: 0.1, max: 1.5, step: 0.01 },
      { id: 'decay', label: 'Falloff', type: 'range', min: 0.5, max: 4.0, step: 0.1 },
    ],
    linkPairs: [['posX', 'posY']],
  },
  {
    id: 'move',
    name: 'Move (Bounce)',
    type: 'transform',
    description: 'Moves points and bounces them off the borders.',
    defaultParams: {
      ...matrixDefaultParams,
      speedX: 0.1,
      speedY: 0.1,
      sizeX: 1.0,
      sizeY: 1.0,
      linkXY: true,
    },
    paramControls: [
      { id: 'speedX', label: 'Speed X', type: 'range', min: 0, max: 2.0, step: 0.01 },
      { id: 'speedY', label: 'Speed Y', type: 'range', min: 0, max: 2.0, step: 0.01 },
      { id: 'sizeX', label: 'Size X', type: 'range', min: 0.1, max: 2.0, step: 0.01 },
      { id: 'sizeY', label: 'Size Y', type: 'range', min: 0.1, max: 2.0, step: 0.01 },
      ...matrixParamControls,
    ],
    linkPairs: [['speedX', 'speedY'], ['sizeX', 'sizeY']],
  },
  {
    id: 'delay',
    name: 'Delay',
    type: 'effect',
    description: 'Frame or Channel based delay effect.',
    defaultParams: {
      mode: 'segment', // 'segment', 'frame' or 'channel'
      playstyle: 'repeat', // 'once', 'repeat', 'bounce'
      useCustomOrder: false,
      delayDirection: 'left_to_right',
      delayAmount: 0.5,
      decay: 0.8,
      steps: 10,
      customOrder: [],
      matrixMode: false,
      matrixGroupCount: 1,
      matrixBlockSize: 1,
      matrixWingCount: 1,
      matrixDirection: 'left_to_right',
      matrixGroupName: '',
      enabled: true,
    },
    paramControls: [
      { id: 'mode', label: 'Mode', type: 'select', options: ['segment', 'frame', 'channel'] },
      { id: 'playstyle', label: 'Playstyle', type: 'select', options: ['once', 'repeat'] },
      { id: 'useCustomOrder', label: 'Custom Order', type: 'checkbox', showIf: { mode: 'channel' } },
      { id: 'delayDirection', label: 'Direction', type: 'select', options: ['center_to_out', 'out_to_center', 'left_to_right', 'right_to_left'], showIf: { useCustomOrder: false } },
      // MAtrix engine (Groups -> Blocks -> Wings, per group; replaces Direction in channel mode)
      { id: 'matrixMode', label: 'MAtrix', type: 'checkbox', showIf: { mode: 'channel' } },
      { id: 'matrixGroupCount', label: 'Groups', type: 'range', min: 1, max: 64, step: 1, showIf: { mode: 'channel', matrixMode: true } },
      { id: 'matrixBlockSize', label: 'Blocks', type: 'range', min: 1, max: 64, step: 1, showIf: { mode: 'channel', matrixMode: true } },
      { id: 'matrixWingCount', label: 'Wings', type: 'range', min: 1, max: 32, step: 1, showIf: { mode: 'channel', matrixMode: true } },
      { id: 'matrixDirection', label: 'Direction', type: 'select', options: ['left_to_right', 'right_to_left', 'center_to_out', 'out_to_center'], showIf: { mode: 'channel', matrixMode: true } },
      { id: 'steps', label: 'Steps', type: 'range', min: 2, max: 20, step: 1, showIf: { mode: ['segment', 'frame'] } },
      { id: 'delayAmount', label: 'Delay Time', type: 'range', min: 0.1, max: 10, step: 0.1 },
      { id: 'decay', label: 'Decay', type: 'range', min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    id: 'chase',
    name: 'Chase',
    type: 'effect',
    description: 'Frame or Channel based chase effect.',
    defaultParams: {
      mode: 'segment',
      playstyle: 'repeat',
      clock: 'time', // 'time', 'fps' or 'bpm' — driving playback clock
      steps: 4,
      decay: 0.8,
      speed: 1.0,
      overlap: 1,
      emptyStep: true,
      direction: 'left_to_right',
      useCustomOrder: false,
      customOrder: [],
      matrixMode: false,
      matrixGroupCount: 1,
      matrixBlockSize: 1,
      matrixWingCount: 1,
      matrixDirection: 'left_to_right',
      matrixGroupName: '',
      enabled: true,
    },
    paramControls: [
      { id: 'mode', label: 'Mode', type: 'select', options: ['segment', 'channel'] },
      { id: 'playstyle', label: 'Playstyle', type: 'select', options: ['once', 'repeat', 'bounce'] },
      { id: 'clock', label: 'Clock', type: 'select', options: ['time', 'fps', 'bpm'] },
      { id: 'emptyStep', label: 'Empty Step', type: 'checkbox', showIf: { mode: 'channel' } },
      { id: 'steps', label: 'Steps', type: 'range', min: 1, max: 16, step: 1, showIf: { mode: 'segment' } },
      { id: 'decay', label: 'Decay', type: 'range', min: 0, max: 1, step: 0.01 },
      { id: 'speed', label: 'Speed', type: 'range', min: 0.1, max: 5.0, step: 0.1 },
      { id: 'overlap', label: 'Overlap', type: 'range', min: 1, max: 4, step: 1 },
      { id: 'useCustomOrder', label: 'Custom Order', type: 'checkbox', showIf: { mode: 'channel' } },
      { id: 'direction', label: 'Direction', type: 'select', options: ['center_to_out', 'out_to_center', 'left_to_right', 'right_to_left'], showIf: { useCustomOrder: false } },
      // MAtrix engine (Groups -> Blocks -> Wings, per group; direction is effect-only)
      { id: 'matrixMode', label: 'MAtrix', type: 'checkbox', showIf: { mode: 'channel' } },
      { id: 'matrixGroupCount', label: 'Groups', type: 'range', min: 1, max: 64, step: 1, showIf: { mode: 'channel', matrixMode: true } },
      { id: 'matrixBlockSize', label: 'Blocks', type: 'range', min: 1, max: 64, step: 1, showIf: { mode: 'channel', matrixMode: true } },
      { id: 'matrixWingCount', label: 'Wings', type: 'range', min: 1, max: 32, step: 1, showIf: { mode: 'channel', matrixMode: true } },
      { id: 'matrixDirection', label: 'Direction', type: 'select', options: ['left_to_right', 'right_to_left', 'center_to_out', 'out_to_center'], showIf: { mode: 'channel', matrixMode: true } },
    ]
  },
  {
    id: 'blanking',
    name: 'Blanking',
    type: 'animation',
    description: 'Equally distributes blanking segments along the shape.',
    defaultParams: {
      blankingInterval: 0,
      spacing: 0,
      // Where the blank sits inside each segment: 0 = segment start,
      // 1 = segment end (the historical behaviour).
      position: 1,
    },
    paramControls: [
      { id: 'blankingInterval', label: 'Blanking Interval', type: 'range', min: 0, max: 20, step: 1 },
      { id: 'spacing', label: 'Spacing', type: 'range', min: 0, max: 50, step: 1 },
      { id: 'position', label: 'Position', type: 'range', min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    id: 'strobe',
    name: 'Strobe',
    type: 'animation',
    description: 'Applies a strobe effect to the laser output.',
    defaultParams: {
      ...matrixDefaultParams,
      strobeSpeed: 100,
      strobeAmount: 0.5,
    },
    paramControls: [
      { id: 'strobeSpeed', label: 'Strobe Speed (ms)', type: 'range', min: 10, max: 1000, step: 10 },
      { id: 'strobeAmount', label: 'Strobe Amount (0-1)', type: 'range', min: 0, max: 1, step: 0.01 },
      ...matrixParamControls,
    ],
  },
  {
    id: 'mirror',
    name: 'Mirror',
    type: 'transform',
    description: 'Mirrors the shape from the center.',
    defaultParams: {
      mode: 'none',
      additive: true,
      axisOffset: 0,
      planeRotation: 0,
    },
    paramControls: [
      { id: 'mode', label: 'Mirror Mode', type: 'select', options: ['none', 'x+', 'x-', 'y+', 'y-'] },
      { id: 'additive', label: 'Additive', type: 'checkbox' },
      { id: 'axisOffset', label: 'Axis Offset', type: 'range', min: -1.0, max: 1.0, step: 0.01 },
      { id: 'planeRotation', label: 'Plane Rotation', type: 'range', min: 0, max: 360, step: 1 },
    ],
  },
  {
    id: 'invert',
    name: 'Invert',
    type: 'transform',
    description: 'Inverts the point coordinates and/or colors.',
    // Every option is OFF by default. The effect used to default to
    // inverting X and Y, which meant that asking for an INVERT COLOR also
    // silently mirrored the geometry - and, in the Timeline, that the
    // per-clip override for a colour-only invert inherited a mirror nobody
    // asked for. An effect called "Invert" that does nothing until you say
    // what to invert is the only unsurprising version.
    defaultParams: {
      invertX: false,
      invertY: false,
      invertZ: false,
      invertColor: false,
    },
    paramControls: [
      { id: 'invertX', label: 'Invert X', type: 'checkbox' },
      { id: 'invertY', label: 'Invert Y', type: 'checkbox' },
      // No Invert Z control: z is not part of any 2D DAC protocol this app
      // speaks (the renderer, the EtherDream writer, the IDN packet and the
      // Showbridge writer all ignore it), so the checkbox could only ever be
      // a lie. The parameter key is kept so old projects still load.
      { id: 'invertColor', label: 'Invert Color', type: 'checkbox' },
    ],
  },
  {
    id: 'noise',
    name: 'Noise',
    type: 'animation',
    description: 'Adds procedural noise displacement to points.',
    defaultParams: {
      ...matrixDefaultParams,
      type: 'perlin',
      amplitude: 0.1,
      scale: 10,
      speed: 1,
      octaves: 1,
      seed: 0,
    },
    paramControls: [
      { id: 'type', label: 'Noise Type', type: 'select', options: ['perlin', 'simplex', 'value'] },
      { id: 'amplitude', label: 'Amplitude', type: 'range', min: 0, max: 1.0, step: 0.01 },
      { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 100, step: 1 },
      { id: 'speed', label: 'Speed', type: 'range', min: 0, max: 10, step: 0.1 },
      { id: 'octaves', label: 'Octaves', type: 'range', min: 1, max: 4, step: 1 },
      { id: 'seed', label: 'Seed', type: 'range', min: 0, max: 1000, step: 1 },
      ...matrixParamControls,
    ],
  },
  {
    id: 'threshold',
    name: 'Threshold',
    type: 'color',
    description: 'Applies intensity threshold to filter points.',
    defaultParams: {
      value: 0.5,
      mode: 'intensity',
      action: 'blank',
    },
    paramControls: [
      { id: 'value', label: 'Threshold', type: 'range', min: 0, max: 1, step: 0.01 },
      { id: 'mode', label: 'Mode', type: 'select', options: ['intensity', 'red', 'green', 'blue'] },
      { id: 'action', label: 'Action', type: 'select', options: ['blank', 'remove'] },
    ],
  },
  {
    id: 'grow',
    name: 'Grow',
    type: 'transform',
    description: 'Radially expands or contracts points from a center.',
    defaultParams: {
      factor: 1.5,
      centerX: 0,
      centerY: 0,
      ease: 0,
      linkXY: true,
    },
    paramControls: [
      { id: 'factor', label: 'Factor', type: 'range', min: 0.1, max: 3.0, step: 0.01 },
      { id: 'centerX', label: 'Center X', type: 'range', min: -1.0, max: 1.0, step: 0.01 },
      { id: 'centerY', label: 'Center Y', type: 'range', min: -1.0, max: 1.0, step: 0.01 },
      { id: 'ease', label: 'Ease', type: 'range', min: 0, max: 1, step: 0.01 },
    ],
    linkPairs: [['centerX', 'centerY']],
  },
];