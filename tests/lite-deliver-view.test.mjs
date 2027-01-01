import test from 'node:test';
import assert from 'node:assert/strict';
import { wait } from './fixtures/fake-dom.mjs';
const { DeliverView } = await import('../src/ui/panels/deliver/deliver-view.ts');

function page(o = {}) {
    const s = { view: 'A', asked: [], started: [], folder: '/out', busy: null, ...o };
    const answer = (n) => ({ files: n, calls: n, recordings: n, seconds: n, unread: 0, channelSeconds: n, samplesMono: n, samples: n, examples: [], classes: [['Parus', n]] });
    const v = new DeliverView({
        viewKey: () => s.view, viewText: () => '3 recordings', runs: async () => [], running: () => s.busy, pickFolder: async () => '/out', name: (c) => c,
        preview: (what, name) => new Promise((done) => s.asked.push({ what, name, done: (n) => done(answer(n)) })),
        start: (job) => new Promise((done, fail) => s.started.push({ job, done, fail })),
        prefs: { get: () => JSON.stringify({ folder: s.folder }), set() {} },
    });
    const go = () => v.filesEl.querySelector('dlv-go');
    const press = () => { const b = go(); if (!b.disabled) b.onclick({}); };
    return { v, s, go, press };
}

test('only what the preview shows is written', async () => {
    const { v, s, go } = page();
    void v.show({ kind: 'labels' }, []);
    await wait(0);
    assert.ok(go().disabled, 'nothing known yet');
    s.asked.at(-1).done(2);
    await wait(0);
    assert.deepEqual([go().disabled, go().textContent], [false, 'Write 2 files']);
    // another view: the numbers are still those of the one before
    s.view = 'B';
    void v.shown();
    assert.ok(go().disabled);
    await wait(0);
    s.asked.at(-1).done(5);
    await wait(0);
    assert.deepEqual([go().disabled, go().textContent], [false, 'Write 5 files']);
});

test('pressed twice it is written once; a failed start can be tried again; another view of the same size is another task', async () => {
    const { v, s, go, press } = page();
    void v.show({ kind: 'labels' }, []);
    await wait(0);
    s.asked.at(-1).done(2);
    await wait(0);
    const b = go();
    b.onclick({}); b.onclick({});
    await wait(0);
    assert.deepEqual([s.started.length, go().disabled], [1, true]);
    s.started[0].fail(new Error('disk full'));
    await wait(0);
    assert.ok(v.filesEl.textContent.includes('disk full'));
    press();
    s.busy = 'Export 0 / 2';
    await wait(0);
    s.started[1].done();
    await wait(0);
    assert.ok(go().disabled, 'the same task is running');
    s.view = 'B';
    void v.shown();
    await wait(0);
    s.asked.at(-1).done(2);
    await wait(0);
    assert.ok(!go().disabled);
});
