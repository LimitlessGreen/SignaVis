// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/server-admin-dialog.ts — running a SignaVis server
//
// Left: the projects one belongs to; for administrators all of them, new
// ones, access and workers. Right: members, folders and jobs of the chosen
// project. What is not allowed is not offered; the server checks it anyway.
// ═══════════════════════════════════════════════════════════════════════

import { fixedClockLabel, profileFromFile, profileFromSuggestions, type ProfileSpec } from '../../../domain/catalog/catalog-types.ts';
import { catalogApi } from '../../../infrastructure/tauri/catalogApi.ts';
import { serverApi } from '../../../infrastructure/tauri/serverApi.ts';
import {
    ACCESS_NAMES, agoText, canCancel, canPutFirst, firstPriority, guessSite, inviteText, isOpen, join, jobText, lookText, manages, MEANINGS, namesOnly, parent, withMeaning, workerText,
    type Access, type AdminProject, type Folders, type Job, type Look, type Me, type Member, type NewAccess, type Person, type Root, type Worker,
} from '../../../app/lite/server-admin.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const num = (x: number) => x.toLocaleString();
const POLL_MS = 5000;
/** Fields that are only read when their button is pressed. */
const FORM = ['new-project', 'access-name', 'access-role', 'access-project', 'candidate', 'candidate-role', 'folder-path'];

export interface ServerAdminOptions {
    projectRoot: string; address: string;
    /** As just entered; null: the one in the keychain. */
    token: string | null;
    /** Shown first. */
    project: number | null;
    onBack: () => void;
}
type View = { kind: 'project'; id: number } | { kind: 'access' } | { kind: 'workers' } | null;
/** A folder on its way into a project. */
interface Adding { at: Folders; name: string; look: Look | null; profile: ProfileSpec; how: string; loaded: ProfileSpec | null }

export class ServerAdmin {
    readonly el: HTMLElement;
    #o: ServerAdminOptions;
    #address: string;
    #me: Me | null = null;
    #projects: AdminProject[] = [];
    #view: View = null;
    #members: Member[] = [];
    #candidates: Person[] = [];
    #roots: Root[] = [];
    #jobs: Job[] = [];
    #access: Access[] = [];
    #workers: Worker[] = [];
    #adding: Adding | null = null;
    #saved: ProfileSpec[] = [];
    /** Shown until closed: nobody can ask for it again. */
    #invite: { id: number; title: string; text: string } | null = null;
    #status = '';
    #bad = false;
    #busy = false;
    #disposed = false;
    #poll: ReturnType<typeof setTimeout> | undefined;

    constructor(o: ServerAdminOptions) {
        this.#o = o;
        this.#address = o.address;
        this.el = document.createElement('div');
        this.el.className = 'lib-import lib-admin';
        this.el.addEventListener('click', (e) => {
            const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
            if (b) void this.#act(b.dataset.act!, b.dataset);
        });
        this.el.addEventListener('change', (e) => void this.#onChange(e.target as HTMLInputElement));
        this.el.addEventListener('keydown', (e) => {
            const t = e.target as HTMLElement;
            if (e.key === 'Enter' && t.dataset.enter) { e.preventDefault(); void this.#act(t.dataset.enter, t.dataset); }
        });
        this.#render();
        void this.#run('Asking the server…', async () => {
            const l = await serverApi.login(o.address, o.token);
            this.#address = l.address;
            this.#me = l.me;
            this.#projects = await this.#ask('GET', '/projects');
            const first = this.#projects.find((p) => p.id === o.project) ?? this.#projects[0];
            if (first) await this.#open({ kind: 'project', id: first.id });
            this.#say(l.remembered ? '' : 'This computer has no keychain to keep the access token: enter it again after the next start.');
        });
    }

    dispose() { this.#disposed = true; clearTimeout(this.#poll); }

    #ask<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) { return serverApi.admin<T>(this.#address, method, path, body); }
    #say(text: string, bad = false) { this.#status = text; this.#bad = bad; }
    #input(k: string) { return this.el.querySelector<HTMLInputElement>(`[data-k="${k}"]`); }
    #value(k: string) { return this.#input(k)?.value ?? ''; }
    get #admin() { return this.#me?.role === 'admin'; }
    get #project() { const v = this.#view; return v?.kind === 'project' ? this.#projects.find((p) => p.id === v.id) ?? null : null; }

    /** One thing at a time; what goes wrong is said, and the form stays. */
    async #run(what: string, f: () => Promise<void>) {
        if (this.#busy) return;
        this.#busy = true;
        this.#say(what);
        this.#showStatus();
        let typed: [string, string][] = [];
        try { await f(); if (this.#status === what) this.#say(''); } catch (e) {
            this.#say(`${(e as Error)?.message || e}`, true);
            typed = FORM.map((k) => [k, this.#value(k)]);
        }
        this.#busy = false;
        if (this.#disposed) return;
        this.#render();
        for (const [k, v] of typed) { const i = this.#input(k); if (i && v) i.value = v; }
    }

    async #open(v: View) {
        if (v?.kind === 'project') {
            const p = this.#projects.find((x) => x.id === v.id)!;
            const [members, roots, jobs, candidates] = await Promise.all([
                this.#ask<Member[]>('GET', `/projects/${p.id}/members`), this.#ask<Root[]>('GET', `/projects/${p.id}/roots`), this.#ask<Job[]>('GET', `/projects/${p.id}/jobs`),
                manages(p) ? this.#ask<Person[]>('GET', `/projects/${p.id}/members/candidates`) : [],
            ]);
            this.#members = members; this.#roots = roots; this.#jobs = jobs; this.#candidates = candidates;
        } else if (v?.kind === 'access') this.#access = await this.#ask('GET', '/tokens');
        else if (v?.kind === 'workers') this.#workers = await this.#ask('GET', '/workers');
        const was = this.#view;
        if (!(v?.kind === 'project' && was?.kind === 'project' && v.id === was.id)) this.#adding = null;
        this.#view = v;
        this.#wait();
    }
    async #reload(v = this.#view) {
        this.#projects = await this.#ask('GET', '/projects');
        // no longer a member: back to nothing instead of an error at every click
        await this.#open(v?.kind === 'project' && !this.#projects.some((p) => p.id === v.id) ? null : v);
    }

    /** Jobs and workers go on by themselves; only their part is drawn again, forms keep what was typed. */
    #wait() {
        clearTimeout(this.#poll);
        const v = this.#view;
        if (this.#disposed || !(v?.kind === 'workers' || v?.kind === 'project' && this.#jobs.some(isOpen))) return;
        this.#poll = setTimeout(async () => {
            if (this.#disposed || !this.el.isConnected) return;
            try {
                if (v.kind === 'workers') { const w = await this.#ask<Worker[]>('GET', '/workers'); if (this.#view === v) this.#workers = w; }
                else {
                    const [jobs, roots, projects] = await Promise.all([this.#ask<Job[]>('GET', `/projects/${v.id}/jobs`), this.#ask<Root[]>('GET', `/projects/${v.id}/roots`), this.#ask<AdminProject[]>('GET', '/projects')]);
                    if (this.#view === v && projects.some((p) => p.id === v.id)) { this.#jobs = jobs; this.#roots = roots; this.#projects = projects; }
                }
            } catch { /* away for a moment: what is shown stays, the next turn asks again */ }
            if (this.#view !== v) return;   // another page was opened, with its own turn
            for (const [part, html] of [['projects', () => this.#projectsHtml()], ['jobs', () => this.#jobsHtml()], ['roots', () => this.#rootsHtml()], ['workers', () => this.#workersHtml()]] as const) {
                const host = this.el.querySelector(`[data-part="${part}"]`);
                if (host) host.innerHTML = html();
            }
            this.#wait();
        }, POLL_MS);
    }

    // ── What is done ─────────────────────────────────────────────────────

    async #act(act: string, d: DOMStringMap) {
        const id = Number(d.id), p = this.#project;
        switch (act) {
            case 'adm-back': this.#o.onBack(); return;
            case 'adm-open': await this.#run('Asking the server…', () => this.#reload(d.view === 'project' ? { kind: 'project', id } : { kind: d.view as 'access' | 'workers' })); return;
            case 'adm-invite-close': this.#invite = null; this.#render(); return;
            case 'adm-invite-copy':
                try { await navigator.clipboard.writeText(this.#invite?.text ?? ''); this.#say('Copied.'); } catch { this.el.querySelector<HTMLTextAreaElement>('.lib-admin-invite textarea')?.select(); this.#say('Copy the marked text.'); }
                this.#showStatus();
                return;
            case 'adm-new-project': {
                const name = this.#value('new-project').trim();
                if (!name) return;
                await this.#run('Creating the project…', async () => {
                    const made = await this.#ask<AdminProject>('POST', '/projects', { name });
                    await this.#reload({ kind: 'project', id: made.id });
                    this.#say(`“${made.name}” is there. Next: add a folder with recordings, and the people.`);
                });
                return;
            }
            case 'adm-new-access': await this.#newAccess(); return;
            case 'adm-renew': {
                const a = this.#access.find((x) => x.id === id);
                if (!a || !confirm(`Make a new token for “${a.name}”? The one in use now stops working at once.`)) return;
                await this.#run('Making a token…', async () => {
                    const made = await this.#ask<NewAccess>('POST', `/tokens/${id}/renew`);
                    this.#showInvite(made);
                    await this.#reload();
                });
                return;
            }
            case 'adm-revoke': {
                const a = this.#access.find((x) => x.id === id);
                if (!a || !confirm(`Remove the access of “${a.name}”? The token stops working at once. Labels and results stay on the server; copies on their computer do, too.`)) return;
                await this.#run('Removing…', async () => { await this.#ask('DELETE', `/tokens/${id}`); if (this.#invite?.id === id) this.#invite = null; await this.#reload(); });
                return;
            }
        }
        if (!p) return;
        switch (act) {
            case 'adm-member-add': {
                const who = Number(this.#value('candidate'));
                if (who) await this.#run('Adding…', async () => { await this.#ask('PUT', `/projects/${p.id}/members/${who}`, { role: this.#value('candidate-role') }); await this.#reload(); });
                return;
            }
            case 'adm-member-remove': {
                const m = this.#members.find((x) => x.id === id);
                if (!m || !confirm(`Remove “${m.name}” from “${p.name}”? Their labels stay in the project; the copy on their computer does, too.`)) return;
                await this.#run('Removing…', async () => { await this.#ask('DELETE', `/projects/${p.id}/members/${id}`); await this.#reload(); });
                return;
            }
            case 'adm-scan': await this.#run('Starting…', async () => { await this.#ask('POST', `/roots/${id}/scan`); await this.#reload(); }); return;
            case 'adm-cancel': await this.#run('Cancelling…', async () => { await this.#ask('POST', `/jobs/${id}/cancel`); await this.#reload(); }); return;
            case 'adm-first': await this.#run('Putting it first…', async () => {
                await this.#ask('PATCH', `/jobs/${id}`, { priority: firstPriority(this.#jobs) });
                await this.#reload();
            }); return;
            case 'adm-errors': await this.#run('Asking the server…', async () => {
                const list = await this.#ask<{ path: string; message: string }[]>('GET', `/jobs/${id}/errors`);
                // the server names the first 200
                const all = Math.max(list.length, this.#jobs.find((j) => j.id === id)?.errors ?? 0);
                this.#say(list.slice(0, 5).map((e) => `${e.path}: ${e.message}`).join(' · ') + (all > 5 ? ` · and ${num(all - 5)} more` : ''), true);
            }); return;
            case 'adm-folder': await this.#run('Asking the server…', async () => {
                this.#saved = await catalogApi.profiles(this.#o.projectRoot).catch(() => []);
                await this.#browse('');
            }); return;
            case 'adm-folder-go': await this.#run('Opening…', () => this.#browse(d.path ?? '')); return;
            case 'adm-folder-path': {
                const a = this.#adding, name = this.#value('folder-path').trim();
                if (a && name) await this.#run('Opening…', () => this.#browse(join(a.at.path, name)));
                return;
            }
            case 'adm-folder-close': this.#adding = null; this.#say(''); this.#render(); return;
            case 'adm-folder-look': await this.#run('Reading how the files are named…', () => this.#look()); return;
            case 'adm-folder-load': this.#loadProfile(); return;
            case 'adm-folder-add': await this.#addFolder(p); return;
        }
    }

    async #onChange(t: HTMLInputElement) {
        const a = this.#adding, p = this.#project;
        switch (t.dataset.k) {
            case 'member-role': {
                const m = this.#members.find((x) => x.id === Number(t.dataset.id));
                if (m && p) await this.#run('Changing…', async () => { await this.#ask('PUT', `/projects/${p.id}/members/${m.id}`, { role: t.value }); await this.#reload(); });
                break;
            }
            case 'folder-name': if (a) a.name = t.value; break;
            case 'folder-how': if (a) await this.#run('Reading how the files are named…', async () => {
                // what is chosen and what is added must stay the same, also if this fails
                const was = a.how;
                a.how = t.value;
                try { await this.#preview(this.#profileFor(a)); } catch (e) { a.how = was; throw e; }
            }); break;
            case 'folder-clock':
                if (!a) break;
                a.profile.tz = t.value === 'zone' ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' : null;
                this.#render();
                break;
            case 'folder-offset': if (a) { a.profile.utcOffsetMin = Math.round(Number(t.value)) || 0; this.#render(); } break;
            case 'folder-meaning': if (a) await this.#run('Reading how the files are named…', () => this.#preview(withMeaning(a.profile, t.dataset.field!, t.value))); break;
            case 'folder-format':
                if (a) await this.#run('Reading how the files are named…', () => this.#preview({ ...a.profile, mappings: a.profile.mappings.map((m) => (m.field === t.dataset.field ? { ...m, format: t.value.trim() || undefined } : m)) }));
                break;
            case 'folder-tz': if (a) a.profile.tz = t.value.trim(); break;
        }
    }

    #showInvite(a: NewAccess, project?: string) {
        this.#invite = { id: a.id, title: a.role === 'worker' ? `To start the worker “${a.name}”` : `For “${a.name}”`, text: inviteText(this.#address, a, project) };
    }

    async #newAccess() {
        const name = this.#value('access-name').trim(), role = this.#value('access-role') as Access['role'], to = Number(this.#value('access-project'));
        if (!name) return;
        if (role === 'admin' && !confirm(`“${name}” will see and change everything on this server, also who has access. Create an administrator?`)) return;
        await this.#run('Making a token…', async () => {
            const made = await this.#ask<NewAccess>('POST', '/tokens', { name, role });
            const project = role === 'user' ? this.#projects.find((x) => x.id === to) : undefined;
            // the token exists now: show it whatever happens next
            this.#showInvite(made, project?.name);
            try { if (project) await this.#ask('PUT', `/projects/${project.id}/members/${made.id}`, { role: 'member' }); } finally { await this.#reload(); }
        });
    }

    // ── Adding a folder ──────────────────────────────────────────────────

    async #browse(path: string) {
        const at = await this.#ask<Folders>('GET', `/folders?path=${encodeURIComponent(path)}`);
        this.#adding = { at, name: path.split('/').pop() || 'Recordings', look: null, profile: namesOnly(this.#adding?.profile.utcOffsetMin ?? -new Date().getTimezoneOffset()), how: 'suggested', loaded: null };
    }

    #profileFor(a: Adding, look = a.look): ProfileSpec {
        const clock = { utcOffsetMin: a.profile.utcOffsetMin, tz: a.profile.tz };
        if (a.how === 'loaded' && a.loaded) return structuredClone(a.loaded);
        if (a.how.startsWith('saved:')) return structuredClone(this.#saved[Number(a.how.slice(6))]);
        const none = { ...namesOnly(clock.utcOffsetMin), tz: clock.tz };
        return a.how === 'suggested' && look?.suggestions.length ? guessSite(profileFromSuggestions({ ...none, name: a.name || 'profile' }, look.suggestions)) : none;
    }

    async #look() {
        const a = this.#adding;
        if (!a) return;
        const look = await this.#ask<Look>('POST', '/folders/look', { path: a.at.path });
        if (look.files) await this.#preview(this.#profileFor(a, look), look);
        else a.look = look;
    }

    /** Sets the profile together with what it reads: nothing is added with one whose result was not shown. */
    async #preview(profile: ProfileSpec, look = this.#adding?.look) {
        const a = this.#adding;
        if (!a || !look) return;
        const seen = await this.#ask<Look>('POST', '/folders/look', { path: a.at.path, profile });
        // the suggestions are those of the first look: a profile may leave out folders
        a.look = { ...seen, suggestions: look.suggestions };
        a.profile = profile;
    }

    #loadProfile() {
        const f = document.createElement('input');
        f.type = 'file';
        f.accept = '.json,application/json';
        f.onchange = () => {
            const file = f.files?.[0], a = this.#adding;
            if (file && a) void this.#run('Reading how the files are named…', async () => {
                const loaded = profileFromFile(await file.text());
                await this.#preview(structuredClone(loaded));
                a.loaded = loaded;
                a.how = 'loaded';
            });
        };
        f.click();
    }

    async #addFolder(p: AdminProject) {
        const a = this.#adding;
        if (!a?.look?.files || !a.look.preview) return;
        await this.#run('Adding the folder…', async () => {
            const root = await this.#ask<Root>('POST', `/projects/${p.id}/roots`, { name: a.name, path: a.at.path, profile: a.profile });
            this.#adding = null;
            // the folder is in the project now, also if the scan cannot start
            try { await this.#ask('POST', `/roots/${root.id}/scan`); } finally { await this.#reload(); }
        });
    }

    // ── What is shown ────────────────────────────────────────────────────

    #showStatus() {
        const s = this.el.querySelector<HTMLElement>('.lib-import-status');
        if (s) { s.textContent = this.#status; s.classList.toggle('lib-warn', this.#bad); }
    }

    #membersHtml(p: AdminProject): string {
        const m = manages(p), me = this.#me!;
        const roles = (r: string) => `<option value="member"${r === 'member' ? ' selected' : ''}>Member</option><option value="manager"${r === 'manager' ? ' selected' : ''}>Manager</option>`;
        const rows = this.#members.map((x) => `<tr><td>${esc(x.name)}${x.id === me.id ? ' <span class="lib-muted">(you)</span>' : ''}</td>
            <td>${m ? `<select class="field-select" data-k="member-role" data-id="${x.id}" aria-label="Role of ${esc(x.name)}">${roles(x.role)}</select>` : x.role === 'manager' ? 'Manager' : 'Member'}</td>
            <td class="num">${num(x.labels)}</td><td class="time">${x.lastLabel ? agoText(x.lastLabel) : ''}</td>
            <td class="num">${m ? `<button class="btn btn--sm btn--ghost" data-act="adm-member-remove" data-id="${x.id}">Remove</button>` : ''}</td></tr>`).join('');
        return `<h4>Members</h4>
          ${rows ? `<table class="lib-table"><thead><tr><th>Name</th><th>Role</th><th class="num" title="Shared labels that they were the last to change">Labels</th><th>Last label</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
                : '<p class="lib-hint">Nobody yet. Administrators see every project without being a member.</p>'}
          ${!m ? '' : this.#candidates.length ? `<div class="lib-row"><select class="field-select" data-k="candidate" aria-label="Person"><option value="">Add someone…</option>${this.#candidates.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
              <select class="field-select" data-k="candidate-role" aria-label="Role">${roles('member')}</select><button class="btn btn--sm" data-act="adm-member-add">Add</button></div>`
                : `<p class="lib-hint">${this.#members.length ? 'Everyone with access to the server is in the project. ' : ''}${this.#admin ? 'Under “Access” you let more people in.' : 'An administrator lets more people in.'}</p>`}
          ${m ? '<p class="lib-hint">Members see the recordings, label, scan folders and start jobs. Managers also choose the members and cancel the jobs of others.</p>' : ''}`;
    }

    #rootsHtml(): string {
        const scanning = (r: Root) => this.#jobs.some((j) => j.kind === 'scan' && isOpen(j) && j.label === r.name);
        return this.#roots.length ? `<table class="lib-table"><thead><tr><th>Name</th><th>Folder on the server</th><th class="num">Recordings</th><th></th></tr></thead><tbody>${this.#roots.map((r) =>
            `<tr><td>${esc(r.name)}</td><td><code>${esc(r.path || '(data folder)')}</code></td><td class="num">${num(r.recordings)}</td>
             <td class="num"><button class="btn btn--sm btn--ghost" data-act="adm-scan" data-id="${r.id}"${scanning(r) ? ' disabled' : ''} title="Look for new, changed and missing files">${scanning(r) ? 'Scanning…' : 'Scan again'}</button></td></tr>`).join('')}</tbody></table>`
            : `<p class="lib-hint">No folder yet: the project has no recordings.${this.#admin ? '' : ' An administrator adds folders.'}</p>`;
    }

    #addingHtml(a: Adding): string {
        const off = this.#busy ? ' disabled' : '', l = a.look, path = a.at.path;
        const parts = path ? path.split('/') : [];
        const crumbs = [`<button class="btn btn--sm btn--ghost" data-act="adm-folder-go" data-path="">Data folder</button>`,
            ...parts.map((s, i) => `<button class="btn btn--sm btn--ghost" data-act="adm-folder-go" data-path="${esc(parts.slice(0, i + 1).join('/'))}">${esc(s)}</button>`)].join(' / ');
        const said = l && lookText(l), t = a.profile;
        return `<div class="lib-admin-box">
          <div class="lib-row">${crumbs}<span class="lib-spacer"></span><button class="btn btn--sm btn--ghost" data-act="adm-folder-close" title="Do not add a folder">✕</button></div>
          ${l ? '' : `<div class="lib-admin-folders">${path ? `<button class="btn btn--sm" data-act="adm-folder-go" data-path="${esc(parent(path))}">↑ Up</button>` : ''}
              ${a.at.folders.map((f) => `<button class="btn btn--sm" data-act="adm-folder-go" data-path="${esc(join(path, f))}">🗀 ${esc(f)}</button>`).join('') || '<span class="lib-hint">No folders in here.</span>'}
              </div>
            ${a.at.more ? `<div class="lib-row"><span class="lib-hint">There are more than can be shown.</span><input class="input" data-k="folder-path" data-enter="adm-folder-path" placeholder="Name of a folder in here" aria-label="Name of a folder in here"><button class="btn btn--sm" data-act="adm-folder-path">Open</button></div>` : ''}
            <div class="lib-row"><button class="btn btn--primary" data-act="adm-folder-look"${off}>Use this folder</button><span class="lib-hint">With everything below it. Nothing on the server is moved or changed.</span></div>`}
          ${l ? `<p class="${said!.bad ? 'lib-warn' : ''}">${esc(said!.text)}</p>` : ''}
          ${l?.files ? `
            <div class="lib-row lib-admin-fields">
              <label class="lib-field"><span>Name in the project</span><input class="input" data-k="folder-name" value="${esc(a.name)}"></label>
              <label class="lib-field"><span>Site, recorder and time from the file names</span><span class="lib-row"><select class="field-select" data-k="folder-how"${off}>
                ${l.suggestions.length ? `<option value="suggested"${a.how === 'suggested' ? ' selected' : ''}>As suggested</option>` : ''}
                ${this.#saved.map((s, i) => `<option value="saved:${i}"${a.how === `saved:${i}` ? ' selected' : ''}>As in this Lite project: ${esc(s.name)}</option>`).join('')}
                ${a.loaded ? `<option value="loaded"${a.how === 'loaded' ? ' selected' : ''}>From the file: ${esc(a.loaded.name)}</option>` : ''}
                <option value="names"${a.how === 'names' || a.how === 'suggested' && !l.suggestions.length ? ' selected' : ''}>Read nothing</option></select>
                <button class="btn btn--sm btn--ghost" data-act="adm-folder-load"${off} title="A profile saved in Lite under Add recordings, From a folder">Load…</button></span></label>
              <label class="lib-field"><span>Recorder clock</span><select class="field-select" data-k="folder-clock">
                <option value="fixed"${t.tz ? '' : ' selected'}>Fixed offset, no daylight saving (most recorders)</option><option value="zone"${t.tz ? ' selected' : ''}>Time zone with daylight saving</option></select></label>
              ${t.tz ? `<label class="lib-field"><span>Time zone</span><input class="input" data-k="folder-tz" value="${esc(t.tz)}" placeholder="Europe/Berlin"></label>`
                : `<label class="lib-field"><span>Minutes ahead of UTC (${fixedClockLabel(t.utcOffsetMin)})</span><input class="input" type="number" step="15" data-k="folder-offset" value="${t.utcOffsetMin}"></label>`}
            </div>
            ${t.mappings.length ? `<table class="lib-table lib-table--compact lib-admin-map"><thead><tr><th>Part of the name</th><th>Meaning</th><th>Shown as</th></tr></thead><tbody>${t.mappings.map((m) => {
                const now = m.role.startsWith('meta:') ? 'meta' : m.role, named = now === 'site' || now === 'device';
                return `<tr><td><code>{${esc(m.field)}}</code></td><td><select class="field-select" data-k="folder-meaning" data-field="${esc(m.field)}" aria-label="Meaning of ${esc(m.field)}"${off}>${MEANINGS.map(([v, s]) => `<option value="${v}"${v === now ? ' selected' : ''}>${s}</option>`).join('')}</select></td>
                  <td>${named ? `<input class="input" data-k="folder-format" data-field="${esc(m.field)}" value="${esc(m.format ?? '{}')}" title="{} is what the path says">` : ''}</td></tr>`;
            }).join('')}</tbody></table>
            <p class="lib-hint">Read as ${t.patterns.map((x) => `<code>${esc(x)}</code>`).join(', ')}</p>` : ''}
            ${l.preview?.samples.length ? `<table class="lib-table lib-table--compact"><thead><tr><th>File</th><th>Site</th><th>Recorder</th><th>Start (recorder clock)</th><th>Notes</th></tr></thead><tbody>${l.preview.samples.map((s) =>
                `<tr${s.pattern == null ? ' class="is-unmatched"' : ''}><td><code>${esc(s.path)}</code></td><td>${esc(s.site)}</td><td>${esc(s.device)}</td><td class="time">${esc(s.start?.replace('T', ' '))}</td><td>${esc(s.meta.map(([k, v]) => `${k} ${v}`).join(', '))}</td></tr>`).join('')}</tbody></table>` : ''}
            <div class="lib-row"><button class="btn btn--primary" data-act="adm-folder-add"${off}>Add and scan</button>
              <button class="btn" data-act="adm-folder-go" data-path="${esc(path)}"${off}>Another folder</button><span class="lib-hint">How names are read cannot be changed later: check the table first.</span></div>`
            : l ? `<div class="lib-row"><button class="btn" data-act="adm-folder-go" data-path="${esc(path)}">Another folder</button></div>` : ''}
        </div>`;
    }

    #jobsHtml(): string {
        const p = this.#project, me = this.#me;
        if (!p || !me) return '';
        const list = [...this.#jobs.filter(isOpen).sort((a, b) => b.priority - a.priority || a.id - b.id), ...this.#jobs.filter((j) => !isOpen(j)).slice(0, 15)];
        return list.length ? `<table class="lib-table"><thead><tr><th>Job</th><th>State</th><th>By</th><th>Since</th><th></th></tr></thead><tbody>${list.map((j) => `<tr>
            <td>${j.kind === 'scan' ? 'Scan' : 'BirdNET'}: ${esc(j.label)}</td><td${j.status === 'failed' ? ' class="lib-warn"' : ''}>${esc(jobText(j))}</td><td>${esc(j.createdBy)}</td><td class="time">${agoText(j.createdAt)}</td>
            <td class="num">${j.errors ? `<button class="btn btn--sm btn--ghost" data-act="adm-errors" data-id="${j.id}">Errors</button>` : ''}
              ${canPutFirst(j, this.#jobs, me) ? `<button class="btn btn--sm btn--ghost" data-act="adm-first" data-id="${j.id}" title="Before the other jobs of this project. The workers are shared: jobs of other projects may wait longer.">Compute first</button>` : ''}
              ${canCancel(j, p, me) ? `<button class="btn btn--sm btn--ghost" data-act="adm-cancel" data-id="${j.id}">Cancel</button>` : ''}</td></tr>`).join('')}</tbody></table>`
            : '<p class="lib-hint">None yet. Members start BirdNET in Lite: Browse, Run BirdNET, on the server.</p>';
    }

    #accessHtml(): string {
        const me = this.#me!;
        return `<h4>Access to the server</h4>
          <table class="lib-table"><thead><tr><th>Name</th><th>Kind</th><th>Projects</th><th>Last connected</th><th></th></tr></thead><tbody>${this.#access.map((a) => `<tr>
            <td>${esc(a.name)}${a.id === me.id ? ' <span class="lib-muted">(you)</span>' : ''}</td><td>${ACCESS_NAMES[a.role]}</td>
            <td>${a.role === 'user' ? esc(a.projects.join(', ')) || '<span class="lib-warn">none yet</span>' : '<span class="lib-muted">all</span>'}</td><td class="time">${agoText(a.lastSeen)}</td>
            <td class="num">${a.id === me.id ? '' : `<button class="btn btn--sm btn--ghost" data-act="adm-renew" data-id="${a.id}" title="If the token was lost or seen by others">New token</button>
              <button class="btn btn--sm btn--ghost" data-act="adm-revoke" data-id="${a.id}">Remove</button>`}</td></tr>`).join('')}</tbody></table>
          <h4>Let someone in</h4>
          <div class="lib-row lib-admin-fields">
            <label class="lib-field"><span>Name</span><input class="input" data-k="access-name" data-enter="adm-new-access" autocomplete="off" spellcheck="false"></label>
            <label class="lib-field"><span>Kind</span><select class="field-select" data-k="access-role">${(['user', 'admin', 'worker'] as const).map((r) => `<option value="${r}">${ACCESS_NAMES[r]}</option>`).join('')}</select></label>
            <label class="lib-field"><span>Member of (people only)</span><select class="field-select" data-k="access-project"><option value="">no project yet</option>${this.#projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
            <button class="btn btn--primary" data-act="adm-new-access"${this.#busy ? ' disabled' : ''}>Create token</button></div>
          <p class="lib-hint">One token for each person: labels and jobs carry the name.</p>`;
    }

    #workersHtml(): string {
        return this.#workers.length ? `<table class="lib-table"><thead><tr><th>Name</th><th>State</th><th>Version</th></tr></thead><tbody>${this.#workers.map((w) =>
            `<tr><td>${esc(w.name)}</td><td>${workerText(w)}</td><td>${esc(w.version)}</td></tr>`).join('')}</tbody></table>`
            : '<p class="lib-hint">No worker has ever asked for work: BirdNET jobs wait. Under “Access” you make a token for one.</p>';
    }

    #pageHtml(): string {
        const p = this.#project;
        if (this.#view?.kind === 'access') return this.#accessHtml();
        if (this.#view?.kind === 'workers') return `<h4>Workers</h4><div data-part="workers">${this.#workersHtml()}</div>`;
        if (!p) return !this.#me ? '' : `<p class="lib-hint">${this.#admin ? 'No project yet. Create the first one.' : 'You are not a member of a project yet. An administrator or a manager adds you.'}</p>`;
        return `${this.#membersHtml(p)}
          <h4>Folders</h4><div data-part="roots">${this.#rootsHtml()}</div>
          ${!this.#admin ? '' : this.#adding ? this.#addingHtml(this.#adding) : '<div class="lib-row"><button class="btn btn--sm" data-act="adm-folder">Add folder…</button></div>'}
          <h4>Jobs</h4><div data-part="jobs">${this.#jobsHtml()}</div>`;
    }

    #item(view: string, on: boolean, name: string, sub: string, id = 0): string {
        return `<button class="lib-admin-item${on ? ' is-on' : ''}" data-act="adm-open" data-view="${view}" data-id="${id}"${on ? ' aria-current="true"' : ''}><b>${esc(name)}</b><small class="lib-muted">${esc(sub)}</small></button>`;
    }
    #projectsHtml(): string {
        const v = this.#view, many = (x: number, one: string) => `${num(x)} ${one}${x === 1 ? '' : 's'}`;
        return this.#projects.map((p) => this.#item('project', v?.kind === 'project' && v.id === p.id, p.name,
            [many(p.recordings, 'recording'), many(p.members, 'member'), p.openJobs ? many(p.openJobs, 'open job') : ''].filter(Boolean).join(' · '), p.id)).join('');
    }

    #render() {
        const v = this.#view, me = this.#me;
        const item = this.#item;
        this.el.innerHTML = `
          <div class="lib-import-form">
            <div class="lib-row"><button class="btn btn--sm btn--ghost" data-act="adm-back">← Connections</button></div>
            <p class="lib-hint">${esc(this.#address)}${me ? ` · ${esc(me.name)}${me.role === 'admin' ? ', administrator' : ''}` : ''}</p>
            <p class="lib-import-status${this.#bad ? ' lib-warn' : ''}" role="status">${esc(this.#status)}</p>
            <div class="lib-admin-projects" data-part="projects">${this.#projectsHtml()}</div>
            ${this.#admin ? `<div class="lib-row"><input class="input" data-k="new-project" data-enter="adm-new-project" placeholder="Name of a new project" aria-label="Name of a new project"><button class="btn btn--sm" data-act="adm-new-project">Create</button></div>
              ${item('access', v?.kind === 'access', 'Access', 'People, administrators, workers')}${item('workers', v?.kind === 'workers', 'Workers', 'Computers that run BirdNET')}` : ''}
          </div>
          <div class="lib-import-preview">
            ${this.#invite ? `<div class="lib-admin-box lib-admin-invite" role="alert"><b>${esc(this.#invite.title)}</b>
              <textarea class="input" rows="5" readonly spellcheck="false">${esc(this.#invite.text)}</textarea>
              <div class="lib-row"><button class="btn btn--primary" data-act="adm-invite-copy">Copy</button><button class="btn" data-act="adm-invite-close">Done</button>
                <span class="lib-hint">Shown only now. Whoever has the token has the access: do not send it where others can read it.</span></div></div>` : ''}
            ${this.#pageHtml()}</div>`;
    }
}
