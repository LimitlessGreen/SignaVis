import test from 'node:test';
import assert from 'node:assert/strict';
import { wait } from './fixtures/fake-dom.mjs';
const { ReviewView } = await import('../src/ui/panels/review/review-view.ts');

test('when the last run is deleted nothing is left to review, on the tab too', async () => {
    const badge = [], asked = [];
    let runs = [{ id: 1, uid: 'u', kind: 'imported', model: 'CSV', paramsJson: null, recordings: 1, detections: 3, open: 3 }];
    const v = new ReviewView({
        root: () => '/p', viewKey: () => 'k', runs: async () => runs, badge: (n) => badge.push(n),
        species: async (id) => { asked.push(id); return []; }, tiles: async () => [], histogram: async () => [], sample: async () => [], openIds: async () => [],
        frozen() { return this; }, images: async () => [], decide: async () => 0, undo: async () => null, name: (c) => c, open() {},
    });
    await v.refresh();
    assert.deepEqual([badge.at(-1), asked], [3, [1]]);
    runs = [];
    await v.refresh();
    v.shown(); v.shown();
    await wait(0);
    assert.deepEqual([badge.at(-1), asked], [0, [1]]);
});
