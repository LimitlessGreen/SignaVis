import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deployedVersion, initNewVersionHint, sameSavedContent } from '../src/app/labeling/new-version.ts';
import { SPECTROGRAM_FORMAT_VERSION } from '../src/shared/constants.ts';

const answer = (body, ok = true) => async () => ({ ok, json: async () => body });

function setup({ running = '1.0.0', fetchFn = answer({ version: '1.0.1' }), save = async () => true } = {}) {
  const el = () => ({ hidden: true, textContent: '', disabled: false });
  const o = { running, versionUrl: 'x', banner: el(), text: el(), reloadBtn: el(), laterBtn: el(), fetchFn };
  const calls = [];
  o.save = async () => { calls.push('save'); return save(); };
  o.reload = () => calls.push('reload');
  return { o, calls, check: initNewVersionHint(o) };
}

test('deployed version: null when offline, missing or unreadable', async () => {
  assert.equal(await deployedVersion('x', answer({ version: '1.2.3' })), '1.2.3');
  assert.equal(await deployedVersion('x', answer({}, false)), null);
  assert.equal(await deployedVersion('x', answer({})), null);
  assert.equal(await deployedVersion('x', async () => { throw new TypeError('offline'); }), null);
});

test('banner only when another version is deployed', async () => {
  const newer = setup();
  assert.equal(await newer.check(), true);
  assert.equal(newer.o.banner.hidden, false);
  for (const opts of [{ running: '1.0.1' }, { running: 'dev' }, { fetchFn: answer({}, false) }]) {
    const s = setup(opts);
    assert.equal(await s.check(), false);
    assert.equal(s.o.banner.hidden, true);
  }
});

test('several errors of one load share a check', async () => {
  let n = 0;
  const { check } = setup({ fetchFn: async () => { n++; return { ok: true, json: async () => ({ version: '2' }) }; } });
  await Promise.all([check(), check(), check()]);
  assert.equal(n, 1);
});

test('saves before reloading', async () => {
  const { o, calls, check } = setup();
  await check();
  await o.reloadBtn.onclick();
  assert.deepEqual(calls, ['save', 'reload']);
});

test('a failed save does not reload until confirmed', async () => {
  for (const save of [async () => false, async () => { throw new Error('quota'); }]) {
    const { o, calls, check } = setup({ save });
    await check();
    await o.reloadBtn.onclick();
    assert.deepEqual(calls, ['save']);
    assert.equal(o.reloadBtn.textContent, 'Reload anyway');
    await o.reloadBtn.onclick();
    assert.deepEqual(calls, ['save', 'reload']);
  }
});

test('a snapshot counts as saved only if it reads back the same', () => {
  const p = { labels: [{ id: 1, note: undefined }], settings: { a: 1 }, updatedAt: 1 };
  assert.equal(sameSavedContent(p, { ...JSON.parse(JSON.stringify(p)), updatedAt: 2 }), true);
  assert.equal(sameSavedContent(p, { labels: [], settings: { a: 1 } }), false);
  assert.equal(sameSavedContent(p, null), false);
});

test('the cache version follows the Rust store format', () => {
  const rust = readFileSync(new URL('../src-tauri/crates/aw-dsp/src/pyramid.rs', import.meta.url), 'utf8');
  assert.equal(Number(rust.match(/pub const FORMAT_VERSION: u32 = (\d+);/)[1]), SPECTROGRAM_FORMAT_VERSION);
});

test('"Later" while the project is being saved stops the reload', async () => {
  for (const result of [true, false]) {
    let finish;
    const { o, calls, check } = setup({ save: () => new Promise((r) => { finish = r; }) });
    await check();
    const clicked = o.reloadBtn.onclick();
    o.laterBtn.onclick();
    finish(result);
    await clicked;
    assert.deepEqual(calls, ['save']);
    assert.equal(o.banner.hidden, true);
    // The next hint offers the reload again
    await check();
    const again = o.reloadBtn.onclick();
    finish(true);
    await again;
    assert.deepEqual(calls, ['save', 'save', 'reload']);
  }
});
