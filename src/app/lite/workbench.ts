// ═══════════════════════════════════════════════════════════════════════
// app/lite/workbench.ts — the pages Analyse, Soundscape and Deliver
//
// Space and panel definitions for the shell, the views behind them (built
// when a page is first shown) and what they need from the app. The pages
// work on the current view of the catalog, so they appear with a catalog.
// ═══════════════════════════════════════════════════════════════════════

import { AudioWaveform, ChartSpline, PackageOpen } from 'lucide-static';
import { OpenJobs, chipText, endText, makesDetections, type JobEvent } from './jobs.ts';
import { runLabel } from '../review-logic.ts';
import { rangeShare, teachers, type GroupChoice, type NameChoice } from './looks.ts';
import type { AnalyseView } from '../../ui/panels/analyse/analyse-view.ts';
import type { SoundscapeView } from '../../ui/panels/soundscape/soundscape-view.ts';
import type { DeliverView } from '../../ui/panels/deliver/deliver-view.ts';
import type { DetectorPanel } from '../../ui/panels/detector-panel.ts';
import type { Call, CallSource } from './calls-analysis.ts';
import type { LabelRow } from '../../domain/project/catalogLabels.ts';
import type { ClipPlayer } from '../clip-player.ts';
import type { PanelDef } from './spaces.ts';
import type { SpaceDef } from './spaces-state.ts';
import { catalogApi, pickFolder } from '../../infrastructure/tauri/catalogApi.ts';

export interface WorkbenchApp {
    /** The view of the catalog, null without one. */
    view(): { projectRoot: string; filter: any; setFilter(f: any): Promise<void>; total: number; active: { name: string } | null } | null;
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    prefs: { get(k: string): string | null; set(k: string, v: string): void };
    name(cls: string): string;
    clips(): Promise<ClipPlayer>;
    /** Open a passage in Annotate. */
    open(recordingId: number, t0: number, t1: number): void;
    save(name: string, data: string | Blob, mime: string): Promise<unknown>;
    /** Edits of the open recording go to the catalog first; throws when they could not be saved. */
    flush(): Promise<unknown>;
    reveal(panel: string): void;
    status(text: string): void;
    /** Editor: its player, the open recording in the catalog, the selected label, new own labels. */
    player: any;
    openRow(): { id: number; name: string } | null;
    /** Name of the recording in the editor. */
    openName(): string | null;
    selectedLabel(): any | null;
    /** Name in a table → species. */
    resolve(name: string): { scientific: string; label: string } | null;
    layer(): string;
    /** Own labels of the catalog changed at once, with undo. */
    writeLabels(rows: [number, LabelRow][], what: string): Promise<void>;
    /** A run was added, or removed (its id). */
    runsChanged(deleted?: number): void;
    alert(text: string, title: string): Promise<unknown>;
    confirm(text: string, title: string, ok: string): Promise<boolean>;
    addLabels(labels: { start: number; end: number; freqMin?: number; freqMax?: number; label: string }[], what: string): number;
}

export class Workbench {
    #o: WorkbenchApp;
    #jobs = new OpenJobs();
    #analyse: Promise<AnalyseView> | null = null;
    #sound: Promise<SoundscapeView> | null = null;
    #detector: Promise<DetectorPanel> | null = null;
    #deliver: Promise<DeliverView> | null = null;

    constructor(o: WorkbenchApp) { this.#o = o; }

    #view() {
        const v = this.#o.view();
        if (!v) throw new Error('This page needs a project folder with recordings (File › Add recordings…).');
        return v;
    }
    #label() {
        const v = this.#view();
        return v.active?.name || (Object.keys(v.filter || {}).length ? 'filtered view' : 'all recordings');
    }
    /** Queue a task on the current view. */
    async start(kind: Parameters<typeof catalogApi.analysisStart>[3], params: unknown) {
        await this.#o.flush();
        const v = this.#view();
        await catalogApi.analysisStart(v.projectRoot, v.filter || {}, this.#label(), kind, params);
    }
    #busy(...kinds: string[]) {
        const e = this.#jobs.of(this.#o.view()?.projectRoot ?? '', ...kinds);
        return e && (e.status === 'queued' ? 'Waiting for the task before…' : chipText(e));
    }

    spaces(): SpaceDef[] {
        return [
            { id: 'analyse', title: 'Analyse', icon: ChartSpline, optional: true,
                panels: ['ana-table', 'ana-source', 'ana-plots', 'ana-activity'],
                arrange: {
                    'ana-source': { ref: 'ana-table', dir: 'left', size: 240 },
                    'ana-plots': { ref: 'ana-table', dir: 'right', size: 460 },
                    'ana-activity': { ref: 'ana-table', dir: 'below', size: 330 },
                } },
            { id: 'soundscape', title: 'Soundscape', icon: AudioWaveform, optional: true,
                panels: ['snd-picture', 'snd-source', 'snd-index', 'snd-thirds', 'snd-table'],
                arrange: {
                    'snd-source': { ref: 'snd-picture', dir: 'left', size: 240 },
                    'snd-index': { ref: 'snd-picture', dir: 'below', size: 380 },
                    'snd-thirds': { ref: 'snd-index', dir: 'right', size: 520 },
                    'snd-table': { ref: 'snd-thirds', dir: 'within' },
                },
                front: ['snd-thirds'] },
            { id: 'deliver', title: 'Deliver', icon: PackageOpen, optional: true,
                panels: ['dlv-settings', 'dlv-source', 'dlv-files'],
                arrange: { 'dlv-source': { ref: 'dlv-settings', dir: 'left', size: 260 }, 'dlv-files': { ref: 'dlv-settings', dir: 'right', size: 420 } } },
        ];
    }

    panels(): PanelDef[] {
        const analyse = (id: string, title: string, part: 'sourceEl' | 'tableEl' | 'plotsEl' | 'activityEl'): PanelDef => ({
            id, title, mount: (host) => { void this.analyse().then((v) => host.appendChild(v[part])).catch((e) => { host.textContent = String(e?.message || e); }); },
        });
        const sound = (id: string, title: string, part: 'sourceEl' | 'pictureEl' | 'indexEl' | 'thirdsEl' | 'tableEl'): PanelDef => ({
            id, title, mount: (host) => { void this.soundscape().then((v) => host.appendChild(v[part])).catch((e) => { host.textContent = String(e?.message || e); }); },
        });
        const deliver = (id: string, title: string, part: 'sourceEl' | 'settingsEl' | 'filesEl'): PanelDef => ({
            id, title, mount: (host) => { void this.deliver().then((v) => host.appendChild(v[part])).catch((e) => { host.textContent = String(e?.message || e); }); },
        });
        return [
            deliver('dlv-settings', 'Settings', 'settingsEl'), deliver('dlv-source', 'Calls', 'sourceEl'), deliver('dlv-files', 'Files', 'filesEl'),
            { id: 'detector', title: 'Detectors', mount: (host) => { void this.detector().then((v) => host.appendChild(v.el)); }, onShow: () => { void this.detector().then((v) => v.changed()); } },
            sound('snd-picture', 'Spectrum over time', 'pictureEl'), sound('snd-source', 'Source', 'sourceEl'), sound('snd-index', 'Index', 'indexEl'),
            sound('snd-thirds', 'Third octaves', 'thirdsEl'), sound('snd-table', 'Pieces', 'tableEl'),
            analyse('ana-table', 'Calls', 'tableEl'), analyse('ana-source', 'Source', 'sourceEl'),
            analyse('ana-plots', 'Plots', 'plotsEl'), analyse('ana-activity', 'Activity', 'activityEl'),
        ];
    }

    analyse(): Promise<AnalyseView> {
        return (this.#analyse ??= (async () => {
            const [{ AnalyseView }, clips] = await Promise.all([import('../../ui/panels/analyse/analyse-view.ts'), this.#o.clips()]);
            const o = this.#o;
            const at = () => { const v = this.#view(); return [v.projectRoot, v.filter || {}] as const; };
            return new AnalyseView({
                root: () => this.#view().projectRoot,
                viewKey: () => JSON.stringify(o.view()?.filter || {}),
                runs: () => this.#runs(),
                calls: async (source, floorHz, limit) => { await o.flush(); return catalogApi.analysisCalls(...at(), source, floorHz, limit); },
                activity: async (source, top) => { await o.flush(); return catalogApi.analysisActivity(...at(), source, top); },
                measure: (source, floorHz) => this.start('measure', { source, floorHz }),
                measuring: () => this.#busy('measure'),
                showEmpty: (runId, minScore) => { clips.stop(); const v = this.#view(); void v.setFilter({ ...v.filter, finds: { runId, minScore, some: false } }); o.reveal('lib-recordings'); },
                deleteRun: (id, label) => void this.deleteRun(id, label),
                group: (source, calls, total) => { clips.stop(); void this.#sortCalls('group', source, calls, total); },
                nameCalls: (source, calls, total) => { clips.stop(); void this.#sortCalls('name', source, calls, total); },
                name: o.name,
                open: (c) => { clips.stop(); o.open(c.recordingId, c.t0, c.t1); },
                save: (name, data, mime = 'text/csv') => o.save(name, data, mime),
                clips,
                deliver: (source, classes) => { clips.stop(); void this.deliverCalls(source, classes); },
                prefs: { get: () => o.prefs.get('signavis.lite.analyse'), set: (v) => o.prefs.set('signavis.lite.analyse', v) },
            });
        })());
    }

    /** From where the page Analyse measures calls without a frequency range (Hz). */
    #floor(): number { try { return JSON.parse(this.#o.prefs.get('signavis.lite.analyse') || '{}').floor ?? 250; } catch { return 250; } }

    /** Runs of the view with their numbers, newest first. */
    async #runs() {
        const v = this.#view();
        const runs = await this.#o.invoke<{ id: number; model: string; paramsJson: string | null; detections: number }[]>('review_runs', { projectRoot: v.projectRoot, filter: v.filter || {} });
        return runs.map((r) => ({ id: r.id, label: runLabel(r), detections: r.detections }));
    }

    deliver(): Promise<DeliverView> {
        return (this.#deliver ??= (async () => {
            const { DeliverView } = await import('../../ui/panels/deliver/deliver-view.ts');
            const o = this.#o;
            return new DeliverView({
                viewKey: () => JSON.stringify([o.view()?.projectRoot, o.view()?.filter || {}]),
                viewText: () => { const n = o.view()?.total ?? 0; return `From ${this.#label()} (${n.toLocaleString('en-US').replace(/,/g, ' ')} recording${n === 1 ? '' : 's'}). The filter above sets the view.`; },
                runs: () => this.#runs(),
                // tables carry the measurements the page Analyse shows
                preview: async (what, name) => { await o.flush(); const v = this.#view(); return catalogApi.exportPreview(v.projectRoot, v.filter || {}, what, name); },
                start: (job) => this.start('export', job.what.kind === 'tables' ? { ...job, what: { ...job.what, floorHz: this.#floor() } } : job),
                running: () => this.#busy('export'),
                pickFolder: () => pickFolder('Folder for the files'),
                name: o.name,
                prefs: { get: () => o.prefs.get('signavis.lite.deliver'), set: (v) => o.prefs.set('signavis.lite.deliver', v) },
            });
        })());
    }
    /** These calls on the page Deliver. */
    async deliverCalls(source: CallSource, classes: string[]) { this.#o.reveal('dlv-settings'); await (await this.deliver()).show(source, classes); }

    detector(): Promise<DetectorPanel> {
        return (this.#detector ??= (async () => {
            const [{ DetectorPanel }, { FindsOverlay }] = await Promise.all([import('../../ui/panels/detector-panel.ts'), import('../../ui/components/finds-overlay.ts')]);
            const o = this.#o, overlay = new FindsOverlay(o.player);
            const root = () => this.#view().projectRoot;
            return new DetectorPanel({
                recording: async () => { this.#view(); return o.openRow(); },
                call: () => {
                    const l = o.selectedLabel();
                    if (!l || !(l.end > l.start)) return null;
                    const box = Number(l.freqMax) > 0 && !l.freqUnset;
                    return { name: l.label || l.scientificName || '', start: l.start, end: l.end, freqMin: box ? Number(l.freqMin) || 0 : null, freqMax: box ? Number(l.freqMax) : null };
                },
                detect: (id, p) => catalogApi.detectPreview(root(), id, p),
                template: (id, c, min) => catalogApi.templatePreview(root(), id, c.start, c.end, c.freqMin, c.freqMax, min),
                show: (finds) => overlay.show(finds),
                goTo: (f) => { const pad = Math.max(1, (f.t1 - f.t0) * 2); o.player.zoomToTimeRange?.(Math.max(0, f.t0 - pad), f.t1 + pad); o.player.seekTo?.(f.t0); },
                count: () => o.view()?.total ?? 0,
                run: (d) => (d.kind === 'template'
                    ? this.start('template', { name: d.name, minScore: d.minScore, template: { f0: d.template!.f0, f1: d.template!.f1, seconds: d.template!.seconds, step: d.template!.step, bands: d.template!.bands, data: d.template!.data } })
                    : this.start('detect', { name: d.name, params: d.params })),
                label: (finds, name) => o.addLabels(finds.map((f) => ({ start: f.t0, end: f.t1, freqMin: f.f0, freqMax: f.f1, label: name })), 'Detector'),
                prefs: { get: () => o.prefs.get('signavis.lite.detectors'), set: (v) => o.prefs.set('signavis.lite.detectors', v) },
            });
        })());
    }
    /** "Group similar calls" / "Name calls by my labels": settings, then a task whose result opens in Review. */
    async #sortCalls(how: 'group' | 'name', source: CallSource, calls: Call[], total: number) {
        const o = this.#o, floorHz = this.#floor();
        const kept = (() => { try { return JSON.parse(o.prefs.get('signavis.lite.looks') || '{}') || {}; } catch { return {}; } })();
        const run = source.kind === 'run' ? (await this.#runs()).find((r) => r.id === source.runId) : null;
        const name = run ? run.label.replace(/ [≥·].*$/, '') : 'my labels';
        const of = { from: run ? `“${run.label}”${source.kind === 'run' && source.minScore ? `, score from ${source.minScore.toFixed(2)}` : ''}` : 'your labels', n: total, ranges: rangeShare(calls) };
        try {
            const d = await import('../../ui/panels/looks-dialogs.ts');
            if (how === 'group') {
                const last: GroupChoice = { cut: 0.65, minSize: 3, ...kept.group };
                const c = await d.openGroupDialog(of, last);
                if (!c) return;
                o.prefs.set('signavis.lite.looks', JSON.stringify({ ...kept, group: c }));
                await this.start('group', { name, source, floorHz, ...c });
            } else {
                await o.flush();
                const own = await catalogApi.analysisCalls(this.#view().projectRoot, {}, { kind: 'labels' }, 0, 200_000);
                const last: NameChoice = { minScore: 0.5, ...kept.name };
                const c = await d.openNameDialog(of, teachers(own.calls), o.name, last);
                if (!c) return;
                o.prefs.set('signavis.lite.looks', JSON.stringify({ ...kept, name: c }));
                await this.start('name', { name, source, floorHz, ...c });
            }
            o.status(how === 'group' ? 'Grouping the calls; the groups appear in Review' : 'Naming the calls; the names appear in Review');
        } catch (e) { await o.alert(String((e as Error)?.message || e), how === 'group' ? 'Group similar calls' : 'Name calls'); }
    }
    /** Menu Analyse: the page with its calls first, then the question. */
    async sortCalls(how: 'group' | 'name') { this.#o.reveal('ana-table'); const v = await this.analyse(); await v.refresh(); await v.sortCalls(how); }

    /** Remove a run after asking. */
    async deleteRun(id: number, label: string) {
        const o = this.#o;
        if (!await o.confirm(`Delete the run “${label}” with all its suggestions and what was decided on them? Labels you accepted stay.`, 'Delete run', 'Delete')) return;
        try { await o.flush(); await catalogApi.deleteRun(this.#view().projectRoot, id); o.runsChanged(id); this.refresh(); o.status(`Run “${label}” deleted`); } catch (e) { await o.alert(String((e as Error)?.message || e), 'Delete run'); }
    }

    /** File › Import › Tables of calls: Raven, Audacity, Kaleidoscope, BirdNET, CSV. */
    async importTables(files: File[]) {
        const { importTables } = await import('./table-import.ts');
        const o = this.#o, root = o.view()?.projectRoot ?? null;
        try {
            await importTables(files, {
                root, openName: root ? null : o.openName(),
                match: (names) => catalogApi.matchFiles(root!, names),
                own: async (ids) => { await o.flush(); return catalogApi.labelKeys(root!, ids); },
                resolve: o.resolve, layer: o.layer,
                addLabels: (rows, what) => o.writeLabels(rows, what),
                addToOpen: (labels, what) => { o.addLabels(labels, `${what} table`); },
                addRun: async (name, items) => { await catalogApi.importRun(root!, name, items); o.runsChanged(); },
                say: o.status, alert: (t) => o.alert(t, 'Import'),
            });
        } catch (e) { await o.alert(String((e as Error)?.message || e), 'Import'); }
    }

    /** Another recording is open in the editor. */
    recordingChanged() { void this.#detector?.then((v) => v.changed()); }

    soundscape(): Promise<SoundscapeView> {
        return (this.#sound ??= (async () => {
            const { SoundscapeView } = await import('../../ui/panels/soundscape/soundscape-view.ts');
            const o = this.#o;
            return new SoundscapeView({
                viewKey: () => JSON.stringify(o.view()?.filter || {}),
                count: () => o.view()?.total ?? 0,
                rows: (segmentS) => { const v = this.#view(); return catalogApi.soundscapeRows(v.projectRoot, v.filter || {}, segmentS); },
                compute: (segmentS) => this.start('soundscape', { segmentS }),
                computing: () => this.#busy('soundscape'),
                open: (id, t0, t1) => o.open(id, t0, t1),
                save: (name, data, mime = 'text/csv') => o.save(name, data, mime),
                prefs: { get: () => o.prefs.get('signavis.lite.soundscape'), set: (v) => o.prefs.set('signavis.lite.soundscape', v) },
            });
        })());
    }

    /** Analyse the calls of a source (Review, detectors). */
    async showCalls(source: CallSource) { this.#o.reveal('ana-table'); await (await this.analyse()).show(source); }

    /** A page is shown: its view reads the catalog again. */
    shown(space: string) {
        this.#shown = space;
        this.#key = JSON.stringify(this.#o.view()?.filter || {});
        if (space === 'analyse') void this.analyse().then((v) => v.shown());
        if (space === 'soundscape') void this.soundscape().then((v) => v.shown());
        if (space === 'deliver') void this.deliver().then((v) => v.shown());
    }

    /** Labels or runs changed outside: the shown page reads again. */
    refresh() { this.shown(this.#shown); }

    #shown = '';
    #key = '';
    /** The filter changed while a page of the workbench is shown. */
    viewChanged() {
        const key = JSON.stringify(this.#o.view()?.filter || {});
        if (key !== this.#key) { this.#key = key; this.shown(this.#shown); }
    }

    onKey(space: string, e: KeyboardEvent) {
        if (space === 'analyse') void this.analyse().then((v) => v.onKey(e));
    }

    jobChanged(e: JobEvent) {
        const ended = this.#jobs.take(e);
        void this.#analyse?.then((v) => v.jobChanged(ended && (e.kind === 'measure' || makesDetections(e.kind))));
        if (e.kind === 'export') void this.#deliver?.then((v) => v.jobChanged(ended ? endText(e) : null));
        if (e.kind === 'soundscape') void this.#sound?.then((v) => v.jobChanged(ended));
    }
}
