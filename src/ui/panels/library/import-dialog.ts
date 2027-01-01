// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/import-dialog.ts — import a folder into the catalog
//
// Source folder → import profile (path templates + field roles + clock) →
// live preview (nothing written) → referenced import. The profile is saved
// in the catalog and can be picked again for the next folder.
// A BirdNET Live upload folder (session ZIPs from phones) is recognised and
// offered as its own import: sessions, detections and phones come from the
// app's export, no pattern needed.
// ═══════════════════════════════════════════════════════════════════════

import {
    emptyProfile, firstFolderAsSite, withoutFolderSite, fixedClockLabel, formatBytes, profileFromFile, profileFromSuggestions, profileToFile, syncMappings,
    type BnlDavInput, type BnlDavProbe, type BnlImportReport, type BnlScan, type FieldRole, type ImportResult, type OnlineSource, type Preview, type ProfileSpec, type Suggestion,
} from '../../../domain/catalog/catalog-types.ts';
import { catalogApi, pickFolder } from '../../../infrastructure/tauri/catalogApi.ts';
import { saveFile } from '../../../infrastructure/saveFile.ts';
import { prefs } from '../../../infrastructure/storage/prefs.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const ROLES: { value: string; label: string }[] = [
    { value: 'site', label: 'Site' },
    { value: 'device', label: 'Recorder' },
    { value: 'start', label: 'Start (date + time)' },
    { value: 'date', label: 'Start date' },
    { value: 'time', label: 'Start time' },
    { value: 'meta', label: 'Metadata' },
    { value: 'ignore', label: 'Ignore' },
];

const ISSUE_TEXT: Record<string, string> = {
    'no-start': 'no start time',
    'implausible-time': 'implausible start time (before 2000 or in the future)',
    'duplicate-time': 'same recorder and start time twice (duplicate files?)',
};

let zones: string[] | null = null;
export function timeZones(): string[] {
    zones ??= (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? ['UTC', 'Europe/Berlin'];
    return zones;
}

export interface ImportDialogOptions {
    projectRoot: string;
    onImported: (r: ImportResult | BnlImportReport) => void;
    /** A folder was read in without anything left to look at: show the recordings (with this message). */
    onDone?: (message: string) => void;
    /** Open "Receive from phones" (Lite as upload destination of the BirdNET Live app). */
    onReceive?: () => void;
    /** Open on the online-folder form instead of the folder form. */
    start?: 'folder' | 'webdav';
}

export class ImportDialog {
    el: HTMLElement;
    #o: ImportDialogOptions;
    #source = '';
    #rootName = '';
    #profile: ProfileSpec = { ...emptyProfile('profile'), utcOffsetMin: -new Date().getTimezoneOffset() };
    #saved: ProfileSpec[] = [];
    /** "How paths are read" unfolded: by hand, else by itself when files are not recognised. */
    #detailsOpen: boolean | null = null;
    /** Profile before "folder names are the sites" was ticked. */
    #beforeSite: ProfileSpec | null = null;
    #preview: Preview | null = null;
    /** Folder and profile the preview was made for; Import needs a preview of the current ones. */
    #previewFor = '';
    #previewSeq = 0;
    #scanSeq = 0;
    /** The user changed the form: a saved profile that finishes loading late does not replace it. */
    #touched = false;
    #status = '';
    #busy = false;
    #importTables = true;
    #timer: ReturnType<typeof setTimeout> | null = null;
    #suggestions: Suggestion[] = [];
    /** The chosen folder holds BirdNET Live session ZIPs. */
    #bnl: BnlScan | null = null;
    /** Form for a WebDAV upload folder (null = not shown). The password is never kept here after use. */
    #dav: BnlDavInput | null = null;
    #davProbe: BnlDavProbe | null = null;
    /** The BirdNET Live folder shown is the mirror of this WebDAV source: "Sync again" offered. */
    #davSynced: BnlDavInput | null = null;
    /** Keep the folder connected: fetch every N minutes (0 = only by hand). */
    #davInterval = 15;
    /** Connected online folders of this project. */
    #online: OnlineSource[] = [];
    #onlineSeq = 0;
    #onlineTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(o: ImportDialogOptions) {
        this.#o = o;
        this.el = document.createElement('div');
        this.el.className = 'lib-import';
        this.el.addEventListener('click', (e) => this.#onClick(e));
        this.el.addEventListener('input', (e) => this.#onInput(e));
        this.el.addEventListener('change', (e) => this.#onInput(e));
        void catalogApi.profiles(o.projectRoot).then((p) => {
            this.#saved = p;
            if (p[0] && !this.#touched) this.#useProfile(structuredClone(p[0]));
            this.#render();
        }).catch(() => {});
        if (o.start === 'webdav') this.#dav = { ...loadDavSource(o.projectRoot), password: '' };
        void this.#loadOnline();
        this.#render();
    }

    /** Another profile: what the folder names were before belongs to the old one. */
    #useProfile(p: ProfileSpec) { this.#profile = p; this.#beforeSite = null; }

    async #loadOnline(polling = false) {
        const seq = ++this.#onlineSeq;
        let online: OnlineSource[];
        try { online = await catalogApi.onlineSources(this.#o.projectRoot); } catch { online = polling ? this.#online : []; }
        if (seq !== this.#onlineSeq) return;
        const changed = JSON.stringify(online) !== JSON.stringify(this.#online);
        this.#online = online;
        if (this.#dav && (changed || !polling)) this.#renderOnline();
        // Fetching in the background: look again until it is done ("Fetch now" is off meanwhile).
        if (this.#onlineTimer) clearTimeout(this.#onlineTimer);
        this.#onlineTimer = online.some((c) => c.fetching)
            ? setTimeout(() => { if (this.el.isConnected) void this.#loadOnline(true); }, 2000) : null;
    }

    /** List of connected folders (right side of the online-folder form). */
    #renderOnline() {
        const host = this.el.querySelector('.lib-online');
        if (host) host.innerHTML = this.#onlineHtml();
    }

    #onlineHtml(): string {
        if (!this.#online.length) {
            return `<h4>Connected online folders</h4><p class="lib-hint">None yet. A folder you fetch can stay connected: Lite then
              fetches new sessions on its own – also with the window closed, if background work is on (Phones → Background).</p>`;
        }
        const when = (ms: number | null | undefined) => ms ? new Date(ms).toLocaleString() : 'never';
        return `<h4>Connected online folders</h4>${this.#online.map((c) => `<div class="lib-online-item">
            <b class="lib-online-name" title="${esc(c.address)}"><span class="lib-src-icon" aria-hidden="true">☁</span> ${esc(c.name)}</b>
            ${intervalSelect(c.intervalMin, `data-online-interval="${esc(c.id)}"`)}
            <small class="lib-hint">${c.fetching ? 'Fetching…' : `Last fetch ${esc(when(c.lastRunMs))}${c.lastNew ? ` · ${c.lastNew} new` : ''}`}
              · ${c.totalNew.toLocaleString()} ${c.totalNew === 1 ? 'session' : 'sessions'} since connected</small>
            ${c.lastError ? `<small class="lib-hint lib-warn">${esc(c.lastError)}</small>` : ''}
            <div class="lib-row"><button class="btn btn--sm" data-act="online-sync" data-id="${esc(c.id)}"${c.fetching ? ' disabled' : ''}>Fetch now</button>
              <button class="btn btn--sm btn--ghost" data-act="online-off" data-id="${esc(c.id)}" title="Stop fetching; imported recordings stay">Disconnect</button></div>
          </div>`).join('')}`;
    }

    /** Scan `p` (a folder or a dropped one): BirdNET Live is recognised, otherwise path patterns are suggested. */
    async useFolder(p: string) {
        this.#touched = true;
        this.#beforeSite = null;
        this.#detailsOpen = null;
        this.#source = p;
        this.#previewSeq++;   // a preview of the old folder still running is dropped
        const scan = ++this.#scanSeq;   // so is a scan
        this.#rootName = p.split(/[\\/]/).filter(Boolean).pop() || 'source';
        this.#status = 'Scanning folder…';
        this.#bnl = null;
        this.#davSynced = null;
        this.#render();
        try {
            const bnl = await catalogApi.birdnetLiveScan(p).catch(() => null);
            if (scan !== this.#scanSeq) return;
            this.#bnl = bnl?.bundles.length ? bnl : null;
            if (this.#bnl) { this.#status = ''; this.#render(); return; }
            const sug = await catalogApi.suggest(p, true);
            if (scan !== this.#scanSeq) return;
            this.#suggestions = sug;
        } catch (err) {
            if (scan !== this.#scanSeq) return;
            this.#suggestions = [];
            this.#status = `Error: ${err}`;
        }
        // No profile yet: start from the suggestions (they are only a proposal, all editable).
        if (!this.#profile.patterns.length && this.#suggestions.length) {
            this.#useProfile(profileFromSuggestions(this.#profile, this.#suggestions));
        }
        this.#render();
        await this.#runPreview(false);
    }

    #schedulePreview(refresh = false) {
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = setTimeout(() => void this.#runPreview(refresh), 350);
    }

    #inputsKey(): string { return JSON.stringify([this.#source, this.#profile]); }
    /** The preview shown belongs to the folder and profile in the form now. */
    #previewCurrent(): boolean { return !!this.#preview && this.#previewFor === this.#inputsKey(); }

    async #runPreview(refresh: boolean) {
        const seq = ++this.#previewSeq;
        if (!this.#source || !this.#profile.patterns.length) { this.#preview = null; this.#renderPreviewArea(); return; }
        const key = this.#inputsKey();
        const source = this.#source, profile = structuredClone(this.#profile);
        this.#status = refresh ? 'Scanning folder…' : 'Checking…';
        this.#renderPreviewArea();   // Import is off until this preview is in
        try {
            const pv = await catalogApi.preview(source, profile, refresh);
            if (seq !== this.#previewSeq) return;   // a newer preview was started
            this.#preview = pv;
            this.#previewFor = key;
            this.#status = '';
        } catch (e) {
            if (seq !== this.#previewSeq) return;
            this.#preview = null;
            this.#status = `Error: ${e}`;
        }
        this.#renderPreviewArea();
    }

    async #onClick(e: Event) {
        const t = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
        if (!t || this.#busy) return;
        e.stopPropagation();   // actions of the dialog are not the library's
        const act = t.dataset.act;
        if (act === 'pick') {
            const p = await pickFolder('Folder to import');
            if (p) await this.useFolder(p);
        } else if (act === 'rescan') {
            await this.#runPreview(true);
        } else if (act === 'run-import') {
            await this.#import();
        } else if (act === 'dav-open') {
            this.#dav = { ...loadDavSource(this.#o.projectRoot), password: '' };
            this.#davProbe = null;
            this.#status = '';
            this.#render();
        } else if (act === 'receive') {
            this.#o.onReceive?.();
        } else if (act === 'dav-back') {
            this.#dav = null;
            this.#status = '';
            this.#render();
        } else if (act === 'dav-check') {
            await this.#davCheck();
        } else if (act === 'dav-sync') {
            await this.#davSync(this.#dav);
        } else if (act === 'online-sync' || act === 'online-off') {
            const id = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')!.dataset.id!;
            if (act === 'online-off') {
                try {
                    await catalogApi.onlineDisconnect(id);
                    this.#status = 'Disconnected. Recordings imported from it stay in the project.';
                } catch (err) { this.#status = `Still connected: ${err}`; }
            } else {
                const c = this.#online.find((x) => x.id === id);
                if (c) c.fetching = true;
                this.#renderOnline();
                try {
                    const { sessions: n, warning } = await catalogApi.onlineSyncNow(id);
                    this.#status = n ? `${n} new ${n === 1 ? 'session' : 'sessions'} imported.` : 'No new sessions.';
                    if (warning) this.#status += ` ${warning}`;
                    if (n) this.#o.onImported({ sessions: n } as BnlImportReport);
                } catch (err) { this.#status = `${err}`; }
            }
            this.#renderStatus();
            await this.#loadOnline();
        } else if (act === 'dav-resync') {
            await this.#davSync(this.#davSynced);
        } else if (act === 'dav-forget') {
            if (!this.#dav) return;
            try {
                await catalogApi.birdnetLiveDavForget(this.#dav.address, this.#dav.user);
                if (this.#davProbe) this.#davProbe.hasStoredPassword = false;
                this.#status = 'Stored password removed.';
            } catch (err) { this.#status = `The password is still stored: ${err}`; }
            this.#render();
        } else if (act === 'bnl-import') {
            await this.#importBirdnetLive();
        } else if (act === 'bnl-as-folder') {
            this.#bnl = null;
            this.#status = 'Scanning folder…';
            this.#render();
            const scan = ++this.#scanSeq;
            const sug = await catalogApi.suggest(this.#source, true).catch(() => []);
            if (scan !== this.#scanSeq) return;   // another folder was chosen meanwhile
            this.#suggestions = sug;
            if (!this.#profile.patterns.length && this.#suggestions.length) this.#useProfile(profileFromSuggestions(this.#profile, this.#suggestions));
            this.#status = '';
            this.#render();
            await this.#runPreview(false);
        } else if (act === 'use-suggestions') {
            this.#touched = true;
            this.#useProfile(profileFromSuggestions(this.#profile, this.#suggestions));
            this.#render();
            await this.#runPreview(false);
        } else if (act === 'profile-export') {
            const name = this.#profile.name.replace(/[^\w.-]+/g, '_') || 'profile';
            try {
                const r = await saveFile(profileToFile(this.#profile), `${name}.signavis-profile.json`, 'application/json');
                if (r) { this.#status = `Profile saved: ${r.target}`; this.#renderStatus(); }
            } catch (err) {
                this.#status = `Could not save the profile: ${(err as Error)?.message || err}`;
                this.#renderStatus();
            }
        } else if (act === 'profile-load') {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.json,application/json';
            input.onchange = async () => {
                const f = input.files?.[0];
                if (!f) return;
                try {
                    this.#touched = true;
                    this.#useProfile(profileFromFile(await f.text()));
                    this.#status = `Loaded profile “${this.#profile.name}”.`;
                    this.#render();
                    await this.#runPreview(false);
                } catch (err) {
                    this.#status = String((err as Error).message || err);
                    this.#renderStatus();
                }
            };
            input.click();
        } else if (act === 'add-pattern') {
            const ex = this.#preview?.unmatchedGroups[0]?.example;
            this.#touched = true;
            const p = this.#profile;
            p.patterns.push(ex ? ex.replace(/[^/]+$/, '{file}.wav') : '');
            p.mappings = syncMappings(p.patterns.filter(Boolean), p.mappings);   // same path as editing the patterns
            this.#render();
            this.#schedulePreview();
        }
    }

    #onInput(e: Event) {
        const t = e.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        if (t.dataset.k) this.#touched = true;
        const p = this.#profile;
        // Any change of folder or profile makes the shown preview stale: Import waits for a new one.
        // (Not in the online-folder form: it has no preview.)
        if (!this.#dav && !t.dataset.onlineInterval) queueMicrotask(() => this.#renderPreviewArea());
        if (t.dataset.onlineInterval && e.type === 'change') {
            const id = t.dataset.onlineInterval;
            void catalogApi.onlineSetInterval(id, Number(t.value)).then(() => this.#loadOnline())
                .catch((err) => { this.#status = `${err}`; this.#renderStatus(); });
            return;
        }
        if (this.#dav && t.dataset.dav === 'interval') { this.#davInterval = Number(t.value); return; }
        if (this.#dav && t.dataset.dav) {
            const k = t.dataset.dav as 'address' | 'user' | 'password' | 'remember';
            if (k === 'remember') this.#dav.remember = (t as HTMLInputElement).checked;
            else this.#dav[k] = t.value;
            if (k !== 'password' && k !== 'remember') this.#davProbe = null;
            const sync = this.el.querySelector<HTMLButtonElement>('[data-act="dav-sync"]');
            if (sync) sync.disabled = this.#busy || !this.#dav.address.trim();
            return;
        }
        switch (t.dataset.k) {
            case 'patterns': {
                const patterns = (t as HTMLTextAreaElement).value.split('\n').map((s) => s.trim()).filter(Boolean);
                if (patterns.join('\n') === p.patterns.join('\n')) return;   // e.g. the change event on blur
                p.patterns = patterns;
                const before = p.mappings.map((m) => m.field).join();
                p.mappings = syncMappings(p.patterns, p.mappings);
                // Rebuild the role table only when the fields changed (keeps focus and typed values).
                if (p.mappings.map((m) => m.field).join() !== before) this.#renderMappings();
                this.#schedulePreview();
                return;
            }
            case 'role': {
                const m = p.mappings[Number(t.dataset.i)];
                m.role = (t.value === 'meta' ? `meta:${m.field}` : t.value) as FieldRole;
                this.#renderMappings();
                break;
            }
            case 'metaKey': {
                const m = p.mappings[Number(t.dataset.i)];
                m.role = `meta:${t.value.trim() || m.field}`;
                break;
            }
            case 'format': {
                const m = p.mappings[Number(t.dataset.i)];
                m.format = t.value.includes('{}') ? t.value : undefined;
                break;
            }
            case 'offset': p.utcOffsetMin = Number(t.value) || 0; break;
            case 'clockMode':
                p.tz = t.value === 'zone' ? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') : null;
                this.#render();
                break;
            case 'tz':
                if (!timeZones().includes(t.value)) return;   // wait for a complete zone name
                p.tz = t.value;
                break;
            case 'derived': p.derivedDirs = t.value.split(',').map((s) => s.trim()).filter(Boolean); this.#schedulePreview(true); return;
            case 'name': p.name = t.value.trim() || 'profile'; return;
            case 'rootName': this.#rootName = t.value.trim(); return;
            case 'tables': this.#importTables = (t as HTMLInputElement).checked; return;
            case 'folderSite': {
                const on = (t as HTMLInputElement).checked;
                const next = on ? firstFolderAsSite(p) : this.#beforeSite && withoutFolderSite(p, this.#beforeSite);
                this.#beforeSite = on && next ? p : null;
                if (next) { this.#profile = next; this.#render(); }
                break;
            }
            case 'saved': {
                const s = this.#saved.find((x) => x.name === t.value);
                if (s) { this.#useProfile(structuredClone(s)); this.#render(); }
                break;
            }
            default: return;
        }
        this.#schedulePreview();
    }

    async #import() {
        if (!this.#source || !this.#rootName || !this.#previewCurrent()) return;
        this.#busy = true;
        this.#status = 'Importing…';
        this.#renderPreviewArea();
        try {
            const r = await catalogApi.import(this.#o.projectRoot, this.#source, this.#rootName, this.#profile, this.#importTables);
            this.#status = `Imported ${r.inserted.toLocaleString()} recordings`
                + (r.alreadyKnown ? `, ${r.alreadyKnown.toLocaleString()} already known` : '')
                + (r.moved ? `, ${r.moved.toLocaleString()} renamed or moved (labels kept)` : '')
                + (r.missing ? `, ${r.missing.toLocaleString()} no longer found` : '')
                + (r.changed ? `, ${r.changed.toLocaleString()} changed` : '')
                + (r.unmatched ? `, ${r.unmatched} without pattern match` : '')
                + (r.detections ? `, ${r.detections.toLocaleString()} BirdNET detections from ${r.tables} tables` : '') + '.';
            this.#o.onImported(r);
            if (r.inserted && !r.unmatched) this.#o.onDone?.(this.#status);
        } catch (e) {
            this.#status = `Import failed: ${e}`;
        } finally {
            this.#busy = false;
            this.#renderPreviewArea();
        }
    }

    /** Typed password, or none = the one in the keychain. */
    #davInput(d: BnlDavInput): BnlDavInput {
        return { address: d.address.trim(), user: d.user?.trim() || undefined, password: d.password || undefined, remember: d.remember };
    }

    async #davCheck() {
        if (!this.#dav?.address.trim()) return;
        this.#busy = true;
        this.#status = 'Connecting…';
        this.#render();
        try {
            this.#davProbe = await catalogApi.birdnetLiveDavProbe(this.#davInput(this.#dav));
            const p = this.#davProbe;
            this.#status = p.sessions
                ? `Found ${p.sessions.toLocaleString()} session ${p.sessions === 1 ? 'file' : 'files'} (${formatBytes(p.bytes)}) and ${p.registrations} phone ${p.registrations === 1 ? 'registration' : 'registrations'}.`
                : 'Connected, but the folder holds no BirdNET Live sessions yet.';
        } catch (e) {
            this.#davProbe = null;
            this.#status = `${e}`;
        } finally {
            this.#busy = false;
            this.#render();
        }
    }

    /** Download new sessions into the project mirror, then import the mirror like a local upload folder. */
    async #davSync(d: BnlDavInput | null) {
        if (!d?.address.trim()) return;
        const input = this.#davInput(d);
        this.#busy = true;
        this.#status = 'Downloading new sessions…';
        this.#render();
        let summary = '';
        try {
            const r = await catalogApi.birdnetLiveDavSync(this.#o.projectRoot, input);
            saveDavSource(this.#o.projectRoot, { address: input.address, user: input.user, remember: input.remember });
            summary = `Downloaded ${r.downloaded.toLocaleString()} ${r.downloaded === 1 ? 'file' : 'files'} (${formatBytes(r.bytes)})`
                + (r.unchanged ? `, ${r.unchanged.toLocaleString()} unchanged` : '')
                + (r.failed.length ? `, ${r.failed.length} failed: ${r.failed.slice(0, 3).map(([f, e]) => `${f}: ${e}`).join('; ')}` : '') + '. ';
            this.#source = r.mirror;
            this.#bnl = await catalogApi.birdnetLiveScan(r.mirror);
            // Without "remember", the password is asked again next time; with it, the keychain has it.
            this.#davSynced = { ...input, password: input.remember ? undefined : input.password };
            this.#dav = null;
        } catch (e) {
            this.#busy = false;
            this.#status = `${e}`;
            this.#render();
            return;
        }
        this.#busy = false;
        const connected = await this.#connect(input);
        if (!this.#bnl.bundles.length) { this.#status = summary + 'No sessions yet. ' + connected; this.#render(); return; }
        await this.#importBirdnetLive();
        this.#status = summary + this.#status + ' ' + connected;
        this.#render();
    }

    /** Keep the folder connected after a fetch (background fetching needs the password in the keychain). */
    async #connect(input: BnlDavInput): Promise<string> {
        if (this.#davInterval <= 0) return '';
        if (input.password && !input.remember) return 'Not kept connected: fetching on its own needs “Remember the password”.';
        try {
            this.#online = await catalogApi.onlineConnect(this.#o.projectRoot, input.address, input.user, this.#davInterval);
            return `Connected: new sessions are fetched ${intervalText(this.#davInterval)}.`;
        } catch (e) { return `Not kept connected: ${e}`; }
    }

    #renderDav(): string {
        const d = this.#dav!;
        const stored = this.#davProbe?.hasStoredPassword;
        return `
          <div class="lib-import-form">
            <label class="lib-field lib-field--wide"><span>WebDAV address or share link</span>
              <input class="input" data-dav="address" value="${esc(d.address)}" spellcheck="false"
                placeholder="https://cloud.example.org/remote.php/dav/files/you/Survey  or  https://cloud.example.org/s/…"></label>
            <label class="lib-field"><span>User</span><input class="input" data-dav="user" value="${esc(d.user ?? '')}" autocomplete="off"
              placeholder="not needed for a share link" spellcheck="false"></label>
            <label class="lib-field"><span>Password</span><input class="input" type="password" data-dav="password" value="${esc(d.password ?? '')}"
              autocomplete="off" placeholder="${stored ? 'stored in the keychain' : 'app password or share password'}"></label>
            <label class="lib-check"><input type="checkbox" data-dav="remember"${d.remember ? ' checked' : ''}> Remember the password (system keychain)</label>
            <label class="lib-field"><span>Fetch new sessions</span>${intervalSelect(this.#davInterval, 'data-dav="interval"')}</label>
            <p class="lib-hint">Use your own read access to the folder the phones upload to – a Nextcloud app password, or a share link that allows
              viewing. The upload-only invite the phones got cannot list the folder. New session files are downloaded into the project
              (<code>.signavis/webdav/</code>) and imported. Connected folders are fetched again on their own while Lite runs.</p>
            <div class="lib-row">
              <button class="btn btn--sm" data-act="dav-check"${this.#busy ? ' disabled' : ''}>Check</button>
              <button class="btn btn--primary" data-act="dav-sync"${this.#busy || !d.address.trim() ? ' disabled' : ''}>Download and import</button>
              ${stored ? '<button class="btn btn--sm btn--ghost" data-act="dav-forget">Forget password</button>' : ''}
              <button class="btn btn--sm btn--ghost" data-act="dav-back">Back</button></div>
            <p class="lib-import-status">${esc(this.#status)}</p>
          </div>
          <div class="lib-import-preview lib-online">${this.#onlineHtml()}</div>`;
    }

    async #importBirdnetLive() {
        if (!this.#source || !this.#bnl) return;
        this.#busy = true;
        this.#status = 'Importing BirdNET Live sessions…';
        this.#renderStatus();
        try {
            const r = await catalogApi.birdnetLiveImport(this.#o.projectRoot, this.#source);
            this.#status = bnlImportSummary(r);
            this.#o.onImported(r);
        } catch (e) {
            this.#status = `Import failed: ${e}`;
        } finally {
            this.#busy = false;
            this.#render();
        }
    }

    #renderBirdnetLive(): string {
        const b = this.#bnl!;
        const phones = new Set(b.bundles.map((x) => x.deviceCode ?? '?')).size;
        const people = b.registrations.filter((r) => r.participant).map((r) => r.participant!);
        const bytes = b.bundles.reduce((a, x) => a + x.size, 0);
        return `
          <div class="lib-import-form">
            ${this.#davSynced ? `<label class="lib-field"><span>WebDAV folder</span>
              <span class="lib-row"><input class="input" readonly value="${esc(this.#davSynced.address)}" title="Downloaded to ${esc(this.#source)}">
              <button class="btn btn--sm" data-act="pick">Local folder…</button></span></label>` : `<label class="lib-field"><span>Folder</span>
              <span class="lib-row"><input class="input" readonly value="${esc(this.#source)}">
              <button class="btn btn--sm" data-act="pick">Choose…</button></span></label>`}
            <div class="lib-field lib-field--wide"><span>BirdNET Live upload folder</span>
              <div class="lib-summary">
                <span><b>${b.bundles.length.toLocaleString()}</b> sessions (${formatBytes(bytes)})</span>
                <span><b>${phones}</b> ${phones === 1 ? 'phone' : 'phones'}</span>
                ${people.length ? `<span title="${esc(people.join('\n'))}">${people.length} named ${people.length === 1 ? 'participant' : 'participants'}</span>` : ''}
                ${b.olderCopies ? `<span>${b.olderCopies} older ${b.olderCopies === 1 ? 'copy' : 'copies'} skipped</span>` : ''}
              </div>
              <p class="lib-hint">Each session becomes recordings with its detections as a result run; detections confirmed in the app become labels,
                rejected ones stay rejected. The audio is unpacked into the project folder (<code>BirdNET Live/</code>); ${this.#davSynced
                    ? 'nothing on the server is changed. Use “Sync again” later to fetch new uploads.'
                    : 'this folder is only read. Choose it again later to add new uploads.'}</p></div>
            <div class="lib-row"><button class="btn btn--primary" data-act="bnl-import"${this.#busy ? ' disabled' : ''}>Import sessions</button>
              ${this.#davSynced ? `<button class="btn btn--sm" data-act="dav-resync"${this.#busy ? ' disabled' : ''} title="Download new uploads from ${esc(this.#davSynced.address)} and import them">Sync again</button>` : ''}
              <button class="btn btn--sm btn--ghost" data-act="bnl-as-folder" title="Ignore the BirdNET Live format and import the folder with path patterns">Import as plain folder instead</button></div>
            <p class="lib-import-status">${esc(this.#status)}</p>
          </div>`;
    }

    /** Preview, status and the import button; leaves the form (and its focus) alone. */
    #renderPreviewArea() {
        if (this.#dav) { this.#renderStatus(); return; }   // the list of connected folders is there
        const pv = this.el.querySelector('.lib-import-preview');
        if (pv) pv.innerHTML = this.#renderPreview();
        this.#syncDetails();
        const btn = this.el.querySelector<HTMLButtonElement>('[data-act="run-import"]');
        if (btn) btn.textContent = this.#importLabel();
        if (btn) btn.disabled = !(this.#source && this.#rootName && this.#previewCurrent() && !this.#busy);
        this.#renderStatus();
    }

    #importLabel(): string {
        const n = this.#previewCurrent() ? this.#preview!.audioFiles : 0;
        return n ? `Import ${n.toLocaleString()} recording${n === 1 ? '' : 's'}` : 'Import';
    }

    /** Unfold the path patterns when they miss files; offer tables only when there are some. */
    #syncDetails() {
        const pv = this.#previewCurrent() ? this.#preview : null;
        const d = this.el.querySelector<HTMLDetailsElement>('.lib-import-how');
        if (d && this.#detailsOpen == null) d.open = !!this.#source && !this.#status.startsWith('Scanning')
            && (!this.#profile.patterns.length || (!!pv && pv.unmatched > 0));
        const tables = this.el.querySelector<HTMLElement>('.lib-import-tables');
        if (tables) tables.hidden = !pv?.selectionTables;
    }

    #renderStatus() {
        const s = this.el.querySelector('.lib-import-status');
        if (s) s.textContent = this.#status;
    }

    #renderMappings() {
        const host = this.el.querySelector('.lib-map');
        if (!host) return;
        const rows = this.#profile.mappings.map((m, i) => {
            const isMeta = m.role.startsWith('meta:');
            const sel = isMeta ? 'meta' : m.role;
            const named = m.role === 'site' || m.role === 'device';
            return `<tr><td><code>{${esc(m.field)}}</code></td>
              <td><select class="field-select" data-k="role" data-i="${i}">${ROLES.map((r) =>
                `<option value="${r.value}"${r.value === sel ? ' selected' : ''}>${r.label}</option>`).join('')}</select></td>
              <td>${isMeta ? `<input class="input" data-k="metaKey" data-i="${i}" value="${esc(m.role.slice(5))}" title="Metadata key">`
                : named ? `<input class="input" data-k="format" data-i="${i}" value="${esc(m.format ?? '')}" placeholder="e.g. Site {}" title="Display name, {} = value">` : ''}</td></tr>`;
        }).join('');
        host.innerHTML = rows ? `<table class="lib-table lib-table--compact"><thead><tr><th>Field</th><th>Meaning</th><th>Name / key</th></tr></thead><tbody>${rows}</tbody></table>`
            : '<p class="lib-hint">Fields appear here when the patterns contain <code>{name}</code>.</p>';
    }

    #renderPreview(): string {
        const pv = this.#preview;
        if (!pv) return this.#source ? '<p class="lib-hint">Enter a pattern to see what it recognises.</p>' : '';
        const skipped = pv.skippedDirs.filter((d) => !/(^|[\\/])\.signavis$/.test(d));   // the project's own folder is no news
        const matched = pv.perPattern.reduce((a, b) => a + b, 0);
        // Never round up to 100 % while files are missing.
        const pct = pv.audioFiles ? Math.min(Math.round((matched / pv.audioFiles) * 1000) / 10, matched < pv.audioFiles ? 99.9 : 100) : 0;
        const issues = pv.issues.map((i) => `<li class="lib-issue"><b>${i.count.toLocaleString()}</b> × ${esc(ISSUE_TEXT[i.kind] || i.kind)}
            <div class="lib-examples">${i.examples.map((x) => `<code>${esc(x)}</code>`).join('')}</div></li>`).join('');
        const unmatched = pv.unmatchedGroups.slice(0, 20).map((g) =>
            `<tr><td><code>${esc(g.dir || '.')}</code></td><td class="num">${g.count.toLocaleString()}</td><td><code>${esc(g.example)}</code></td></tr>`).join('');
        const groups = pv.groups.map((g) => `<tr><td>${esc(g.site ?? '—')}</td><td>${esc(g.device ?? '—')}</td>
            <td class="num">${g.files.toLocaleString()}</td><td class="num">${formatBytes(g.bytes)}</td>
            <td class="time">${esc(g.first?.slice(0, 16).replace('T', ' ') ?? '—')}</td><td class="time">${esc(g.last?.slice(0, 16).replace('T', ' ') ?? '—')}</td></tr>`).join('');
        // Only columns that hold something.
        const shown = pv.samples.slice(0, 40);
        const col = { site: shown.some((x) => x.site), device: shown.some((x) => x.device), meta: shown.some((x) => x.meta.length) };
        const samples = shown.map((s) => `<tr class="${s.pattern == null ? 'is-unmatched' : ''}">
            <td><code>${esc(s.path)}</code></td>${col.site ? `<td>${esc(s.site ?? '')}</td>` : ''}${col.device ? `<td>${esc(s.device ?? '')}</td>` : ''}
            <td class="time">${esc(s.start?.replace('T', ' ') ?? '')}</td>${col.meta ? `<td>${esc(s.meta.map(([k, v]) => `${k}=${v}`).join(', '))}</td>` : ''}</tr>`).join('');
        return `
          <div class="lib-summary">
            <span><b>${pv.audioFiles.toLocaleString()}</b> audio files (${formatBytes(pv.audioBytes)})</span>
            <span class="${pct < 100 ? 'is-warn' : 'is-ok'}"><b>${pct}%</b> recognised${pv.perPattern.length > 1 ? ` (${pv.perPattern.map((n, i) => `pattern ${i + 1}: ${n.toLocaleString()}`).join(', ')})` : ''}</span>
            ${pv.selectionTables ? `<span>${pv.selectionTables.toLocaleString()} BirdNET/Raven tables</span>` : ''}
            ${skipped.length ? `<span title="${esc(skipped.join('\n'))}">${skipped.length} derived folder${skipped.length === 1 ? '' : 's'} skipped</span>` : ''}
          </div>
          ${issues ? `<h4>Check</h4><ul class="lib-issues">${issues}</ul>` : ''}
          ${unmatched ? `<h4>Not recognised <button class="btn btn--sm btn--ghost" data-act="add-pattern" title="Add a pattern line from the first example">+ pattern</button></h4>
            <table class="lib-table lib-table--compact"><thead><tr><th>Folder</th><th class="num">Files</th><th>Example</th></tr></thead><tbody>${unmatched}</tbody></table>` : ''}
          ${groups ? `<h4>Sites and recorders</h4><table class="lib-table lib-table--compact"><thead><tr><th>Site</th><th>Recorder</th><th class="num">Files</th><th class="num">Size</th><th>First</th><th>Last</th></tr></thead><tbody>${groups}</tbody></table>` : ''}
          <h4>Examples</h4>
          <table class="lib-table lib-table--compact"><thead><tr><th>Path</th>${col.site ? '<th>Site</th>' : ''}${col.device ? '<th>Recorder</th>' : ''}<th>Start (local)</th>${col.meta ? '<th>Metadata</th>' : ''}</tr></thead><tbody>${samples}</tbody></table>`;
    }

    #render() {
        if (this.#dav) { this.el.innerHTML = this.#renderDav(); return; }
        if (this.#bnl) { this.el.innerHTML = this.#renderBirdnetLive(); return; }
        const p = this.#profile;
        const canImport = !!(this.#source && this.#rootName && this.#previewCurrent() && !this.#busy);
        this.el.innerHTML = `
          <div class="lib-import-form">
            <label class="lib-field"><span>Folder</span>
              <span class="lib-row"><input class="input" readonly value="${esc(this.#source)}" placeholder="Choose a folder…">
              <button class="btn btn--sm" data-act="pick">Choose…</button>
              ${this.#source ? '<button class="btn btn--sm btn--ghost" data-act="rescan" title="Scan the folder again">Rescan</button>' : ''}
              </span></label>
            <p class="lib-hint">The files stay where they are; the project only references them.</p>
            <div class="lib-field"><span>Recorder clock</span>
              <select class="field-select" data-k="clockMode">
                <option value="fixed"${p.tz ? '' : ' selected'}>Fixed offset, no daylight saving (most recorders)</option>
                <option value="zone"${p.tz ? ' selected' : ''}>Time zone with daylight saving</option></select>
              ${p.tz ? `<input class="input" data-k="tz" list="lib-tz-list" value="${esc(p.tz)}" placeholder="Europe/Berlin">
                <datalist id="lib-tz-list">${timeZones().map((z) => `<option value="${esc(z)}">`).join('')}</datalist>`
              : `<span class="lib-row"><input class="input" type="number" step="15" data-k="offset" value="${p.utcOffsetMin}"
                title="Minutes ahead of UTC, e.g. 60 for CET, 0 for recorders set to UTC"><span class="lib-hint">min = ${fixedClockLabel(p.utcOffsetMin)}</span></span>`}
              <span class="lib-hint">Can be changed per site later, under “Sites &amp; recorders”.</span></div>
            ${this.#beforeSite || firstFolderAsSite(p) ? `<label class="lib-check"><input type="checkbox" data-k="folderSite"${this.#beforeSite ? ' checked' : ''}> The folder names are the sites</label>` : ''}
            <label class="lib-check lib-import-tables" hidden><input type="checkbox" data-k="tables"${this.#importTables ? ' checked' : ''}> Import BirdNET/Raven tables found next to the recordings as a result run</label>
            <div class="lib-row"><button class="btn btn--primary" data-act="run-import"${canImport ? '' : ' disabled'}>${this.#importLabel()}</button>
              <span class="lib-import-status">${esc(this.#status)}</span></div>
            <details class="lib-import-how"${this.#detailsOpen ? ' open' : ''}><summary>How sites and times are read from the paths</summary>
            <label class="lib-field"><span>Source name</span><input class="input" data-k="rootName" value="${esc(this.#rootName)}"
              title="Name of this source in the project. If the folder moves (other drive, other computer), only its location changes."></label>
            ${this.#saved.length ? `<label class="lib-field"><span>Saved profile</span><select class="field-select" data-k="saved">
              ${this.#saved.map((s) => `<option${s.name === p.name ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>` : ''}
            <label class="lib-field"><span>Profile name</span><span class="lib-row"><input class="input" data-k="name" value="${esc(p.name)}">
              <button class="btn btn--sm btn--ghost" data-act="profile-load" title="Load a profile file (e.g. from a colleague with the same folder layout)">Load…</button>
              <button class="btn btn--sm btn--ghost" data-act="profile-export" title="Save this profile as a file to share or reuse">Save…</button></span></label>
            ${this.#suggestions.length ? `<div class="lib-field lib-field--wide"><span>Suggested from the folder</span>
              <ul class="lib-suggestions">${this.#suggestions.map((s) => `<li><code>${esc(s.pattern)}</code>
                <span class="lib-hint">${s.matches.toLocaleString()} files</span></li>`).join('')}</ul>
              <button class="btn btn--sm" data-act="use-suggestions" title="Replace the patterns and field meanings with the suggestions">Use suggestions</button></div>` : ''}
            <label class="lib-field lib-field--wide"><span>Path patterns (one per line, first match wins)</span>
              <textarea class="input lib-patterns" data-k="patterns" rows="3" spellcheck="false"
                placeholder="{site}/{recorder}_{start:%Y%m%d_%H%M%S}.wav">${esc(p.patterns.join('\n'))}</textarea></label>
            <details class="lib-help"><summary>Pattern syntax</summary>
              <ul>
                <li><code>{name}</code> any text within one folder or file name; the name is yours to choose</li>
                <li><code>{name:int}</code> digits</li>
                <li><code>{name:%Y_%m_%d_%H_%M_%S}</code> date/time (%Y %m %d %H %M %S %y %j)</li>
                <li><code>{*}</code> any text, not kept · <code>*</code> anything within one name · <code>**/</code> any number of folders</li>
                <li>A field used twice (folder and file name) must have the same value.</li>
              </ul></details>
            <div class="lib-field lib-field--wide"><span>What the fields mean</span><div class="lib-map"></div></div>
            <label class="lib-field"><span>Extra folders to skip (regex, comma separated)</span>
              <input class="input" data-k="derived" value="${esc(p.derivedDirs.join(', '))}" placeholder="e.g. backup.*, test"></label>
            </details>
          </div>
          <div class="lib-import-preview">${this.#renderPreview()}</div>`;
        this.#renderMappings();
        this.#syncDetails();
        const how = this.el.querySelector<HTMLDetailsElement>('.lib-import-how')!;
        how.querySelector('summary')!.addEventListener('click', () => { this.#detailsOpen = !how.open; });
    }
}

// ── Last WebDAV source per project (address + user; never the password) ──

const DAV_KEY = 'signavis.lite.bnlDav:';
function loadDavSource(projectRoot: string): BnlDavInput {
    const v = prefs.json<{ address?: unknown; user?: unknown; remember?: unknown } | null>(DAV_KEY + projectRoot, null);
    if (v && typeof v.address === 'string') return { address: v.address, user: typeof v.user === 'string' ? v.user : undefined, remember: !!v.remember };
    return { address: '', remember: true };
}
function saveDavSource(projectRoot: string, d: BnlDavInput) {
    prefs.setJson(DAV_KEY + projectRoot, { address: d.address, user: d.user, remember: d.remember });
}

/** One line about a BirdNET Live import (also used by the receive dialog). */
export function bnlImportSummary(r: BnlImportReport): string {
    const n = (x: number, one: string, many = `${one}s`) => `${x.toLocaleString()} ${x === 1 ? one : many}`;
    return `Imported ${n(r.sessions, 'session')}: ${n(r.recordings, 'recording')}, ${n(r.detections, 'detection')}`
        + (r.confirmed ? ` (${r.confirmed.toLocaleString()} confirmed → labels` + (r.rejected ? `, ${r.rejected.toLocaleString()} rejected` : '') + ')'
            : r.rejected ? ` (${r.rejected.toLocaleString()} rejected)` : '')
        + (r.tracks ? `, ${n(r.tracks, 'GPS track')}` : '')
        + (r.alreadyKnown ? `; ${n(r.alreadyKnown, 'session')} already in the project` : '')
        + (r.withoutAudio.length ? `; ${n(r.withoutAudio.length, 'session')} uploaded without audio (skipped)` : '')
        + (r.unplaced ? `; ${n(r.unplaced, 'detection')} without an audio clip` : '')
        + (r.failed.length ? `; ${r.failed.length} failed: ${r.failed.slice(0, 3).map(([f, e]) => `${f}: ${e}`).join('; ')}` : '') + '.';
}

// ── Connected online folders ──────────────────────────────────────────────

const INTERVALS: [number, string][] = [[15, 'every 15 minutes'], [60, 'every hour'], [360, 'every 6 hours'], [1440, 'once a day'], [0, 'only by hand']];

function intervalText(min: number): string {
    return INTERVALS.find(([m]) => m === min)?.[1] ?? `every ${min} minutes`;
}

function intervalSelect(min: number, attr: string): string {
    const opts = INTERVALS.some(([m]) => m === min) ? INTERVALS : [...INTERVALS, [min, intervalText(min)] as [number, string]];
    return `<select class="field-select" ${attr}>${opts.map(([m, t]) => `<option value="${m}"${m === min ? ' selected' : ''}>${esc(t[0].toUpperCase() + t.slice(1))}</option>`).join('')}</select>`;
}
