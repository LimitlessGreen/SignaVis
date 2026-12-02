// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/receive-dialog.ts — Lite receives BirdNET Live uploads
//
// Lite opens a write-only WebDAV endpoint in the local network; each
// contributor gets an invite (join link + QR code) that the BirdNET Live
// app reads. Uploaded sessions are imported automatically. The secret of an
// invite is only shown right after creating it.
// ═══════════════════════════════════════════════════════════════════════

import { formatBytes, type DropNewInvite, type DropStatus } from '../../../domain/catalog/catalog-types.ts';
import { catalogApi } from '../../../infrastructure/tauri/catalogApi.ts';
import { bnlImportSummary } from './import-dialog.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export interface ReceiveDialogOptions {
    projectRoot: string;
    onImported: () => void;
}

export class ReceiveDialog {
    readonly el: HTMLElement;
    #o: ReceiveDialogOptions;
    #st: DropStatus | null = null;
    #host = '';
    #port = 8787;
    #label = '';
    #audio = true;
    #wifi = true;
    #invite: DropNewInvite | null = null;
    #status = '';
    #busy = false;
    #timer: ReturnType<typeof setInterval> | null = null;

    constructor(o: ReceiveDialogOptions) {
        this.#o = o;
        this.el = document.createElement('div');
        this.el.className = 'lib-import lib-receive';
        this.el.addEventListener('click', (e) => void this.#onClick(e));
        this.el.addEventListener('input', (e) => this.#onInput(e));
        this.el.addEventListener('change', (e) => this.#onInput(e));
        void this.#refresh(true);
        // Upload counters while the dialog is open.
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
        // Don't redraw under the user's cursor while they type a label.
        if (first || !this.el.contains(document.activeElement) || (document.activeElement as HTMLElement).tagName === 'BUTTON') this.#render();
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

    async #onClick(e: Event) {
        const t = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
        if (!t || this.#busy) return;
        e.stopPropagation();
        const act = t.dataset.act;
        const run = async (what: string, f: () => Promise<void>) => {
            this.#busy = true; this.#status = what; this.#render();
            try { await f(); } catch (err) { this.#status = `${err}`; }
            this.#busy = false; this.#render();
        };
        if (act === 'start') {
            await run('Starting…', async () => {
                this.#st = await catalogApi.dropStart(this.#o.projectRoot, this.#host, this.#port);
                this.#status = '';
            });
        } else if (act === 'stop') {
            await run('Stopping…', async () => {
                this.#st = await catalogApi.dropStop(this.#o.projectRoot);
                this.#invite = null;
                this.#status = 'Stopped. Phones keep their uploads queued until you start again.';
            });
        } else if (act === 'invite') {
            await run('Creating invite…', async () => {
                this.#invite = await catalogApi.dropInvite(this.#o.projectRoot, this.#label, this.#audio, this.#wifi);
                this.#label = '';
                this.#st = await catalogApi.dropStatus(this.#o.projectRoot);
                this.#status = '';
            });
        } else if (act === 'copy') {
            if (!this.#invite) return;
            try { await navigator.clipboard.writeText(this.#invite.link); this.#status = 'Link copied.'; }
            catch { this.#status = 'Could not copy; select the link and copy it by hand.'; }
            this.#renderLive();
        } else if (act === 'hide-invite') {
            this.#invite = null;
            this.#render();
        } else if (act === 'revoke') {
            const id = t.dataset.id!;
            await run('Revoking…', async () => {
                this.#st = await catalogApi.dropRevoke(this.#o.projectRoot, id);
                if (this.#invite?.id === id) this.#invite = null;
                this.#status = 'Invite revoked: that link no longer works.';
            });
        } else if (act === 'import-now') {
            await run('Importing…', async () => {
                const r = await catalogApi.dropImport(this.#o.projectRoot);
                this.#status = bnlImportSummary(r);
                this.#o.onImported();
            });
        }
    }

    /** Counters and status only (keeps inputs and focus). */
    #renderLive() {
        const live = this.el.querySelector('.lib-receive-live');
        if (live) live.innerHTML = this.#liveHtml();
        const st = this.el.querySelector('.lib-import-status');
        if (st) st.textContent = this.#status;
    }

    #liveHtml(): string {
        const s = this.#st;
        if (!s?.running) return '';
        const x = s.stats;
        return `<div class="lib-summary">
            <span><b>${x.sessions.toLocaleString()}</b> ${x.sessions === 1 ? 'session' : 'sessions'} received</span>
            <span><b>${x.files.toLocaleString()}</b> ${x.files === 1 ? 'file' : 'files'} (${formatBytes(x.bytes)})</span>
            ${x.lastUpload ? `<span>last ${esc(x.lastUpload.replace('T', ' ').replace('Z', ' UTC'))}</span>` : ''}
          </div>
          ${x.lastError ? `<p class="lib-hint">Last problem: ${esc(x.lastError)}</p>` : ''}`;
    }

    /** App-wide: keep receiving without a window, start at login, notifications, pause when quiet. */
    #backgroundHtml(): string {
        const g = this.#st?.settings;
        if (!g) return '';
        const box = (k: string, on: boolean, text: string) =>
            `<label class="lib-check"><input type="checkbox" data-bg="${k}"${on ? ' checked' : ''}> ${text}</label>`;
        return `<div class="lib-field lib-field--wide"><span>In the background (all projects)</span>
            ${box('keepInBackground', g.keepInBackground, 'Keep receiving when the window is closed (Lite stays in the tray)')}
            ${box('startAtLogin', g.startAtLogin, 'Start receiving when I log in (no window)')}
            ${box('notify', g.notify, 'Notify me about new sessions')}
            ${box('pauseAfterDays', g.pauseAfterDays > 0, 'Pause after 14 days without uploads')}</div>`;
    }

    #render() {
        const s = this.#st;
        const other = s && !s.running && s.runningProject ? s.runningProject : null;
        const active = (s?.invites ?? []).filter((i) => !i.revoked);
        const revoked = (s?.invites ?? []).length - active.length;
        const addrs = s?.addresses.length ? s.addresses : ['127.0.0.1'];
        const inv = this.#invite;
        this.el.innerHTML = `
          <div class="lib-import-form">
            <p class="lib-hint">Phones with the BirdNET Live app upload their sessions straight into this project while they are in the same
              network as this computer. Each person gets an invite (link or QR code); their sessions are imported a few seconds after they arrive.</p>
            ${s?.running ? `
              <div class="lib-field"><span>Receiving at</span>
                <span class="lib-row"><input class="input" readonly value="${esc(s.url)}">
                <button class="btn btn--sm" data-act="stop" title="Stops receiving for all projects; phones keep their sessions"${this.#busy ? ' disabled' : ''}>Stop</button></span></div>
              <div class="lib-receive-live">${this.#liveHtml()}</div>
              ${s.projects > 1 ? `<p class="lib-hint">Lite receives for ${s.projects} projects at this address; each invite uploads into its own project.</p>` : ''}
              ${this.#backgroundHtml()}` : `
              <label class="lib-field"><span>Network address of this computer</span>
                <select class="field-select" data-k="host">${addrs.map((a) => `<option${a === this.#host ? ' selected' : ''}>${esc(a)}</option>`).join('')}</select></label>
              <label class="lib-field"><span>Port</span><input class="input" type="number" min="1024" max="65535" data-k="port" value="${this.#port}"></label>
              ${other ? `<p class="lib-hint">Lite is receiving for another project (${esc(other)}); starting here stops that.</p>` : ''}
              <div class="lib-row"><button class="btn btn--primary" data-act="start"${this.#busy ? ' disabled' : ''}>Start receiving</button></div>
              <p class="lib-hint">Your firewall may ask whether Lite may accept connections; allow it for private networks.
                Uploads use plain http, which the app accepts only inside a local network.</p>`}
            ${s?.running ? `
              <div class="lib-field lib-field--wide"><span>New invite</span>
                <input class="input" data-k="label" value="${esc(this.#label)}" placeholder="Name or team (shown to you, and in the app)"></div>
              <label class="lib-check"><input type="checkbox" data-k="audio"${this.#audio ? ' checked' : ''}> Suggest uploading audio (otherwise only detections)</label>
              <label class="lib-check"><input type="checkbox" data-k="wifi"${this.#wifi ? ' checked' : ''}> Suggest uploading on Wi‑Fi only</label>
              <div class="lib-row"><button class="btn btn--sm" data-act="invite"${this.#busy ? ' disabled' : ''}>Create invite</button></div>` : ''}
            ${active.length || revoked ? `
              <div class="lib-field lib-field--wide"><span>Invites</span>
                <table class="lib-invites"><tbody>${active.map((i) => `<tr>
                  <td>${esc(i.label || i.id)}</td>
                  <td>${i.uploads ? `${i.uploads.toLocaleString()} ${i.uploads === 1 ? 'file' : 'files'}` : 'nothing yet'}</td>
                  <td><button class="btn btn--sm btn--ghost" data-act="revoke" data-id="${esc(i.id)}" title="The link stops working at once; uploads so far stay">Revoke</button></td></tr>`).join('')}
                </tbody></table>
                ${revoked ? `<p class="lib-hint">${revoked} revoked</p>` : ''}</div>` : ''}
            <div class="lib-row"><button class="btn btn--sm btn--ghost" data-act="import-now" title="Import everything received so far (normally automatic)">Import received now</button></div>
            <p class="lib-import-status">${esc(this.#status)}</p>
          </div>
          <div class="lib-import-preview lib-receive-invite">
            ${inv ? `
              <h4>Invite${inv.label ? ` for ${esc(inv.label)}` : ''}</h4>
              <div class="lib-qr">${inv.qrSvg}</div>
              <p class="lib-hint">Scan with the phone's camera, or open the link on the phone. In the app it adds this project as upload destination.</p>
              <textarea class="input lib-invite-link" readonly rows="4">${esc(inv.link)}</textarea>
              <div class="lib-row"><button class="btn btn--sm" data-act="copy">Copy link</button>
                <button class="btn btn--sm btn--ghost" data-act="hide-invite">Done</button></div>
              <p class="lib-hint"><b>Treat the link like a password</b>: it is shown only now. Lost or leaked? Revoke it and create a new one.</p>`
            : `<p class="lib-hint">${s?.running ? 'Create an invite for each person or phone.' : 'Start receiving to create invites.'}</p>`}
          </div>`;
    }
}
