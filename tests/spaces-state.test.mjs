import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dockviewCss, vendoredFile, VENDORED_CSS } from '../scripts/vendor-dockview-css.mjs';

import { LAYOUT_REV, closedPanels, isVisible, layoutPanelIds, layoutUsable, missingPanels, parseLayouts, parseSpacesState, putLayout, samePanels, sideWidths, stringifyLayouts, stringifySpacesState, withGaps } from '../src/app/lite/spaces-state.ts';

const DEFS = [
    { id: 'browse', title: 'Browse', icon: '', panels: ['library'] },
    { id: 'annotate', title: 'Annotate', icon: '', panels: ['editor'] },
    { id: 'embeddings', title: 'Embeddings', icon: '', panels: ['embeddings'], optional: true },
];
const layout = (...ids) => ({ grid: { root: {}, width: 1, height: 1, orientation: 'HORIZONTAL' }, panels: Object.fromEntries(ids.map((id) => [id, { id }])) });

test('parseSpacesState: missing, broken or foreign text gives the empty state', () => {
    for (const text of [null, '', '{', '[]', '{"version":2,"active":"browse"}']) {
        assert.deepEqual(parseSpacesState(text, DEFS, 'annotate'), { version: 1, layoutRev: LAYOUT_REV, active: 'annotate', spaces: {} });
    }
});

test('parseSpacesState: keeps known spaces, valid layouts and availability; drops the rest', () => {
    const text = JSON.stringify({
        version: 1, layoutRev: LAYOUT_REV, active: 'embeddings',
        spaces: {
            browse: { layout: layout('library') },
            embeddings: { layout: 'nonsense', available: true },
            gone: { layout: layout('x') },
        },
    });
    const s = parseSpacesState(text, DEFS, 'annotate');
    assert.equal(s.active, 'embeddings');
    assert.deepEqual(Object.keys(s.spaces).sort(), ['browse', 'embeddings']);
    assert.deepEqual(layoutPanelIds(s.spaces.browse.layout), ['library']);
    assert.equal(s.spaces.embeddings.layout, null);
    assert.equal(s.spaces.embeddings.available, true);
});

test('parseSpacesState: an unknown active space falls back', () => {
    assert.equal(parseSpacesState('{"version":1,"active":"nope","spaces":{}}', DEFS, 'annotate').active, 'annotate');
});

test('stringify → parse round trip', () => {
    const s = { version: 1, layoutRev: LAYOUT_REV, active: 'browse', spaces: { browse: { layout: layout('library'), hidden: { 2: 'left' } }, embeddings: { layout: null, available: true } } };
    assert.deepEqual(parseSpacesState(stringifySpacesState(s), DEFS, 'annotate'), s);
});

test('layoutUsable: only panels of this space, each entry matching its key', () => {
    const own = new Set(['library']);
    assert.equal(layoutUsable(layout('library'), own), true);
    assert.equal(layoutUsable(layout('library', 'editor'), own), false, 'editor belongs to another space');
    assert.equal(layoutUsable(layout('old-panel'), own), false);
    assert.equal(layoutUsable(layout(), own), false);
    const renamed = layout('library');
    renamed.panels.library.id = 'editor';   // dockview would restore the editor here
    assert.equal(layoutUsable(renamed, own), false);
    const otherComponent = layout('library');
    otherComponent.panels.library.contentComponent = 'editor';
    assert.equal(layoutUsable(otherComponent, own), false);
    assert.equal(layoutUsable({ grid: {}, panels: { library: null } }, own), false);
});

test('isVisible: optional spaces only once made available', () => {
    const s = parseSpacesState(null, DEFS, 'annotate');
    assert.equal(isVisible(DEFS[0], s), true);
    assert.equal(isVisible(DEFS[2], s), false);
    s.spaces.embeddings = { layout: null, available: true };
    assert.equal(isVisible(DEFS[2], s), true);
});

test('vendored dockview stylesheet is the installed one, with its licence', () => {
    const d = dockviewCss();
    const file = fs.readFileSync(VENDORED_CSS, 'utf8');
    assert.ok(file === vendoredFile(d), 'run node scripts/vendor-dockview-css.mjs after updating dockview-core');
    assert.match(file, /Permission is hereby granted/);
});

test('layoutUsable: a layout without the main panel is not used; others may be missing', () => {
    const own = new Set(['lib-recordings', 'lib-fields', 'lib-map']);
    assert.equal(layoutUsable(layout('lib-fields', 'lib-map'), own), false);
    assert.equal(layoutUsable(layout('lib-recordings', 'lib-fields'), own), true);
});

test('missingPanels: a panel added by an update is placed, a closed or on-demand one is not', () => {
    const def = { id: 'a', title: 'A', icon: '', panels: ['editor', 'labels', 'new', 'upload'], onDemand: ['upload'] };
    assert.deepEqual(missingPanels(def, new Set(['editor', 'labels'])), ['new']);
    assert.deepEqual(missingPanels(def, new Set(['editor']), ['labels']), ['new']);
    assert.deepEqual(missingPanels(def, new Set(['editor', 'labels', 'new'])), []);
});

test('parseSpacesState: keeps the folded panels of a space, drops anything else', () => {
    const text = JSON.stringify({ version: 1, layoutRev: LAYOUT_REV, active: 'browse', spaces: {
        browse: { layout: null, collapsed: ['analyse', 3, null, 'species'] },
        library: { layout: null, collapsed: 'analyse' },
    } });
    const st = parseSpacesState(text, DEFS, 'browse');
    assert.deepEqual(st.spaces.browse.collapsed, ['analyse', 'species']);
    assert.equal(st.spaces.library?.collapsed, undefined);
});

test('parseSpacesState: a layout of an older generation gives way to the new standard one, the spaces stay', () => {
    const text = JSON.stringify({ version: 1, active: 'browse', spaces: { browse: { layout: layout('library'), collapsed: ['x'], hidden: { 1: 'left' } }, embeddings: { layout: null, available: true } } });
    const s = parseSpacesState(text, DEFS, 'annotate');
    assert.deepEqual(s.spaces, { browse: { layout: null }, embeddings: { layout: null, available: true } });
    assert.equal(s.active, 'browse');
});

test('sideWidths: side columns keep their width while the main panel has 45 %, then shrink evenly', () => {
    assert.deepEqual(sideWidths([260, 360], 1920), [260, 360]);
    assert.deepEqual(sideWidths([260, 360], 1366), [260, 360]);
    const [a, b] = sideWidths([260, 360], 900);
    assert.ok(a + b <= 496 && Math.abs(a / b - 260 / 360) < 0.01, `${a} ${b}`);
    assert.deepEqual(sideWidths([], 900), []);
});

test('withGaps: sizes stored without the gaps get them back, complete ones stay', () => {
    const layout = { grid: { width: 1920, height: 996, orientation: 'HORIZONTAL', root: { type: 'branch', size: 996, data: [
        { type: 'leaf', size: 240 }, { type: 'leaf', size: 1322 }, { type: 'branch', size: 350, data: [{ type: 'leaf', size: 962 }, { type: 'leaf', size: 30 }] },
    ] } } };
    const once = withGaps(layout, 4);
    const sizes = (l) => l.grid.root.data.map((c) => c.size);
    assert.equal(Math.round(sizes(once).reduce((a, b) => a + b, 0)), 1920);
    assert.equal(Math.round(sizes(once)[0]), 243);
    assert.deepEqual(once.grid.root.data[2].data.map((c) => c.size), [964, 32]);
    assert.deepEqual(withGaps(once, 4), once);
    assert.equal(sizes(layout)[0], 240, 'the stored layout itself is not changed');
    // a hidden column does not count
    layout.grid.root.data[0].visible = false; layout.grid.root.data[1].size = 1566;
    assert.deepEqual(sizes(withGaps(layout, 4)), [240, 1568, 352]);
});

test('closed panels: kept with the space, may be missing from its layout', () => {
    const def = { id: 'x', title: 'X', icon: '', panels: ['main', 'a', 'b', 'later'], onDemand: ['later'] };
    assert.deepEqual(closedPanels(def, new Set(['main', 'a'])), ['b']);                         // on demand, never shown: not closed
    assert.deepEqual(closedPanels(def, new Set(['main', 'a']), ['later']), ['b', 'later']);
    const layout = { grid: { root: { type: 'branch' } }, panels: { main: {}, a: {} } };
    const state = parseSpacesState(stringifySpacesState({ version: 1, layoutRev: LAYOUT_REV, active: 'x', spaces: { x: { layout, closed: ['b'] } } }), [def], 'x');
    assert.deepEqual(state.spaces.x.closed, ['b']);
});

test('saved layouts: per page and name, replaced and sorted, damaged ones dropped', () => {
    const layout = { grid: { root: { type: 'branch' } }, panels: { main: {} } };
    let l = putLayout([], { name: 'Wide', space: 'browse', state: { layout } });
    l = putLayout(l, { name: 'Audio', space: 'browse', state: { layout } });
    l = putLayout(l, { name: 'Wide', space: 'annotate', state: { layout } });
    l = putLayout(l, { name: 'Wide', space: 'browse', state: { layout, collapsed: ['a'] } });
    assert.deepEqual(l.map((x) => `${x.space}/${x.name}`).sort(), ['annotate/Wide', 'browse/Audio', 'browse/Wide']);
    assert.deepEqual(parseLayouts(stringifyLayouts(l)), l);
    assert.deepEqual(parseLayouts('{"layoutRev":2,"layouts":[{"name":"x","space":"browse","state":{}}]}'), []);
    assert.deepEqual(parseLayouts('nonsense'), []);
});

test('a panel closed while another fills the space is a change of the layout', () => {
    const layout = { panels: { a: {}, b: {} } };
    assert.ok(samePanels(layout, ['b', 'a']));
    assert.ok(!samePanels(layout, ['a']) && !samePanels(layout, ['a', 'c']) && !samePanels(null, ['a']));
});
