import { describe, it, expect } from 'vitest';
import path from 'path';
import { buildTimelineExportProject, getTimelineAssetRefs } from './timelineProjectExport';

describe('timelineProjectExport', () => {
    it('collects ILDA cue and audio asset references', () => {
        const refs = getTimelineAssetRefs({
            cues: {
                a: { type: 'ILDA', filePath: 'C:/show/a.ild', fileName: 'a.ild' },
                b: { type: 'GENERATOR', generatorId: 'circle' },
            },
            settings: { audio: { path: 'C:/music/song.wav' } },
        });
        expect(refs).toHaveLength(2);
        expect(refs[0]).toMatchObject({ kind: 'cue', cueId: 'a' });
        expect(refs[1]).toMatchObject({ kind: 'audio' });
    });

    it('rewrites referenced paths to assets/ and preserves unrelated data', () => {
        const project = {
            channels: { ch1: { id: 'ch1' } },
            cues: {
                c1: { id: 'c1', type: 'ILDA', filePath: 'C:/old/a.ild', fileName: 'a.ild', startTime: 1 },
            },
            settings: { bpm: 120, audio: { path: 'D:/audio/track.mp3', duration: 12 } },
        };
        const { projectData, assets } = buildTimelineExportProject(project, { sourceBaseDir: 'C:/projects' });
        expect(projectData.cues.c1.filePath).toBe('assets/a.ild');
        expect(projectData.cues.c1.fileName).toBe('a.ild');
        expect(projectData.cues.c1.startTime).toBe(1);
        expect(projectData.settings.audio.path).toBe('assets/track.mp3');
        expect(projectData.settings.audio.duration).toBe(12);
        expect(assets).toHaveLength(2);
        expect(project.cues.c1.filePath).toBe('C:/old/a.ild');
    });

    it('deduplicates same source file used by multiple cues', () => {
        const project = {
            cues: {
                c1: { type: 'ILDA', filePath: 'C:/show/same.ild', fileName: 'same.ild' },
                c2: { type: 'ILDA', filePath: 'C:/show/same.ild', fileName: 'same.ild' },
            },
        };
        const { projectData, assets } = buildTimelineExportProject(project);
        expect(assets).toHaveLength(1);
        expect(projectData.cues.c1.filePath).toBe('assets/same.ild');
        expect(projectData.cues.c2.filePath).toBe('assets/same.ild');
    });

    it('disambiguates filename collisions from different sources', () => {
        const project = {
            cues: {
                c1: { type: 'ILDA', filePath: 'C:/a/show.ild', fileName: 'show.ild' },
                c2: { type: 'ILDA', filePath: 'C:/b/show.ild', fileName: 'show.ild' },
            },
        };
        const { projectData, assets } = buildTimelineExportProject(project);
        expect(assets).toHaveLength(2);
        const paths = [projectData.cues.c1.filePath, projectData.cues.c2.filePath].sort();
        expect(paths).toEqual(['assets/show (2).ild', 'assets/show.ild']);
    });

    it('resolves relative source paths against sourceBaseDir', () => {
        const base = path.join('C:', 'projects', 'timeline');
        const project = { cues: { c1: { type: 'ILDA', filePath: 'media/a.ild', fileName: 'a.ild' } } };
        const { assets } = buildTimelineExportProject(project, { sourceBaseDir: base });
        expect(assets[0].sourceAbsPath).toBe(path.normalize(path.resolve(base, 'media/a.ild')));
        expect(assets[0].destRelativePath).toBe('assets/a.ild');
    });
});
