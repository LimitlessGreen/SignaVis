import test from 'node:test';
import assert from 'node:assert/strict';
import { agoText, canCancel, canPutFirst, firstPriority, guessSite, inviteText, jobText, join, lookText, manages, nameFormat, namesOnly, parent, withMeaning, workerText } from '../src/app/lite/server-admin.ts';

const job = (o = {}) => ({ id: 1, kind: 'birdnet', label: 'Spring', status: 'queued', priority: 0, total: 1200, done: 0, errors: 0, workers: 0, report: null, lastError: null, createdBy: 'anna', createdAt: 0, ...o });
const as = (role) => ({ id: 1, name: 'Owls', role, recordings: 0, members: 0, openJobs: 0 });
const anna = { id: 1, name: 'anna', role: 'user' }, ben = { id: 2, name: 'ben', role: 'user' }, root = { id: 3, name: 'root', role: 'admin' };

test('offered is what the server allows', () => {
    assert.deepEqual(['admin', 'manager', 'member'].map((r) => manages(as(r))), [true, true, false]);
    assert.deepEqual([canCancel(job(), as('member'), anna), canCancel(job(), as('member'), ben), canCancel(job(), as('manager'), ben), canCancel(job({ status: 'done' }), as('admin'), root)], [true, false, true, false]);
});

test('the order of jobs is for administrators, and only where it changes something', () => {
    const a = job(), b = job({ id: 2 }), scan = job({ id: 0, kind: 'scan' }), old = job({ id: 0, status: 'done', priority: 9 });
    assert.equal(canPutFirst(b, [a, b], anna), false);
    assert.equal(canPutFirst(b, [a, b], root), true);
    assert.equal(canPutFirst(a, [a, b], root), false, 'it is first');
    assert.equal(canPutFirst(a, [a, { ...b, priority: 1 }], root), true);
    assert.equal(canPutFirst(a, [scan, old, a], root), false, 'neither scans nor what has ended is in the way');
    assert.equal(firstPriority([old, a, { ...b, priority: 2 }]), 3);
    assert.equal(firstPriority([]), 1);
});

test('jobs, workers and times in words', () => {
    assert.equal(jobText(job()), 'waiting, 1 200 recordings');
    assert.equal(jobText(job({ status: 'running', done: 300, errors: 1, workers: 2 })), '300 of 1 200, 1 error, 2 workers');
    assert.equal(jobText(job({ status: 'running' })), '0 of 1 200, no worker is on it');
    assert.equal(jobText(job({ kind: 'scan', status: 'done', report: { found: 10, new: 2, unmatched: 1 } })), '10 files, 2 new, 1 without site or time: their names do not fit');
    assert.equal(jobText(job({ kind: 'scan', status: 'failed', lastError: 'is it mounted?' })), 'failed: is it mounted?');
    const now = 1e12, min = 60_000;
    assert.deepEqual([null, now, now - 5 * min, now - 5 * 60 * min, now - 72 * 60 * min].map((t) => agoText(t, now)), ['never', 'just now', '5 min ago', '5 h ago', '3 days ago']);
    const w = { id: 1, name: 'pc', version: '1', lastSeen: now, busy: true };
    assert.deepEqual([workerText(w, now), workerText({ ...w, busy: false }, now), workerText({ ...w, lastSeen: now - 10 * min }, now)], ['computing', 'waiting for work', 'away, last heard 10 min ago']);
});

test('folders on the server', () => {
    assert.deepEqual([join('', 'a'), join('a', 'b'), parent('a/b'), parent('a')], ['a', 'a/b', 'a', '']);
    const pv = (o = {}) => ({ perPattern: [10], unmatched: 0, groups: [{ site: 'S1' }, { site: 'S2' }, { site: 'S1' }], issues: [], samples: [], ...o });
    const look = (preview, o = {}) => ({ files: 10, more: false, suggestions: [], preview, ...o });
    assert.deepEqual(lookText(look(pv())), { text: '10 audio files, 2 sites.', bad: false });
    assert.deepEqual(lookText(look(pv({ unmatched: 3, issues: [{ kind: 'no-start', count: 1 }] }), { files: 5000, more: true })),
        { text: 'The first 5 000 audio files, 2 sites, 3 with other names, for which nothing is read, 1 without a time.', bad: true });
    assert.deepEqual(lookText(look(pv({ perPattern: [], unmatched: 10, groups: [] }))), { text: '10 audio files. No site and no time is read from the names.', bad: true });
    assert.equal(lookText(look(null, { files: 0 })).bad, true);
    assert.deepEqual(lookText(look(null, { files: 0, unreadable: 1 })), { text: 'No audio found. 1 folder or file could not be read by the server.', bad: true });
    assert.deepEqual(lookText(look(pv(), { unreadable: 2 })), { text: '10 audio files, 2 sites. 2 folders or files could not be read by the server.', bad: true });
    assert.deepEqual([namesOnly(60).patterns, namesOnly(60).utcOffsetMin], [[], 60]);
});

test('an invitation holds all that is needed', () => {
    const t = inviteText('https://x.org', { id: 1, name: 'anna', role: 'user', token: 'sv_1' }, 'Owls');
    for (const s of ['https://x.org', 'sv_1', 'Owls']) assert.ok(t.includes(s), s);
    assert.equal(inviteText('https://x.org', { id: 1, name: 'pc-1', role: 'worker', token: 'sv_1' }), 'SIGNAVIS_TOKEN=sv_1 signavis-worker --server https://x.org --name pc-1');
    assert.ok(inviteText('https://x.org', { id: 1, name: "a'; rm b", role: 'worker', token: 'sv_1' }).endsWith("--name 'a'\\''; rm b'"));
    assert.ok(inviteText('https://x.org/a&b(1)', { id: 1, name: 'pc', role: 'worker', token: 'sv_1' }).endsWith("--server 'https://x.org/a&b(1)' --name pc"));
});

test('the site is guessed from the first folder, by its whole name', () => {
    const p = (patterns, ...m) => ({ name: 'p', patterns, mappings: m.map(([field, role, format]) => (format ? { field, role, format } : { field, role })), utcOffsetMin: 0, derivedDirs: [] });
    const T = '{start:%Y%m%d_%H%M%S}.wav', start = ['start', 'start'];
    assert.deepEqual(guessSite(p([`SK{sk}/${T}`, 'readme.wav'], ['sk', 'meta:sk'], start)).mappings, [{ field: 'sk', role: 'site', format: 'SK{}' }, { field: 'start', role: 'start' }]);
    assert.deepEqual(guessSite(p([`{a}/${T}`], ['a', 'meta:a'], start)).mappings[0], { field: 'a', role: 'site' });
    const one = guessSite(p([`Moor/${T}`], start));
    assert.deepEqual([one.patterns, one.mappings[0].role], [[`{site}/${T}`], 'site']);
    for (const same of [p([`Rekorder_{rekorder}/${T}`], ['rekorder', 'device'], start), p([`x/{site}/${T}`], ['site', 'site'], start), p([T], start)]) assert.deepEqual(guessSite(same), same);
    assert.equal(nameFormat(['a/Plot {n:int}_x.wav'], 'n'), 'Plot {}');
    const q = p([`SK{sk}/${T}`], ['sk', 'site', 'Skog {}'], start);
    assert.deepEqual(withMeaning(q, 'sk', 'device').mappings[0], { field: 'sk', role: 'device', format: 'Skog {}' });
    assert.deepEqual(withMeaning(q, 'sk', 'meta').mappings[0], { field: 'sk', role: 'meta:sk' });
});

// ── The dialog, on the little of a page that it needs ────────────────────

async function dialog(answer) {
    const on = {}, asked = [], before = { document: globalThis.document, window: globalThis.window };
    const el = { className: '', innerHTML: '', isConnected: true, addEventListener: (type, f) => { on[type] = f; }, querySelector: () => null };
    globalThis.document = { createElement: () => el };
    globalThis.window = { __TAURI_INTERNALS__: { invoke: async (cmd, a) => {
        if (cmd === 'server_login') return { address: 'https://x', me: root, remembered: true };
        if (cmd === 'catalog_profiles') return [];
        asked.push(a);
        return answer(a);
    } } };
    const wait = () => new Promise((r) => { setTimeout(r, 20); });
    const { ServerAdmin } = await import('../src/ui/panels/library/server-admin-dialog.ts');
    const d = new ServerAdmin({ projectRoot: '/p', address: 'https://x', token: null, project: null, onBack() {} });
    await wait();
    return {
        el, asked,
        click: (act, data = {}) => { on.click({ target: { closest: () => ({ dataset: { act, ...data } }) } }); return wait(); },
        change: (k, value) => { on.change({ target: { dataset: { k }, value } }); return wait(); },
        end: () => { d.dispose(); Object.assign(globalThis, before); },
    };
}

test('a folder is only added with the profile whose result was shown', async () => {
    let away = false;
    const d = await dialog(({ method, path, body }) => {
        if (path === '/projects') return [as('admin')];
        if (path.startsWith('/folders?')) return { path: 'rec', folders: [], more: false };
        if (path === '/folders/look') {
            if (away) throw 'server away';
            return { files: 2, more: false, unreadable: 0, preview: body.profile ? { perPattern: [2], unmatched: 0, groups: [{ site: 'A' }], issues: [], samples: [] } : null,
                suggestions: [{ pattern: '{site}/{start:%Y%m%d_%H%M%S}.wav', mappings: [{ field: 'site', role: 'site' }, { field: 'start', role: 'start' }], matches: 2 }] };
        }
        return method === 'POST' ? { id: 5 } : [];
    });
    try {
        const added = () => d.asked.filter((a) => a.method === 'POST' && a.path.endsWith('/roots')).map((a) => a.body.profile.patterns.length);
        await d.click('adm-folder');
        away = true;
        await d.click('adm-folder-look');
        assert.match(d.el.innerHTML, /server away/);
        await d.click('adm-folder-add');
        assert.deepEqual(added(), [], 'nothing was shown yet');
        away = false;
        await d.click('adm-folder-look');
        away = true;
        await d.change('folder-how', 'names');
        assert.match(d.el.innerHTML, /server away/);
        assert.match(d.el.innerHTML, /value="suggested" selected/, 'still what the table shows');
        await d.click('adm-folder-add');
        assert.deepEqual(added(), [1]);
    } finally { d.end(); }
});
