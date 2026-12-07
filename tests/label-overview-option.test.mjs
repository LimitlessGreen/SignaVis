import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerHTML } from '../src/ui/template.ts';

const section = (html) => html.match(/<div class="overview-label-section"[^>]*>/)[0];

test('label overview is shown by default', () => {
    assert.ok(!section(createPlayerHTML()).includes('display:none'));
});

test('showLabelOverview: false hides the label section but keeps the overview', () => {
    const html = createPlayerHTML({ showLabelOverview: false });
    assert.ok(section(html).includes('display:none'));
    assert.ok(!html.match(/<div class="overview-container"[^>]*>/)[0].includes('display:none'));
});

test('labelTracksMaxHeight limits the label tracks only when set', () => {
    assert.ok(!createPlayerHTML().includes('tracks-limited'));
    const html = createPlayerHTML({ labelTracksMaxHeight: 128 });
    assert.ok(html.includes('tracks-limited'));
    assert.ok(html.includes('--label-tracks-max-height:128px'));
});
