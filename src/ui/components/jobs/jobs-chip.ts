// jobs-chip.ts — task queue in the Lite top bar: chip with the running job, list with cancel and
// errors, and the "Run BirdNET on view" dialog (phase 4 step 2).

import ModalManager from '../modal/modal-manager.ts';
import { BIRDNET_DEFAULTS, chipText, jobLine, parseParams, type BirdnetParams, type JobEvent, type JobRow } from '../../../app/lite/jobs.ts';
import '../modal/dialogs.scss';
import './jobs.scss';

export interface JobsChipOptions {
    list: () => Promise<JobRow[]>;
    cancel: (job: JobRow) => Promise<void>;
    errors: (job: JobRow) => Promise<[string | null, string][]>;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
};

export class JobsChip {
    readonly el = el('button', 'jobs-chip');
    #live: JobEvent | null = null;
    #pop: HTMLElement | null = null;
    #hasJobs = false;

    constructor(private readonly o: JobsChipOptions) {
        this.el.type = 'button';
        this.el.title = 'Tasks: background runs of the project';
        this.el.addEventListener('click', () => (this.#pop ? this.close() : void this.open()));
        void this.o.list().then((l) => { this.#hasJobs = l.length > 0; this.render(); }).catch(() => {});
        this.render();
    }

    /** A runner event arrived. */
    update(e: JobEvent) {
        // another job ending (a queued one cancelled) leaves the running one shown
        if (e.status === 'running' || this.#live?.status !== 'running' || this.#live.jobId === e.jobId) this.#live = e;
        this.#hasJobs = true;
        this.render();
        if (this.#pop) void this.fill();
    }

    /** Tasks that this computer does not run changed (a server's). */
    refresh() { this.#hasJobs = true; this.render(); if (this.#pop) void this.fill(); }

    render() {
        const t = chipText(this.#live);
        this.el.hidden = !t && !this.#hasJobs;
        this.el.classList.toggle('is-running', !!t);
        const pct = this.#live && t ? Math.round((this.#live.done / Math.max(1, this.#live.total)) * 100) : 0;
        this.el.style.setProperty('--jobs-pct', `${pct}%`);
        this.el.textContent = t ?? 'Tasks';
    }

    async open() {
        this.#pop = el('div', 'jobs-pop');
        this.#pop.setAttribute('role', 'dialog');
        this.#pop.setAttribute('aria-label', 'Tasks');
        const r = this.el.getBoundingClientRect();
        Object.assign(this.#pop.style, { top: `${r.bottom + 4}px`, right: `${Math.max(8, innerWidth - r.right)}px` });
        document.body.append(this.#pop);
        const away = (ev: PointerEvent) => {
            if (!this.#pop?.contains(ev.target as Node) && !this.el.contains(ev.target as Node)) this.close();
        };
        document.addEventListener('pointerdown', away, true);
        this.#offAway = () => document.removeEventListener('pointerdown', away, true);
        await this.fill();
    }
    #offAway: (() => void) | null = null;

    /** A server does not say when its tasks go on: while the list is open, it is asked. */
    #poll: ReturnType<typeof setTimeout> | undefined;

    close() { clearTimeout(this.#poll); this.#pop?.remove(); this.#pop = null; this.#offAway?.(); this.#offAway = null; }

    async fill() {
        const pop = this.#pop;
        if (!pop) return;
        const jobs = await this.o.list().catch(() => [] as JobRow[]);
        if (pop !== this.#pop) return;
        clearTimeout(this.#poll);
        if (jobs.some((j) => j.server && (j.status === 'running' || j.status === 'queued'))) this.#poll = setTimeout(() => void this.fill(), 5000);
        pop.replaceChildren(el('div', 'jobs-pop-head', 'Tasks'));
        if (!jobs.length) pop.append(el('div', 'jobs-empty', 'No tasks yet. BirdNET, detectors, measurements and exports run here.'));
        for (const j of jobs.slice(0, 20)) {
            const row = el('div', `jobs-row jobs-row--${j.status}`);
            const live = !j.server && this.#live?.jobId === j.id ? this.#live : null;
            row.append(el('span', 'jobs-line', jobLine(j, live)));
            if (j.status === 'running' && live?.current) row.append(el('span', 'jobs-current', live.current));
            const acts = el('span', 'jobs-acts');
            if (j.status === 'running' || j.status === 'queued') {
                const c = el('button', 'btn btn--sm', 'Cancel');
                c.onclick = () => void this.o.cancel(j).then(() => this.fill(), (e) => {
                    // someone else's task on a server, for example
                    c.disabled = true;
                    row.append(el('pre', 'jobs-errors', `${(e as Error)?.message || e}`));
                });
                acts.append(c);
            }
            const nErr = live?.errors ?? j.errors;
            if (nErr) {
                const b = el('button', 'btn btn--sm', `${nErr} error${nErr === 1 ? '' : 's'}`);
                b.onclick = async () => {
                    const list = await this.o.errors(j).catch(() => []);
                    const box = el('pre', 'jobs-errors', list.map(([p, m]) => `${p ?? '?'}: ${m}`).join('\n') || 'No details.');
                    row.append(box);
                    b.disabled = true;
                };
                acts.append(b);
            }
            row.append(acts);
            pop.append(row);
        }
    }
}

export interface RunDialogOptions {
    /** Recordings in the view. */
    count: number;
    label: string;
    modelPresent: boolean;
    /** How many of them a SignaVis server can compute, and which. */
    onServer?: { count: number; name: string } | null;
    /** Fetch the model; `progress` 0–1 (null: unknown). */
    download: (progress: (file: string, frac: number | null) => void) => Promise<void>;
}

export interface RunChoice { params: BirdnetParams; where: 'here' | 'server' }

/** "Run BirdNET on view": parameters, model download if needed. Resolves with the choice or null. */
export function openRunDialog(o: RunDialogOptions): Promise<RunChoice | null> {
    return new Promise((resolve) => {
        const backdrop = el('div', 'app-modal-backdrop app-dialog-backdrop');
        const dialog = el('div', 'app-modal app-dialog jobs-run');
        dialog.setAttribute('role', 'dialog');
        backdrop.append(dialog);
        dialog.append(el('h3', 'modal-title', `Run BirdNET on ${o.count.toLocaleString('en-US')} recording${o.count === 1 ? '' : 's'}`));
        dialog.append(el('p', 'app-dialog-text',
            `${o.label[0].toUpperCase()}${o.label.slice(1)}. It runs in the background; recordings already analysed with the same settings are skipped.`));
        const form = el('div', 'jobs-run-form');
        const mc = el('input', 'input');
        mc.type = 'number'; mc.min = '0.01'; mc.max = '1'; mc.step = '0.05'; mc.value = String(BIRDNET_DEFAULTS.minConfidence);
        const ov = el('select', 'input');
        for (const v of ['0', '0.5', '1', '1.5', '2']) ov.append(new Option(`${v} s`, v));
        const geo = el('input');
        geo.type = 'checkbox'; geo.checked = BIRDNET_DEFAULTS.useGeo;
        const row = (label: string, input: HTMLElement, hint = '') => {
            const l = el('label', 'jobs-run-row');
            l.append(el('span', '', label), input);
            if (hint) l.append(el('span', 'app-modal-hint', hint));
            form.append(l);
        };
        const where = el('select', 'input');
        const srv = o.onServer;
        if (srv) {
            where.append(new Option('The server', 'server'), new Option('This computer', 'here'));
            row('Compute on', where, srv.count < o.count
                ? `${srv.count.toLocaleString('en-US')} of them are on the server (${srv.name}); it computes only those.`
                : `Workers of the server (${srv.name}) compute it and Lite copies the results; this computer would have to fetch the audio first.`);
        }
        row('Min. confidence', mc);
        row('Overlap', ov);
        row('Location filter', geo, 'Uses each recording’s position (or its site’s) and week; without one nothing is filtered.');
        dialog.append(form);
        const status = el('p', 'app-modal-hint jobs-run-status');
        dialog.append(status);
        const actions = el('div', 'app-modal-actions');
        const ok = el('button', 'tb-btn app-dialog-ok');
        // the server has its own model
        const needsModel = () => !o.modelPresent && !(srv && where.value === 'server');
        const show = () => {
            ok.textContent = needsModel() ? 'Download and start' : 'Start';
            status.textContent = needsModel() ? 'The BirdNET model (≈ 75 MB) is downloaded first.' : '';
        };
        where.onchange = show;
        show();
        const cancel = el('button', 'tb-btn', 'Cancel');
        ok.type = cancel.type = 'button';
        actions.append(ok, cancel);
        dialog.append(actions);
        let done = false;
        let busy = false;   // the model is being downloaded
        const finish = (v: RunChoice | null) => {
            if (done) return;
            done = true;
            manager.close(); manager.dispose(); backdrop.remove();
            resolve(v);
        };
        const manager = new ModalManager({ backdrop, dialog, onClose: () => { if (!busy) finish(null); } } as any);   // a stray click must not drop the run while the model loads
        cancel.onclick = () => finish(null);
        ok.onclick = async () => {
            const params = parseParams(mc.value, ov.value, geo.checked);
            if (needsModel()) {
                ok.disabled = busy = true;
                try {
                    await o.download((file, frac) => {
                        status.textContent = `Downloading ${file}${frac != null ? ` · ${Math.round(frac * 100)} %` : ''}…`;
                    });
                } catch (e) {
                    status.textContent = `Download failed: ${(e as Error)?.message || e}`;
                    ok.disabled = busy = false;
                    return;
                }
            }
            finish({ params, where: srv && where.value === 'server' ? 'server' : 'here' });
        };
        backdrop.addEventListener('keydown', (e) => { if (e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation(); });
        document.body.append(backdrop);
        manager.open();
        setTimeout(() => ok.focus(), 0);
    });
}
