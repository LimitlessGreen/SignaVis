import test from 'node:test';
import assert from 'node:assert/strict';
import { recentRow } from '../src/app/lite/home.ts';

test('recent rows: name and the folder it lies in, both path styles', () => {
    assert.deepEqual(recentRow({ kind: 'folder', path: '/data/Tropics 2019/', name: 'Tropics 2019' }), { name: 'Tropics 2019', place: '/data' });
    assert.deepEqual(recentRow({ kind: 'file', path: 'C:\\Audio\\a.wav' }), { name: 'a.wav', place: 'C:\\Audio' });
    assert.equal(recentRow({ kind: 'file', path: '/home/x/work/birds/2019/a.wav' }).place, '…/birds/2019');
    assert.equal(recentRow({ kind: 'file', path: 'D:\\a\\b\\c\\d\\e.wav' }).place, '…\\c\\d');
    assert.deepEqual(recentRow({ kind: 'folder', path: '/media', name: '' }), { name: 'media', place: '' });
});
