// 'lanes' label display: many labels at once stay apart, windows of one species share a lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutLanes } from '../src/domain/laneLayout.ts';

const bySpecies = (l) => l.sp ?? null;
const at = (n, start = 0) => Array.from({ length: n }, (_, i) => ({ id: `${start}-${i}`, start, end: start + 3, sp: `s${i}` }));

test('few labels keep full strips with names', () => {
    const { places } = layoutLanes(at(8), 150, bySpecies);
    for (const p of places.values()) { assert.equal(p.thin, false); assert.ok(p.height >= 12); }
    assert.equal(places.get('0-1').top, 20);
});

for (const n of [11, 20, 43, 49, 50, 120]) {
    test(`${n} labels at once: none covers another, all within the space`, () => {
        const places = [...layoutLanes(at(n), 150, bySpecies).places.values()].sort((a, b) => a.top - b.top);
        assert.equal(new Set(places.map((p) => p.top)).size, n);
        for (let i = 1; i < n; i++) assert.ok(places[i].top >= places[i - 1].top + places[i - 1].height);
        assert.ok(places[n - 1].top + places[n - 1].height <= 150);
        assert.ok(places.every((p) => p.thin));
    });
}

test('a busy moment does not squeeze the rest of the recording', () => {
    const { places } = layoutLanes([...at(30), ...at(2, 3)], 150, bySpecies);
    assert.equal(places.get('0-0').thin, true);
    assert.equal(places.get('3-0').thin, false);
    assert.equal(places.get('3-1').height, 16);
});

test('overlapping windows of one species share a lane, the first on top', () => {
    const labels = Array.from({ length: 25 }, (_, i) => ['a', 'b'].map((sp) => ({ id: `${sp}${i}`, start: i / 10, end: i / 10 + 3, sp }))).flat();
    const { places, maxLanes } = layoutLanes(labels, 150, bySpecies);
    assert.equal(maxLanes, 2);
    assert.equal(places.get('a0').follows, false);
    assert.equal(places.get('a1').follows, true);
    assert.ok(places.get('a0').z > places.get('a1').z);
    assert.notEqual(places.get('a0').lane, places.get('b0').lane);
});

test('without a group each overlapping label gets its own lane', () => {
    assert.equal(layoutLanes([{ id: 'x', start: 0, end: 3 }, { id: 'y', start: 1, end: 4 }], 150).maxLanes, 2);
});

test('a window that ends inside another one of its species gets its own lane', () => {
    const { places } = layoutLanes([{ id: 'long', start: 0, end: 10, sp: 'a' }, { id: 'short', start: 2, end: 3, sp: 'a' },
        { id: 'next', start: 8, end: 12, sp: 'a' }], 150, bySpecies);
    assert.notEqual(places.get('short').lane, places.get('long').lane);   // else 3–8 s of the long one is hidden
    assert.equal(places.get('short').run, false);
    assert.equal(places.get('next').lane, places.get('long').lane);
    // Same end: nothing of the earlier one is hidden
    const same = layoutLanes([{ id: 'x', start: 0, end: 3, sp: 'a' }, { id: 'y', start: 1, end: 3, sp: 'a' }], 150, bySpecies);
    assert.equal(same.maxLanes, 1);
});
