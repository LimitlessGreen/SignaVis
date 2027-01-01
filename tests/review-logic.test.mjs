import test from 'node:test';
import assert from 'node:assert/strict';
import { runLabel, tilePad, tileSpan, tileTop, bands, inBand, hitRate, verdict, acceptedLabel, absentLabel, labelRow, tileTime } from '../src/app/review-logic.ts';
import { toRow, detIdOf } from '../src/domain/project/catalogLabels.ts';

test('bands split at the two thresholds, whatever their order', () => {
    const b = bands(0.6, 0.85);
    assert.deepEqual(b.accept, { min: 0.85, max: null });
    assert.ok(inBand(0.85, b.accept) && !inBand(0.85, b.byHand) && inBand(0.6, b.byHand) && inBand(0.59, b.leave));
});

test('hit rate: 47 of 50 is 94 % with about ±6 %, verdicts', () => {
    const r = hitRate(47, 50);
    assert.equal(Math.round(r.p * 100), 94);
    assert.ok(r.lo > 0.83 && r.hi < 0.98, `${r.lo} ${r.hi}`);
    assert.equal(verdict(r), 'accept');
    assert.equal(verdict(hitRate(22, 30)), 'by-hand');
    assert.equal(verdict(hitRate(10, 10)), 'more');
    assert.equal(hitRate(0, 0), null);
});

test('accepted / absent labels look like adopted ones and keep the detection link', () => {
    const d = { id: 42, t0: 3, t1: 6, f0: null, f1: null, score: 0.93, cls: 'Glaucidium passerinum', runUid: 'run-1' };
    const a = acceptedLabel(d, { name: 'Sperlingskauz', note: 'accepted by sample, 94 %' });
    assert.equal(a.setId, 'own');
    assert.equal(a.fullBand, true);
    assert.equal(detIdOf(a.adoptedFrom.id), 42);
    assert.equal(a.adoptedFrom.review, 'accepted by sample, 94 %');
    const row = labelRow(a, 42);
    assert.equal(row.class, 'Glaucidium passerinum');
    assert.equal(row.detectionId, 42);
    assert.equal(toRow(a).detectionId, 42, 'the project store links it the same way');
    assert.equal(labelRow(absentLabel(d, { name: 'x' }), 42).polarity, 'absent');
});

test('tile time uses the recording clock', () => {
    assert.equal(tileTime(Date.UTC(2026, 2, 15, 20, 0), 60, 0), '15 Mar 21:00');
    assert.equal(tileTime(null, null), '');
});

test('planDecision: accept replaces an absent copy, reject replaces the accepted label, undo restores', async () => {
    const { planDecision } = await import('../src/app/review-logic.ts');
    const det = (id, review = null) => ({ id, recordingId: 10 + id, review, t0: 0, t1: 3, f0: null, f1: null, score: 0.9, cls: 'A b', runUid: 'r' });
    const existing = [[11, { uid: 'abs1', polarity: 'absent', detectionId: 1 }], [12, { uid: 'pre2', polarity: 'present', detectionId: 2 }]];
    const acc = planDecision([det(1, 'rejected'), det(2)], 'accepted', existing, { name: 'A' });
    assert.deepEqual(acc.remove, ['abs1']);
    assert.equal(acc.add.length, 1, 'det 2 is accepted already');
    assert.deepEqual(acc.add[0][0], 11);
    assert.deepEqual(acc.reviews, [[1, null]]);
    assert.deepEqual(acc.undo.reviews, [[1, 'rejected']]);
    assert.deepEqual(acc.undo.remove, [acc.add[0][1].uid]);
    assert.deepEqual(acc.undo.add.map(([, r]) => r.uid), ['abs1']);

    const rej = planDecision([det(2)], 'rejected', existing, { name: 'A' });
    assert.deepEqual(rej.remove, ['pre2']);
    assert.equal(rej.add[0][1].polarity, 'absent');
    assert.deepEqual(rej.reviews, [[2, 'rejected']]);

    const open = planDecision([det(1, 'rejected')], 'open', existing, { name: 'A' });
    assert.deepEqual([open.remove, open.add.length, open.reviews], [['abs1'], 0, [[1, null]]]);
});

test('tile pictures end above the boxes, windows without a range at 12 kHz', () => {
    assert.equal(tileTop([{ f1: null }, { f1: 3000 }]), 12_000);
    assert.equal(tileTop([{ f1: 2800 }, { f1: 1700 }]), 5000);
    assert.equal(tileTop([{ f1: 600 }]), 2000);
    assert.equal(tileTop([{ f1: 60_000 }]), 96_000);
    assert.equal(tileTop([...Array(19).fill({ f1: 2800 }), { f1: 9000 }]), 5000);
    assert.equal(tileTop([]), 12_000);
});

test('runs are named by model and the setting that tells them apart', () => {
    const l = (model, p) => runLabel({ model, paramsJson: p && JSON.stringify(p) });
    assert.equal(l('BirdNET+ V3.0 Global 10K', { minConfidence: 0.25 }), 'BirdNET+ V3.0 ≥ 0.25');
    assert.equal(l('Energy detector: Boat', { params: { snrDb: 6, levelDb: null } }), 'Energy detector: Boat · 6 dB');
    assert.equal(l('Amplitude detector: Boat', { params: { snrDb: 6, levelDb: -50 } }), 'Amplitude detector: Boat · -50 dB');
    assert.equal(l('Template: Owl', { minScore: 0.5 }), 'Template: Owl ≥ 0.5');
    assert.equal(l('X', null), 'X');
});

test('short calls are shown with their surroundings, windows as they are', () => {
    const total = (dur) => { const p = tilePad({ t0: 0, t1: dur, f1: 4000 }); return Number((dur + 2 * p).toFixed(3)); };
    assert.deepEqual([0.005, 0.08, 0.5, 3].map(total), [0.06, 0.96, 1, 4.5]);
    assert.equal(tilePad({ t0: 0, t1: 3, f1: null }), 0);
    const s = tileSpan({ t0: 0.1, t1: 0.6, f1: 4000 });
    assert.ok(s.t0 === 0 && Math.abs(s.t1 - 0.85) < 1e-9, 'not before the start of the recording');
});

test('labels made from moved finds get the name and keep what the user did to them', async () => {
    const { planRename } = await import('../src/app/review-logic.ts');
    const row = (uid, detectionId, cls, polarity = 'present') => [5, { uid, detectionId, class: cls, polarity, t0: 1.2, t1: 1.6, extraJson: JSON.stringify({ id: uid, start: 1.2, label: cls, scientificName: cls, commonName: 'x', tags: { Behaviour: 'duet' } }) }];
    const rows = [row('a', 1, 'Group 1'), row('b', 2, 'Strix aluco'), row('c', 3, 'Group 1', 'absent')];
    const p = planRename([[1, 'Group 1'], [2, 'Group 1'], [3, 'Group 1']], rows, 'Turdus merula', 'Blackbird');
    assert.deepEqual([p.remove, p.undo.remove, p.undo.add], [['a'], ['a'], [rows[0]]], 'not the one named by hand, not "not here"');
    const [[rec, r]] = p.add;
    assert.deepEqual([rec, r.uid, r.class, r.t0, r.detectionId], [5, 'a', 'Turdus merula', 1.2, 1]);
    assert.deepEqual(JSON.parse(r.extraJson), { id: 'a', start: 1.2, label: 'Blackbird', scientificName: 'Turdus merula', tags: { Behaviour: 'duet' } });
});
