import test from 'node:test';
import assert from 'node:assert/strict';
import { audioFiles, decodeText, freshRows, hasScores, labelRows, nameColumns, placeDetections, placeLabels, readTables, sameKey, sourceText } from '../src/app/lite/table-import.ts';

const bytes = (s) => new TextEncoder().encode(s).buffer;
const raven = { name: 'A.Table.1.selections.txt', bytes: bytes('Selection\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\tAnnotation\tQuality note\n1\t1\t2\t500\t900\tTawny Owl\tgood\n2\t3\t4\t500\t900\t\t\n') };
const bird = { name: 'x.csv', bytes: bytes('Start (s),End (s),Scientific name,Confidence,File\n0,3,Turdus merula,0.9,b.wav\n0,3,Turdus merula,0.4,c.wav\n') };
const o = { column: 'Annotation', resolve: (n) => (n === 'Tawny Owl' ? { scientific: 'Strix aluco', label: 'Waldkauz' } : null), now: new Date(0) };

test('rows find their recordings and become labels with their own columns', () => {
    const r = readTables([raven, bird, { name: 'n.txt', bytes: bytes('hello') }]);
    assert.deepEqual([r.failed, audioFiles(r), nameColumns(r), hasScores(r), sourceText(r)], [['n.txt'], ['A', 'b.wav', 'c.wav'], ['Annotation', 'Scientific name', 'Quality note'], true, 'Raven, CSV']);
    const p = placeLabels(r, new Map([['A', 7], ['b.wav', 8], ['c.wav', null]]), o);
    assert.deepEqual([p.count, p.unknown, p.unnamed, p.unknownFiles], [2, 1, 1, ['c.wav']]);
    const l = p.items.get(7)[0];
    assert.deepEqual([l.label, l.scientificName, l.freqMin, l.freqMax, l.tags, l.adoptedFrom.origin, l.setId], ['Waldkauz', 'Strix aluco', 500, 900, { 'Quality note': 'good' }, 'Raven table', 'own']);
    const [[id, row]] = labelRows(p);
    assert.deepEqual([id, row.class, row.f0, row.source], [7, 'Strix aluco', 500, 'manual']);
    const bl = p.items.get(8)[0];
    assert.deepEqual([bl.fullBand, bl.confidence, bl.label], [true, 0.9, 'Turdus merula']);
    assert.equal(sameKey(row), sameKey({ t0: 1.001, t1: 2, f0: 500, f1: 900.2, class: 'Strix aluco' }));
});

test('as suggestions: classes and scores', () => {
    const d = placeDetections(readTables([bird, raven]), new Map([['A', 1], ['b.wav', 2], ['c.wav', 2]]), o);
    assert.deepEqual(d.items.get(2).map((x) => [x.class, x.score, x.f0]), [['Turdus merula', 0.9, null], ['Turdus merula', 0.4, null]]);
    assert.deepEqual(d.items.get(1).map((x) => [x.class, x.score]), [['Strix aluco', 1]]);
});

test('text of old programs', () => {
    assert.equal(decodeText(new Uint8Array([0x4d, 0xfc, 0x6c]).buffer), 'Mül');
    assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0]).buffer), 'A');
});

test('a row that says a species is absent is no suggestion', () => {
    const t = readTables([{ name: 'x.csv', bytes: bytes('Start (s),End (s),Species,Presence,File\n0,3,Turdus merula,absent,b.wav\n3,6,Turdus merula,present,b.wav\n') }]);
    const at = new Map([['b.wav', 2]]), d = placeDetections(t, at, o);
    assert.deepEqual([d.count, d.absent, d.items.get(2).map((x) => x.t0)], [1, 1, [3]]);
    assert.deepEqual(placeLabels(t, at, o).items.get(2).map((l) => l.polarity), ['absent', undefined], 'as a label it stays what it is');
});

test('a table of many thousand rows', () => {
    const rows = Array.from({ length: 200_000 }, (_, i) => `${i},${i + 1},1000,5000,Parus major`).join('\n');
    const [{ table }] = readTables([{ name: 'x.csv', bytes: bytes(`Start (s),End (s),Low Freq (Hz),High Freq (Hz),Species\n${rows}`) }]).files;
    assert.deepEqual([table.rows.length, table.rows.at(-1).f1], [200_000, 5000]);
});

test('present and absent are two labels, points in time one', () => {
    const r = { t0: 1, t1: 1, class: 'x' };
    assert.equal(sameKey({ ...r, polarity: 'present' }), sameKey({ ...r, f0: null, f1: null }));
    assert.notEqual(sameKey({ ...r, polarity: 'absent' }), sameKey(r));
});

test('a call in two tables comes once, two calls at different heights are two', () => {
    const t = (name, rows) => ({ name, bytes: bytes(`Start (s),End (s),Low Freq (Hz),High Freq (Hz),Species,File\n${rows.map(([a, b]) => `1,2,${a},${b},Owl,b.wav`).join('\n')}\n`) });
    const rows = labelRows(placeLabels(readTables([t('1.csv', [[100, 200], [300, 400]]), t('2.csv', [[300, 400], [500, 600]])]), new Map([['b.wav', 2]]), o));
    const f0 = (l) => l.map(([, r]) => r.f0);
    assert.deepEqual(f0(freshRows(rows, [])), [100, 300, 500]);
    assert.deepEqual(f0(freshRows(rows, [{ recordingId: 2, t0: 1, t1: 2, f0: 100, f1: 200, class: 'Owl', polarity: 'present' }, { recordingId: 3, t0: 1, t1: 2, f0: 500, f1: 600, class: 'Owl', polarity: 'present' }])), [300, 500]);
});
