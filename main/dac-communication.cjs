const idn = require('./idn-communication.cjs');
const etherdream = require('./etherdream-communication.cjs');
const showbridge = require('./showbridge-communication.cjs');
const { countPoints, computePointBudget, decimatePoints, clamp } = require('./dac-budget.cjs');

let globalStatusCallback = null;

function setDacStatusCallback(cb) {
    globalStatusCallback = cb;
    idn.setStatusCallback && idn.setStatusCallback(cb);
    etherdream.setStatusCallback && etherdream.setStatusCallback(cb);
    showbridge.setStatusCallback && showbridge.setStatusCallback(cb);
}

async function discoverDacs(timeout = 2000, networkInterfaceIp) {
    const [idnDacs, edDacs, sbDacs] = await Promise.all([
        idn.discoverDacs(timeout, networkInterfaceIp),
        etherdream.discoverDacs(timeout),
        showbridge.discoverDacs(timeout)
    ]);

    // Type property is now set within the individual modules or ensured here
    idnDacs.forEach(d => d.type = 'idn');
    edDacs.forEach(d => d.type = 'EtherDream');
    sbDacs.forEach(d => d.type = 'Showbridge');

    // Collapse every result to ONE entry per device IP. The Showbridge backend
    // answers the discovery broadcast once PER CHANNEL (a 6-channel unit yields
    // 6 entries with the same IP), and getDacServices() then lists all of that
    // device's channels — so every extra entry is a duplicate of the same
    // device. Without this, the renderer's per-DAC service expansion multiplies
    // (6 physical channels -> 36 descriptors) and repeated scans can seed the
    // same outputs over and over.
    const seenIps = new Set();
    const merged = [...idnDacs, ...edDacs, ...sbDacs].filter(d => {
        if (!d || !d.ip || seenIps.has(d.ip)) return false;
        seenIps.add(d.ip);
        return true;
    });

    return merged;
}

function getDacServices(ip, localIp, timeout = 1000, type) {
    if (type === 'EtherDream') {
        // Etherdream typically has one "service" (the DAC itself)
        return Promise.resolve([{ serviceID: 0, name: 'Main' }]);
    }
    if (type === 'Showbridge') {
        return showbridge.getDacServices(ip);
    }
    return idn.getDacServices(ip, localIp, timeout);
}

function sendFrame(ip, channel, points, fps, type, options) {
    if (!points) {
        console.error(`[DacComm] Invalid points for ${ip}`);
        return;
    }

    // Only canonical point containers are supported: Float32Array (8 floats per
    // point), Buffer/Uint8Array, or a plain array. Anything else (e.g. a frame
    // metadata wrapper object) would make downstream length math yield NaN and
    // crash with Buffer.alloc(NaN) — drop it loudly instead.
    const isTypedPoints = points instanceof Float32Array || Buffer.isBuffer(points) || points instanceof Uint8Array;
    if (!isTypedPoints && !Array.isArray(points)) {
        console.error(`[DacComm] Ignoring non-point payload for ${ip}:`, Object.prototype.toString.call(points), points?.constructor?.name || typeof points);
        return;
    }
    if (isTypedPoints && !Number.isFinite(points.length)) {
        console.error(`[DacComm] Ignoring points with non-finite length for ${ip}`);
        return;
    }

    // Resolve the effective PPS/FPS target for this output. Per-channel
    // settings carried in `options` (pps, targetPps, targetFps, ppsPreset,
    // targetMode) win; otherwise fall back to the provided fps / preset default.
    const opt = options || {};
    const targetPps = (opt.targetPps && opt.targetPps > 0)
        ? opt.targetPps
        : (opt.pps && opt.pps > 0 ? opt.pps : 30000);
    // `frameFps` is the rate the SOURCE sampled at (the Timeline's settings.fps).
    // It owns the frame's playback duration: every output of one track must play
    // the same frame for the same time, otherwise two channels of the same DAC
    // advance at different rates and drift apart. `targetFps` stays the per
    // output budget hint used by the Grid path (no frameFps there).
    const frameFps = (opt.frameFps && opt.frameFps > 0) ? opt.frameFps : 0;
    const targetFps = frameFps
        ? frameFps
        : ((opt.targetFps && opt.targetFps > 0)
            ? opt.targetFps
            : (fps && fps > 0 ? fps : 30));
    const targetMode = opt.targetMode || 'varFpsFixedPps';

    const sendOptions = {
        ...opt,
        pps: targetPps,
        targetPps,
        targetFps,
        targetMode,
    };

    // Enforce the per-frame point budget (pointBudget = targetPps / targetFps,
    // the speedTarget engine relation). Frames the renderer optimizer produced
    // beyond the budget are evenly decimated so the DAC never overruns its
    // 1/fps frame window — the cause of the "constant-PPS fill runs out of
    // points" lag on complex clips. Showbridge gets an extra hard cap to its
    // bench-verified single-chunk size (PTS_FULL) so frames never spill into
    // the 2-chunk boundary arc. The budget is enforced on a CLONE (decimate
    // returns a new array when it cuts), so the renderer's source buffer is
    // never mutated.
    // Showbridge can carry up to PTS_MAX (2 data chunks = 1150 points) in the
    // 3-chunk wire format. The timing budget (targetPps/targetFps) still binds
    // first, so a 30kpps/30fps stream stays at ~1000 points; only higher-PPS
    // or lower-FPS streams fill the second chunk. This replaces the old hard
    // 575 (single-chunk) cap that discarded content above one chunk.
    const showbridgeCap = type === 'Showbridge' ? showbridge.PTS_MAX : 0;
    const pointBudget = computePointBudget({ targetPps, targetFps, cap: showbridgeCap });
    const contentCount = countPoints(points);
    const decimated = decimatePoints(points, pointBudget);
    if (decimated !== points) {
        points = decimated;
    }

    // Mode-aware PPS: in Variable PPS -> Fixed FPS the pps must rise/fall so
    // the frame's play time stays exactly 1/targetFps; in Variable FPS -> Fixed
    // PPS it stays at the hardware preset target while the effective frame rate
    // varies with content. This is the value both backends consume.
    const sendPps = (targetMode === 'varPpsFixedFps')
        ? clamp(Math.round(countPoints(points) * targetFps), 1000, 120000)
        : targetPps;
    sendOptions.pps = sendPps;
    sendOptions.targetPps = sendPps;

    // Apply the user's X/Y hardware-correction invert ONLY at the physical DAC
    // boundary. The frontend preview uses the un-flipped points, so the output
    // settings canvas remains a fixed 1:1 logical reference; the invert only
    // mirrors the laser output (e.g. to compensate an inverted laser mount).
    //
    // IMPORTANT: never mutate the passed `points` in place. The same Float32Array
    // is shared with the renderer preview and is reused across frames, so an
    // in-place flip corrupts the source and causes flickering between flipped /
    // un-flipped output. Always clone, flip the clone, and let the clone be
    // consumed downstream.
    const flipX = !!sendOptions.flipX;
    const flipY = !!sendOptions.flipY;
    if (flipX || flipY) {
        const isTyped = points instanceof Float32Array;
        if (isTyped) {
            const n = Math.floor(points.length / 8);
            const flipped = new Float32Array(points.length);
            for (let i = 0; i < points.length; i++) flipped[i] = points[i];
            for (let i = 0; i < n; i++) {
                if (flipX) flipped[i * 8] = -flipped[i * 8];
                if (flipY) flipped[i * 8 + 1] = -flipped[i * 8 + 1];
            }
            points = flipped;
        } else {
            points = points.map((p) => {
                if (!p) return p;
                const cp = { ...p };
                if (flipX) cp.x = -cp.x;
                if (flipY) cp.y = -cp.y;
                return cp;
            });
        }
    }

    if (type === 'EtherDream') {
        return etherdream.sendFrame(ip, channel, points, targetFps, sendOptions);
    }
    if (type === 'Showbridge') {
        // PPS is now per-channel configurable instead of fixed 30 Kpps.
        return showbridge.sendFrame(ip, channel, points, targetFps, null, sendOptions);
    }
    return idn.sendFrame(ip, channel, points, targetFps);
}

function stopSending(ip, type) {
    if (type === 'EtherDream') {
        return etherdream.stop(ip);
    }
    if (type === 'Showbridge') {
        return showbridge.stopSending(ip);
    }
    return idn.sendCloseChannel(ip);
}

// Always-feed idle frame for the continuous 30fps send loop. Only Showbridge
// consumed it, so an idle IDN/StageLinq target sent nothing at all and its player
// held the last frame it had been given until its own timeout — the beam stayed on
// for seconds after the app stopped asking for output. IDN gets the same treatment
// now: its DMA-equivalent also expects a stream. EtherDream / Truwave keeps the
// legacy silent-blank behaviour, so it is matched explicitly rather than falling
// into an `else` that would silently change it.
function sendIdleFrame(ip, channel, type, options) {
    if (type === 'Showbridge') {
        return showbridge.sendIdleFrame(ip, channel, options || null);
    }
    if (type === 'EtherDream') {
        return null;
    }
    return idn.sendIdleFrame(ip, channel, options || null);
}

function connectDac(ip, type) {
    if (type === 'EtherDream') {
        return etherdream.connectDac(ip);
    }
}

function startOutput(ip, type) {
    if (type === 'EtherDream') {
        return etherdream.startOutput(ip);
    }
}

// Locate/identify a physical DAC without turning the laser output on.
// IDN: sends IDN-Hello Ping (0x08) control commands and waits for responses (0x09).
// Other protocols: not supported (returns a descriptive error).
async function locateDac(ip, type, options) {
    if (type === 'idn' || type === 'IDN' || !type) {
        if (typeof idn.locateDac === 'function') return idn.locateDac(ip, options || {});
        return { ok: false, ip, error: 'IDN locate not available' };
    }
    return { ok: false, ip, type, error: `Locate not supported for ${type}` };
}

async function pingDac(ip, type, options) {
    if (type === 'idn' || type === 'IDN' || !type) {
        if (typeof idn.pingDac === 'function') return idn.pingDac(ip, (options && options.timeout) || 1000);
        return { ok: false, ip, error: 'IDN ping not available' };
    }
    return { ok: false, ip, type, error: `Ping not supported for ${type}` };
}

function closeAll() {
    idn.closeAll();
    etherdream.closeAll();
    showbridge.closeAll();
}

module.exports = {
    discoverDacs,
    getDacServices,
    sendFrame,
    sendIdleFrame,
    connectDac,
    startOutput,
    stopSending,
    locateDac,
    pingDac,
    closeAll,
    getNetworkInterfaces: idn.getNetworkInterfaces,
    setDacStatusCallback
};