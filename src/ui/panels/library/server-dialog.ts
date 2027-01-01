// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/server-dialog.ts — "From a SignaVis server"
//
// Left: address and access token, then the project to follow and how its
// audio is read. Right: the server projects of this project, with their
// state. The first copy starts right after connecting; later ones run in the
// background (src-tauri-lite/src/server_source.rs).
// ═══════════════════════════════════════════════════════════════════════

import { formatBytes } from '../../../domain/catalog/catalog-types.ts';
import { pickFolder } from '../../../infrastructure/tauri/catalogApi.ts';
import { serverApi } from '../../../infrastructure/tauri/serverApi.ts';
import { reportText, stepText, type ServerLink, type ServerProject, type SyncEvent } from '../../../app/lite/server-link.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export interface ServerDialogOptions {
    projectRoot: string;
    /** Members, folders, jobs, access. `token`: as just entered; null: the stored one. */
    onManage: (address: string, token: string | null, project: number | null) => void;
}

export class ServerDialog {
    readonly el: HTMLElement;
    #o: ServerDialogOptions;
    #address = '';
    #token = '';
    /** Projects of the server just asked; null: not asked yet. */
    #projects: ServerProject[] | null = null;
    #project = 0;
    #mounted = false;
    #mount = '';
    #links: ServerLink[] = [];
    /** What the last copy of a link brought. */
    #brought = new Map<number, string>();
    #status = '';
    #busy = false;
    #unlisten: (() => void) | null = null;
    #disposed = false;

    constructor(o: ServerDialogOptions) {
        this.#o = o;
        this.el = document.createElement('div');
        this.el.className = 'lib-import lib-server';
        this.el.addEventListener('click', (e) => {
            const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
            if (b) void this.#act(b.dataset.act!, Number(b.dataset.id));
        });
        this.el.addEventListener('input', (e) => this.#onInput(e));
        this.el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.target as HTMLElement).matches('[data-k="address"], [data-k="token"]')) void this.#act('srv-projects', 0);
        });
        this.#render();
        void this.#load().then(() => {
            // The server is usually the one used before.
            if (!this.#address && this.#links.length) { this.#address = this.#links[0].address; this.#render(); }
        });
        void serverApi.onSync((e) => this.#onSync(e)).then((u) => { if (this.#disposed) u(); else this.#unlisten = u; }).catch(() => {});
    }

    dispose() { this.#disposed = true; this.#unlisten?.(); this.#unlisten = null; }

    async #load() {
        try { this.#links = await serverApi.links(this.#o.projectRoot); } catch (e) { this.#status = `${e}`; }
        this.#renderLinks();
    }

    #onSync(e: SyncEvent) {
        if (e.projectRoot !== this.#o.projectRoot) return;
        const l = this.#links.find((x) => x.id === e.link);
        if (e.finished) { if (e.report) this.#brought.set(e.link, reportText(e.report)); void this.#load(); return; }
        if (!l) return;
        l.copying = true;
        l.step = e.step;
        this.#renderLinks();
    }

    #onInput(e: Event) {
        const t = e.target as HTMLInputElement;
        switch (t.dataset.k) {
            case 'address': case 'token':
                if (t.dataset.k === 'address') this.#address = t.value; else this.#token = t.value;
                // the projects shown belong to what was entered before
                if (this.#projects) { this.#projects = null; this.el.querySelector('.lib-server-step')?.remove(); }
                break;
            case 'project': this.#project = Number(t.value); break;
            case 'audio': this.#mounted = t.value === 'mount'; this.#render(); break;
            case 'mount': this.#mount = t.value; break;
            case 'share': void this.#share(Number(t.dataset.id), t.checked); break;
        }
    }

    async #run(what: string, f: () => Promise<void>) {
        if (this.#busy) return;
        this.#busy = true; this.#status = what; this.#render();
        try { await f(); } catch (e) { this.#status = `${(e as Error)?.message || e}`; }
        this.#busy = false;
        if (!this.#disposed) this.#render();
    }

    async #act(act: string, id: number) {
        const root = this.#o.projectRoot;
        if (act === 'srv-projects') {
            await this.#run('Asking the server…', async () => {
                this.#projects = await serverApi.projects(this.#address, this.#token.trim() || null);
                this.#project = this.#projects[0]?.id ?? 0;
                this.#status = this.#projects.length ? '' : 'You are not a member of a project on this server yet: an administrator or a manager adds you. Administrators create projects under “Manage server…”.';
            });
        } else if (act === 'srv-manage') {
            const l = this.#links.find((x) => x.id === id);
            if (l) this.#o.onManage(l.address, null, l.project);
            else this.#o.onManage(this.#address, this.#token.trim() || null, this.#project || null);
        } else if (act === 'srv-mount') {
            const p = await pickFolder('The server\'s data folder on this computer');
            if (p) { this.#mount = p; this.#render(); }
        } else if (act === 'srv-connect') {
            let link = 0;
            await this.#run('Connecting…', async () => {
                if (this.#mounted && !this.#mount.trim()) throw new Error('Choose the folder, or fetch the audio over the network.');
                const r = await serverApi.connect(root, this.#address, this.#token.trim() || null, this.#project, this.#mounted ? this.#mount.trim() : null);
                link = r.link;
                this.#token = '';
                this.#projects = null;
                this.#status = r.remembered ? '' : 'Connected, but this computer has no keychain to keep the access token: connect again after the next start.';
                await this.#load();
            });
            if (link) void this.#sync(link);
        } else if (act === 'srv-sync') {
            void this.#sync(id);
        } else if (act === 'srv-stop') {
            await this.#try(() => serverApi.cancelSync(root, id));
        } else if (act === 'srv-off') {
            if (!await this.#try(() => serverApi.disconnect(root, id))) return;
            this.#brought.set(id, 'Recordings, results and your labels stay. Audio that was not fetched is not available until you connect again.');
            await this.#load();
        } else if (act === 'srv-clear') {
            if (await this.#try(() => serverApi.clearAudio(root, id))) await this.#load();
        }
    }

    /** False: it failed, and the form says why. */
    async #try(f: () => Promise<unknown>): Promise<boolean> {
        let ok = true;
        const before = this.#status;
        this.#status = '';
        try { await f(); } catch (e) { this.#status = `${(e as Error)?.message || e}`; ok = false; }
        if (this.#status !== before && !this.#disposed) this.#render();
        return ok;
    }

    async #share(id: number, on: boolean) {
        const l = this.#links.find((x) => x.id === id);
        if (!l) return;
        const mine = l.labels ? `${l.labels === 1 ? 'The label' : `The ${l.labels.toLocaleString()} labels`} you have on its recordings` : 'What you label on its recordings';
        if (on && !confirm(`${mine} will be visible and editable for everyone who shares labels in “${l.name}”, with your annotator name. Theirs will appear among yours.\n\nWhat was shared once stays on the server, also if you stop. Share?`)) { this.#renderLinks(); return; }
        if (!await this.#try(() => serverApi.shareLabels(this.#o.projectRoot, id, on))) { this.#renderLinks(); return; }
        await this.#load();
        if (on) void this.#sync(id);
    }

    async #sync(id: number) {
        const l = this.#links.find((x) => x.id === id);
        if (l) { l.copying = true; l.step = null; }
        this.#brought.delete(id);
        this.#renderLinks();
        // the outcome comes as an event, as for copies in the background; an error is kept with the link
        await serverApi.sync(this.#o.projectRoot, id).catch(() => {});
        await this.#load();
    }

    #linkHtml(l: ServerLink): string {
        const id = `data-id="${l.id}"`;
        const state = l.copying ? stepText(l.step)
            : l.lastError && l.active ? l.lastError
            : this.#brought.get(l.id) ?? (l.lastSyncMs ? `Up to date as of ${new Date(l.lastSyncMs).toLocaleString()}.` : 'Not copied yet.');
        return `<div class="lib-online-item${l.active ? '' : ' is-off'}">
            <b class="lib-online-name" title="${esc(l.address)}"><span class="lib-dot${l.copying ? ' is-wait' : l.active && !l.lastError ? ' is-on' : ''}"></span>${esc(l.name)}</b>
            <small class="lib-muted">${esc(l.address)} · ${l.recordings.toLocaleString()} recording${l.recordings === 1 ? '' : 's'}${l.active ? '' : ' · disconnected'}</small>
            <small${l.lastError && l.active && !l.copying ? ' class="lib-error" role="alert"' : ''}>${esc(state)}</small>
            <small class="lib-muted">Audio: ${l.mount ? `read from ${esc(l.mount)}` : `fetched when needed${l.cachedBytes ? `, ${esc(formatBytes(l.cachedBytes))} on this computer` : ''}`}</small>
            ${l.active ? `<label class="lib-check" title="Labels in “Mine” and what was accepted or rejected in Review. What is changed or deleted here is changed for everyone who shares.">
              <input type="checkbox" data-k="share" ${id}${l.shareLabels ? ' checked' : ''}${l.copying ? ' disabled' : ''}> Share labels with the others of this project</label>` : ''}
            <div class="lib-row">${!l.active ? '' : l.copying ? `<button class="btn btn--sm" data-act="srv-stop" ${id}>Stop</button>` : `<button class="btn btn--sm" data-act="srv-sync" ${id}>Copy now</button>`}
              ${l.cachedBytes && !l.copying ? `<button class="btn btn--sm btn--ghost" data-act="srv-clear" ${id} title="Fetched files are deleted here and fetched again when needed">Delete fetched audio</button>` : ''}
              ${l.active ? `<button class="btn btn--sm btn--ghost" data-act="srv-manage" ${id} title="Members, folders and jobs of the project on the server">Manage…</button>
              <button class="btn btn--sm btn--ghost" data-act="srv-off" ${id} title="Stop following; recordings, results and labels stay">Disconnect</button>` : ''}</div></div>`;
    }

    #renderLinks() {
        const host = this.el.querySelector('.lib-online');
        if (host) host.innerHTML = `<h4>Connected server projects</h4>${this.#links.map((l) => this.#linkHtml(l)).join('')
            || '<p class="lib-hint">None yet. Several projects, also of different servers, can be in one Lite project.</p>'}`;
    }

    #render() {
        const p = this.#projects;
        const off = this.#busy ? ' disabled' : '';
        this.el.innerHTML = `
          <div class="lib-import-form">
            <label class="lib-field lib-field--wide"><span>Address of the server</span>
              <input class="input" data-k="address" value="${esc(this.#address)}"${off} spellcheck="false" autocomplete="off" placeholder="https://signavis.example.org  or  192.168.1.20:8790"></label>
            <label class="lib-field lib-field--wide"><span>Access token</span>
              <input class="input" type="password" data-k="token" value="${esc(this.#token)}"${off} autocomplete="off" placeholder="sv_…  (empty: the one used before)"></label>
            <p class="lib-hint">You get both from whoever runs the server. The token is kept in the system keychain, not in the project.</p>
            ${p?.length ? `<div class="lib-server-step">
              <label class="lib-field lib-field--wide"><span>Project</span><select class="input" data-k="project">${p.map((x) =>
                `<option value="${x.id}"${x.id === this.#project ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
              <label class="lib-check"><input type="radio" name="srv-audio" data-k="audio" value="fetch"${this.#mounted ? '' : ' checked'}> Fetch audio over the network when it is needed</label>
              <label class="lib-check"><input type="radio" name="srv-audio" data-k="audio" value="mount"${this.#mounted ? ' checked' : ''}> The server's data folder is also a drive or folder on this computer</label>
              ${this.#mounted ? `<div class="lib-row"><input class="input" data-k="mount" value="${esc(this.#mount)}" spellcheck="false" aria-label="Folder" placeholder="the folder the server calls its data folder">
                <button class="btn btn--sm" data-act="srv-mount">Choose…</button></div>` : ''}
            </div>` : ''}
            <div class="lib-row">${p?.length ? `<button class="btn btn--primary" data-act="srv-connect"${off}>Connect</button>`
                : `<button class="btn btn--primary" data-act="srv-projects"${off}>Show projects</button>`}
              ${p ? `<button class="btn" data-act="srv-manage"${off} title="Members, folders and jobs; for administrators also projects and access">Manage server…</button>` : ''}</div>
            <p class="lib-import-status" role="status">${esc(this.#status)}</p>
            <p class="lib-hint">Recordings, sites and results are copied into this project and kept up to date while Lite runs; the audio stays on the server.
              Coordinates, elevation and notes of a site that you change here change there, too, for everyone.
              Your labels and decisions stay in this project unless you choose to share them.</p>
          </div>
          <div class="lib-import-preview lib-online"></div>`;
        this.#renderLinks();
    }
}
