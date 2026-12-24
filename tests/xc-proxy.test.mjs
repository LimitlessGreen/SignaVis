import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/xc-proxy/worker.js';
import { XenoCantoPanel, XC_PROXY_URL } from '../src/ui/panels/xc-panel.ts';

const ORIGIN = 'https://limitlessgreen.github.io';
const audio = () => new Response(new Uint8Array(20_000), { headers: { 'Content-Type': 'audio/mpeg' } });

async function withFetch(fake, run) {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url) => { calls.push(String(url)); return fake(String(url)); };
    try { return await run(calls); } finally { globalThis.fetch = real; }
}
const ask = (path, { origin = ORIGIN, method = 'GET' } = {}) =>
    worker.fetch(new Request(`https://proxy.test${path}`, { method, headers: origin ? { Origin: origin } : {} }));
const download = (useProxies = true) =>
    XenoCantoPanel.prototype._downloadAudio.call({ useProxies }, 'XC123', null, null);

test('worker: passes one recording on with CORS', () => withFetch(audio, async (calls) => {
    const res = await ask('/xc/123');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.equal(res.headers.get('Content-Type'), 'audio/mpeg');
    assert.equal((await res.arrayBuffer()).byteLength, 20_000);
    assert.deepEqual(calls, ['https://xeno-canto.org/123/download']);
}));

test('worker: answers local dev servers on any port', () => withFetch(audio, async () => {
    for (const origin of ['http://localhost:5174', 'http://127.0.0.1:5173']) {
        assert.equal((await ask('/xc/123', { origin })).headers.get('Access-Control-Allow-Origin'), origin);
    }
}));

test('worker: is not an open proxy', () => withFetch(audio, async (calls) => {
    assert.equal((await ask('/xc/123', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await ask('/xc/123', { origin: '' })).status, 403);
    assert.equal((await ask('/xc/123', { origin: 'http://localhost:5174.evil.example' })).status, 403);
    for (const path of ['/', '/xc/', '/xc/12a', '/xc/1/../../x', '/xc/https://example.com', '/xc/1234567890']) {
        assert.equal((await ask(path)).status, 404, path);
    }
    assert.equal((await ask('/xc/123', { method: 'POST' })).status, 405);
    assert.deepEqual(calls, []);
}));

test('worker: an unreachable Xeno-canto is a readable 502', () => withFetch(() => { throw new Error('down'); }, async () => {
    const res = await ask('/xc/123');
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
}));

test('download: a working direct download does not touch the proxy', () => withFetch(audio, async (calls) => {
    assert.equal((await download()).buffer.byteLength, 20_000);
    assert.equal(calls.length, 1);
}));

test('download: falls back to the proxy when the browser blocks the direct one', () => withFetch(
    (url) => { if (url.startsWith('https://xeno-canto.org')) throw new TypeError('Failed to fetch'); return audio(); },
    async (calls) => {
        const res = await download();
        assert.equal(res.buffer.byteLength, 20_000);
        assert.equal(res.audioUrl, 'https://xeno-canto.org/123/download');
        assert.equal(calls[1], `${XC_PROXY_URL}/xc/123`);
    }));

test('download: a missing recording is reported as such, other failures link to the file', async () => {
    const viaProxy = (answer) => (url) => {
        if (url.startsWith('https://xeno-canto.org')) throw new TypeError('Failed to fetch');
        return answer();
    };
    await withFetch(viaProxy(() => new Response('', { status: 404 })), () => assert.rejects(download(), { code: 'XC_NOT_FOUND' }));
    await withFetch(viaProxy(() => new Response('', { status: 502 })), () =>
        assert.rejects(download(), /https:\/\/xeno-canto\.org\/123\/download.*SignaVis proxy: HTTP 502/));
    await withFetch(() => { throw new TypeError('Failed to fetch'); }, async (calls) => {
        await assert.rejects(download(false), /Direct: Failed to fetch/);
        assert.equal(calls.length, 1);
    });
});

/** SignaVis Lite: the Rust command `xc_download` answers with `answer(args)`. */
async function inLite(answer, run) {
    const invoked = [];
    Object.assign(globalThis, {
        window: globalThis,
        __SIGNAVIS_LITE__: true,
        __TAURI_INTERNALS__: {
            transformCallback: (cb) => { globalThis.__xcProgress = cb; return 1; },
            invoke: async (cmd, args) => { invoked.push([cmd, args.id]); return answer(args); },
        },
    });
    try { return await run(invoked); } finally {
        for (const k of ['window', '__SIGNAVIS_LITE__', '__TAURI_INTERNALS__', '__xcProgress']) delete globalThis[k];
    }
}

test('Lite: downloads through Rust, without fetch or proxy, and reports progress', () => withFetch(audio, (calls) => inLite(
    () => { globalThis.__xcProgress({ index: 0, message: { received: 5_000, total: 20_000 } }); return new ArrayBuffer(20_000); },
    async (invoked) => {
        const seen = [];
        const res = await XenoCantoPanel.prototype._downloadAudio.call({ useProxies: true }, 'XC123', null, (...p) => seen.push(p));
        assert.equal(res.buffer.byteLength, 20_000);
        assert.equal(res.audioUrl, 'https://xeno-canto.org/123/download');
        assert.deepEqual(invoked, [['xc_download', 123]]);
        assert.deepEqual(seen.at(-1), [0.25, 5_000, 20_000]);
        globalThis.__xcProgress({ index: 1, message: { received: 20_000, total: 20_000 } });
        assert.deepEqual(seen.at(-1), [0.25, 5_000, 20_000], 'a late message changes nothing');
        assert.deepEqual(calls, []);
    })));

test('Lite: the proxy is the fallback, but not for a missing recording', () => withFetch(audio, async (calls) => {
    await inLite(() => { throw 'no answer in time'; }, async () => {
        assert.equal((await download()).buffer.byteLength, 20_000);
        assert.deepEqual(calls, [`${XC_PROXY_URL}/xc/123`]);
        await assert.rejects(download(false), /Direct: no answer in time/);
    });
    calls.length = 0;
    await inLite(() => { throw 'not-found'; }, () => assert.rejects(download(), { code: 'XC_NOT_FOUND' }));
    assert.deepEqual(calls, []);
}));
