// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/receive-dialog.ts — "Phones": receive BirdNET Live uploads
//
// Lite opens a write-only WebDAV endpoint in the local network; each phone
// gets an invite (join link + big QR code) that the BirdNET Live app reads.
// Uploaded sessions are imported automatically. One switch starts/stops
// receiving; phones are cards (name, uploads, last upload); network details
// and background settings are folded away. The secret of an invite is only
// shown right after creating it.
// Mockup S5/S6/S7: SignaVis-lab/plans/import-sources/mockup.html.
// ═══════════════════════════════════════════════════════════════════════

import { formatBytes, type DropInvite, type DropNewInvite, type DropStatus } from '../../../domain/catalog/catalog-types.ts';
import { catalogApi } from '../../../infrastructure/tauri/catalogApi.ts';
import { bnlImportSummary } from './import-dialog.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const AVATAR = ['#5b8def', '#9b6bdc', '#d08a3c', '#3fae8c', '#d0576b', '#6c9a3c'];
const avatarColor = (s: string) => AVATAR[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % AVATAR.length];

/** "3 min ago" from an ISO time (UTC). */
function ago(iso: string | null | undefined): string {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return iso;
    const min = Math.round((Date.now() - t) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min ago`;
    if (min < 60 * 24) return `${Math.round(min / 60)} h ago`;
    return new Date(t).toLocaleDateString();
}

/** Receiver stat "<sessions> at <iso time>" → "1 session imported 3 min ago". */
function importedText(s: string): string {
    const m = /^(\d+) at (.+)$/.exec(s);
    if (!m) return s;
    const n = Number(m[1]);
    return `${n} ${n === 1 ? 'session' : 'sessions'} imported ${ago(m[2])}`;
}

export interface ReceiveDialogOptions {
    projectRoot: string;
    onImported: () => void;
    /** Receiving started or stopped (top bar pill). */
    onState?: () => void;
}

export class ReceiveDialog {
    readonly el: HTMLElement;
    #o: ReceiveDialogOptions;
    #st: DropStatus | null = null;
    #host = '';
    #port = 8787;
    /** Invite window: closed, the form, or the new invite with its QR code. */
    #inviting: 'form' | DropNewInvite | null = null;
    #label = '';
    #audio = true;
    #wifi = true;
    #status = '';
    #busy = false;
    #menu: string | null = null;
    #timer: ReturnType<typeof setInterval> | null = null;

    constructor(o: ReceiveDialogOptions) {
        this.#o = o;
        this.el = document.createElement('div');
        this.el.className = 'lib-phones';
        this.el.addEventListener('click', (e) => void this.#onClick(e));
        this.el.addEventListener('input', (e) => this.#onInput(e));
        this.el.addEventListener('change', (e) => this.#onInput(e));
        this.el.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.#inviting) {
                e.stopPropagation();
                if (!this.#busy) { this.#inviting = null; this.#render(); }   // being created: it would come back
            }
            if (e.key === 'Enter' && this.#inviting === 'form' && (e.target as HTMLElement).dataset.k === 'label') void this.#createInvite();
        });
        void this.#refresh(true);
        // Upload counters while the view is open.
        this.#timer = setInterval(() => { if (this.el.isConnected) void this.#refresh(false); else this.dispose(); }, 3000);
    }

    dispose() {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
    }

    async #refresh(first: boolean) {
        try {
            this.#st = await catalogApi.dropStatus(this.#o.projectRoot);
            if (first || !this.#host) {
                const s = this.#st;
                this.#host = s.host && s.addresses.includes(s.host) ? s.host : s.addresses[0] ?? '127.0.0.1';
                this.#port = s.port || 8787;
            }
        } catch (e) {
            this.#status = `${e}`;
        }
        // Don't redraw under the user's cursor while they type, or over an open invite.
        const typing = this.el.contains(document.activeElement) && (document.activeElement as HTMLElement).tagName !== 'BUTTON';
        if (first || (!typing && !this.#inviting && !this.#menu)) this.#render();
        else this.#renderLive();
    }

    #onInput(e: Event) {
        const t = e.target as HTMLInputElement | HTMLSelectElement;
        switch (t.dataset.k) {
            case 'host': this.#host = t.value; break;
            case 'port': this.#port = Number(t.value) || 8787; break;
            case 'label': this.#label = t.value; break;
            case 'audio': this.#audio = (t as HTMLInputElement).checked; break;
            case 'wifi': this.#wifi = (t as HTMLInputElement).checked; break;
            case 'receiving': if (e.type === 'change') void this.#setReceiving((t as HTMLInputElement).checked); break;
        }
        const bg = t.dataset.bg as 'keepInBackground' | 'startAtLogin' | 'notify' | 'pauseAfterDays' | undefined;
        if (bg && e.type === 'change') {
            const v = bg === 'pauseAfterDays' ? ((t as HTMLInputElement).checked ? 14 : 0) : (t as HTMLInputElement).checked;
            void catalogApi.receiverSetSettings({ [bg]: v }).then((s) => {
                if (this.#st) this.#st.settings = s;
                this.#status = '';
            }).catch((err) => { this.#status = `${err}`; this.#render(); });
        }
    }

    async #run(what: string, f: () => Promise<void>) {
        this.#busy = true; this.#status = what; this.#render();
        try { await f(); } catch (err) { this.#status = `${err}`; }
        this.#busy = false; this.#render();
    }

    /** Lite already receives for other projects, at this address: their invites point there, so this one joins. */
    #joining(): { host: string; port: number; projects: number } | null {
        const s = this.#st;
        return s && !s.running && s.projects > 0 && s.host ? { host: s.host, port: s.port, projects: s.projects } : null;
    }

    async #start(): Promise<DropStatus> {
        this.#st = await catalogApi.dropStatus(this.#o.projectRoot);   // it may have started elsewhere meanwhile
        const j = this.#joining();
        return catalogApi.dropStart(this.#o.projectRoot, j?.host ?? this.#host, j?.port ?? this.#port);
    }

    async #setReceiving(on: boolean) {
        if (on) {
            await this.#run('Starting…', async () => {
                this.#st = await this.#start();
                this.#status = '';
            });
        } else {
            await this.#run('Stopping…', async () => {
                this.#st = await catalogApi.dropStop(this.#o.projectRoot);
                this.#status = 'Stopped. Phones keep their sessions queued until you start again.';
            });
        }
        this.#o.onState?.();
    }

    async #createInvite() {
        if (this.#busy) return;
        await this.#run('Creating invite…', async () => {
            if (!this.#st?.running) {
                this.#st = await this.#start();
                this.#o.onState?.();
            }
            this.#inviting = await catalogApi.dropInvite(this.#o.projectRoot, this.#label, this.#audio, this.#wifi);
            this.#label = '';
            this.#st = await catalogApi.dropStatus(this.#o.projectRoot);
            this.#status = '';
        });
        this.#o.onState?.();   // phone count in the top bar
    }

    async #onClick(e: Event) {
        const t = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
        if (!t) {
            if (this.#menu) { this.#menu = null; this.#render(); }
            return;
        }
        if (this.#busy) return;
        e.stopPropagation();
        const act = t.dataset.act;
        if (act === 'invite') {
            this.#inviting = 'form';
            this.#render();
            this.el.querySelector<HTMLInputElement>('[data-k="label"]')?.focus();
        } else if (act === 'invite-create') {
            await this.#createInvite();
        } else if (act === 'invite-close') {
            this.#inviting = null;
            this.#render();
        } else if (act === 'copy') {
            if (typeof this.#inviting !== 'object' || !this.#inviting) return;
            try { await navigator.clipboard.writeText(this.#inviting.link); this.#status = 'Link copied — send it to the phone.'; }
            catch { this.#status = 'Could not copy; select the link and copy it by hand.'; }
            this.#renderLive();
        } else if (act === 'menu') {
            this.#menu = this.#menu === t.dataset.id ? null : t.dataset.id!;
            this.#render();
        } else if (act === 'revoke') {
            const id = t.dataset.id!;
            this.#menu = null;
            await this.#run('Revoking…', async () => {
                this.#st = await catalogApi.dropRevoke(this.#o.projectRoot, id);
                this.#status = 'Invite revoked: that phone can no longer upload. Its sessions so far stay.';
            });
            this.#o.onState?.();
        } else if (act === 'import-now') {
            await this.#run('Importing…', async () => {
                const r = await catalogApi.dropImport(this.#o.projectRoot);
                this.#status = bnlImportSummary(r);
                this.#o.onImported();
            });
        }
    }

    /** Counters and status only (keeps inputs, focus and the invite window). */
    #renderLive() {
        const live = this.el.querySelector('.lib-phones-recent');
        if (live) live.innerHTML = this.#recentHtml();
        const st = this.el.querySelector('.lib-import-status');
        if (st) st.textContent = this.#status;
        if (this.#inviting && typeof this.#inviting === 'object') {
            const w = this.el.querySelector('.lib-invite-wait');
            if (w) w.innerHTML = this.#waitHtml(this.#inviting);
        }
    }

    #recentHtml(): string {
        const s = this.#st;
        if (!s?.running) return '<p class="lib-hint">Nothing arrives while receiving is off.</p>';
        const x = s.stats;
        return `<div class="lib-phones-num"><b>${x.sessions.toLocaleString()}</b><span>${x.sessions === 1 ? 'session' : 'sessions'} received</span></div>
          <div class="lib-phones-num"><b>${x.files.toLocaleString()}</b><span>${x.files === 1 ? 'file' : 'files'} · ${formatBytes(x.bytes)}</span></div>
          ${x.lastUpload ? `<p class="lib-hint">Last upload ${esc(ago(x.lastUpload))}${x.lastImport ? ` · ${esc(importedText(x.lastImport))}` : ''}</p>` : '<p class="lib-hint">Waiting for the first upload…</p>'}
          ${x.lastError ? `<p class="lib-hint lib-warn">Last problem: ${esc(x.lastError)}</p>` : ''}`;
    }

    #phoneHtml(i: DropInvite): string {
        const name = i.label || `Invite ${i.id.slice(0, 6)}`;
        const state = i.revoked ? 'revoked'
            : i.uploads ? `${i.uploads.toLocaleString()} ${i.uploads === 1 ? 'file' : 'files'}${i.lastUpload ? ` · last ${esc(ago(i.lastUpload))}` : ''}`
            : `invited ${esc(ago(i.createdAt))} · <span class="lib-warn">waiting for the first upload</span>`;
        return `<div class="lib-phone${i.revoked ? ' is-revoked' : ''}">
            <span class="lib-phone-avatar" style="--pill:${avatarColor(name)}">${esc(name.slice(0, 1).toUpperCase())}</span>
            <span class="lib-phone-text"><b>${esc(name)}</b><small>${state}</small></span>
            ${i.revoked ? '' : `<button class="btn btn--sm btn--ghost" data-act="menu" data-id="${esc(i.id)}" title="More" aria-label="More">⋯</button>
            ${this.#menu === i.id ? `<div class="lib-phone-menu"><button class="btn btn--sm btn--ghost lib-warn" data-act="revoke" data-id="${esc(i.id)}"
                title="The link stops working at once; uploads so far stay">Revoke access</button></div>` : ''}`}
          </div>`;
    }

    #waitHtml(inv: DropNewInvite): string {
        const i = this.#st?.invites.find((x) => x.id === inv.id);
        return i?.uploads ? `<span class="lib-dot is-on"></span> ${esc(inv.label || 'The phone')} has uploaded ${i.uploads.toLocaleString()} ${i.uploads === 1 ? 'file' : 'files'}.`
            : `<span class="lib-dot is-wait"></span> Waiting for ${esc(inv.label || 'the phone')}…`;
    }

    #inviteHtml(): string {
        const v = this.#inviting;
        if (!v) return '';
        const qr = typeof v === 'object';
        return `<div class="lib-invite-back" data-act="invite-close"></div>
          <div class="lib-invite" role="dialog" aria-label="Invite a phone">
            <div class="lib-import-head"><h3>Invite a phone</h3><span class="lib-spacer"></span>
              <button class="btn btn--sm btn--ghost" data-act="invite-close" title="Close (Esc)">✕</button></div>
            <div class="lib-invite-body">
              <div class="lib-invite-qr">${qr ? `<div class="lib-qr">${v.qrSvg}</div>
                  <p class="lib-hint">Scan in BirdNET Live → Settings → Upload, or with the phone's camera.</p>`
                : '<div class="lib-qr lib-qr--empty"><span>QR code appears here</span></div>'}</div>
              <div class="lib-invite-side">
                ${qr ? `<p><b>${esc(v.label || 'New phone')}</b></p>
                  <div class="lib-row"><button class="btn btn--sm" data-act="copy">Copy link</button></div>
                  <textarea class="input lib-invite-link" readonly rows="3">${esc(v.link)}</textarea>
                  <p class="lib-hint">🔒 Anyone with this code can upload to this project. It is shown only now; you can revoke it any time in “Phones”.</p>`
                : `<label class="lib-field"><span>Who is this for? <small class="lib-muted">(shown here and in the app)</small></span>
                    <input class="input" data-k="label" value="${esc(this.#label)}" placeholder="Name or team"></label>
                  <label class="lib-switch"><input type="checkbox" data-k="audio"${this.#audio ? ' checked' : ''}><span></span> Upload audio too <small class="lib-muted">— otherwise only detections</small></label>
                  <label class="lib-switch"><input type="checkbox" data-k="wifi"${this.#wifi ? ' checked' : ''}><span></span> Only on Wi‑Fi</label>
                  <div class="lib-row"><button class="btn btn--primary" data-act="invite-create"${this.#busy ? ' disabled' : ''}>Create invite</button></div>`}
              </div>
            </div>
            <div class="lib-import-foot">
              <span class="lib-invite-wait">${qr ? this.#waitHtml(v) : ''}</span><span class="lib-spacer"></span>
              ${qr ? '<button class="btn btn--primary" data-act="invite-close">Done</button>' : ''}
            </div>
          </div>`;
    }

    /** Selector of the control with the focus, to find it again after a redraw. */
    #focused(): string | null {
        const a = document.activeElement as HTMLElement | null;
        if (!a || a === this.el || !this.el.contains(a)) return null;
        if (a.tagName === 'SUMMARY') return `details:nth-of-type(${[...this.el.querySelectorAll('summary')].indexOf(a) + 1}) > summary`;
        const keys = ['k', 'bg', 'act', 'id'].filter((k) => a.dataset[k]);
        return keys.length ? keys.map((k) => `[data-${k}="${CSS.escape(a.dataset[k]!)}"]`).join('') : null;
    }

    #render() {
        const focused = this.#focused();
        const open = [...this.el.querySelectorAll<HTMLDetailsElement>('details')].map((d) => d.open);
        const s = this.#st;
        const joining = this.#joining();
        const on = !!s?.running;
        const invites = s?.invites ?? [];
        const active = invites.filter((i) => !i.revoked);
        const revoked = invites.length - active.length;
        const addrs = s?.addresses.length ? s.addresses : ['127.0.0.1'];
        const g = s?.settings;
        const box = (k: string, v: boolean, text: string, hint: string) =>
            `<label class="lib-switch"><input type="checkbox" data-bg="${k}"${v ? ' checked' : ''}><span></span> ${text} <small class="lib-muted">${hint}</small></label>`;
        this.el.innerHTML = `
          <div class="lib-phones-main">
            <div class="lib-phones-card lib-phones-head">
              <label class="lib-switch lib-switch--big"><input type="checkbox" data-k="receiving"${on ? ' checked' : ''}${this.#busy ? ' disabled' : ''}><span></span>
                <b>Receiving uploads</b></label>
              <p class="lib-hint">Phones in ${on && s?.host ? `this network (${esc(s.host)})` : 'the same network'} can upload into this project. New sessions are
                imported within seconds.${g?.keepInBackground ? ' Keeps running in the background when you close the window (tray icon).' : ''}
                ${s && s.projects > 1 ? ` Lite receives for ${s.projects} projects; each invite uploads into its own project.` : ''}</p>
              <button class="btn btn--primary" data-act="invite"${this.#busy ? ' disabled' : ''}>📱 Invite a phone</button>
            </div>
            <div class="lib-phones-card">
              <h4>Phones <small class="lib-muted">${active.length} active${revoked ? ` · ${revoked} revoked` : ''}</small></h4>
              ${invites.length ? invites.filter((i) => !i.revoked).concat(invites.filter((i) => i.revoked)).map((i) => this.#phoneHtml(i)).join('')
                : '<p class="lib-hint">No phones yet. Invite one: the BirdNET Live app scans a QR code and uploads its sessions here.</p>'}
            </div>
            <details class="lib-phones-more">
              <summary>Network: ${on && s?.url ? esc(s.url) : joining ? `${esc(joining.host)}:${joining.port}` : `${esc(this.#host)}:${this.#port}`}</summary>
              ${on ? '<p class="lib-hint">Turn receiving off to change address or port.</p>' : joining ? `<p class="lib-hint">Lite already receives here for ${joining.projects === 1 ? 'another project' : `${joining.projects} other projects`}; this project joins at the same address.</p>` : `
                <label class="lib-field"><span>Network address of this computer</span>
                  <select class="field-select" data-k="host">${addrs.map((a) => `<option${a === this.#host ? ' selected' : ''}>${esc(a)}</option>`).join('')}</select></label>
                <label class="lib-field"><span>Port</span><input class="input" type="number" min="1024" max="65535" data-k="port" value="${this.#port}"></label>`}
              <p class="lib-hint">Your firewall may ask whether Lite may accept connections; allow it for private networks.
                Uploads use plain http, which the app accepts only inside a local network.</p>
              <button class="btn btn--sm btn--ghost" data-act="import-now" title="Import everything received so far (normally automatic)">Import received now</button>
            </details>
            ${g ? `<details class="lib-phones-more">
              <summary>Background (all projects)</summary>
              ${box('keepInBackground', g.keepInBackground, 'Keep receiving when the window is closed', '— Lite stays in the tray')}
              ${box('startAtLogin', g.startAtLogin, 'Start receiving when I log in', '— only the receiver, no window')}
              ${box('notify', g.notify, 'Notify me about new sessions', '')}
              ${box('pauseAfterDays', g.pauseAfterDays > 0, 'Pause after 14 days without uploads', '— nothing listens longer than needed')}
            </details>` : ''}
            <p class="lib-import-status">${esc(this.#status)}</p>
          </div>
          <aside class="lib-phones-card lib-phones-side">
            <h4>Arriving</h4>
            <div class="lib-phones-recent">${this.#recentHtml()}</div>
          </aside>
          ${this.#inviteHtml()}`;
        this.el.querySelectorAll<HTMLDetailsElement>('details').forEach((d, i) => { d.open = open[i] ?? false; });
        if (focused) this.el.querySelector<HTMLElement>(focused)?.focus({ preventScroll: true });
    }
}
