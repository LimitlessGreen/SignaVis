import test from 'node:test';
import assert from 'node:assert/strict';
import { DELIVER_DEFAULTS as D, RECIPES, cleanDeliver, exportBytes, fieldsFor, fromRecipe, jobOf, lengthText, parseKept, putKept, sizeText } from '../src/app/lite/deliver.ts';

const own = { kind: 'labels' };

test('kept or typed settings become valid ones', () => {
    assert.deepEqual(cleanDeliver(null), D);
    const s = cleanDeliver({ kind: 'x', padS: -2, splitS: 0.2, lowHz: 5000, highHz: 200, sampleRate: 1, name: '  ', peakDb: 5, format: 'mp3' });
    assert.deepEqual([s.kind, s.padS, s.splitS, s.lowHz, s.highHz, s.sampleRate, s.name, s.peakDb, s.format], ['clips', 0, 1, 200, 5000, 4000, D.name, 0, 'pcm16']);
    assert.equal(cleanDeliver({ splitS: 0 }).splitS, 0);
    assert.equal(cleanDeliver({ padS: '' }).padS, 1);
    for (const r of RECIPES) assert.deepEqual(cleanDeliver(fromRecipe(r)), fromRecipe(r), r.id);
});

test('the task holds only what applies to the kind', () => {
    const clips = jobOf({ ...D, filter: 'call', normalize: true, lowHz: 100 }, own, ['Turdus merula'], '/out');
    assert.deepEqual(clips.what, { kind: 'clips', source: own, classes: ['Turdus merula'], padS: 1 });
    assert.deepEqual([clips.bandOfCall, clips.lowHz, clips.peakDb, clips.table], [true, null, -3, true]);
    const whole = jobOf({ ...D, kind: 'recordings', filter: 'call' }, own, [], '/out');
    assert.deepEqual([whole.what, whole.bandOfCall], [{ kind: 'recordings', splitS: 60 }, false]);
    assert.equal(jobOf({ ...D, kind: 'tables' }, own, [], '/out').table, false);
    assert.equal(jobOf({ ...D, filter: 'band', lowHz: 300 }, own, [], '/out').lowHz, 300);
});

test('size follows rate, channels and bits', () => {
    const p = { files: 1, calls: 1, recordings: 1, seconds: 10, unread: 0, channelSeconds: 20, samplesMono: 320_000, samples: 640_000, examples: [], classes: [] };
    assert.equal(exportBytes(D, p), 1_280_000);
    assert.equal(exportBytes({ ...D, mono: true, format: 'pcm24' }, p), 960_000);
    assert.equal(exportBytes({ ...D, sampleRate: 48_000, format: 'float32' }, p), 3_840_000);
    assert.equal(exportBytes({ ...D, kind: 'tables' }, p), null);
    assert.deepEqual([12, 1_280_000, 250_000_000, 999_700].map(sizeText), ['12 B', '1.3 MB', '250 MB', '1.0 MB']);
    assert.deepEqual([3.04, 42, 600, 5400, 7200].map(lengthText), ['3 s', '42 s', '10 min', '1 h 30 min', '2 h']);
});

test('names offer the fields that say something', () => {
    assert.ok(fieldsFor({ kind: 'clips' }).some((f) => f.key === 'species'));
    assert.ok(!fieldsFor({ kind: 'recordings' }).some((f) => f.key === 'species'));
    assert.deepEqual(fieldsFor({ kind: 'tables', table: 'raven' }).map((f) => f.key), ['recording', 'site', 'date', 'time']);
    assert.deepEqual(fieldsFor({ kind: 'tables', table: 'csv' }), []);
});

test('kept settings by name', () => {
    const a = putKept(putKept([], { name: 'B', settings: D }), { name: 'A', settings: D });
    assert.deepEqual(putKept(a, { name: 'B', settings: { ...D, padS: 3 } }).map((x) => [x.name, x.settings.padS]), [['A', 1], ['B', 3]]);
    assert.deepEqual(parseKept([{ name: ' x ', settings: { padS: 9999 } }, { name: '' }, null, 3]).map((x) => [x.name, x.settings.padS]), [['x', 600]]);
    assert.deepEqual(parseKept('nonsense'), []);
});
