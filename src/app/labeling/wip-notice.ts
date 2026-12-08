// Non-modal "work in progress" notice for the desktop app (SignaVis Lite).
// Shown on every start until the user dismisses it for the running version;
// a new release shows it again. Links to GitHub issues and the Telegram group.
import { Construction, Bug, MessagesSquare, X } from 'lucide-static';
import { prefsStorage } from '../../infrastructure/storage/prefs.ts';

export const WIP_NOTICE_KEY = 'signavis.wip-notice.dismissed';
export const ISSUES_URL = 'https://github.com/LimitlessGreen/SignaVis/issues/new/choose';
export const COMMUNITY_URL = 'https://t.me/SignaVis';

type Store = Pick<Storage, 'getItem' | 'setItem'> | null;

/** Show unless the notice was dismissed for exactly this version. */
export function shouldShowWipNotice(storage: Store, version: string): boolean {
  try { return storage?.getItem(WIP_NOTICE_KEY) !== version; } catch { return true; }
}

export function dismissWipNotice(storage: Store, version: string): void {
  try { storage?.setItem(WIP_NOTICE_KEY, version); } catch { /* private mode etc. */ }
}

const BLOCKING = '.app-modal-backdrop:not([hidden]), .label-editor-backdrop, .geo-map-backdrop, .field-schema-backdrop:not([hidden]), .xc-nokey-backdrop:not([hidden])';

export interface WipNoticeOptions {
  doc?: Document;
  version: string;
  delay?: number;
  retry?: number;
  attempts?: number;
  suppress?: () => boolean;
}

export function initWipNotice(opts: WipNoticeOptions): void {
  const { doc = document, version, delay = 1500, retry = 3000, attempts = 200, suppress } = opts;
  const storage = prefsStorage;
  if (!shouldShowWipNotice(storage, version)) return;

  let left = attempts;
  const tryShow = () => {
    const busy = suppress?.() || doc.querySelector(BLOCKING);
    if (busy) { if (--left > 0) setTimeout(tryShow, retry); return; }   // never over a dialog
    show();
  };
  setTimeout(tryShow, delay);

  function show() {
    const card = doc.createElement('aside');
    card.className = 'wip-notice';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-label', 'Work in progress');
    card.innerHTML = `
      <span class="wip-notice__icon" aria-hidden="true">${Construction}</span>
      <div class="wip-notice__body">
        <strong>Work in progress – not production-ready yet</strong>
        <span>SignaVis Lite is still under active development. Expect bugs and changes, and keep backups of your labels. Your feedback helps a lot!</span>
        <div class="wip-notice__actions">
          <a href="${ISSUES_URL}" target="_blank" rel="noopener noreferrer">${Bug}Report a problem</a>
          <a href="${COMMUNITY_URL}" target="_blank" rel="noopener noreferrer">${MessagesSquare}Feedback on Telegram</a>
        </div>
      </div>
      <button type="button" class="wip-notice__close" aria-label="Dismiss" title="Hide until the next update">${X}</button>`;
    card.querySelector('.wip-notice__close')?.addEventListener('click', () => {
      dismissWipNotice(storage, version);
      card.classList.remove('is-open');
      setTimeout(() => card.remove(), 250);
    });
    doc.body.appendChild(card);
    requestAnimationFrame(() => card.classList.add('is-open'));
  }
}
