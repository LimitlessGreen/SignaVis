import test from 'node:test';
import assert from 'node:assert/strict';
import { ReviewUndo } from '../src/app/review-undo.ts';

const make = (o = {}) => new ReviewUndo({ ready: async () => true, refresh: async () => {}, ...o });

test('newest first; what its toast took back is skipped; the ids tell what it was about', async () => {
    const did = [], u = make();
    u.add([1], async () => did.push(1));
    const two = u.add([2, 3], async () => did.push(2));
    await two.run();
    assert.deepEqual(await u.undo(), [1]);
    assert.equal(await u.undo(), null);
    assert.deepEqual(did, [2, 1]);
});

test('an undo that failed can be tried again; the one before it has to wait', async () => {
    let fail = true;
    const did = [], u = make();
    u.add([1], async () => did.push(1));
    u.add([2], async () => { if (fail) throw new Error('disk full'); did.push(2); });
    await assert.rejects(u.undo(), /disk full/);
    fail = false;
    assert.deepEqual(await u.undo(), [2]);
    assert.deepEqual(await u.undo(), [1]);
    assert.deepEqual(did, [2, 1]);
});

test('asked for twice at once it runs once; a refresh that fails does not run it again', async () => {
    let n = 0;
    const u = make({ refresh: async () => { throw new Error('gone'); } });
    const warn = console.warn;
    console.warn = () => {};
    const s = u.add([1], async () => { n++; });
    await Promise.all([s.run(), s.run(), u.undo()]);
    await s.run();
    console.warn = warn;
    assert.equal(n, 1);
});

test('unsaved changes in the editor: nothing is written and the step stays', async () => {
    let ready = false, n = 0;
    const u = make({ ready: async () => ready });
    u.add([1], async () => { n++; });
    assert.deepEqual(await u.undo(), []);
    assert.equal(n, 0);
    ready = true;
    assert.deepEqual(await u.undo(), [1]);
});

test('several changes are one step; after a failure it goes on where it stopped', async () => {
    let fail = true, step = null;
    const did = [], u = make();
    u.add([9], async () => did.push(9));
    await u.together(async () => {
        u.add([1, 2], async () => { if (fail) throw new Error('busy'); did.push('open'); });
        u.add([1, 2, 3], async () => did.push('move'));
    }, (s) => { step = s; });
    await assert.rejects(u.undo(), /busy/);
    fail = false;
    assert.deepEqual(await u.undo(), [1, 2, 3]);
    await step.run();
    assert.deepEqual(did, ['move', 'open']);
    assert.deepEqual(await u.undo(), [9]);
});

test('a change that fails half way can be taken back', async () => {
    const did = [], u = make();
    await assert.rejects(u.together(async () => { u.add([1], async () => did.push(1)); throw new Error('no'); }, () => {}), /no/);
    assert.deepEqual(await u.undo(), [1]);
    await u.together(async () => {}, () => assert.fail('nothing to take back'));
    assert.equal(await u.undo(), null);
});

test('a step made of parts pushes out no more than one', async () => {
    const did = [], u = make();
    for (let i = 0; i < 99; i++) u.add([i], async () => did.push(i));
    await u.together(async () => { u.add([200], async () => {}); u.add([201], async () => {}); }, () => {});
    for (let i = 0; i < 100; i++) await u.undo();
    assert.deepEqual([did.length, did.at(-1), await u.undo()], [99, 0, null]);
});

test('steps of a deleted run are gone, from the toast too', async () => {
    const did = [], u = make();
    u.add([1], async () => did.push(1), 7);
    const gone = u.add([2], async () => did.push(2), 8);
    await u.together(async () => { u.add([3], async () => did.push(3), 8); }, () => {});
    u.forgetRun(8);
    await gone.run();
    assert.deepEqual([await u.undo(), await u.undo(), did], [[1], null, [1]]);
});
