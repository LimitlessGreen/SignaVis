import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenJobs, chipText, jobLine, endText, parseParams, makesDetections } from '../src/app/lite/jobs.ts';

const ev = (o) => ({ projectRoot: '/p', jobId: 1, status: 'running', done: 34, total: 160, skipped: 0, detections: 0, errors: 0, current: null, error: null, ...o });

test('chipText only while running', () => {
    assert.equal(chipText(ev()), 'BirdNET 34 / 160');
    assert.equal(chipText(ev({ errors: 2 })), 'BirdNET 34 / 160 · 2 errors');
    assert.equal(chipText(ev({ status: 'done' })), null);
    assert.equal(chipText(null), null);
});

test('endText counts only fresh recordings', () => {
    assert.equal(endText(ev({ status: 'done', done: 160, skipped: 60, detections: 412 })),
        'BirdNET: 100 recordings analysed, 412 detections, 60 already done');
    assert.equal(endText(ev({ status: 'cancelled' })), 'BirdNET cancelled after 34 of 160');
    assert.equal(endText(ev({ status: 'failed', error: 'model missing' })), 'BirdNET stopped: model missing');
    assert.equal(endText(ev()), null);
});

test('jobLine per status', () => {
    const j = { id: 1, kind: 'birdnet', status: 'queued', progress: 0, label: 'Site 2', total: 3481, createdAt: 0, startedAt: null, finishedAt: null, errors: 0 };
    assert.equal(jobLine(j), 'BirdNET on Site 2 (3 481) · waiting');
    assert.equal(jobLine({ ...j, status: 'cancelled', progress: 0.42 }), 'BirdNET on Site 2 (3 481) · cancelled at 42 %');
    assert.equal(jobLine({ ...j, status: 'running' }, ev({ skipped: 10 })), 'BirdNET on Site 2 (3 481) · 34 / 160 (10 already done)');
});

test('parseParams clamps', () => {
    assert.deepEqual(parseParams('0.5', '1', true), { minConfidence: 0.5, overlap: 1, useGeo: true, geoThreshold: 0.03 });
    assert.equal(parseParams('7', '9', false).minConfidence, 1);
    assert.equal(parseParams('x', '9', false).overlap, 2.5);
    assert.equal(parseParams('x', '', false).minConfidence, 0.25);
});

test('texts name the kind of task', () => {
    assert.equal(chipText(ev({ kind: 'soundscape' })), 'Soundscape 34 / 160');
    assert.equal(endText(ev({ kind: 'soundscape', status: 'done', done: 160 })), 'Soundscape: 160 recordings analysed');
    assert.equal(endText(ev({ kind: 'export', status: 'done', detections: 1, errors: 1 })), 'Export: 160 recordings worked on, 1 file written, 1 failed');
    assert.equal(endText(ev({ kind: 'template', status: 'failed', error: 'x' })), 'Template stopped: x');
    assert.ok(makesDetections('detect') && !makesDetections('measure'));
});

test('an export says which recordings had nothing to write', () => {
    const e = { projectRoot: '/p', jobId: 1, kind: 'export', status: 'done', done: 119, total: 119, skipped: 21, detections: 98, errors: 0, current: null, error: null };
    assert.equal(endText(e), 'Export: 98 recordings worked on, 98 files written, 21 without calls');
});

test('a page knows of its waiting task while another one runs', () => {
    const o = new OpenJobs();
    o.take(ev({ kind: 'measure' }));
    o.take(ev({ kind: 'export', jobId: 2, status: 'queued' }));
    o.take(ev({ kind: 'measure', done: 35 }));
    assert.equal(o.of('/p', 'export').status, 'queued');
    assert.equal(o.of('/p', 'measure').done, 35);
    assert.equal(o.of('/other', 'measure'), null);
    assert.equal(o.take(ev({ kind: 'measure', status: 'done' })), true);
    assert.deepEqual([o.of('/p', 'measure'), o.of('/p', 'export').jobId], [null, 2]);
});
