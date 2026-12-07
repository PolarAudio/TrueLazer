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
    // Split this group into N wings; every second wing runs reversed (mirrored section).
    // More precisely MA Wings splits into mirrored sections; second half inverted for N=2.
    const sections = contiguousGroups(src, wings);
    return sections.map((section, i) => (i % 2 === 1 ? section.slice().reverse() : section.slice()));
  });
}

export function matrixOrder(items = [], options = {}) {
  const groupCount = clampInt(options.groupCount ?? 1, 1);
  const blockSize = clampInt(options.blockSize ?? 1, 1);
  const wingCount = clampInt(options.wingCount ?? 1, 1);
  // Order: Groups -> Blocks -> Wings, per group.
  const grouped = contiguousGroups(items, groupCount); // Groups
  const blocked = grouped.map((group) => applyBlocks([group], blockSize)[0]); // Blocks per group
  // blocked: per group -> blocks -> members. Wings operate on effective blocks in each group.
  const wung = blocked.map((groupBlocks) => {
    // applyWings expects items per group; we have blocks per group. Wing sections split blocks; reverse within mirrored sections.
    const flatBlocks = groupBlocks || [];
    if (wingCount <= 1 || flatBlocks.length === 0) return [flatBlocks.slice()];
    const sections = contiguousGroups(flatBlocks, wingCount);
    return sections.map((section, i) => (i % 2 === 1 ? section.slice().reverse() : section.slice()));
  });
  // Flatten returned wing sections per group for simple ordered output; keep group boundaries.
  return wung.map((groupWings) => (groupWings || []).flat());
}

export function snapToGrid(v, gridSize = 20, clamp01 = true) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const snapped = Math.round(n / gridSize) * gridSize;
  if (!clamp01) return snapped;
  return Math.max(0, Math.min(1, snapped));
}
