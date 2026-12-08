import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldShowWipNotice, dismissWipNotice, WIP_NOTICE_KEY, ISSUES_URL, COMMUNITY_URL } from '../src/app/labeling/wip-notice.ts';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
}

test('feedback links point to GitHub issues and Telegram', () => {
  assert.match(ISSUES_URL, /github\.com\/LimitlessGreen\/SignaVis\/issues/);
  assert.equal(COMMUNITY_URL, 'https://t.me/SignaVis');
});

test('shown until dismissed, again after an update', () => {
  const s = memStorage();
  assert.equal(shouldShowWipNotice(s, '1.4.5'), true);
  dismissWipNotice(s, '1.4.5');
  assert.equal(shouldShowWipNotice(s, '1.4.5'), false);
  assert.equal(s.m.get(WIP_NOTICE_KEY), '1.4.5');
  assert.equal(shouldShowWipNotice(s, '1.4.6'), true);
});

test('failing or missing storage still shows the notice', () => {
  assert.equal(shouldShowWipNotice({ getItem: () => { throw new Error('denied'); } }, '1'), true);
  assert.equal(shouldShowWipNotice(null, '1'), true);
  assert.doesNotThrow(() => dismissWipNotice({ setItem: () => { throw new Error('x'); } }, '1'));
});
