// 'highlight' colour scheme (Raven/Kaleidoscope-style red calls): options travel in
// the scheme string, so LUT / tile caches keyed by it renew when an option changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getSpectrogramColor, SPECTROGRAM_COLOR_SCHEMES, HIGHLIGHT_DEFAULTS,
    highlightSchemeKey, parseHighlightScheme, normalizeHighlightOptions,
} from '../src/domain/spectrogram.ts';
import { readDspSettings, applyDspSettings, effectiveColorScheme } from '../src/domain/dsp/DspSettings.ts';
import { DSP_PROFILES } from '../src/shared/constants.ts';

const rgb = (c) => [c.r, c.g, c.b];
const near = (a, b, tol = 3) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

test('highlight is a known scheme and the bare name uses the defaults', () => {
    assert.ok(SPECTROGRAM_COLOR_SCHEMES.includes('highlight'));
    assert.deepEqual(parseHighlightScheme('highlight'), { ...HIGHLIGHT_DEFAULTS });
    assert.equal(parseHighlightScheme('inferno'), null);
});

test('background at 0, highlight colour in the top band, darker at the very top', () => {
    const s = highlightSchemeKey({ color: '#00ff00', from: 70, background: '#102030' });
    assert.deepEqual(rgb(getSpectrogramColor(0, s)), [16, 32, 48]);
    const s70 = 0.7, peak = s70 + (1 - s70) * 0.45;
    assert.ok(near(rgb(getSpectrogramColor(peak, s)), [0, 255, 0]), 'highlight colour at its peak');
    const top = rgb(getSpectrogramColor(1, s));
    assert.ok(top[1] < 255 && top[1] > 150 && top[0] < 10, `top slightly darker: ${top}`);
});

test('below "from" the highlight colour does not appear', () => {
    const s = highlightSchemeKey({ color: '#ff0000', from: 80 });
    for (let t = 0; t <= 0.6; t += 0.05) {
        const [r, g] = rgb(getSpectrogramColor(t, s));
        assert.ok(!(r > 200 && g < 60), `no red at ${t.toFixed(2)}`);
    }
});

test('different options give different scheme keys (cache invalidation)', () => {
    const a = highlightSchemeKey({ color: '#e8001c', from: 75 });
    const b = highlightSchemeKey({ color: '#e8001c', from: 80 });
    const c = highlightSchemeKey({ color: '#ff00ff', from: 75 });
    assert.notEqual(a, b); assert.notEqual(a, c);
});

test('bad values are clamped or fall back', () => {
    assert.deepEqual(normalizeHighlightOptions({ color: 'red', from: 200, background: '#zzz' }),
        { color: HIGHLIGHT_DEFAULTS.color, from: 95, background: HIGHLIGHT_DEFAULTS.background });
    assert.equal(normalizeHighlightOptions({ from: 10 }).from, 40);
    assert.equal(normalizeHighlightOptions({ color: '#ABCDEF' }).color, '#abcdef');
});

function dom() {
    const v = (value) => ({ value }), c = (checked) => ({ checked });
    return {
        colorSchemeSelect: v('highlight'), highlightColorInput: v('#00aaff'),
        highlightFromSlider: v('60'), highlightBgInput: v('#000000'),
        highlightRow: { hidden: true }, highlightFromValue: { textContent: '' },
        noiseReductionCheck: c(false), claheCheck: c(false), pcenEnabledCheck: c(false), reassignedCheck: c(false),
    };
}

test('settings round-trip the highlight options and the effective scheme carries them', () => {
    const d = dom();
    const s = readDspSettings(d);
    assert.equal(s.colorScheme, 'highlight');
    assert.equal(s.highlightColor, '#00aaff');
    assert.equal(s.highlightFrom, 60);
    assert.equal(effectiveColorScheme(d), 'highlight:#00aaff:60:#000000');

    const d2 = dom();
    applyDspSettings(d2, { ...s, highlightColor: '#ff0000', highlightFrom: 90 });
    assert.equal(d2.highlightColorInput.value, '#ff0000');
    assert.equal(d2.highlightFromSlider.value, '90');
    assert.equal(d2.highlightRow.hidden, false, 'row shown for highlight');
    assert.equal(d2.highlightFromValue.textContent, '90 %');

    d2.colorSchemeSelect.value = 'inferno';
    applyDspSettings(d2, { ...s, colorScheme: 'inferno' });
    assert.equal(d2.highlightRow.hidden, true, 'row hidden otherwise');
    assert.equal(effectiveColorScheme(d2), 'inferno');
});

test('older saved settings without highlight fields get the defaults', () => {
    const d = dom();
    applyDspSettings(d, { colorScheme: 'highlight' });
    assert.equal(d.highlightColorInput.value, HIGHLIGHT_DEFAULTS.color);
    assert.equal(d.highlightFromSlider.value, String(HIGHLIGHT_DEFAULTS.from));
});

test('"Highlight calls" preset turns on noise reduction and the scheme', () => {
    const p = DSP_PROFILES.highlight;
    assert.equal(p.colorScheme, 'highlight');
    assert.equal(p.noiseReduction, true);
    assert.equal(p.label, 'Highlight calls');
});
