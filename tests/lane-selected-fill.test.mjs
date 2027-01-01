// A selected or focused lane strip keeps its confidence fill. The generic selected rule used to
// set a flat background after the has-conf gradient (same specificity, later wins), so the
// selected strip turned dark and read as if another strip covered it.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as sass from 'sass';
import { fileURLToPath } from 'node:url';

const css = sass.compile(fileURLToPath(new URL('../src/styles/components/_spectrogram-labels.scss', import.meta.url)),
    { style: 'expanded' }).css;

/** Rules as [selector, body]. Nested at-rules are irrelevant here. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);

test('the selected/focused lane rule does not replace the confidence gradient', () => {
    const laneSel = rules.filter(([sel, body]) =>
        /spectrogram-label-region--lane\.spectrogram-label-region--lane/.test(sel)
        && /\.(selected|focused)\b/.test(sel)
        && /(^|;|\s)background\s*:/.test(body));
    assert.ok(laneSel.length > 0, 'expected a selected lane rule with a background');
    for (const [sel, body] of laneSel) {
        const hasGradient = /linear-gradient/.test(body);
        for (const part of sel.split(',')) {
            if (!/\.(selected|focused)\b/.test(part) || hasGradient) continue;
            // Thin strips are solid in the species colour by design, with or without confidence
            if (/\.lane-thin/.test(part)) continue;
            assert.match(part, /:not\(\.has-conf\)/, `flat background on a confidence strip: ${part.trim()}`);
        }
    }
});

test('a selected confidence strip still darkens its unfilled part', () => {
    assert.ok(rules.some(([sel, body]) => /\.has-conf\.selected/.test(sel) && /--lane-bg:\s*rgba\(0, 0, 0, 0\.8\)/.test(body)));
});
