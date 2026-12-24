import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LabelStore, labelsToStore, type LabelChange } from '../src/app/labeling/label-store.ts';

type L = { id: string; name?: string };

function setup(freeze = true) {
    const s = new LabelStore<L>({ freeze });
    const changes: LabelChange[] = [];
    s.subscribe((c) => changes.push(c));
    return { s, changes };
}

test('load and clear set labels and owner together', () => {
    const { s, changes } = setup();
    s.load([{ id: 'a' }], 'rec1');
    assert.equal(s.entryId, 'rec1');
    assert.deepEqual(s.labels.map((l) => l.id), ['a']);
    s.clear();
    assert.equal(s.entryId, null);
    assert.equal(s.size, 0);
    s.clear('rec2');
    assert.equal(s.entryId, 'rec2');
    assert.deepEqual(changes.map((c) => c.kind), ['load', 'clear', 'clear']);
});

test('load copies the input array', () => {
    const { s } = setup();
    const src = [{ id: 'a' }];
    s.load(src, null);
    src.push({ id: 'b' });
    assert.equal(s.size, 1);
});

test('claim changes the owner without notifying', () => {
    const { s, changes } = setup();
    s.claim('rec');
    assert.equal(s.entryId, 'rec');
    assert.equal(changes.length, 0);
});

test('add, update, patch, remove swap in a new array and report ids', () => {
    const { s, changes } = setup();
    s.add([{ id: 'a' }, { id: 'b' }]);
    const before = s.labels;
    assert.deepEqual(s.update(['b', 'zz'], (l) => ({ ...l, name: 'x' })).map((l) => l.id), ['b']);
    assert.notEqual(s.labels, before);
    assert.equal(before[1].name, undefined, 'old array untouched');
    assert.equal(s.patch('a', { name: 'y' })?.name, 'y');
    assert.equal(s.patch('nope', { name: 'y' }), undefined);
    assert.deepEqual(s.remove('a').map((l) => l.id), ['a']);
    assert.deepEqual(s.remove((l) => l.name === 'x').map((l) => l.id), ['b']);
    assert.deepEqual(changes, [
        { kind: 'add', ids: ['a', 'b'] },
        { kind: 'update', ids: ['b'] },
        { kind: 'update', ids: ['a'] },
        { kind: 'remove', ids: ['a'] },
        { kind: 'remove', ids: ['b'] },
    ]);
});

test('no-op changes do not notify', () => {
    const { s, changes } = setup();
    s.add([]);
    s.remove('x');
    s.update('x', (l) => l);
    assert.equal(changes.length, 0);
});

test('frozen arrays reject in-place changes', () => {
    const { s } = setup(true);
    s.add({ id: 'a' });
    assert.throws(() => { (s.labels as L[]).push({ id: 'b' }); }, TypeError);
    const { s: loose } = setup(false);
    loose.add({ id: 'a' });
    assert.doesNotThrow(() => { (loose.labels as L[]).push({ id: 'b' }); });
});

test('changed() notifies touch; a failing listener does not stop the others; unsubscribe works', () => {
    const s = new LabelStore<L>();
    const seen: string[] = [];
    const orig = console.error; console.error = () => {};
    try {
        s.subscribe(() => { throw new Error('boom'); });
        const off = s.subscribe((c) => seen.push(c.kind));
        s.changed();
        off();
        s.changed();
    } finally { console.error = orig; }
    assert.deepEqual(seen, ['touch']);
});

test('meta travels with the change', () => {
    const { s, changes } = setup();
    s.add({ id: 'a' }, { views: ['list'] });
    s.patch('a', { name: 'n' }, { views: [] });
    s.changed({ views: ['player'] });
    s.remove('a');
    assert.deepEqual(changes.map((c) => c.views), [['list'], [], ['player'], undefined]);
});

test('update returns labels in the order of the ids asked for', () => {
    const { s } = setup();
    s.add([{ id: 'a' }, { id: 'b' }]);
    assert.deepEqual(s.update(['b', 'a', 'b'], (l) => ({ ...l, name: 'x' })).map((l) => l.id), ['b', 'a']);
});

test('labels are stored with their own recording only', () => {
    const l = (...ids: string[]) => ids.map((id) => ({ id }));
    const store = (...a: Parameters<typeof labelsToStore>) => { const r = labelsToStore(...a); return r && { labels: r.labels, claim: r.claim }; };
    // the usual case, also when the last label was deleted
    assert.deepEqual(store('b', l('x'), 'b', l('x', 'y')), { labels: l('x'), claim: false });
    assert.deepEqual(store('b', [], 'b', l('x')), { labels: [], claim: false });
    // recording a was slow to load and came in after b had been opened: b keeps what it has
    assert.equal(labelsToStore('a', l('a1', 'a2'), 'b', l('b1')), null);
    assert.equal(labelsToStore('a', l('a1'), null, null), null);
    // b still loads and something adds a label: added to the stored ones, not in their place
    assert.equal(labelsToStore(null, [], 'b', l('b1')), null);
    assert.deepEqual(store(null, l('n'), 'b', l('b1', 'b2')), { labels: l('b1', 'b2', 'n'), claim: false });
    assert.deepEqual(store(null, l('b1', 'n'), 'b', l('b1')), { labels: l('b1', 'n'), claim: true });
    assert.deepEqual(store(null, l('n'), 'b', null), { labels: l('n'), claim: true });
});

test('a label drawn and deleted while its recording loads is gone, the stored ones stay', () => {
    const { s } = setup();
    let stored: L[] = [{ id: 'b1' }];
    const save = () => {
        const todo = labelsToStore(s.entryId, s.labels, 'b', stored, s.savedEarly);
        if (!todo) return;
        stored = todo.labels;
        if (todo.claim) s.claim('b'); else s.savedEarly = todo.early;
    };
    s.add({ id: 'n1' }); save();
    s.add({ id: 'n2' }); save();
    assert.deepEqual(stored.map((l) => l.id), ['b1', 'n1', 'n2']);
    s.remove(['n1']); save();
    assert.deepEqual(stored.map((l) => l.id), ['b1', 'n2']);
    s.remove(['n2']); save();
    assert.deepEqual(stored.map((l) => l.id), ['b1']);
    s.load(stored, 'b');
    assert.equal(s.savedEarly.size, 0);
});

test('a recording that is active but still loading does not hold the labels', () => {
    const { s } = setup();
    assert.equal(s.holds(null), false);
    s.load([{ id: 'a' }], 'rec');
    assert.deepEqual([s.holds('rec'), s.holds('other'), s.holds(undefined)], [true, false, false]);
    s.clear();
    assert.equal(s.holds('rec'), false);
});
