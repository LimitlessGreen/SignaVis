import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareRows } from '../src/ui/panels/label-grid.ts';

const order = (rows, dir) => [...rows].sort((a, b) => compareRows(a, b, dir)).map((r) => r.id);

test('sort: empty keys last in both directions, ties by start (also equal infinities)', () => {
    const rows = [
        { id: 'a', k: NaN, s: 8 }, { id: 'b', k: 3, s: 5 }, { id: 'c', k: NaN, s: 2 }, { id: 'd', k: 1, s: 9 },
    ];
    assert.deepEqual(order(rows, 1), ['d', 'b', 'c', 'a']);
    assert.deepEqual(order(rows, -1), ['b', 'd', 'c', 'a']);
    const inf = [{ id: 'x', k: -Infinity, s: 8 }, { id: 'y', k: -Infinity, s: 2 }];
    assert.deepEqual(order(inf, 1), ['y', 'x']);
});
