import test from 'node:test';
import assert from 'node:assert/strict';
import { SpectrogramCache } from '../src/infrastructure/SpectrogramCache.ts';

test('the cache takes entries up to a quarter of its byte limit', () => {
    const c = new SpectrogramCache({ maxBytes: 256 * 2 ** 20 });
    assert.equal(c.accepts(64 * 2 ** 20), true);
    assert.equal(c.accepts(64 * 2 ** 20 + 1), false);
});

test('an entry the cache does not take is not written', async () => {
    const c = new SpectrogramCache({ maxBytes: 1024, minFreeBytes: 0 });
    let opened = false;
    c._open = async () => { opened = true; return null; };
    await c.set('k', { dataBuffer: new ArrayBuffer(1024), nFrames: 1, nMels: 1 });
    assert.equal(opened, false);
});

test('entries of another format are removed, current ones stay', async () => {
    const c = new SpectrogramCache();
    const current = await c.computeKey(new Float32Array([1, 2]), 48000, {});
    const deleted = [];
    const req = { result: ['0a1b', 'f1:0a1b', current] };
    const store = { getAllKeys: () => req, delete: (k) => deleted.push(k) };
    c._removeObsolete({ transaction: () => ({ objectStore: () => store }) });
    req.onsuccess();
    assert.deepEqual(deleted, ['0a1b', 'f1:0a1b']);
    assert.doesNotThrow(() => c._removeObsolete({ transaction() { throw new Error('closing'); } }));
});
