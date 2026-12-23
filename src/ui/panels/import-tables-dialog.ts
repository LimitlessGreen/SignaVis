// import-tables-dialog.ts — File › Import › Tables of calls (Lite): what was read, what each
// row is called, and whether it becomes a label or a suggestion for Review

import ModalManager from '../components/modal/modal-manager.ts';
import { audioFiles, fileOf, hasScores, nameColumns, sourceText, type ReadResult } from '../../app/lite/table-import.ts';
import { rowName } from '../../infrastructure/import/callTables.ts';
import { h, num } from '../charts/chart.ts';
import { select } from './analyse/parts.ts';

export interface ImportChoice { column: string; as: 'labels' | 'run'; run: string }
export interface ImportDialogOptions {
    read: ReadResult;
    /** Recording per audio file (null = not in the project). */
    at: Map<string, number | null>;
    /** What a name becomes, "" when it is kept as it is. */
    species(name: string): string;
    /** Review is there (project with a catalog). */
    runs: boolean;
}

export function openImportTables(o: ImportDialogOptions): Promise<ImportChoice | null> {
    return new Promise((resolve) => {
        const { read, at } = o;
        const rows = read.files.flatMap((f) => f.table.rows.map((row) => ({ f, row, file: fileOf(f, row) })));
        const known = rows.filter((x) => at.get(x.file) != null);
        const files = audioFiles(read), lost = files.filter((f) => at.get(f) == null);
        const skipped = read.files.reduce((n, f) => n + f.table.skipped, 0);
        const columns = nameColumns(read);
        // a table made by a program with scores is more likely a list of suggestions
        const choice: ImportChoice = { column: columns[0] ?? '', as: o.runs && hasScores(read) ? 'run' : 'labels', run: `${sourceText(read).replace(/ \(.*?\)/g, '')} ${read.files[0]?.name.replace(/\.[^.]*$/, '') ?? ''}`.trim() };

        const backdrop = h('div', 'app-modal-backdrop app-dialog-backdrop'), dialog = h('div', 'app-modal app-dialog imp-dialog');
        dialog.setAttribute('role', 'dialog');
        backdrop.append(dialog);
        dialog.append(h('h3', 'modal-title', `Import from ${sourceText(read)}`));
        const p = (t: string, cls = 'app-dialog-text') => h('p', cls, t);
        dialog.append(p(`${num(known.length)} of ${num(rows.length)} calls are from recordings of this project (${num(files.length - lost.length)} of ${num(files.length)} recordings found).`));
        if (lost.length) { const e = p(`Not in the project: ${lost.slice(0, 3).map((f) => f.split(/[\\/]/).pop()).join(', ')}${lost.length > 3 ? ` and ${num(lost.length - 3)} more` : ''}. Add these recordings first to import their calls too.`, 'app-modal-hint'); e.title = lost.slice(0, 40).join('\n'); dialog.append(e); }
        if (skipped) dialog.append(p(`${num(skipped)} line${skipped === 1 ? '' : 's'} without a usable time left out.`, 'app-modal-hint'));
        if (read.failed.length) dialog.append(p(`Not readable as a table of calls: ${read.failed.join(', ')}`, 'app-modal-hint'));

        const form = h('div', 'imp-form');
        const row = (label: string, ...x: HTMLElement[]) => { const l = h('label', 'jobs-run-row'); l.append(h('span', '', label), ...x); return l; };
        const preview = h('ul', 'imp-names');
        const showNames = () => {
            const n = new Map<string, number>();
            let none = 0;
            for (const x of known) { const v = rowName(x.row, x.f.table, choice.column); if (v) n.set(v, (n.get(v) ?? 0) + 1); else none++; }
            preview.replaceChildren(...[...n].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([name, k]) => {
                const li = h('li'), sp = o.species(name);
                li.append(h('span', '', name), h('em', sp ? '' : 'is-plain', sp || 'kept as it is'), h('b', '', num(k)));
                return li;
            }), ...(none ? [h('li', 'is-none', `${num(none)} calls without a name are left out`)] : []));
            ok.disabled = !n.size;
        };
        if (columns.length > 1) form.append(row('Name from column', select('input', 'Name from column', columns.map((c): [string, string] => [c, c]), choice.column, (v) => { choice.column = v; showNames(); })));
        const ok = h('button', 'tb-btn app-dialog-ok', 'Import'), cancel = h('button', 'tb-btn', 'Cancel');
        if (o.runs) {
            const runName = h('input', 'input');
            runName.value = choice.run;
            runName.oninput = () => { choice.run = runName.value; };
            const nameRow = row('Name of the run', runName);
            const kind = h('fieldset', 'imp-kind');
            for (const [v, t, hint] of [['labels', 'My labels', 'You or someone else drew or checked these calls.'], ['run', 'Suggestions', 'A program found them: decide on them in Review, compare them on the page Analyse.']] as const) {
                const l = h('label'), r = h('input');
                r.type = 'radio'; r.name = 'imp-as'; r.value = v; r.checked = choice.as === v;
                r.onchange = () => { choice.as = v; nameRow.hidden = v !== 'run'; };
                const text = h('span'); text.append(h('b', '', t), h('small', '', hint));
                l.append(r, text); kind.append(l);
            }
            nameRow.hidden = choice.as !== 'run';
            form.append(kind, nameRow);
        }
        dialog.append(form, preview);
        const actions = h('div', 'app-modal-actions');
        ok.type = cancel.type = 'button';
        actions.append(ok, cancel);
        dialog.append(actions);
        let done = false;
        const finish = (v: ImportChoice | null) => { if (done) return; done = true; manager.close(); manager.dispose(); backdrop.remove(); resolve(v); };
        const manager = new ModalManager({ backdrop, dialog, onClose: () => finish(null) } as any);
        cancel.onclick = () => finish(null);
        ok.onclick = () => finish({ ...choice, run: choice.run.trim() || 'Imported table' });
        showNames();
        document.body.append(backdrop);
        manager.open();
    });
}
