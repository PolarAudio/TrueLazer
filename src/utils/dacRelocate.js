// IDN / DAC channel relocate/remap helpers.
// Matching intentionally does NOT trust IP: venue network changes reassign IPs.
// Prefer DAC type + DAC name + channel name; fallback to channel id/name.

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const num = (v, fallback = null) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export function dacType(d) { return norm(d?.type || d?.dacType || 'idn'); }
export function dacName(d) { return norm(d?.name || d?.label || d?.hostName || d?.unitID || d?.deviceName || ''); }
export function channelName(d) { return norm(d?.channelName || d?.label || d?.name || ''); }
export function channelId(d) { return num(d?.channel ?? d?.serviceID ?? d?.channelId, 0) ?? 0; }

/** Build discovered output list from DAC roster. */
export function flattenDiscoveredOutputs(dacs = []) {
  const out = [];
  const seen = new Set();
  for (const dac of dacs || []) {
    if (!dac) continue;
    const channels = Array.isArray(dac.channels) && dac.channels.length
      ? dac.channels
      : [{ serviceID: dac.channel ?? 0, name: dac.channelName || dac.name || '' }];
    for (const ch of channels) {
      const channel = num(ch.serviceID ?? ch.channel ?? ch.channelId, 0) ?? 0;
      const key = [
        dacType(dac),
        norm(dac.unitID || ''),
        norm(dac.ip || ''),
        String(channel),
        norm(ch.name || ch.label || ch.channelName || ''),
      ].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ...dac,
        ...ch,
        type: dac.type || dac.dacType || 'idn',
        name: dac.name || dac.label || dac.hostName || dac.unitID || '',
        hostName: dac.hostName || dac.name || '',
        unitID: dac.unitID || '',
        ip: dac.ip || '',
        channel,
        serviceID: channel,
        channelName: ch.name || ch.label || ch.channelName || '',
      });
    }
  }
  return out;
}

export function scoreDacMatch(saved, candidate) {
  if (!candidate) return -1;
  let score = 0;
  if (dacType(saved) === dacType(candidate)) score += 1;
  if (dacName(saved) && dacName(saved) === dacName(candidate)) score += 1;
  if (channelName(saved) && channelName(saved) === channelName(candidate)) score += 2;
  if (channelId(saved) === channelId(candidate)) score += 1;
  // IP is a weak hint only, never required.
  if (saved?.ip && candidate?.ip && saved.ip === candidate.ip) score += 0.5;
  return score;
}

export function suggestDacMatch(saved, discovered = []) {
  let best = null;
  let bestScore = -1;
  for (const cand of discovered || []) {
    const s = scoreDacMatch(saved, cand);
    if (s > bestScore) { best = cand; bestScore = s; }
  }
  return { match: best, score: bestScore, confident: bestScore >= 3 };
}

export function remapDac(saved, replacement) {
  if (!saved || !replacement) return saved;
  return {
    ...saved,
    type: replacement.type || replacement.dacType || saved.type || 'idn',
    hostName: replacement.hostName || replacement.name || saved.hostName || '',
    unitID: replacement.unitID || saved.unitID || '',
    name: replacement.name || replacement.hostName || saved.name || saved.hostName || '',
    ip: replacement.ip || saved.ip || '',
    channel: channelId(replacement),
    serviceID: channelId(replacement),
    channelName: replacement.channelName || channelName(saved) || '',
    // preserve user output config + order + mirror + delay customOrder fields
    mirrorX: saved.mirrorX,
    mirrorY: saved.mirrorY,
  };
}

export function remapKeyedDacOutputs(dacOutputSettings = {}, mapping = {}) {
  // mapping: oldKey -> newKey ; explicit apply only. preserve settings object.
  const out = { ...dacOutputSettings };
  for (const [oldKey, newKey] of Object.entries(mapping || {})) {
    if (!oldKey || !newKey || oldKey === newKey) continue;
    if (!(oldKey in out)) continue;
    out[newKey] = { ...out[oldKey] };
    delete out[oldKey];
  }
  return out;
}

export function dacKey(ip, channel) { return `${ip ?? ''}:${channel ?? 0}`; }

export function applyDacRelocate(state, remap = []) {
  const keyMapping = {};
  for (const r of remap || []) {
    if (r?.oldDacOutputKey && r?.newDacOutputKey) keyMapping[r.oldDacOutputKey] = r.newDacOutputKey;
  }
  const byOld = new Map((remap || []).map((r) => [r.savedKey, r]));
  const keyOfDac = (d) => dacKey(d?.ip, d?.channel ?? d?.serviceID ?? 0);
  const mapDac = (d) => {
    if (!d) return d;
    const r = byOld.get(keyOfDac(d));
    return r && r.matched ? r.remapped : d;
  };
  const mapCustomOrder = (order) => (order || []).map((item) => {
    if (!item || typeof item !== 'object') return item;
    const oldKey = item.key || (item.ip != null ? dacKey(item.ip, item.channel) : null);
    const newKey = oldKey && keyMapping[oldKey] ? keyMapping[oldKey] : oldKey;
    if (!newKey || newKey === oldKey) return item;
    const idx = newKey.lastIndexOf(':');
    const ip = newKey.slice(0, idx);
    const channel = Number(newKey.slice(idx + 1));
    return { ...item, key: newKey, ip, channel: Number.isFinite(channel) ? channel : item.channel };
  });
  return { keyMapping, mapDac, mapCustomOrder };
}

function mapEffectOrder(effect, mapCustomOrder) {
  if (!effect || !effect.params || !Array.isArray(effect.params.customOrder)) return effect;
  return { ...effect, params: { ...effect.params, customOrder: mapCustomOrder(effect.params.customOrder) } };
}

export function remapStateDacs(state, remap = []) {
  const { keyMapping, mapDac, mapCustomOrder } = applyDacRelocate(state, remap);
  const layerAssignedDacs = (state.layerAssignedDacs || []).map((arr) => (arr || []).map(mapDac).map((d) => ({ ...d, customOrder: mapCustomOrder(d.customOrder) })));
  const clipContents = (state.clipContents || []).map((page) => (page || []).map((layer) => (layer || []).map((clip) => {
    let out = clip;
    if (out && Array.isArray(out.assignedDacs)) out = { ...out, assignedDacs: out.assignedDacs.map(mapDac).map((d) => ({ ...d, customOrder: mapCustomOrder(d.customOrder) })) };
    if (out && Array.isArray(out.effects)) out = { ...out, effects: out.effects.map((e) => mapEffectOrder(e, mapCustomOrder)) };
    return out;
  })));
  const layerEffects = (state.layerEffects || []).map((arr) => (arr || []).map((e) => mapEffectOrder(e, mapCustomOrder)));
  const masterEffects = (state.masterEffects || []).map((e) => mapEffectOrder(e, mapCustomOrder));
  return {
    ...state,
    layerAssignedDacs,
    clipContents,
    selectedDac: state.selectedDac ? mapDac(state.selectedDac) : state.selectedDac,
    dacOutputSettings: remapKeyedDacOutputs(state.dacOutputSettings || {}, keyMapping),
    layerEffects,
    masterEffects,
  };
}
