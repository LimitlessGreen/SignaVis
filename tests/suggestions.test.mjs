import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSuggestions, reviewProgress, nextOpen, setReview, openAtLeast, openBelow } from '../src/app/suggestions.ts';

const d = (id, sp, start, confidence, o = {}) => ({ id, origin: 'BirdNET', label: sp, scientificName: sp, start, end: start + 3, confidence, ...o });
const dets = [
    d('a1', 'Glaucidium passerinum', 0, 0.6), d('a2', 'Glaucidium passerinum', 3, 0.71), d('a3', 'Glaucidium passerinum', 6, 0.5),
    d('a4', 'Glaucidium passerinum', 12, 0.9),
    d('b1', 'Aegolius funereus', 30, 0.44),
    d('c1', 'Turdus merula', 40, 0.2, { review: 'rejected' }),
];

test('adjacent windows of one species become one call run', () => {
    const g = buildSuggestions(dets).find((x) => x.scientificName === 'Glaucidium passerinum');
    assert.equal(g.windows, 4);
    assert.deepEqual(g.suggestions.map((s) => [s.start, s.end, s.windows.length, s.confidence]), [[12, 15, 1, 0.9], [0, 9, 3, 0.71]]);
});

test('join off keeps every window', () => {
    assert.equal(buildSuggestions(dets, { join: false })[0].suggestions.length, 4);
});

test('states: adopted id accepts the run, review on detection', () => {
    const gs = buildSuggestions(dets, { adoptedIds: new Set(['a2']) });
    const gp = gs.find((x) => x.scientificName === 'Glaucidium passerinum');
    assert.equal(gp.suggestions.find((s) => s.start === 0).state, 'accepted');
    assert.equal(gs.find((x) => x.scientificName === 'Turdus merula').suggestions[0].state, 'rejected');
});

test('a window judged on its own (Review) is not part of the open run around it', () => {
    const [g] = buildSuggestions([d('x', 'A', 0, 0.4), d('y', 'A', 3, 0.75, { review: 'rejected' }), d('z', 'A', 6, 0.6), d('w', 'A', 9, 0.5)]);
    assert.deepEqual(g.suggestions.map((s) => [s.state, s.windows.map((w) => w.id).join()]), [['rejected', 'y'], ['open', 'z,w'], ['open', 'x']]);
    // so accepting what is open at or above a threshold cannot take the rejected window
    assert.equal(openAtLeast(g, 0.7).length, 0);
    // a run judged as a whole, or accepted by its best window, stays one
    const all = setReview({ windows: [d('x', 'A', 0, 0.4), d('y', 'A', 3, 0.75)] }, 'rejected');
    assert.equal(buildSuggestions(all)[0].suggestions.length, 1);
    assert.equal(buildSuggestions([d('x', 'A', 0, 0.4), d('y', 'A', 3, 0.75)], { adoptedIds: new Set(['y']) })[0].suggestions.length, 1);
});

test('unexpected species first, then by best confidence; minConfidence filters', () => {
    const gs = buildSuggestions(dets, { geoScore: (k) => (k === 'aegolius funereus' ? 0.01 : 0.5) });
    assert.deepEqual(gs.map((g) => g.scientificName), ['Aegolius funereus', 'Glaucidium passerinum', 'Turdus merula']);
    assert.equal(buildSuggestions(dets, { minConfidence: 0.3 }).length, 2);
});

test('progress, next open, set review, bulk filters', () => {
    const gs = buildSuggestions(dets);
    assert.deepEqual(reviewProgress(gs), { total: 4, reviewed: 1, windows: 6, byState: { open: 3, accepted: 0, rejected: 1, unsure: 0 } });
    const first = nextOpen(gs);
    assert.equal(first.start, 12);
    assert.equal(nextOpen(gs, first.key).start, 0);
    const marked = setReview(first, 'unsure');
    assert.equal(marked[0].review, 'unsure');
    assert.equal('review' in setReview({ windows: marked }, 'open')[0], false);
    assert.equal(openAtLeast(gs, 0.7).length, 2);
    assert.equal(openBelow(gs, 0.5).length, 1);
});

test('runs that start together have keys of their own, the same every time', () => {
    const list = () => [
        { id: 1, start: 3, end: 6, label: 'A', confidence: 0.9, review: 'rejected' },
        { id: 2, start: 3, end: 6, label: 'A', confidence: 0.8 },
        { id: 3, start: 3, end: 8, label: 'A', confidence: 0.7, review: 'rejected' },
        { id: 4, start: 20, end: 23, label: 'A', confidence: 0.7 },
    ];
    const keys = () => buildSuggestions(list(), { join: false })[0].suggestions.map((s) => s.key);
    assert.equal(new Set(keys()).size, 4);
    assert.deepEqual(keys(), keys());
});
