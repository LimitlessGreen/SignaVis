import test from 'node:test';
import assert from 'node:assert/strict';
import { audioNameOf, readCallTable, rowName, splitLine } from '../src/infrastructure/import/callTables.ts';
import { buildRavenSelectionTable } from '../src/infrastructure/export/ravenSelectionTable.ts';
import { buildAudacityLabels } from '../src/infrastructure/export/labelTableFormats.ts';

const tab = (...rows) => rows.map((r) => r.join('\t')).join('\r\n');

test('Raven: one line per selection, own columns are kept, times over several files', () => {
    const t = readCallTable(tab(
        ['Selection', 'View', 'Channel', 'Begin Time (s)', 'End Time (s)', 'Low Freq (Hz)', 'High Freq (Hz)', 'Begin Path', 'File Offset (s)', 'Species', 'Behaviour', 'Peak Freq (Hz)'],
        ['1', 'Waveform 1', '1', '61.5', '62.0', '1000', '3000', 'D:\\rec\\b.wav', '1.5', 'Strix aluco', 'duet', '1500'],
        ['1', 'Spectrogram 1', '1', '61.5', '62.0', '1000', '3000', 'D:\\rec\\b.wav', '1.5', 'Strix aluco', 'duet', '1500'],
        ['2', 'Waveform 1', '2', '3', '4', '0', '8000', 'D:\\rec\\a.wav', '3', '', 'alarm', '1500'],
        ['3', 'Spectrogram 1', '1', 'x', '4', '0', '8000', 'D:\\rec\\a.wav', '3', '', '', '']));
    assert.equal(t.format, 'raven');
    assert.deepEqual(t.rows.map((r) => [r.file, r.t0, r.t1, r.f0, r.f1, r.channel]), [['D:\\rec\\b.wav', 1.5, 2, 1000, 3000, 0], ['D:\\rec\\a.wav', 3, 4, 0, 8000, 1]]);
    assert.equal(t.skipped, 1);
    assert.deepEqual([t.nameColumns, t.extraColumns], [['Species', 'Behaviour'], ['Behaviour']]);
    assert.deepEqual(t.rows.map((r) => rowName(r, t, 'Species')), ['Strix aluco', 'alarm']);
    assert.equal(rowName(t.rows[0], t, 'Behaviour'), 'duet');
});

test('own exports come back the same', () => {
    const labels = [{ id: 'a', start: 1.25, end: 2.5, freqMin: 900, freqMax: 4100, label: 'Tawny Owl', scientificName: 'Strix aluco', author: 'J', tags: { remarks: 'far away' }, channel: 1 },
        { id: 'b', start: 3, end: 4, label: 'x', polarity: 'absent', freqUnset: true }];
    const r = readCallTable(buildRavenSelectionTable(labels, { sampleRate: 48000 }));
    assert.deepEqual(r.rows.map((x) => [x.t0, x.t1, x.f0, x.f1, x.channel, x.author, x.remarks, x.absent, rowName(x, r, r.nameColumns[0])]),
        [[1.25, 2.5, 900, 4100, 1, 'J', 'far away', false, 'Strix aluco'], [3, 4, 0, 24000, 0, '', '', true, 'x']]);
    assert.deepEqual(r.extraColumns, []);
    const a = readCallTable(buildAudacityLabels(labels));
    assert.deepEqual([a.format, a.rows.map((x) => [x.t0, x.t1, x.f0, x.f1, x.cells.Label])], ['audacity', [[1.25, 2.5, 900, 4100, 'Tawny Owl'], [3, 4, null, null, 'x']]]);
});

test('Kaleidoscope: manual ID first, kHz of bats, offset and duration', () => {
    const t = readCallTable('INDIR,FOLDER,IN FILE,CHANNEL,OFFSET,DURATION,Fmin,Fmean,Fmax,DATE,TIME,AUTO ID*,MANUAL ID\n'
        + 'C:\\bats,night1,x_000.wav,0,2.5,1.5,38.2,42,61.5,2024-05-01,22:01:00,PIPPIP,\n'
        + 'C:\\bats,night1,y_000.wav,0,0,5,20,25,30,2024-05-01,22:05:00,NoID,NYCNOC\n'
        + 'C:\\bats,night1,z_000.wav,0,0,5,,,,2024-05-01,22:05:00,NoID,\n');
    assert.equal(t.format, 'kaleidoscope');
    assert.deepEqual(t.rows.map((r) => [r.file, r.t0, r.t1, r.f0, r.f1, rowName(r, t, t.nameColumns[0])]), [
        ['C:\\bats/night1/x_000.wav', 2.5, 4, 38200, 61500, 'PIPPIP'], ['C:\\bats/night1/y_000.wav', 0, 5, 20000, 30000, 'NYCNOC'], ['C:\\bats/night1/z_000.wav', 0, 5, null, null, '']]);
    const c = readCallTable('FOLDER,IN FILE,OFFSET,DURATION,Fmin,Fmean,Fmax,TOP1MATCH*,TOP1DIST*\n,a.wav,10,0.8,2100,2500,3200,owl.wav,0.31\n');
    assert.equal(c.rows[0].score, 1 - 0.31 / 2, 'a small distance is a good match');
    assert.deepEqual([c.rows[0].f1, c.rows[0].file, rowName(c.rows[0], c, c.nameColumns[0])], [3200, 'a.wav', 'owl.wav']);
});

test('CSV: BirdNET, semicolons with decimal commas, quotes', () => {
    const b = readCallTable('Start (s),End (s),Scientific name,Common name,Confidence,File\n0.0,3.0,Turdus merula,"Blackbird, Eurasian",0.9123,/data/a.wav\n');
    assert.deepEqual([b.format, b.rows[0].score, b.rows[0].file, b.nameColumns], ['csv', 0.9123, '/data/a.wav', ['Scientific name', 'Common name']]);
    const s = readCallTable('File;Start;End;Species\na.wav;1,5;2,25;Amsel\n');
    assert.deepEqual([s.rows[0].t0, s.rows[0].t1], [1.5, 2.25]);
    assert.equal(readCallTable('a,b\n1,2\n'), null);
    assert.equal(readCallTable(''), null);
    assert.deepEqual(splitLine('"a ""b""",c,"d,e"', ','), ['a "b"', 'c', 'd,e']);
});

test('the name of a table tells its recording', () => {
    assert.deepEqual(['x/A_2024.Table.1.selections.txt', 'A.selections.txt', 'A.BirdNET.selection.table.txt', 'A.BirdNET.results.csv', 'A_labels.txt', 'A.b.txt'].map(audioNameOf), ['A_2024', 'A', 'A', 'A', 'A', 'A.b']);
});

test('fields that hold only numbers stay, measurements do not', () => {
    const t = readCallTable('Selection\tView\tChannel\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\tDelta Freq (Hz)\tPFC Num Turns\tSpecies\tRating\tBehaviour\tNumber of notes\tEmpty\n1\tSpectrogram 1\t1\t1\t2\t500\t900\t400\t3\tStrix aluco\t2\tduet\t7\t\n');
    assert.deepEqual([t.nameColumns, t.extraColumns], [['Species', 'Behaviour'], ['Rating', 'Behaviour', 'Number of notes']], 'a number is no name');
    const own = readCallTable('file,recording,site,date,time,species,score,start_s,end_s,low_hz,high_hz,clip_start_s,clip_length_s,sample_rate\na.wav,a,S1,2024-05-01,04:00:00,Strix aluco,0.9,1,2,500,900,0,3,48000\n');
    assert.deepEqual(own.extraColumns, []);
});

test('a quoted cell over several lines, whatever separates the cells', () => {
    for (const sep of [',', ';', '\t']) {
        const t = readCallTable([['Start (s)', 'End (s)', 'Species', 'Notes'], [0, 3, 'Owl', '"two\nlines, and; more"'], [3, 6, 'Owl', 'one']].map((r) => r.join(sep)).join('\n'));
        assert.deepEqual([t.skipped, t.rows.map((r) => r.remarks)], [0, ['two\nlines, and; more', 'one']], JSON.stringify(sep));
    }
    // programs that quote nothing write a single mark now and then
    const t = readCallTable(['Start (s)\tEnd (s)\tSpecies\tNotes', '0\t3\tOwl\t"loud', '3\t6\tOwl\t', '6\t9\tOwl\t"far"'].join('\n'));
    assert.deepEqual(t.rows.map((r) => r.t0), [0, 3, 6]);
});
