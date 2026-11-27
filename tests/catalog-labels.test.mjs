import test from 'node:test';
import assert from 'node:assert/strict';

import { NativeProjectStore } from '../src/infrastructure/project/NativeProjectStore.ts';
import { serializeProject } from '../src/domain/project/workspaceProject.ts';
import { toRow, fromRow, recRef, changedItems, mergeOwn } from '../src/domain/project/catalogLabels.ts';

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
    const calls = [];
    const invoke = async (cmd, args, options) => {
        calls.push(cmd);
        switch (cmd) {
            case 'project_stat': { const f = files.get(args.path); return f ? { path: args.path, size: f.data.length, lastModified: f.m } : null; }
            case 'project_read': { const f = files.get(args.path); if (!f) throw 'not-found'; return f.data.slice().buffer; }
            case 'project_write': files.set(decodeURIComponent(options.headers['x-path']), { data: args.slice(), m: ++clock }); return null;
            case 'catalog_exists': return catalog;
            case 'catalog_labels_get': return args.recs.map((r) => labels.get(r.absPath) || []);
            case 'catalog_labels_put': return args.items.map((it) => {
                if (refuse.includes(it.rec.absPath)) return false;
                labels.set(it.rec.absPath, it.labels);
                return true;
            });
            default: throw new Error(`unknown command ${cmd}`);
        }
    };
    const json = (name = 'project.signavis.json') => JSON.parse(new TextDecoder().decode(files.get(name).data));
    return { invoke, files, labels, calls, json };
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

test('changedItems sends only what differs, an emptied recording as empty list', () => {
    const p = project([['r1', 'a.wav', [own('a', 0)]], ['r2', 'b.wav', []], ['r3', 'c.wav', [birdnet('n')]]]);
    assert.deepEqual(changedItems(p, '/p', new Map()).map((i) => i.recordingId), ['r1']);
    const known = new Map([['r1', JSON.stringify([own('a', 0)])], ['r2', JSON.stringify([own('z', 0)])]]);
    const items = changedItems(p, '/p', known);
    assert.deepEqual(items.map((i) => [i.recordingId, i.labels.length]), [['r2', 0]]);
});

test('mergeOwn: labels still in the file win for their recording', () => {
    const p = project([['r1', 'a.wav', [own('file', 0)]], ['r2', 'b.wav', [birdnet('n')]]]);
    const { project: m, fromFile } = mergeOwn(p, [[toRow(own('cat', 0))], [toRow(own('cat2', 1))]]);
    assert.deepEqual(fromFile, ['r1']);
    assert.deepEqual(m.recordings[0].annotations.map((a) => a.id), ['file']);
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
