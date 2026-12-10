// Overlapping windows of one species (BirdNET with segment overlap) read as one strip:
// the name carries the best confidence and the tooltip lists every window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutLanes, runStats } from '../src/domain/laneLayout.ts';

const pipits = [[2.3, 0.45], [4.6, 0.94], [6.9, 0.91], [9.2, 0.73], [11.5, 0.94]]
    .map(([start, confidence], i) => ({ id: `p${i}`, start, end: start + 3, label: 'Tree Pipit', confidence }));

test('a run of overlapping windows reports its best confidence and every window', () => {
    const { places } = layoutLanes(pipits, 200, () => 'Tree Pipit');
    const stats = runStats(pipits, places);
    assert.equal(stats.size, 1);
    const [s] = stats.values();
    assert.equal(s.best, 94);
    const lines = s.title.split('\n');
    assert.equal(lines[0], 'Tree Pipit – 5 overlapping windows, best 94 %');
    assert.equal(lines.length, 6);
    assert.equal(lines[1], '2.30–5.30 s  45 %');
});

test('windows that only touch are no run', () => {
    const touching = [0, 3, 6].map((start, i) => ({ id: `t${i}`, start, end: start + 3, label: 'Tree Pipit', confidence: 0.5 }));
    const { places } = layoutLanes(touching, 200, () => 'Tree Pipit');
    assert.equal(runStats(touching, places).size, 0);
});

test('a run without confidences has no best value', () => {
    const plain = pipits.map(({ confidence, ...l }) => l);
    const { places } = layoutLanes(plain, 200, () => 'Tree Pipit');
    const [s] = runStats(plain, places).values();
    assert.equal(s.best, null);
    assert.equal(s.title.split('\n')[0], 'Tree Pipit – 5 overlapping windows');
});
