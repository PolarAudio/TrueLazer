// MAtrix selection ordering utilities (MAtrix phase; engine wiring comes later).
// Order is Groups -> Blocks -> Wings, applied per group.
// Contiguous groups; no alternating/interleave mode for now.

export function clampInt(v, min = 1, max = Infinity) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function contiguousGroups(items = [], groupCount = 1) {
  const list = Array.isArray(items) ? items.slice() : [];
  if (list.length === 0) return [];
  const count = Math.min(list.length, clampInt(groupCount, 1));
  const base = Math.floor(list.length / count);
  let rem = list.length % count;
  const groups = [];
  let idx = 0;
  for (let g = 0; g < count; g++) {
    const size = base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
    groups.push(list.slice(idx, idx + size));
    idx += size;
  }
  return groups;
}

export function applyBlocks(groups = [], blockSize = 1) {
  const size = clampInt(blockSize, 1);
  return (groups || []).map((group) => {
    const src = Array.isArray(group) ? group : [];
    const blocks = [];
    for (let i = 0; i < src.length; i += size) {
      blocks.push(src.slice(i, i + size)); // neighboring channels share one effective channel
    }
    return blocks;
  });
}

export function applyWings(groups = [], wingCount = 1) {
  const wings = clampInt(wingCount, 1);
  return (groups || []).map((group) => {
    const src = Array.isArray(group) ? group : [];
    if (wings === 1 || src.length === 0) return [src.slice()];
    // Split this group into N wings. Even wings traverse forwards and odd
    // wings traverse mirrored (reversed). `matrixChannelSteps` turns this
    // traversal into shared steps: mirrored blocks at the same folded
    // position (e.g. ch1 + ch16 for 16 channels with Wings=2) play together.
    const sections = contiguousGroups(src, wings);
    return sections.map((section, i) => (i % 2 === 1 ? section.slice().reverse() : section.slice()));
  });
}

export function matrixOrder(items = [], options = {}) {
  const groupCount = clampInt(options.groupCount ?? 1, 1);
  const blockSize = clampInt(options.blockSize ?? 1, 1);
  const wingCount = clampInt(options.wingCount ?? 1, 1);
  const direction = options.direction || options.matrixDirection || 'left_to_right';
  // Order: Groups -> Blocks -> Wings, per group. Within a group, items are
  // ordered by their MAtrix step (mirrored wing partners share a step and
  // therefore sit next to each other in playback order), keeping the
  // original order inside a shared step.
  const grouped = contiguousGroups(items, groupCount);
  return grouped.map((group) => {
    const info = matrixChannelSteps(group.length, { groupCount: 1, blockSize, wingCount, direction });
    return group
      .map((item, index) => ({ item, index, step: info.steps[index] || 0 }))
      .sort((a, b) => (a.step - b.step) || (a.index - b.index))
      .map((entry) => entry.item);
  });
}

export function snapToGrid(v, gridSize = 20, clamp01 = true) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const snapped = Math.round(n / gridSize) * gridSize;
  if (!clamp01) return snapped;
  return Math.max(0, Math.min(1, snapped));
}


export function reorderByDirection(items = [], direction = 'left_to_right') {
  const list = (items || []).slice();
  if (direction === 'right_to_left' || direction === 'backward' || direction === 'R->L') return list.reverse();
  if (direction === 'center_to_out' || direction === 'Center-Out') {
    const center = (list.length - 1) / 2;
    return list.map((item, index) => ({ item, index })).sort((a, b) => Math.abs(a.index - center) - Math.abs(b.index - center) || a.index - b.index).map((x) => x.item);
  }
  if (direction === 'out_to_center' || direction === 'Out-In') {
    const center = (list.length - 1) / 2;
    return list.map((item, index) => ({ item, index })).sort((a, b) => Math.abs(a.index - center) - Math.abs(b.index - center) || a.index - b.index).reverse().map((x) => x.item);
  }
  return list;
}

// Playback order of the distinct folded steps for a direction, as a list of
// old step indices in the order they should play. Mirrored wing partners
// share an old step, so they stay paired under every direction.
function directionPlaybackOrder(count, direction) {
  const list = Array.from({ length: Math.max(0, count) }, (_, i) => i);
  if (count <= 1) return list;
  if (direction === 'right_to_left' || direction === 'backward' || direction === 'R->L') return list.reverse();
  if (direction === 'center_to_out' || direction === 'Center-Out' || direction === 'out_to_center' || direction === 'Out-In') {
    const center = (count - 1) / 2;
    const centerOut = list
      .map((step, index) => ({ step, index }))
      .sort((a, b) => Math.abs(a.index - center) - Math.abs(b.index - center) || a.index - b.index)
      .map((entry) => entry.step);
    return direction === 'out_to_center' || direction === 'Out-In' ? centerOut.reverse() : centerOut;
  }
  return list;
}

export function matrixChannelSteps(numChannels = 0, options = {}) {
  const total = Math.max(0, Math.floor(Number(numChannels) || 0));
  const steps = new Array(total).fill(0);
  if (total === 0) return { steps, groupCounts: [], groupIds: [], blockIds: [], wingIds: [], numSteps: 0 };
  const G = Math.min(total, clampInt(options.groupCount ?? options.groups ?? 1, 1));
  const B = clampInt(options.blockSize ?? options.blocks ?? 1, 1);
  const W = clampInt(options.wingCount ?? options.wings ?? 1, 1);
  const direction = options.direction || options.matrixDirection || 'left_to_right';

  // contiguous groups
  const base = Math.floor(total / G); let rem = total % G; let idx = 0;
  const grouped = [];
  for (let g = 0; g < G; g++) { const size = base + (rem > 0 ? 1 : 0); if (rem > 0) rem--; grouped.push(Array.from({ length: size }, (_, i) => idx + i)); idx += size; }

  const groupIds = new Array(total).fill(0);
  const blockIds = new Array(total).fill(0);
  const wingIds = new Array(total).fill(0);
  const groupCounts = [];
  grouped.forEach((group, gi) => {
    group.forEach((ch) => { groupIds[ch] = gi; });
    const blocks = [];
    for (let i = 0; i < group.length; i += B) blocks.push(group.slice(i, i + B));
    // Blocks share a step; track block ids before wings.
    blocks.forEach((block, bi) => block.forEach((ch) => { blockIds[ch] = bi; }));

    // Wings fold the block list accordion-style: split the blocks into W
    // contiguous wing sections; even wings run forwards, odd wings run
    // mirrored. A block's folded step is its position along its own wing's
    // traversal, so mirrored partners share a step and play together —
    // with 16 channels and Wings=2, ch1+ch16 are step 0, ch2+ch15 step 1,
    // ... ch8+ch9 step 7 (instead of merely reversing the second half).
    const blockIndexByBlock = new Map(blocks.map((block, bi) => [block, bi]));
    const foldedStepByBlock = new Array(blocks.length).fill(0);
    let maxFoldedStep = -1;
    const sections = blocks.length ? contiguousGroups(blocks, Math.min(blocks.length, W)) : [];
    sections.forEach((section, wi) => {
      section.forEach((block, localIndex) => {
        const folded = wi % 2 === 1 ? section.length - 1 - localIndex : localIndex;
        foldedStepByBlock[blockIndexByBlock.get(block)] = folded;
        if (folded > maxFoldedStep) maxFoldedStep = folded;
        block.forEach((ch) => { wingIds[ch] = wi; });
      });
    });

    // Direction only reorders the distinct folded steps; pairing survives.
    const numGroupSteps = maxFoldedStep + 1;
    const playbackOrder = directionPlaybackOrder(numGroupSteps, direction);
    const stepByFoldedStep = new Array(numGroupSteps).fill(0);
    playbackOrder.forEach((foldedStep, newStep) => { stepByFoldedStep[foldedStep] = newStep; });
    blocks.forEach((block, bi) => {
      const step = stepByFoldedStep[foldedStepByBlock[bi]] || 0;
      block.forEach((ch) => { steps[ch] = step; });
    });
    groupCounts.push(numGroupSteps);
  });
  return { steps, groupCounts, groupIds, blockIds, wingIds, numSteps: Math.max(1, ...groupCounts, 1) };
}

// Waveform shaping for spatial phase spread: maps a step fraction
// (step / group cycle length, 0..1) through the selected matrix Form.
// Output is normalized 0..1 like the input; Low/High/Phase Size remap it
// afterwards in the engine. 'linear' (and its alias 'ramp_up') is identity.
export function matrixStepForm(form = 'linear', fraction = 0) {
  const x = Math.min(1, Math.max(0, Number(fraction) || 0));
  switch (form) {
    case 'sine': return 0.5 - 0.5 * Math.cos(2 * Math.PI * x);
    case 'triangle': return x < 0.5 ? 2 * x : 2 - 2 * x;
    case 'ramp_down': return 1 - x;
    case 'square': return x < 0.5 ? 0 : 1;
    case 'bounce': return Math.abs(Math.sin(Math.PI * x));
    case 'linear':
    case 'ramp_up':
    default: return x;
  }
}

export function matrixFormValue(form = 'chase', phase = 0, stepIndex = 0, period = 1, options = {}) {
  const low = Number.isFinite(options.low) ? options.low : 0;
  const high = Number.isFinite(options.high) ? options.high : 1;
  const phaseOffset = Number.isFinite(options.phase) ? options.phase : 0;
  const width = Number.isFinite(options.width) ? Math.max(0.001, options.width) : 1;
  const attack = Number.isFinite(options.attack) ? Math.max(0, Math.min(1, options.attack)) : 0.5;
  const decay = Number.isFinite(options.decay) ? Math.max(0, Math.min(1, options.decay)) : 0.5;
  const p = Math.max(1, period);
  const localPhase = (((Number(phase) || 0) + phaseOffset - stepIndex) % p + p) % p;
  let intensity;
  if (form === 'sine') intensity = 0.5 + 0.5 * Math.sin(localPhase * Math.PI * 2 / p);
  else if (form === 'square' || form === 'pwm') {
    const local = localPhase / p;
    const onTime = Math.max(0.001, Math.min(1, width));
    if (local < onTime) {
      intensity = 1;
      const attackLen = attack * onTime;
      const decayLen = decay * onTime;
      if (attackLen > 0.0001 && local < attackLen) intensity = local / attackLen;
      if (decayLen > 0.0001 && local > onTime - decayLen) intensity = Math.min(intensity, (onTime - local) / decayLen);
    } else intensity = 0;
  }
  else if (form === 'triangle') { const local = localPhase / p; intensity = local < width ? local / Math.max(0.001, width) : 1 - (local - width) / Math.max(0.001, 1 - width); }
  else if (form === 'saw') intensity = (localPhase / p) % 1;
  else if (form === 'random' || form === 'noise') intensity = ((Math.sin((stepIndex + 1) * 12.9898 + Math.floor(localPhase) * 78.233) * 43758.5453) % 1 + 1) % 1;
  else intensity = 1 - Math.min(1, localPhase / p); // chase default
  const clamped = Math.max(0, Math.min(1, intensity * (form === 'chase' ? 1 : 1)));
  return low + (high - low) * clamped;
}


export function matrixOutputOrder(numChannels = 0, options = {}) {
  const total = Math.max(0, Math.floor(Number(numChannels) || 0));
  const info = matrixChannelSteps(total, options);
  const indices = Array.from({ length: total }, (_, i) => i);
  return indices.sort((a, b) =>
    ((info.groupIds[a] || 0) - (info.groupIds[b] || 0)) ||
    ((info.steps[a] || 0) - (info.steps[b] || 0)) ||
    (a - b));
}
