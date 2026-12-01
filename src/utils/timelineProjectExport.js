import path from 'path';

const DEFAULT_ASSETS_DIR = 'assets';

const toPosixRel = (p) => p.split(path.sep).join('/');

const sanitizeFileName = (name) => {
    const base = String(name || 'asset').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
    return base || 'asset';
};

const splitName = (fileName) => {
    const ext = path.extname(fileName);
    return { stem: fileName.slice(0, fileName.length - ext.length), ext };
};

const uniqueDestName = (desired, used) => {
    const safe = sanitizeFileName(desired);
    if (!used.has(safe.toLowerCase())) {
        used.add(safe.toLowerCase());
        return safe;
    }
    const { stem, ext } = splitName(safe);
    let i = 2;
    while (i < 10000) {
        const candidate = `${stem} (${i})${ext}`;
        const key = candidate.toLowerCase();
        if (!used.has(key)) {
            used.add(key);
            return candidate;
        }
        i += 1;
    }
    const fallback = `${stem}-${Date.now()}${ext}`;
    used.add(fallback.toLowerCase());
    return fallback;
};

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

export const getTimelineAssetRefs = (projectData) => {
    const refs = [];
    const cues = projectData?.cues && typeof projectData.cues === 'object' ? projectData.cues : {};
    for (const [cueId, cue] of Object.entries(cues)) {
        if (cue?.type === 'ILDA' && isNonEmptyString(cue.filePath)) {
            refs.push({
                kind: 'cue',
                cueId,
                field: 'filePath',
                sourcePath: cue.filePath,
                fileName: cue.fileName || path.basename(cue.filePath),
            });
        }
    }
    const audioPath = projectData?.settings?.audio?.path;
    if (isNonEmptyString(audioPath)) {
        refs.push({
            kind: 'audio',
            field: 'settings.audio.path',
            sourcePath: audioPath,
            fileName: path.basename(audioPath),
        });
    }
    return refs;
};

/**
 * Build a portable copy of a timeline project where referenced assets live in
 * `assets/` next to the project file. The caller is responsible for copying
 * files from sourceAbsPath to destAbsPath.
 */
export const buildTimelineExportProject = (projectData, options = {}) => {
    const assetsDirName = options.assetsDirName || DEFAULT_ASSETS_DIR;
    const sourceBaseDir = options.sourceBaseDir || null;
    const refs = getTimelineAssetRefs(projectData);
    const usedDestNames = new Set();
    const bySourceKey = new Map();
    const assets = [];

    const resolveSourceAbs = (sourcePath) => {
        if (path.isAbsolute(sourcePath)) return path.normalize(sourcePath);
        if (sourceBaseDir) return path.normalize(path.resolve(sourceBaseDir, sourcePath));
        return path.normalize(sourcePath);
    };

    for (const ref of refs) {
        const sourceAbsPath = resolveSourceAbs(ref.sourcePath);
        const key = process.platform === 'win32' ? sourceAbsPath.toLowerCase() : sourceAbsPath;
        let mapped = bySourceKey.get(key);
        if (!mapped) {
            const desiredName = sanitizeFileName(ref.fileName || path.basename(sourceAbsPath));
            const destName = uniqueDestName(desiredName, usedDestNames);
            const destRelativePath = toPosixRel(path.join(assetsDirName, destName));
            mapped = { sourcePath: ref.sourcePath, sourceAbsPath, destRelativePath, destName };
            bySourceKey.set(key, mapped);
            assets.push(mapped);
        }

        ref.destRelativePath = mapped.destRelativePath;
        ref.destName = mapped.destName;
        ref.sourceAbsPath = mapped.sourceAbsPath;
    }

    const next = JSON.parse(JSON.stringify(projectData || {}));
    next.cues = next.cues && typeof next.cues === 'object' ? next.cues : {};
    for (const ref of refs) {
        if (ref.kind === 'cue') {
            const cue = next.cues[ref.cueId];
            if (!cue) continue;
            cue.filePath = ref.destRelativePath;
            cue.fileName = ref.destName;
        } else if (ref.kind === 'audio') {
            next.settings = next.settings && typeof next.settings === 'object' ? next.settings : {};
            next.settings.audio = next.settings.audio && typeof next.settings.audio === 'object' ? next.settings.audio : {};
            next.settings.audio.path = ref.destRelativePath;
        }
    }

    return { projectData: next, assets, refs };
};
