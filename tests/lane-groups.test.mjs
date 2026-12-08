// Read-only 'lanes' display: labels whose names do not fit become group strips.
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupLanes, entryRows } from '../src/domain/laneGroups.ts';

const at = (n, start = 0, len = 3) => Array.from({ length: n }, (_, i) => ({ id: `${start}-${i}`, start, end: start + len, sp: `s${i}`, confidence: 0.1 + i / 100 }));
const group = (labels, pps) => groupLanes(labels, 130, pps, (l) => l.sp);

test('labels whose names fit are not grouped', () => {
    assert.equal(group([...at(9), ...at(3, 3)], 100).groups.length, 0);
});

test('more species at once than fit become one group, best first; the next window stays', () => {
    const { groups, grouped } = group([...at(12), ...at(3, 3)], 100);
    assert.equal(groups.length, 1);
    assert.deepEqual([groups[0].start, groups[0].end], [0, 3]);
    assert.deepEqual(groups[0].members.slice(0, 2).map((m) => m.sp), ['s11', 's10']);
    assert.equal(grouped.has('3-0'), false);
});

test('zoomed out, neighbouring windows come together in groups wide enough for a name', () => {
    const { groups } = group(Array.from({ length: 20 }, (_, i) => at(2, i * 3)).flat(), 10);
    assert.equal(groups.length, 5);
    for (const g of groups) assert.ok((g.end - g.start) * 10 >= 110);
});

test('a species is listed once, with its best label', () => {
    const { groups } = group([{ id: 'a', start: 0, end: 3, sp: 'x', confidence: 0.4 }, { id: 'b', start: 3, end: 6, sp: 'x', confidence: 0.9 }], 10);
    assert.deepEqual(groups.map((g) => g.members.map((m) => m.id)), [['b']]);
});

test('overlapping windows do not end up in one group over the whole recording', () => {
    const labels = Array.from({ length: 40 }, (_, i) => at(12, i * 1.5).map((l) => ({ ...l }))).flat();
    const { groups, grouped } = group(labels, 100);
    assert.equal(grouped.size, labels.length);
    assert.ok(groups.length >= 15);
    assert.ok(groups.every((g) => g.members.length === 12));
});

test('a long label is listed in every group it runs through', () => {
    const { groups } = group([{ id: 'long', start: 0, end: 60, sp: 'x', confidence: 0.5 }, ...Array.from({ length: 20 }, (_, i) => at(1, i * 3)).flat()], 10);
    assert.ok(groups.length > 1 && groups.every((g) => g.members.some((m) => m.id === 'long')));
});

test('a single narrow label stays a label', () => {
    assert.equal(group(at(1), 5).groups.length, 0);
});

test('a strip names as many species as fit in its rows, with room for the rest as +N', () => {
    assert.deepEqual(entryRows([100, 100, 100], 300, 30), [3]);
    assert.deepEqual(entryRows([100, 100, 100], 299, 30), [2, 1]);
    assert.deepEqual(entryRows(Array(9).fill(100), 210, 30), [2, 2, 1]);
    assert.deepEqual(entryRows(Array(9).fill(100), 80, 30), [1, 1, 1]);
    assert.deepEqual(entryRows(Array(9).fill(100), 210, 30, 1), [1]);
});
