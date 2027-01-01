import test from 'node:test';
import assert from 'node:assert/strict';
import { changedCatalog, jobRow, outdatedAudio, reportText, ServerJobs, stepText, worthSaying } from '../src/app/lite/server-link.ts';
import { jobLine } from '../src/app/lite/jobs.ts';

const rep = (o = {}) => ({ new: 0, changed: 0, missing: 0, refused: 0, results: 0, detections: 0, dropped: 0, replaced: [], openJobs: 0, cancelled: false,
    sitesSent: 0, sitesChanged: 0, labelsSent: 0, labelsReceived: 0, labelsTied: 0, notes: [], ...o });

test('a copy says what it brought', () => {
    assert.equal(reportText(rep()), 'Everything is up to date.');
    assert.equal(reportText(rep({ new: 1200, results: 1, detections: 3 })), '1 200 new recordings, results for 1 recording (3 detections).');
    assert.equal(reportText(rep({ new: 1, cancelled: true })), 'Stopped. So far: 1 new recording.');
    assert.equal(reportText(rep({ sitesSent: 1, notes: ['Moor: kept'] })), '1 site sent to the server. Moor: kept.');
    assert.equal(stepText({ what: 'results', done: 50, total: 1234 }), 'Copying results: 50 of 1 234');
    assert.equal(reportText(rep({ labelsReceived: 1, labelsSent: 12 })), '1 label from others, 12 labels shared.');
    assert.equal(stepText({ what: 'labels', done: 0, total: 900 }), 'Sending labels: 0 of 900');
    assert.equal(stepText(null), 'Asking the server…');
});

test('views are read again only when something changed', () => {
    assert.equal(changedCatalog(null), false);
    assert.equal(changedCatalog(rep({ openJobs: 2, refused: 1 })), false);
    assert.equal(changedCatalog(rep({ sitesSent: 1, labelsSent: 1 })), false);
    assert.deepEqual([worthSaying(null), worthSaying(rep()), worthSaying(rep({ sitesSent: 1 })), worthSaying(rep({ notes: ['x'] })), worthSaying(rep({ new: 1 }))], [false, false, true, true, true]);
    for (const k of ['new', 'changed', 'missing', 'results', 'dropped', 'sitesChanged', 'labelsReceived', 'labelsTied']) assert.equal(changedCatalog(rep({ [k]: 1 })), true, k);
});

test('a replaced file: the editor lets go of its old audio, and of no other', () => {
    const inProject = (p) => (p.startsWith('/p/') ? p.slice(3) : null);
    const e = (o) => ({ audioUrl: 'blob:1', ...o });
    const fetched = e({ path: '.signavis/server/x/a.wav' }), mounted = e({ filePath: '/nas/b.wav' });
    const all = [fetched, mounted, e({ path: 'a.wav' }), e({ path: 'nas/b.wav', filePath: '/nas/b.wav' }), { filePath: '/nas/c.wav', audioUrl: null }];
    const replaced = [{ id: 4, path: '/p/.signavis/server/x/a.wav' }, { id: 5, path: '/nas/b.wav' }, { id: 6, path: '/nas/c.wav' }, { id: 7, path: null }];
    assert.deepEqual(outdatedAudio(all, replaced, inProject), [{ entry: fetched, id: 4 }, { entry: mounted, id: 5 }]);
    assert.deepEqual(outdatedAudio(all, [], inProject), []);
});

test('server jobs in the task list', () => {
    const j = { id: 7, link: 1, server: 'Owls', kind: 'birdnet', label: 'Spring', status: 'running', total: 4000, done: 1000, errors: 0, workers: 2,
        lastError: null, createdBy: 'me', createdAt: 5, startedAt: 6, finishedAt: null };
    assert.equal(jobLine(jobRow(j)), 'BirdNET on Spring (4 000) · on the server, Owls · 1 000 / 4 000');
    assert.equal(jobLine(jobRow({ ...j, workers: 0 })), 'BirdNET on Spring (4 000) · on the server, Owls · 1 000 / 4 000 · no worker is on it');
    assert.equal(jobLine(jobRow({ ...j, status: 'cancelled' })), 'BirdNET on Spring (4 000) · on the server, Owls · cancelled at 25 %');
    assert.equal(jobRow({ ...j, total: 0, done: 0 }).progress, 0);
});

test('server jobs never hold up the task list', async () => {
    let t = 0, calls = 0, answer = () => Promise.resolve([{ id: 1, link: 1, server: 'S', label: 'a', status: 'queued', total: 2, done: 0 }]), changed = 0;
    const jobs = new ServerJobs(() => { calls++; return answer(); }, () => { changed++; }, 100, () => t);
    const settle = () => new Promise((r) => setImmediate(r));
    assert.deepEqual(jobs.get('/p'), []);          // at once, although nothing is known yet
    await settle();
    assert.equal(jobs.get('/p').length, 1);
    assert.deepEqual([calls, changed], [1, 1]);    // fresh: not asked again
    t = 150; jobs.get('/p'); await settle();
    assert.deepEqual([calls, changed], [2, 1]);    // asked again, same answer
    answer = () => Promise.reject(new Error('offline'));
    t = 300; jobs.get('/p'); await settle();
    assert.equal(jobs.get('/p').length, 1);        // keeps what it knew
    answer = () => Promise.resolve([]);
    assert.deepEqual(jobs.get('/other'), []);      // never the jobs of another project
    await settle();
    assert.deepEqual([calls, changed], [4, 1]);
});

test('opening another project while a server is asked', async () => {
    const got = {}, asked = [];
    const jobs = new ServerJobs((root) => { asked.push(root); return new Promise((r) => { got[root] = r; }); }, () => {}, 100, () => 0);
    const settle = () => new Promise((r) => setImmediate(r));
    jobs.get('/a');
    jobs.get('/b');
    got['/a']([{ id: 1, status: 'queued', total: 1, done: 0 }]);
    await settle();
    assert.deepEqual(asked, ['/a', '/b']);
    assert.deepEqual(jobs.get('/b'), []);          // not the jobs of /a
    got['/b']([{ id: 2, status: 'queued', total: 1, done: 0 }]);
    await settle();
    assert.deepEqual(jobs.get('/b').map((j) => j.id), [2]);
});

test('server jobs: only the newest answer counts', async () => {
    const job = (status) => [{ id: 1, link: 1, server: 'S', label: 'a', status, total: 2, done: 0 }], asked = [];
    const settle = () => new Promise((r) => setImmediate(r));
    const jobs = new ServerJobs((root) => new Promise((r) => asked.push([root, r])), () => {}, 100, () => 0);
    jobs.get('/p');
    const cancelled = jobs.refresh('/p');   // the user cancelled the job
    asked[1][1](job('cancelled')); await cancelled;
    asked[0][1](job('running')); await settle();
    assert.equal(jobs.get('/p')[0].status, 'cancelled');
    // another project does not wait for an answer about this one
    void jobs.refresh('/p');
    assert.deepEqual(jobs.get('/q'), []);
    assert.equal(asked.at(-1)[0], '/q');
    asked.at(-1)[1](job('queued')); await settle();
    asked.at(-2)[1](job('running')); await settle();
    assert.equal(jobs.get('/q')[0].status, 'queued');
});
