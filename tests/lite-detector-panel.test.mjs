import test from 'node:test';
import assert from 'node:assert/strict';

// ── as much of a page as the panel needs ──
class Node {
    children = []; style = {}; dataset = {}; textContent = ''; value = ''; cls = new Set();
    set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get className() { return [...this.cls].join(' '); }
    classList = { add: (c) => this.cls.add(c), remove: (c) => this.cls.delete(c), contains: (c) => this.cls.has(c), toggle: (c, on) => (on ? this.cls.add(c) : this.cls.delete(c)) };
    append(...x) { this.children.push(...x); }
    prepend(...x) { this.children.unshift(...x); }
    replaceChildren(...x) { this.children = x; }
    setAttribute() {} addEventListener() {}
    get all() { return this.children.flatMap((c) => (c instanceof Node ? [c, ...c.all] : [])); }
}
globalThis.document = { createElement: () => new Node(), createElementNS: () => new Node() };
globalThis.window = globalThis;
const { DetectorPanel } = await import('../src/ui/panels/detector-panel.ts');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const find = (t0) => ({ t0, t1: t0 + 1, f0: 1000, f1: 2000, score: 1 });
/** Panel whose detector answers when the test says so. */
function panel() {
    const s = { rec: 1, shown: [], asked: [], labelled: [] };
    const p = new DetectorPanel({
        recording: async () => (s.rec ? { id: s.rec, name: `R${s.rec}` } : null), call: () => null, template: async () => { throw new Error(); },
        detect: (id) => new Promise((done) => s.asked.push({ id, done })), show: (f) => { s.shown = f; }, goTo() {}, count: () => 3, run: async () => {},
        label: (f) => { s.labelled.push([s.rec, f.length]); return f.length; }, prefs: { get: () => null, set() {} },
    });
    const press = (text) => { const b = p.el.all.find((e) => e.onclick && e.textContent.startsWith(text)); b?.onclick({}); return !!b; };
    return { p, s, press };
}

test('finds of a recording are not kept as labels of the next one', async () => {
    const { p, s, press } = panel();
    press('Try on this recording');
    await wait(10);
    s.asked[0].done([find(1), find(2)]);
    await wait(0);
    assert.equal(s.shown.length, 2);
    s.rec = 2;
    await p.changed();
    assert.deepEqual([s.shown.length, press('Keep')], [0, false], 'nothing to keep while the new one is searched');
    await wait(10);
    assert.equal(s.asked[1].id, 2);
    s.asked[1].done([find(5)]);
    await wait(0);
    assert.ok(press('Keep 1'));
    assert.deepEqual(s.labelled, [[2, 1]]);
});

test('while a recording loads there is nothing to keep; the same one again is searched again', async () => {
    const { p, s, press } = panel();
    press('Try on this recording');
    await wait(10);
    s.asked[0].done([find(1)]);
    await wait(0);
    s.rec = null;
    await p.changed();
    assert.deepEqual([s.shown.length, press('Keep')], [0, false]);
    await wait(10);
    assert.equal(s.asked.length, 1);
    s.rec = 1;
    await p.changed();
    await wait(10);
    s.asked[1].done([find(1)]);
    await wait(0);
    assert.ok(press('Keep 1'));
});

test('a search that ends after the change of recording or after Hide shows nothing', async () => {
    const { p, s, press } = panel();
    press('Try on this recording');
    await wait(10);
    s.rec = 2;
    await p.changed();
    s.asked[0].done([find(1)]);
    await wait(0);
    assert.equal(s.shown.length, 0, 'found in the recording before');
    await wait(10);
    press('Hide');
    assert.ok(!p.el.classList.contains('is-busy'));
    s.asked[1].done([find(1)]);
    await wait(10);
    assert.equal(s.shown.length, 0);
    // hidden right after a setting was changed: the search waits for the slider and must not begin
    press('Try on this recording');
    await wait(10);
    s.asked[2].done([find(1)]);
    await wait(0);
    const slider = p.el.all.find((e) => e.type === 'range');
    slider.value = '20';
    slider.oninput();
    assert.ok(press('Hide'));
    await wait(300);
    assert.deepEqual([s.asked.length, s.shown.length], [3, 0]);
});
