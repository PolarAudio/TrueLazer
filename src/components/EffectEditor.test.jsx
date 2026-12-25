import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('../contexts/MidiContext', () => ({ useMidi: () => ({ isMapping: false }) }));
import React from 'react';
import EffectEditor from './EffectEditor';
import { effectDefinitions } from '../utils/effectDefinitions';

const colorEffect = () => ({
    id: 'color',
    instanceId: 'color-1',
    params: { ...effectDefinitions.find((d) => d.id === 'color').defaultParams },
});

describe('EffectEditor — Color effect', () => {
    it('renders solid mode with HSV sliders and no custom canvas colour picker', () => {
        const html = renderToStaticMarkup(React.createElement(EffectEditor, {
            effect: colorEffect(),
            onParamChange: () => {},
            syncSettings: {},
        }));
        expect(html).toContain('hsv-sliders');
        expect(html).not.toContain('custom-color-picker');
    });

    it('renders palette mode with its palette canvas picker', () => {
        const effect = colorEffect();
        effect.params.mode = 'palette';
        const html = renderToStaticMarkup(React.createElement(EffectEditor, {
            effect,
            onParamChange: () => {},
            syncSettings: {},
        }));
        expect(html).toContain('custom-color-picker');
    });
});
