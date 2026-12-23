import test from 'node:test';
import assert from 'node:assert/strict';
import { CUTS, canName, cleanMinSize, isGroupName, rangeShare, rangeWarning, runCheck, teachers } from '../src/app/lite/looks.ts';
import { endText, makesDetections } from '../src/app/lite/jobs.ts';
import { runLabel } from '../src/app/review-logic.ts';

test('settings of the tasks are within what they take', () => {
    assert.deepEqual(['', '0', '1', '7.6', '99999', 'x'].map(cleanMinSize), [2, 2, 2, 8, 1000, 3]);
    assert.ok(CUTS.every((c, i) => !i || c.cut > CUTS[i - 1].cut), 'strict first');
});

test('windows without a frequency range are warned about', () => {
    assert.equal(rangeShare([]), 1);
    assert.equal(rangeShare([{ f1: 4000 }, { f1: null }, { f1: 0 }, { f1: 5000 }]), 0.5);
    assert.equal(rangeWarning(0.5), null);
    assert.match(rangeWarning(0.2), /no frequency range/);
});

test('labels as examples: calls and recordings per name', () => {
    const l = (cls, recordingId) => ({ class: cls, recordingId });
    assert.deepEqual(teachers([l('B', 1), l('A', 1), l('A', 1), l('A', 2), l('C', 3)]),
        [{ cls: 'A', n: 3, recordings: 2 }, { cls: 'B', n: 1, recordings: 1 }, { cls: 'C', n: 1, recordings: 1 }]);
});

test('how the labels did comes from the run', () => {
    assert.deepEqual(runCheck('{"check":[["A",10,9],["B",4,1],["C",0,0]]}'), { rows: [{ cls: 'A', n: 10, right: 9 }, { cls: 'B', n: 4, right: 1 }], n: 14, right: 10 });
    for (const other of [null, '{}', 'broken', '{"check":"x"}']) assert.equal(runCheck(other), null);
});

test('groups can be named, what a species model said cannot', () => {
    assert.deepEqual(['detector', 'classifier', 'imported', 'inference'].map(canName), [true, true, true, false]);
    assert.ok(isGroupName('Group 03 · 4.1 kHz · 0.3 s') && isGroupName('Not grouped'));
    assert.ok(!isGroupName('Turdus merula') && !isGroupName('Group of frogs'));
});

test('both tasks fill Review and say what they made', () => {
    assert.ok(makesDetections('group') && makesDetections('name'));
    const e = { projectRoot: '', jobId: 1, status: 'done', done: 9, total: 9, skipped: 2, detections: 5, errors: 0, current: null, error: null };
    assert.equal(endText({ ...e, kind: 'group' }), 'Groups: 7 recordings compared, 5 groups, 2 without calls');
    assert.equal(endText({ ...e, kind: 'name', detections: 1 }), 'Names: 7 recordings compared, 1 call named, 2 without calls');
    assert.equal(runLabel({ model: 'Groups: Boat', paramsJson: '{"groups":12,"cut":0.65}' }), 'Groups: Boat · 12 groups');
});
