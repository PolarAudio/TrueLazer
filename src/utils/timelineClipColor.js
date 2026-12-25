// Per-clip colouring for the Timeline track blocks.
//
// Clips have always had two default looks - ILDA blue and generator amber -
// defined in `index.css` as `background` shorthand + border colour. This module
// only ever *overrides* them: a cue with no colour keeps exactly the appearance
// it had before this feature existed, which also means every clip saved in an
// older project file renders unchanged.
//
// The generated gradients are deliberately semi-transparent, matching the CSS
// defaults. The blocks sit on a dark lane, so a translucent tint keeps the light
// label text legible whatever hue the user picks, instead of having to compute a
// contrasting foreground colour.

/** Parse #rgb / #rrggbb (and the rgb()/rgba() forms browsers round-trip through). */
export function parseHex(color) {
    if (typeof color !== 'string') return null;
    let c = color.trim().toLowerCase();
    if (c.startsWith('#')) c = c.slice(1);
    else if (c.startsWith('rgb')) {
        const nums = c.match(/[\d.]+/g);
        if (nums && nums.length >= 3) {
            return [Number(nums[0]), Number(nums[1]), Number(nums[2])];
        }
        return null;
    }
    if (c.length === 3) c = c.split('').map((ch) => ch + ch).join('');
    if (c.length !== 6 || !/^[0-9a-f]{6}$/.test(c)) return null;
    return [
        parseInt(c.slice(0, 2), 16),
        parseInt(c.slice(2, 4), 16),
        parseInt(c.slice(4, 6), 16),
    ];
}

/** Hex colour + alpha -> rgba() string. Returns null for an unparseable colour. */
export function toRgba(color, alpha) {
    const rgb = parseHex(color);
    if (!rgb) return null;
    const a = Math.max(0, Math.min(1, alpha));
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
}

/**
 * Inline style for a timeline block, or null when the cue has no colour of its
 * own and should fall back to the CSS default for its type.
 *
 * Matching the CSS defaults' alpha values keeps a custom-coloured clip sitting
 * at the same visual weight as an uncoloured one.
 */
export function clipBlockStyle(cue) {
    if (!cue || !cue.color) return null;
    const top = toRgba(cue.color, 0.42);
    const bottom = toRgba(cue.color, 0.28);
    const border = toRgba(cue.color, 0.55);
    // An unparseable value must not blank the clip out.
    if (!top || !bottom || !border) return null;
    return {
        background: `linear-gradient(180deg, ${top}, ${bottom})`,
        borderColor: border,
    };
}

/** Type default matching the `.timeline-block.ilda` / `.timeline-block.generator` CSS. */
export function defaultClipColor(cue) {
    return cue?.type === 'GENERATOR' ? '#ffd400' : '#0089ff';
}

/** A representative colour for a cue, for pickers and swatches. */
export function cueColorOrDefault(cue, fallback) {
    if (cue && cue.color) return cue.color;
    return fallback !== undefined ? fallback : defaultClipColor(cue);
}

/** #rgb / #rrggbb -> normalized { h, s, v } (all 0..1). */
export function hexToHsv(color) {
    const rgb = parseHex(color);
    if (!rgb) return { h: 0, s: 0, v: 1 };
    const [r0, g0, b0] = rgb.map((n) => n / 255);
    const max = Math.max(r0, g0, b0);
    const min = Math.min(r0, g0, b0);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
        switch (max) {
            case r0: h = (g0 - b0) / d + (g0 < b0 ? 6 : 0); break;
            case g0: h = (b0 - r0) / d + 2; break;
            default: h = (r0 - g0) / d + 4; break;
        }
        h /= 6;
    }
    return { h, s: max === 0 ? 0 : d / max, v: max };
}

/** Normalized HSV -> #rrggbb. Hue wraps; saturation/value clamp to 0..1. */
export function hsvToHex(h, s, v) {
    const hh = (((Number(h) || 0) % 1) + 1) % 1;
    const ss = Math.max(0, Math.min(1, Number(s) || 0));
    const vv = Math.max(0, Math.min(1, Number(v) || 0));
    const i = Math.floor(hh * 6);
    const f = hh * 6 - i;
    const p = vv * (1 - ss);
    const q = vv * (1 - f * ss);
    const t = vv * (1 - (1 - f) * ss);
    let r, g, b;
    switch (i % 6) {
        case 0: r = vv; g = t; b = p; break;
        case 1: r = q; g = vv; b = p; break;
        case 2: r = p; g = vv; b = t; break;
        case 3: r = p; g = q; b = vv; break;
        case 4: r = t; g = p; b = vv; break;
        default: r = vv; g = p; b = q; break;
    }
    const toHex = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * The effective solid colour of a Color effect, matching utils/effects.js:
 * HSV params take priority when all three are present; otherwise fall back to
 * the stored hex `color`. Keeps pickers/swatches aligned with laser output.
 */
export function effectSolidColor(params = {}) {
    const { hue, saturation, brightness, color } = params || {};
    if (hue !== undefined && saturation !== undefined && brightness !== undefined) {
        return hsvToHex(hue, saturation, brightness);
    }
    return typeof color === 'string' ? color : '#ffffff';
}

/** Clamped 0..255 RGB channels -> #rrggbb (for the generator point-colour picker). */
export function rgbToHex(r, g, b) {
    const chan = (v) => Math.max(0, Math.min(255, Math.round(Number(v ?? 255) || 0)))
        .toString(16).padStart(2, '0');
    return `#${chan(r)}${chan(g)}${chan(b)}`;
}