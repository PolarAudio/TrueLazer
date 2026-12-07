// Standalone DAC Output Settings file (`.tlo`).
//
// Output Settings are otherwise part of the Show project document, so starting
// a new project clears them and they cannot be carried to another show. This
// module defines the on-disk shape plus the matching rule used when loading one
// back.
//
// Entries are keyed `"<ip>:<serviceID>"` - the same key the app uses for
// `dacOutputSettings`. That means a file is only meaningful on a machine whose
// DACs sit at the same addresses, which is why `matchOutputs` reports what it
// could NOT place instead of silently dropping those settings.

export const OUTPUT_SETTINGS_FORMAT = 'truelazer-output';
export const OUTPUT_SETTINGS_VERSION = 1;

/**
 * Wrap a live `dacOutputSettings` map into the file envelope.
 * Entries with no content are omitted so an exported file stays readable.
 */
export function buildOutputSettingsFile(dacSettings, meta = {}) {
    const outputs = {};
    for (const [key, settings] of Object.entries(dacSettings || {})) {
        if (!settings || typeof settings !== 'object') continue;
        outputs[key] = settings;
    }
    return {
        format: OUTPUT_SETTINGS_FORMAT,
        version: OUTPUT_SETTINGS_VERSION,
        exportedAt: meta.exportedAt || new Date().toISOString(),
        outputs,
    };
}

/**
 * Parse a loaded file. Accepts the versioned envelope, and tolerates a bare
 * settings map so a hand-written or older file still loads.
 *
 * @returns {{ok: true, outputs: object, warning?: string} | {ok: false, error: string}}
 */
export function parseOutputSettingsFile(data) {
    if (!data || typeof data !== 'object') {
        return { ok: false, error: 'File is empty or not valid JSON.' };
    }

    // Bare map: { "10.0.0.5:1": {...} } - no envelope.
    if (!data.format && !data.outputs) {
        const keys = Object.keys(data);
        if (keys.length === 0) return { ok: false, error: 'File contains no output settings.' };
        return { ok: true, outputs: data, warning: 'File had no format header; loaded it as a raw settings map.' };
    }

    if (data.format !== OUTPUT_SETTINGS_FORMAT) {
        return { ok: false, error: `Not a TrueLazer output settings file (found format "${data.format || 'none'}").` };
    }
    if (!data.outputs || typeof data.outputs !== 'object') {
        return { ok: false, error: 'File is missing its "outputs" section.' };
    }
    const count = Object.keys(data.outputs).length;
    if (count === 0) return { ok: false, error: 'File contains no output settings.' };

    let warning;
    if (Number(data.version) > OUTPUT_SETTINGS_VERSION) {
        warning = `File was written by a newer version (v${data.version}); unknown settings were ignored.`;
    }
    return { ok: true, outputs: data.outputs, warning };
}

/**
 * Split imported settings into those that match a currently detected output and
 * those that do not.
 *
 * Matching is by the `"<ip>:<serviceID>"` key. An unmatched entry means no DAC
 * at that address is currently discovered, so applying it would either do
 * nothing or, worse, write a setting for hardware that is not connected.
 *
 * Import MERGES: only outputs present in the file are touched, so a partial
 * file cannot wipe the settings of an output it happens not to mention.
 *
 * @param {object} imported  parsed settings map
 * @param {string[]} detectedIds  ids of outputs currently discovered
 */
export function matchOutputs(imported, detectedIds, detectedOutputs = []) {
    const ids = (detectedIds || []).map(String);
    const detected = new Set(ids);
    const outs = Array.isArray(detectedOutputs) ? detectedOutputs : [];
    const matched = {};
    const unmatched = [];

    const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const outId = (o, i) => String(o.id ?? ids[i] ?? '');
    const outName = (o) => norm(o.displayName || o.name || o.dacName || o.hostName || o.label || '');
    const outChName = (o) => norm(o.channelName || o.chName || '');
    const outCh = (o) => Number(o.channel ?? o.serviceID ?? 0);
    const savedNameFromKey = (key, settings) => norm(settings?.name || key);

    for (const [key, settings] of Object.entries(imported || {})) {
        if (!settings || typeof settings !== 'object') continue;
        // 1) exact current key match (unchanged network)
        if (detected.has(key)) { matched[key] = settings; continue; }

        // 2) relocate: match DAC name + channel name/id, not IP. (Point #5)
        const savedName = savedNameFromKey(key, settings);
        const savedChName = norm(settings?.name || '');
        const keyIdx = key.lastIndexOf(':');
        const savedCh = Number(key.slice(keyIdx + 1));
        let best = null; let bestScore = -1;
        for (let i = 0; i < outs.length; i++) {
            const o = outs[i];
            let score = 0;
            if (outName(o) && savedName && outName(o) === savedName) score += 1;
            if (savedChName && (outChName(o) === savedChName || outName(o).includes(savedChName))) score += 2;
            if (Number.isFinite(savedCh) && outCh(o) === savedCh) score += 1;
            // output-name setting 'name' often stores channel name
            if (norm(o.name || '') && savedChName && norm(o.name) === savedChName) score += 1;
            if (score > bestScore) { best = o; bestScore = score; }
        }
        const targetId = best ? outId(best, outs.indexOf(best)) : '';
        if (best && targetId && detected.has(targetId) && bestScore >= 1) {
            matched[targetId] = settings;
            continue;
        }

        unmatched.push(key);
    }

    return { matched, unmatched };
}

/** `"10.0.0.5:1"` -> `{ ip, channel }`, for a readable unmatched-output message. */
export function describeOutputKey(key) {
    const s = String(key);
    const i = s.lastIndexOf(':');
    if (i < 0) return s;
    return `${s.slice(0, i)} channel ${s.slice(i + 1)}`;
}