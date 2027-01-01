// A player that is not displayed has width 0, which the spectrogram renderer takes as "draw the
// whole recording": a canvas of hundreds of MB for an hour (#241).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlayerState } from '../src/app/PlayerState.ts';
import { WindowEventsController } from '../src/ui/components/window-events/window-events-controller.ts';

test('the spectrogram is drawn only while its view has a width', () => {
    let draws = 0;
    const canvasWrapper = { clientWidth: 0, scrollLeft: 0 };
    const s = Object.assign(Object.create(PlayerState.prototype), {
        _showSpectrogram: true, d: { canvasWrapper }, _spectro: { hasData: true, draw() { draws++; } },
        _updateCoords() {}, _getSpectrogramDrawParams: () => ({}), _scheduleOverviewSpectrogram() {},
        _carrierLine: { update() {} }, _scheduleUiUpdate() {}, _getCurrentTime: () => 0,
    });
    s._drawSpectrogram();
    assert.equal(draws, 0);
    canvasWrapper.clientWidth = 800;
    s._drawSpectrogram();
    assert.equal(draws, 1);
});

test('hiding the player lays nothing out, showing it again does', () => {
    const before = { RO: globalThis.ResizeObserver, window: globalThis.window };
    let resized;
    globalThis.ResizeObserver = class { constructor(f) { resized = f; } observe() {} disconnect() {} };
    globalThis.window ??= {};
    try {
        const calls = [];
        const host = new Proxy({ audioBuffer: {}, pixelsPerSecond: 100 }, {
            get: (t, k) => (k in t ? t[k] : () => { calls.push(k); }),
        });
        const views = [{ clientWidth: 800 }, { clientWidth: 800 }];
        new WindowEventsController(host, views).bind(() => {});
        for (const v of views) v.clientWidth = 0;
        resized();
        assert.deepEqual(calls, []);
        views[0].clientWidth = 800;
        resized();
        assert.ok(calls.includes('_drawSpectrogram') && calls.includes('_setPixelsPerSecond'));
    } finally {
        globalThis.ResizeObserver = before.RO;
        if (before.window === undefined) delete globalThis.window;
    }
});

test('the waveform counts as a view: alone on screen it is still laid out', async () => {
    const before = { RO: globalThis.ResizeObserver, window: globalThis.window, document: globalThis.document };
    const observed = [];
    let resized;
    globalThis.ResizeObserver = class { constructor(f) { resized = f; } observe(el) { observed.push(el); } disconnect() {} };
    globalThis.window ??= {};
    globalThis.document ??= { addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
    try {
        const { bindUiControllers } = await import('../src/app/bindUiControllers.ts');
        const el = (clientWidth) => ({ clientWidth, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, style: {}, dataset: {} });
        const views = { canvasWrapper: el(0), waveformWrapper: el(800), overviewContainer: el(0) };
        const d = new Proxy(views, { get: (t, k) => (t[k] ??= el(0)) });
        const calls = [];
        const state = new Proxy({ audioBuffer: {}, _presets: { bindEvents() {} } }, { get: (t, k) => (k in t ? t[k] : () => { calls.push(k); }) });
        bindUiControllers(d, state, () => {});
        assert.ok(observed.includes(d.waveformWrapper));
        resized();
        assert.ok(calls.includes('_drawMainWaveform'));
    } finally {
        globalThis.ResizeObserver = before.RO;
        if (before.window === undefined) delete globalThis.window;
        if (before.document === undefined) delete globalThis.document;
    }
});
