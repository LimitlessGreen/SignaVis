import test from 'node:test';
import assert from 'node:assert/strict';
import { adoptLabels } from '../src/app/annotation-sets.ts';

import { NativeProjectStore } from '../src/infrastructure/project/NativeProjectStore.ts';
import { serializeProject } from '../src/domain/project/workspaceProject.ts';
import { toRow, fromRow, recRef, changedItems, mergeOwn, runName, toDet, detIdOf, detLabel } from '../src/domain/project/catalogLabels.ts';

const own = (id, start, extra = {}) => ({ id, start, end: start + 1, label: 'Tawny Owl', scientificName: 'Strix aluco',
    origin: 'manual', setId: 'own', layer: 'default', fullBand: true, ...extra });
const birdnet = (id) => ({ id, start: 0, end: 3, label: 'Blackbird', origin: 'birdnet', setId: 'bn1', readonly: true });

function project(recordings) {
    return serializeProject({
        entries: recordings.map(([id, path, annotations]) => ({ id, source: 'file', filename: id, path, annotations })),
        activeId: null, labelSets: new Map(), ownSetId: null, activeSetId: null,
    }, { id: 'p', name: 'P' });
}

// Fake Lite shell: project_fs on a Map, catalog labels keyed by absolute path.
function fakeShell({ catalog = true, refuse = [] } = {}) {
    let clock = 1;
    const files = new Map();
    const labels = new Map();   // absPath → rows
    const runs = new Map();     // absPath → newest run
    const reviews = [], stored = [];
    let detId = 100;
    const calls = [];
    const invoke = async (cmd, args, options) => {
        calls.push(cmd);
        switch (cmd) {
            case 'project_stat': { const f = files.get(args.path); return f ? { path: args.path, size: f.data.length, lastModified: f.m } : null; }
            case 'project_read': { const f = files.get(args.path); if (!f) throw 'not-found'; return f.data.slice().buffer; }
            case 'project_write': files.set(decodeURIComponent(options.headers['x-path']), { data: args.slice(), m: ++clock }); return null;
            case 'catalog_exists': return catalog;
            case 'catalog_labels_get': return args.recs.map((r) => labels.get(r.absPath) || []);
            case 'catalog_recording_runs': return args.recs.map((r) => runs.get(r.absPath) || null);
            case 'catalog_detection_reviews':
                for (const [id, r] of args.changes) for (const run of runs.values()) for (const d of run.dets) if (d.id === id) d.review = r;
                reviews.push(...args.changes);
                return args.changes.length;
            case 'catalog_run_store': {
                const old = runs.get(args.rec.absPath);
                const runUid = `u-${args.spec.paramsJson}`;
                const ids = args.dets.map(() => ++detId);
                runs.set(args.rec.absPath, { runUid, kind: args.spec.kind, model: args.spec.model, paramsJson: args.spec.paramsJson,
                    createdAt: 1, dets: args.dets.map((d, i) => ({ id: ids[i], ...d, review: d.review ?? null })) });
                stored.push({ spec: args.spec, old: !!old });
                return [runUid, ids];
            }
            case 'catalog_labels_put': return args.items.map((it) => {
                if (refuse.includes(it.rec.absPath)) return false;
                const at = it.rec.absPath;
                const kept = (labels.get(at) || []).filter((l) => !it.remove.includes(l.uid)).map((l) => it.labels.find((x) => x.uid === l.uid) ?? l);
                labels.set(at, [...kept, ...it.labels.filter((l) => !kept.some((x) => x.uid === l.uid))]);
                return true;
            });
            default: throw new Error(`unknown command ${cmd}`);
        }
    };
    const json = (name = 'project.signavis.json') => JSON.parse(new TextDecoder().decode(files.get(name).data));
    return { invoke, files, labels, runs, reviews, stored, calls, json };
}

test('row mapping keeps the whole label and fills the filter columns', () => {
    const l = own('a', 2, { fullBand: false, freqMin: 500, freqMax: 4000, polarity: 'absent', author: 'jb', tags: { remarks: 'x' } });
    const r = toRow(l);
    assert.deepEqual([r.t0, r.t1, r.f0, r.f1, r.class, r.polarity, r.annotator, r.layer, r.source],
        [2, 3, 500, 4000, 'Strix aluco', 'absent', 'jb', 'default', 'manual']);
    assert.deepEqual(fromRow(r), l);
    assert.equal(toRow(own('b', 0)).f0, null, 'full band has no band columns');
    assert.equal(toRow(own('c', 0, { adoptedFrom: { id: 'det1', origin: 'BirdNET' } })).source, 'accepted');
    assert.equal(toRow(own('d', 0, { adoptedFrom: { id: null, origin: 'Similar' } })).source, 'agile');
});

test('recRef: project file, outside file, XC', () => {
    assert.equal(recRef({ source: 'file', path: 'a/b.wav' }, '/p/').absPath, '/p/a/b.wav');
    assert.equal(recRef({ source: 'file', path: 'a/b.wav' }, 'C:\\p').absPath, 'C:\\p\\a\\b.wav');
    assert.equal(recRef({ source: 'file', path: null, filePath: '/x/y.wav' }, '/p').absPath, '/x/y.wav');
    assert.deepEqual(recRef({ source: 'xc', path: null, xcId: 'XC1', url: null }, '/p'), { source: 'xc', absPath: null, xcId: 'XC1', url: null });
});

test('changedItems sends only what differs, label by label', () => {
    const p = project([['r1', 'a.wav', [own('a', 0)]], ['r2', 'b.wav', []], ['r3', 'c.wav', [birdnet('n')]]]);
    assert.deepEqual(changedItems(p, '/p', new Map()).map((i) => i.recordingId), ['r1']);
    const known = new Map([['r1', JSON.stringify([own('a', 0)])], ['r2', JSON.stringify([own('z', 0)])]]);
    const items = changedItems(p, '/p', known);
    assert.deepEqual(items.map((i) => [i.recordingId, i.labels.length, i.remove]), [['r2', 0, ['z']]]);
    const q = project([['r1', 'a.wav', [own('a', 0), own('b', 2), own('c', 3)]]]);
    const [it] = changedItems(q, '/p', new Map([['r1', JSON.stringify([own('a', 0), own('b', 1), own('d', 9)])]]));
    assert.deepEqual([it.labels.map((l) => l.uid), it.remove, it.own.length], [['b', 'c'], ['d'], 3]);
    assert.deepEqual(changedItems(q, '/p', new Map([['r1', JSON.stringify(it.own)]]), null, new Set(['r1'])).map((i) => i.labels.length), [3], 'sent again on request');
});

test('store: saving leaves labels alone that came to the catalog from elsewhere', async () => {
    const shell = fakeShell();
    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    const p = project([['r1', 'a.wav', [own('a', 0), own('b', 1), own('c', 2)]]]);
    await store.saveProject(p);
    // another person: adds x, moves b, removes c
    const theirs = toRow(own('b', 7));
    shell.labels.set('/p/a.wav', [toRow(own('a', 0)), theirs, toRow(own('x', 5))]);
    // here meanwhile, without having seen any of it: a is moved, n is new
    p.recordings[0].annotations = [own('a', 4), own('b', 1), own('c', 2), own('n', 9)];
    await store.saveProject(p);
    assert.deepEqual(shell.labels.get('/p/a.wav').map((r) => [r.uid, r.t0]), [['a', 4], ['b', 7], ['x', 5], ['n', 9]]);
    const at = (ready) => store.reloadFromCatalog(p.recordings, ready);
    assert.equal(await at(() => false), null, 'the editor was edited meanwhile');
    await store.saveProject(p);
    assert.equal(shell.labels.get('/p/a.wav').length, 4, 'an answer not taken over does not count as known');
    const [got] = await at();
    assert.deepEqual([got.same, got.own.map((l) => l.id)], [false, ['a', 'b', 'x', 'n']]);
    assert.equal((await at())[0].same, true);
});

test('mergeOwn: labels still in the file win over the same ones in the catalog, the others stay', () => {
    const p = project([['r1', 'a.wav', [own('file', 0)]], ['r2', 'b.wav', [birdnet('n')]]]);
    const { project: m, fromFile } = mergeOwn(p, [[toRow(own('cat', 0)), toRow(own('file', 5))], [toRow(own('cat2', 1))]]);
    assert.deepEqual(fromFile, ['r1']);
    assert.deepEqual(m.recordings[0].annotations.map((a) => [a.id, a.start]), [['file', 0], ['cat', 0]]);
    assert.deepEqual(m.recordings[1].annotations.map((a) => a.id), ['n', 'cat2']);
});

test('store: first open with a catalog moves own labels, backs up the file, keeps imported sets', async () => {
    const shell = fakeShell();
    const plain = new NativeProjectStore('/p', { invoke: shell.invoke });   // old behaviour: everything in the file
    await plain.saveProject(project([['r1', 'a.wav', [own('a', 0), birdnet('n')]], ['r2', 'b.wav', []]]));
    assert.ok(!shell.calls.includes('catalog_exists'), 'without the option the catalog is not asked');

    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    const loaded = await store.loadProject();
    assert.deepEqual(loaded.recordings[0].annotations.map((a) => a.id).sort(), ['a', 'n']);
    assert.deepEqual(shell.labels.get('/p/a.wav').map((r) => r.uid), ['a']);
    assert.deepEqual(shell.json().recordings[0].annotations.map((a) => a.id), ['n'], 'file keeps only the imported set');
    const bak = [...shell.files.keys()].find((k) => k.includes('.bak-'));
    assert.ok(bak, 'backup written');
    assert.deepEqual(shell.json(bak).recordings[0].annotations.map((a) => a.id), ['a', 'n']);

    // reopening reads the labels from the catalog; an unchanged save sends nothing
    const again = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    const p2 = await again.loadProject();
    assert.deepEqual(p2.recordings[0].annotations.map((a) => a.id), ['n', 'a']);
    shell.calls.length = 0;
    await again.saveProject(p2);
    assert.ok(!shell.calls.includes('catalog_labels_put'));

    // deleting the last own label empties it in the catalog
    p2.recordings[0].annotations = [birdnet('n')];
    await again.saveProject(p2);
    assert.deepEqual(shell.labels.get('/p/a.wav'), []);
    assert.equal([...shell.files.keys()].filter((k) => k.includes('.bak-')).length, 1, 'only one backup');
});

test('store: a recording the catalog cannot take keeps its labels in the file', async () => {
    const shell = fakeShell({ refuse: ['/p/gone.wav'] });
    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    await store.saveProject(project([['r1', 'a.wav', [own('a', 0)]], ['r2', 'gone.wav', [own('g', 0)]]]));
    const j = shell.json();
    assert.deepEqual(j.recordings[0].annotations, []);
    assert.deepEqual(j.recordings[1].annotations.map((a) => a.id), ['g']);
});

test('store: projects without a catalog stay as they are', async () => {
    const shell = fakeShell({ catalog: false });
    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    await store.saveProject(project([['r1', 'a.wav', [own('a', 0)]]]));
    assert.deepEqual(shell.json().recordings[0].annotations.map((a) => a.id), ['a']);
    assert.ok(!shell.calls.includes('catalog_labels_put'));
});

test('runs: newest run shows as a BirdNET set, reviews go to the catalog, nothing of it in the file', async () => {
    const shell = fakeShell();
    shell.runs.set('/p/a.wav', { runUid: 'r1', kind: 'inference', model: 'BirdNET V3.0', paramsJson: '{"minConfidence":0.25}', createdAt: 1,
        dets: [{ id: 7, t0: 0, t1: 3, f0: null, f1: null, class: 'Strix aluco', score: 0.9, review: null },
               { id: 8, t0: 3, t1: 6, f0: null, f1: null, class: 'Turdus merula', score: 0.4, review: 'unsure' }] });
    const plain = new NativeProjectStore('/p', { invoke: shell.invoke });
    await plain.saveProject(project([['r1', 'a.wav', []]]));
    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    const p = await store.loadProject();
    const anns = p.recordings[0].annotations;
    assert.deepEqual(anns.map((a) => [a.id, a.origin, a.setId, a.review ?? null]),
        [['det:7', 'BirdNET', 'run:r1', null], ['det:8', 'BirdNET', 'run:r1', 'unsure']]);
    assert.equal(p.sets.find((s) => s.id === 'run:r1').name, 'BirdNET V3.0 · ≥ 0.25');

    anns[0].review = 'rejected'; delete anns[1].review;
    // adopting a detection: the own copy names it
    anns.push(own('o', 0, { adoptedFrom: { id: 'det:7', setId: 'run:r1', origin: 'BirdNET' } }));
    await store.saveProject(p);
    assert.deepEqual(shell.reviews, [[7, 'rejected'], [8, null]]);
    assert.equal(shell.labels.get('/p/a.wav')[0].detectionId, 7);
    const j = shell.json();
    assert.deepEqual(j.recordings[0].annotations, []);
    assert.ok(!j.sets.some((s) => s.id.startsWith('run:')));
    shell.reviews.length = 0;
    await store.saveProject(p);
    assert.deepEqual(shell.reviews, [], 'unchanged reviews are not sent again');
});

test('runs: the same run with other or fewer finds is news to the editor', async () => {
    const shell = fakeShell();
    const det = (id) => ({ id, t0: id, t1: id + 3, f0: null, f1: null, class: 'Strix aluco', score: 0.9, review: null });
    const computed = (...ids) => shell.runs.set('/p/a.wav', { runUid: 'r1', kind: 'inference', model: 'BirdNET V3.0', paramsJson: null, createdAt: 1, dets: ids.map(det) });
    computed(1, 2, 3);
    await new NativeProjectStore('/p', { invoke: shell.invoke }).saveProject(project([['r1', 'a.wav', []]]));
    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    const p = await store.loadProject();
    const at = async () => { const [got] = await store.reloadFromCatalog(p.recordings); return [got.same, got.run.labels.map((l) => l.id)]; };
    assert.deepEqual(await at(), [true, ['det:1', 'det:2', 'det:3']]);
    computed(4, 5, 6);
    assert.deepEqual(await at(), [false, ['det:4', 'det:5', 'det:6']]);
    computed(4);
    assert.deepEqual(await at(), [false, ['det:4']]);
    shell.runs.get('/p/a.wav').dets[0].class = 'Asio otus';   // a group was renamed: nothing else changes
    assert.deepEqual(await at(), [false, ['det:4']]);
    assert.deepEqual(await at(), [true, ['det:4']]);
    computed();
    assert.deepEqual(await at(), [false, []]);
    assert.deepEqual(await at(), [true, []]);
});

test('runs: editor results are stored as a run, project BirdNET sets move on request', async () => {
    const shell = fakeShell();
    const bn = (id, start, review) => ({ id, start, end: start + 3, label: 'Waldkauz', scientificName: 'Strix aluco', confidence: 0.8,
        origin: 'BirdNET', setId: 'set_bn', aiSuggested: { model: 'BirdNET', version: 'v3.0', confidence: 0.8 }, ...(review ? { review } : {}) });
    const p0 = project([['r1', 'a.wav', [bn('bn_1', 0, 'rejected'), bn('bn_2', 3), own('o', 3, { adoptedFrom: { id: 'bn_2', setId: 'set_bn', origin: 'BirdNET' } })]],
        ['r2', 'gone.wav', [bn('bn_3', 0)]]]);
    p0.sets = [{ id: 'set_bn', name: 'BirdNET', origin: 'BirdNET', locked: true }];
    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    assert.deepEqual(await store.legacyBirdnetSets(p0), [{ id: 'set_bn', name: 'BirdNET', labels: 3 }]);

    const res = await store.migrateBirdnetSets(p0);
    assert.equal(res.detections, 3);
    assert.equal(shell.stored[0].spec.kind, 'imported');
    assert.equal(JSON.parse(shell.stored[0].spec.paramsJson).set, 'set_bn');
    assert.deepEqual(shell.runs.get('/p/a.wav').dets.map((d) => d.review), ['rejected', null]);
    const j = shell.json();
    assert.deepEqual(j.recordings[0].annotations, [], 'BirdNET labels and own label left the file');
    assert.equal(shell.labels.get('/p/a.wav')[0].detectionId, shell.runs.get('/p/a.wav').dets[1].id, 'adopted label follows its detection');
    assert.ok(!j.sets.some((s) => s.id === 'set_bn'));

    const again = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    const p = await again.loadProject();
    assert.deepEqual(await again.legacyBirdnetSets(p), []);
    const own0 = p.recordings[0].annotations.find((a) => a.id === 'o');
    assert.equal(detIdOf(own0.adoptedFrom.id), shell.runs.get('/p/a.wav').dets[1].id);

    // a new editor run
    const r = await again.storeRun({ kind: 'inference', model: 'BirdNET web v3.0', paramsJson: '{"minConfidence":0.5}' },
        p.recordings[0], [bn('bn_x', 6)]);
    assert.equal(r.set.id, 'run:u-{"minConfidence":0.5}');
    assert.equal(r.labels[0].label, 'Waldkauz', 'localized name kept');
    assert.match(r.labels[0].id, /^det:\d+$/);
});

test('run helpers', () => {
    assert.equal(runName({ model: 'BirdNET v3.0', paramsJson: '{"set":"x"}' }), 'BirdNET v3.0 · from project');
    assert.deepEqual(toDet({ start: 1, end: 4, fullBand: true, scientificName: 'A b', confidence: 0.5, review: 'open' }),
        { t0: 1, t1: 4, f0: null, f1: null, class: 'A b', score: 0.5, review: null });
});

test('class: display names resolve to the scientific name, stored ones are corrected once', async () => {
    const resolve = (n) => ({ 'European Robin': 'Erithacus rubecula' })[n] || null;
    const robin = { id: 'r', start: 0, end: 1, label: 'European Robin', origin: 'manual', setId: 'own' };
    assert.equal(toRow(robin, resolve).class, 'Erithacus rubecula');
    assert.equal(toRow({ ...robin, label: 'Noise' }, resolve).class, 'Noise', 'unknown names stay');

    const shell = fakeShell();
    const first = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    await first.saveProject(project([['r1', 'a.wav', [robin]]]));   // no taxonomy yet
    assert.equal(shell.labels.get('/p/a.wav')[0].class, 'European Robin');

    const store = new NativeProjectStore('/p', { invoke: shell.invoke, catalogLabels: true });
    const p = await store.loadProject();
    assert.equal(store.setClassResolver(resolve), true, 'asks for a save');
    await store.saveProject(p);
    assert.equal(shell.labels.get('/p/a.wav')[0].class, 'Erithacus rubecula');
    assert.equal(store.setClassResolver(resolve), false);
});

test('toRow: an adopted BirdNET window without fullBand flag has no band; an explicit box keeps it', async () => {
    const { toRow } = await import('../src/domain/project/catalogLabels.ts');
    const l = { id: 'a', start: 0, end: 3, freqMin: 0, freqMax: 24000, label: 'x', adoptedFrom: { id: 'bn_1', origin: 'BirdNET' } };
    assert.deepEqual([toRow(l).f0, toRow(l).f1], [null, null]);
    assert.equal(toRow({ ...l, fullBand: false }).f1, 24000);
    assert.equal(toRow({ ...l, adoptedFrom: undefined }).f1, 24000);
});

test('finds of a detector carry the name of their run, BirdNET keeps its own', () => {
    const d = { id: 1, t0: 0, t1: 1, f0: 1000, f1: 2000, class: 'Boat', score: 0.9, review: null };
    const run = (kind, model) => ({ runUid: 'u', kind, model, paramsJson: null, createdAt: 0, dets: [] });
    assert.equal(detLabel(d, run('detector', 'Energy detector: Boat')).sourceName, 'Energy detector: Boat');
    assert.equal('sourceName' in adoptLabels([detLabel(d, run('detector', 'x'))], 'own')[0], false, 'an accepted find is an own label');
    assert.equal('sourceName' in detLabel(d, run('inference', 'BirdNET+ V3.0')), false);
});
