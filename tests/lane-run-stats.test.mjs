// Overlapping windows of one species (BirdNET with segment overlap) share a lane as a run.
// Each window gets the strip from its start to the next window's start with its own
// confidence, the part shared with the window before is marked, and the tooltip lists all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { layoutLanes, runStats } from '../src/domain/laneLayout.ts';

const pipits = [[2.3, 0.45], [4.6, 0.94], [6.9, 0.91], [9.2, 0.73], [11.5, 0.94]]
    .map(([start, confidence], i) => ({ id: `p${i}`, start, end: start + 3, label: 'Tree Pipit', confidence }));
const near = (a, b) => a != null && Math.abs(a - b) < 1e-9;

test('each window of a run knows its slice and its overlap with the one before', () => {
    const { places } = layoutLanes(pipits, 200, () => 'Tree Pipit');
    const { windows } = runStats(pipits, places);
    assert.equal(windows.get('p0').prevEnd, null);
    assert.ok(near(windows.get('p0').nextStart, 4.6));
    assert.ok(near(windows.get('p1').prevEnd, 5.3));   // 4.6–5.3 shared with the first
    assert.ok(near(windows.get('p1').nextStart, 6.9));
    assert.ok(near(windows.get('p4').prevEnd, 12.2));
    assert.equal(windows.get('p4').nextStart, null);  // the last keeps its whole span
});

test('the tooltip of a run lists every window with its confidence', () => {
    const { places } = layoutLanes(pipits, 200, () => 'Tree Pipit');
    const { runs } = runStats(pipits, places);
    assert.equal(runs.size, 1);
    const [s] = runs.values();
    assert.equal(s.best, 94);
    const lines = s.title.split('\n');
    assert.equal(lines[0], 'Tree Pipit – 5 overlapping windows, best 94 %');
    assert.deepEqual(lines.slice(1).map((l) => l.split('  ')[1]), ['45 %', '94 %', '91 %', '73 %', '94 %']);
});

test('windows that only touch are no run', () => {
    const touching = [0, 3, 6].map((start, i) => ({ id: `t${i}`, start, end: start + 3, label: 'Tree Pipit', confidence: 0.5 }));
    const { places } = layoutLanes(touching, 200, () => 'Tree Pipit');
    const { runs, windows } = runStats(touching, places);
    assert.equal(runs.size + windows.size, 0);
});

test('a run without confidences has no best value', () => {
    const plain = pipits.map(({ confidence, ...l }) => l);
    const { places } = layoutLanes(plain, 200, () => 'Tree Pipit');
    const [s] = runStats(plain, places).runs.values();
    assert.equal(s.best, null);
    assert.equal(s.title.split('\n')[0], 'Tree Pipit – 5 overlapping windows');
});

test('later windows of a run keep their confidence visible, only the name is hidden', () => {
    const scss = readFileSync(new URL('../src/styles/components/_spectrogram-labels.scss', import.meta.url), 'utf8');
    const run = scss.slice(scss.indexOf('.lane-run {'), scss.indexOf('/* More lanes than names fit'));
    assert.doesNotMatch(run, /\.spectrogram-label-text \{ visibility: hidden; \}/);
    assert.match(run, /:not\(\.lane-run-name\)[^{]*\.spectrogram-label-name \{ display: none; \}/);
    assert.match(run, /background-size: var\(--run-ov, 0px\) 100%/);
});

// Review follow-ups (PR #234)
import { SpectrogramLabelLayer as Annotations } from '../src/domain/annotations.ts';

const fakeEl = (id, cls, { left = 0, width = 300, vis = null, title = '' } = {}) => {
    const classes = new Set(cls);
    const props = new Map(vis != null ? [['--run-vis', `${vis}px`]] : []);
    return {
        dataset: { id, ownTitle: `${id} own` }, title, offsetWidth: width,
        style: { left: `${left}px`, width: `${width}px`, getPropertyValue: (k) => props.get(k) ?? '' },
        classList: { contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
        setAttribute(k, v) { this[k] = v; }, has: (c) => classes.has(c),
    };
};

test('the name goes to the first window whose slice is in view, not its full span', () => {
    const a = Object.create(Annotations.prototype);
    a._lanes = new Map(['p0', 'p1', 'p2'].map((id) => [id, { run: true, runId: 'p0' }]));
    a._runStats = new Map([['p0', { best: 94, title: 'run' }]]);
    // 100 px/s, windows at 2.3, 4.6, 6.9 s: the first one's slice ends at 460 px, its span at 530
    const els = [fakeEl('p0', ['spectrogram-label-region--lane'], { left: 230, vis: 230 }),
        fakeEl('p1', ['spectrogram-label-region--lane'], { left: 460, vis: 230 }),
        fakeEl('p2', ['spectrogram-label-region--lane'], { left: 690 })];
    a._nameRuns(els, 465 - 60 + 1);
    assert.deepEqual(els.map((e) => e.has('lane-run-name')), [false, true, false]);
});

test('a window that left its run gets its own tooltip back', () => {
    const a = Object.create(Annotations.prototype);
    a._lanes = new Map([['a', { run: false }]]);
    a._runStats = new Map();
    const el = fakeEl('a', ['spectrogram-label-region--lane'], { title: 'Tree Pipit – 2 overlapping windows, best 90 %' });
    a._nameRuns([el], 0);
    assert.equal(el.title, 'a own');
});

test('a selected name holder gets the full text width after the slice rule', () => {
    const scss = readFileSync(new URL('../src/styles/components/_spectrogram-labels.scss', import.meta.url), 'utf8');
    const slice = scss.indexOf('width: calc(var(--run-vis, 100%) - var(--label-text-dx, 0px))');
    const full = scss.indexOf('&.lane-run-name.selected, &.lane-run-name.focused');
    assert.ok(slice > 0 && full > slice);
});

test('selecting or hovering a window places the names of its run anew', () => {
    const a = Object.create(Annotations.prototype);
    const handlers = {}, order = [];
    a.player = { on: (k, f) => { handlers[k] = f; return () => {}; } };
    a._unsubs = [];
    a._runWindows = new Map([['p0', {}]]);
    a._needsElement = () => false;
    a._updateSelectedVisual = () => order.push('selected');
    a._updateFocusedVisual = () => order.push('focused');
    a._pinTexts = (sel) => order.push(sel);
    a._subscribePlayerEvents();
    handlers.labelfocus({ detail: { id: 'p0', interaction: 'click' } });
    handlers.labelfocus({ detail: { id: 'p0' } });
    const runs = '.spectrogram-label-region.lane-run';
    assert.deepEqual(order, ['selected', runs, 'focused', runs]);
    a._runWindows.clear();
    handlers.labelfocus({ detail: { id: null } });
    assert.deepEqual(order.slice(4), ['focused'], 'without runs nothing is measured');
});
