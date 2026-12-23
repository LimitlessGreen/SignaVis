import test from 'node:test';
import assert from 'node:assert/strict';

import { CatalogView, VIEW_PAGE } from '../src/domain/catalog/catalog-view.ts';

/** Fake catalog: `n` recordings with ids 1..n; filter.siteIds keeps ids whose (id % 3) is in it. */
function fakeApi(n, opts = {}) {
    const calls = { facets: 0, list: 0, datasets: 0 };
    const all = Array.from({ length: n }, (_, i) => ({ id: i + 1, path: `r${i + 1}.wav` }));
    const match = (f) => all.filter((r) => !f.siteIds?.length || f.siteIds.includes(r.id % 3));
    return {
        calls,
        datasets: opts.datasets ?? [],
        api: {
            async facets(_root, f) {
                calls.facets++;
                if (opts.fail) throw new Error('db locked');
                await opts.delay?.(f);
                return { total: match(f).length, sites: [], devices: [], tags: [] };
            },
            async heatmap() { return [{ day: '2026-03-15', hour: 20, count: 1 }]; },
            async list(_root, f, _sort, after, limit) {
                calls.list++;
                const rows = match(f);
                const start = after ? rows.findIndex((r) => r.id === after.id) + 1 : 0;
                const page = rows.slice(start, start + limit);
                const last = page[page.length - 1];
                return { rows: page, next: start + limit < rows.length ? { id: last.id } : null };
            },
            async datasets() { calls.datasets++; return opts.datasets ?? []; },
        },
    };
}

const changes = (view) => {
    const seen = [];
    view.subscribe((c) => seen.push(c));
    return seen;
};

test('reload loads facets and the first page, then announces query and rows', async () => {
    const { api } = fakeApi(1200);
    const v = new CatalogView('/p', api);
    const seen = changes(v);
    await v.reload();
    assert.equal(v.total, 1200);
    assert.equal(v.rows.length, VIEW_PAGE);
    assert.ok(v.hasMore);
    assert.deepEqual(seen, ['loading', 'query', 'rows', 'ready']);
    assert.equal(v.loading, false);
});

test('rowAt pages forward until the row is there', async () => {
    const { api } = fakeApi(1200);
    const v = new CatalogView('/p', api);
    await v.reload();
    const r = await v.rowAt(1100);
    assert.equal(r.id, 1101);
    assert.equal(v.rows.length, 1200);
    assert.equal(await v.rowAt(5000), null);
});

test('a newer filter wins over a slower older reload', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { api } = fakeApi(30, { delay: (f) => (f.siteIds?.[0] === 1 ? gate : null) });
    const v = new CatalogView('/p', api);
    const slow = v.setFilter({ siteIds: [1] });
    await v.setFilter({ siteIds: [2] });
    release();
    await slow;
    assert.deepEqual(v.filter, { siteIds: [2] });
    assert.deepEqual(v.rows.map((r) => r.id), [2, 5, 8, 11, 14, 17, 20, 23, 26, 29]);
    assert.equal(v.total, 10);
});

test('errors are kept in the view, not thrown', async () => {
    const { api } = fakeApi(5, { fail: true });
    const v = new CatalogView('/p', api);
    const seen = changes(v);
    await v.reload();
    assert.equal(v.facets, null);
    assert.match(v.error, /db locked/);
    assert.deepEqual(seen, ['loading', 'query', 'ready']);
});

test('select: click, ctrl and shift build the picks; reload clears them unless kept', async () => {
    const { api } = fakeApi(20);
    const v = new CatalogView('/p', api);
    await v.reload();
    v.select(2);
    assert.deepEqual([...v.picked], [3]);
    v.select(5, { shift: true });
    assert.deepEqual([...v.picked].sort((a, b) => a - b), [3, 4, 5, 6]);
    v.select(9, { ctrl: true });
    assert.equal(v.pickedCount, 5);
    assert.equal(v.current, 9);
    assert.deepEqual(v.selection.ids.length, 5);
    await v.reload({ keepPicks: true });
    assert.equal(v.pickedCount, 5);
    assert.equal(v.current, -1, 'the current row belongs to the old row order');
    await v.reload();
    assert.equal(v.pickedCount, 0);
});

test('selectAllShown: the selection is a copy of the filter', async () => {
    const { api } = fakeApi(20);
    const v = new CatalogView('/p', api);
    await v.setFilter({ siteIds: [1] });
    v.selectAllShown();
    const sel = v.selection;
    assert.equal(v.pickedCount, 7);
    assert.ok(v.isPicked(999));
    v.filter.siteIds.push(2);
    assert.deepEqual(sel.filter.siteIds, [1], 'later edits must not widen a bulk edit');
    v.pickIds([4, 5]);
    assert.equal(v.pickAll, false);
    assert.deepEqual(v.selection, { ids: [4, 5] });
    v.selectNone();
    assert.deepEqual(v.selection, {});
});

test('datasets: open static and dynamic, dirty when the filter differs, dropped when deleted', async () => {
    const datasets = [
        { id: 1, name: 'Fixed', kind: 'static', recordings: 3, ranges: 0 },
        { id: 2, name: 'Night', kind: 'filter', filter: { siteIds: [1] }, recordings: 7, ranges: 0 },
    ];
    const f = fakeApi(20, { datasets });
    const v = new CatalogView('/p', f.api);
    await v.openDataset(1);
    assert.deepEqual(v.filter, { datasetId: 1 });
    assert.equal(v.active.name, 'Fixed');
    await v.openDataset(2);
    assert.deepEqual(v.filter, { siteIds: [1] });
    assert.equal(v.dirty, false);
    await v.updateFilter((x) => { x.siteIds = [1, 2]; });
    assert.equal(v.dirty, true);
    assert.deepEqual(datasets[1].filter, { siteIds: [1] }, 'the saved filter is not changed in place');
    datasets.splice(1, 1);
    v.datasetsChanged();
    await v.reload();
    assert.equal(v.activeDs, null);
    await v.openDataset(null);
    assert.deepEqual(v.filter, {});
});

test('dataset counts are not re-read on every filter change', async () => {
    const f = fakeApi(20);
    const v = new CatalogView('/p', f.api);
    await v.reload();
    await v.updateFilter((x) => { x.siteIds = [1]; });
    await v.updateFilter((x) => { x.siteIds = [2]; });
    assert.equal(f.calls.datasets, 1);
    v.datasetsChanged();
    await v.reload();
    assert.equal(f.calls.datasets, 2);
});

test('dispose: no more events, late pages are dropped', async () => {
    const { api } = fakeApi(20);
    let release, started;
    const gate = new Promise((r) => { release = r; });
    const listStarted = new Promise((r) => { started = r; });
    const v = new CatalogView('/p', { ...api, async list(...a) { started(); await gate; return api.list(...a); } });
    const seen = changes(v);
    const p = v.reload();
    await listStarted;   // the page request is really under way
    v.dispose();
    release();
    await p;
    assert.equal(v.rows.length, 0, 'the late page is not taken');
    assert.ok(!seen.includes('rows'));
});

test('allTotal: the whole catalog is counted once, again only after catalogChanged', async () => {
    const { api, calls } = fakeApi(9);
    const v = new CatalogView('/p', api);
    await v.setFilter({ siteIds: [1] });
    assert.equal(v.total, 3);
    assert.equal(v.allTotal, 9);
    const before = calls.facets;
    await v.setFilter({ siteIds: [2] });
    assert.equal(calls.facets - before, 1, 'no second count of the whole catalog');
    v.catalogChanged();
    await v.setFilter({ siteIds: [0] });
    assert.equal(calls.facets - before, 3);
    await v.setFilter({});
    assert.equal(v.allTotal, 9, 'without a filter the facets are the whole catalog');
});

test('clearChip removes one part of the filter and reloads; all clears the dataset too', async () => {
    const ds = [{ id: 4, name: 'Fixed', kind: 'static', count: 2 }];
    const { api } = fakeApi(9, { datasets: ds });
    const v = new CatalogView('/p', api);
    await v.openDataset(4);
    await v.setFilter({ ...v.filter, siteIds: [1, 2] });
    await v.clearChip('site', 1);
    assert.deepEqual(v.filter.siteIds, [2]);
    assert.equal(v.activeDs, 4);
    await v.clearChip('dataset');
    assert.equal(v.filter.datasetId, null);
    assert.equal(v.activeDs, null, 'a static dataset closes with its chip');
    await v.clearChip('all');
    assert.deepEqual(v.filter, {});
});

test('noteReview: rows and counts change in place, opening never undoes done', async () => {
    const { api } = fakeApi(5);
    const v = new CatalogView('/p', api);
    await v.reload();
    const seen = changes(v);
    v.noteReview([1, 2], 'done');
    assert.deepEqual([v.rows[0].review, v.rows[1].review, v.rows[2].review ?? null], ['done', 'done', null]);
    assert.equal(v.facets.reviewDone, 2);
    v.noteReview([2, 3], 'open', true);   // 2 stays done
    assert.deepEqual(v.rows.slice(0, 3).map((r) => r.review), ['done', 'done', 'open']);
    assert.deepEqual([v.facets.reviewOpen, v.facets.reviewDone], [1, 2]);
    v.noteReview([3], 'done');
    assert.deepEqual([v.facets.reviewOpen, v.facets.reviewDone], [0, 3]);
    v.noteReview([3], 'done');   // no change, no event
    assert.deepEqual(seen, ['review', 'review', 'review']);
    assert.equal(v.rows.length, 5, 'no reload');
});

test('view list texts: position and review state', async () => {
    const { positionText, reviewText, rowSub } = await import('../src/ui/panels/library/view-list.ts');
    assert.equal(rowSub({ site: 'S7', startMs: Date.UTC(2023, 2, 15, 20, 30), localOffsetMin: 60, labels: 2 }), 'S7 · 03-15 21:30 · 2 labels');
    assert.equal(rowSub({ site: null, startMs: null, labels: 0 }), 'no site, no start time');
    assert.equal(positionText(-1, 3481), `– / ${(3481).toLocaleString()}`);
    assert.equal(positionText(127, 3481), `128 / ${(3481).toLocaleString()}`);
    assert.equal(reviewText({ review: null }), 'new');
    assert.equal(reviewText({}), 'new');
    assert.equal(reviewText({ review: 'done' }), 'done');
});

test('ctrl-click after select all leaves only that row out, also for unloaded pages', async () => {
    const { api } = fakeApi(1200);
    const v = new CatalogView('/p', api);
    await v.reload();
    v.selectAllShown();
    v.select(3, { ctrl: true });
    assert.equal(v.pickAll, true);
    assert.equal(v.isPicked(4), false);
    assert.equal(v.isPicked(5), true);
    assert.equal(v.pickedCount, 1199);
    assert.deepEqual(v.selection.exclude, [4]);
    v.select(3, { ctrl: true });
    assert.equal(v.isPicked(4), true);
    assert.equal(v.selection.exclude, undefined);
});

test('an older openDataset finishing late does not replace a newer "all recordings"', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { api } = fakeApi(30, { datasets: [{ id: 7, kind: 'filter', filter: { siteIds: [1] } }] });
    const slow = { ...api, async datasets() { await gate; return [{ id: 7, kind: 'filter', filter: { siteIds: [1] } }]; } };
    const v = new CatalogView('/p', slow);
    const a = v.openDataset(7);
    const b = v.openDataset(null);
    release();
    await Promise.all([a, b]);
    assert.equal(v.activeDs, null);
    assert.deepEqual(v.filter, {});
});

test('a failing first page is the view error, not an empty result', async () => {
    const { api } = fakeApi(30);
    const v = new CatalogView('/p', { ...api, async list() { throw new Error('disk gone'); } });
    await v.reload();
    assert.match(String(v.error), /disk gone/);
});

test('a new query does not wait for the page request of the old one', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { api } = fakeApi(30);
    let first = true;
    const v = new CatalogView('/p', { ...api, async list(...a) { if (first) { first = false; await gate; } return api.list(...a); } });
    const old = v.reload();
    await new Promise((r) => setTimeout(r, 0));
    await v.setFilter({ siteIds: [1] });
    assert.equal(v.rows.length, 10, 'new rows are there while the old request still hangs');
    release();
    await old;
    assert.ok(v.rows.every((r) => r.id % 3 === 1), 'old rows were dropped');
});

test('a recording opened from elsewhere moves the cursor to its row', async () => {
    const { api } = fakeApi(30);
    const v = new CatalogView('/p', api);
    await v.reload();
    v.setCurrent(4);
    const seen = [];
    v.subscribe((c) => seen.push(c));
    v.setCurrentId(v.rows[7].id);
    assert.equal(v.current, 7, 'next / previous go on from the opened recording');
    assert.deepEqual(seen, ['selection']);
    v.setCurrentId(999_999);
    assert.equal(v.current, -1, 'not in the loaded rows: no other recording stays marked');
});
