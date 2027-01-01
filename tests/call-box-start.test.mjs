// A restored session with imported labels: the recording list counts the labels to copy while
// main.js is still being set up. Reading birdboxPanel there stopped the whole app from starting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('counting labels to copy does not need the call-box panel', () => {
    const main = readFileSync(new URL('../src/app/labeling/main.js', import.meta.url), 'utf8');
    const from = main.indexOf('function adoptSources(');
    const body = main.slice(from, main.indexOf('\n}', from));
    assert.match(body, /boxOrigin: callBoxOrigin/);
    assert.doesNotMatch(body, /birdboxPanel/);
    const set = main.indexOf('let callBoxOrigin = savedCallBoxModel().origin;');
    assert.ok(set > 0 && set < main.indexOf('countAdoptable:'), 'set before the list is first drawn');
});
