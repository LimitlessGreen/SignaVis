import test from 'node:test';
import assert from 'node:assert/strict';
import { menuBar, leaves, tidy } from '../src/app/lite/menu-bar-model.ts';
import { keyHint } from '../src/ui/components/menu-bar/menu-bar.ts';
import { projectMenu, settingsMenu } from '../src/app/lite/top-menus.ts';

const ctx = (o = {}) => ({
    project: { kind: 'folder', hasCatalog: true, canRecord: true, xcToFolder: false, recentCount: 1 },
    settings: { language: 'en_uk', hasXcKey: false, dark: true, ai: true, updates: true, aiNoAsk: false },
    recents: [{ name: 'Tropics', kind: 'folder' }], languages: [{ id: 'de', label: 'de' }, { id: 'en_uk', label: 'en_uk', on: true }],
    spaces: [{ id: 'browse', title: 'Browse' }, { id: 'annotate', title: 'Annotate' }], activeSpace: 'annotate',
    panels: [{ id: 'editor', title: 'Editor', open: true, fixed: true }, { id: 'labels', title: 'Labels', open: false, fixed: false }],
    sides: { left: { any: true, shown: true }, right: { any: false, shown: false } }, maximized: false, layouts: ['Wide'],
    hasRecording: true, inView: true, canAnalyze: true, viewCount: 12, canUndo: true, canRedo: false, hasLabel: true,
    playing: false, loop: false, normalize: false, follow: [{ id: 'free', label: 'Off', on: true }],
    speeds: [{ id: '1', label: '1×', on: true }], presets: [{ id: 'bird', label: 'Birds' }], timeOnly: false, reviewReady: true, ...o,
});
const ids = (c) => leaves(menuBar(c)).map((l) => l.entry.id);
const find = (c, id) => leaves(menuBar(c)).find((l) => l.entry.id === id)?.entry;

test('every entry of the Project and Settings menus has a place in the menu bar', () => {
    const c = ctx({ project: { kind: 'folder', hasCatalog: true, canRecord: true, xcToFolder: true, recentCount: 1, legacyBirdnet: 3 } });
    const have = new Set(ids(c));
    // open-recent, export-labels and language are submenus here
    for (const e of projectMenu(c.project)) if (e.id && !['open-recent', 'export-labels'].includes(e.id)) assert.ok(have.has(`project:${e.id}`), e.id);
    for (const e of settingsMenu(c.settings)) if (e.id && e.id !== 'language') assert.ok(have.has(`settings:${e.id}`), e.id);
    const b = ctx({ project: { kind: 'browser', hasCatalog: false, canRecord: false, xcToFolder: false, recentCount: 0 } });
    assert.ok(ids(b).includes('project:new-session') && ids(b).includes('project:home') && !ids(b).includes('project:sites'));
});

test('ids are unique, first letters of the menus too (Alt + letter)', () => {
    const all = ids(ctx()).filter((x) => !x.startsWith('space:'));
    assert.equal(new Set(all).size, all.length);
    const m = menuBar(ctx()).map((x) => x.label[0]);
    assert.equal(new Set(m).size, m.length);
});

test('editor functions are off outside Annotate, without a recording or without a label', () => {
    assert.ok(!find(ctx(), 'play:toggle').disabled && !find(ctx(), 'edit:delete').disabled);
    assert.ok(find(ctx({ activeSpace: 'browse' }), 'play:toggle').disabled);
    assert.ok(find(ctx({ activeSpace: 'browse' }), 'edit:undo').disabled);
    assert.ok(find(ctx({ hasRecording: false }), 'zoom:in').disabled);
    assert.ok(find(ctx({ hasLabel: false }), 'edit:copy').disabled);
    assert.ok(find(ctx({ viewCount: 0 }), 'birdnet-view').disabled);
});

test('View: open panels are checked, the main panel cannot be closed, layouts can be used and deleted', () => {
    const c = ctx();
    assert.deepEqual([find(c, 'toggle-panel:editor').disabled, find(c, 'toggle-panel:labels').checked], [true, false]);
    assert.ok(find(c, 'layout:Wide') && find(c, 'layout-delete:Wide'));
    assert.ok(!ids(ctx({ layouts: [] })).some((x) => x.startsWith('layout-delete')));
    assert.ok(ids(c).includes('side:left') && !ids(c).includes('side:right'));
});

test('no separators at the ends or doubled', () => {
    const s = { separator: true };
    assert.deepEqual(tidy([s, false, { id: 'a' }, s, null, s, { id: 'b' }, s]), [{ id: 'a' }, s, { id: 'b' }]);
    for (const m of menuBar(ctx({ project: { kind: 'browser', hasCatalog: false, canRecord: false, xcToFolder: false, recentCount: 0 } }))) {
        assert.ok(!m.entries[0].separator && !m.entries.at(-1).separator, m.id);
    }
});

test('key hints as macOS writes them', () => {
    assert.equal(keyHint('Ctrl Shift O', true), '⌘⇧O');
    assert.equal(keyHint('Ctrl Alt B', true), '⌘⌥B');
    assert.equal(keyHint('Shift + drag', true), '⇧+ drag');
    assert.equal(keyHint('Ctrl Shift O', false), 'Ctrl Shift O');
});

test('entries of a submenu that is off are off too (Ctrl K search offers what can be used)', () => {
    for (const id of ['preset:bird', 'speed:1', 'follow:free']) {
        assert.ok(!find(ctx(), id).disabled, id);
        assert.ok(find(ctx({ activeSpace: 'browse' }), id).disabled, `${id} in Browse`);
    }
});
