// ═══════════════════════════════════════════════════════════════════════
// app/lite/menu-bar-model.ts — what the Lite menu bar holds
//
// File · Edit · View · Play · Label · Analyse · Help, the same on Linux,
// Windows and macOS (drawn by ui/components/menu-bar). Every function of the
// app has its place here; panels, ⚙ and Ctrl K are shortcuts to the same ids.
// Pure: the entries carry an `id` ("project:…" and "settings:…" are those of
// top-menus.ts), the app maps ids to actions.
// ═══════════════════════════════════════════════════════════════════════

import { settingsMenu, type MenuEntry, type ProjectMenuContext, type SettingsMenuContext } from './top-menus.ts';

export interface Choice { id: string; label: string; on?: boolean }

export interface MenuBarContext {
    project: ProjectMenuContext;
    settings: SettingsMenuContext;
    recents: { name: string; kind: string }[];
    languages: Choice[];
    spaces: { id: string; title: string }[];
    activeSpace: string;
    /** Panels of the shown space. */
    panels: { id: string; title: string; open: boolean; fixed: boolean }[];
    sides: Record<'left' | 'right', { any: boolean; shown: boolean }>;
    maximized: boolean;
    /** Names of the layouts kept for the shown space. */
    layouts: string[];
    /** A recording is open in Annotate. */
    hasRecording: boolean;
    /** It is one of the catalog view (Mark done, next / previous follow the view). */
    inView: boolean;
    canAnalyze: boolean;
    /** Recordings in the view (0 = no catalog). */
    viewCount: number;
    canUndo: boolean;
    canRedo: boolean;
    /** A label has the focus in the spectrogram. */
    hasLabel: boolean;
    playing: boolean;
    loop: boolean;
    follow: Choice[];
    normalize: boolean;
    speeds: Choice[];
    /** Display presets of the spectrogram. */
    presets: Choice[];
    timeOnly: boolean;
    reviewReady: boolean;
}

export interface BarMenu { id: string; label: string; entries: MenuEntry[] }

const sep: MenuEntry = { separator: true };

/** Entries without separators at the ends or next to each other (parts of a menu can be missing). */
export function tidy(entries: (MenuEntry | false | null | undefined)[]): MenuEntry[] {
    const out: MenuEntry[] = [];
    for (const e of entries) {
        if (!e) continue;
        if (e.separator && (!out.length || out[out.length - 1].separator)) continue;
        out.push(e);
    }
    while (out[out.length - 1]?.separator) out.pop();
    return out;
}

const choices = (prefix: string, list: Choice[]): MenuEntry[] => list.map((c) => ({ id: `${prefix}:${c.id}`, label: c.label, checked: !!c.on }));

export function menuBar(c: MenuBarContext): BarMenu[] {
    const folder = c.project.kind === 'folder';
    const annotate = c.activeSpace === 'annotate';
    const canStep = annotate || c.activeSpace === 'review';   // pages with a history of their own
    const rec = c.hasRecording;
    const inEditor = annotate && rec;
    const settings = (id: string) => settingsMenu(c.settings).filter((e) => e.id === id).map((e) => ({ ...e, id: `settings:${id}` }))[0];

    const file = tidy([
        { id: 'project:open-folder', label: 'Open folder…', hint: 'Ctrl Shift O' },
        { id: 'project:add-file', label: 'Open audio file…', hint: 'Ctrl O' },
        { label: 'Open recent', disabled: !c.recents.length, submenu: [
            ...c.recents.map((r, i) => ({ id: `recent:${i}`, label: r.name, hint: r.kind })),
            sep, { id: 'recent-clear', label: 'Clear list' },
        ] },
        sep,
        folder && { id: 'project:catalog-import', label: 'Add recordings…', hint: 'folder, online, phones, server' },
        c.project.canRecord && { id: 'project:record', label: 'Record from microphone…' },
        { id: 'project:add-xc', label: 'Xeno-canto recording…', hint: 'number or link' },
        sep,
        { label: 'Import', submenu: [
            { id: 'import-tables', label: 'Tables of calls…', hint: 'Raven, Kaleidoscope, CSV' },
            { id: 'project:import-labels', label: 'Labels…', hint: 'Annota JSON' },
        ] },
        { label: 'Export', submenu: [
            { id: 'export:raven', label: 'Raven table, this recording', disabled: !rec },
            ...(folder ? [{ id: 'export:raven-all', label: 'Raven tables, all recordings', hint: 'project folder' }] : []),
            { id: 'export:json', label: 'Labels JSON, this recording', hint: 'Ctrl Shift E', disabled: !rec },
            { id: 'export:copy-json', label: 'Copy labels JSON', disabled: !rec },
        ] },
        c.project.hasCatalog && { id: 'space:deliver', label: 'Deliver clips, recordings, tables…', hint: 'the view', disabled: !c.viewCount },
        { id: 'project:upload', label: 'Upload to Xeno-canto…', hint: 'U' },
        sep,
        folder && c.project.hasCatalog && { id: 'project:sites', label: 'Sites & recorders…' },
        folder && { id: 'project:rescan', label: 'Rescan folder' },
        folder && { id: 'project:xc-to-folder', label: 'Save Xeno-canto downloads in folder', checked: c.project.xcToFolder },
        !!c.project.legacyBirdnet && { id: 'project:migrate-birdnet', label: 'Move BirdNET results to the catalog…', hint: `${c.project.legacyBirdnet} detections` },
        sep,
        folder ? { id: 'project:close-project', label: 'Close project' } : { id: 'project:home', label: 'Start screen' },
        !folder && { id: 'project:new-session', label: 'Remove all recordings and labels…', danger: true },
        sep,
        { id: 'quit', label: 'Quit', hint: 'Ctrl Q' },
    ]);

    const edit = tidy([
        { id: 'edit:undo', label: 'Undo', hint: 'Ctrl Z', disabled: !canStep || !c.canUndo && annotate },
        { id: 'edit:redo', label: 'Redo', hint: 'Ctrl Shift Z', disabled: !annotate || !c.canRedo },
        sep,
        { id: 'edit:copy', label: 'Copy label', hint: 'Ctrl C', disabled: !inEditor || !c.hasLabel },
        { id: 'edit:paste', label: 'Paste label at the playhead', hint: 'Ctrl V', disabled: !inEditor },
        { id: 'edit:delete', label: 'Delete label', hint: 'Del', disabled: !inEditor || !c.hasLabel },
        sep,
        { id: 'search', label: 'Search…', hint: 'Ctrl K' },
        sep,
        { heading: 'Settings' },
        { label: 'Label language', submenu: choices('language', c.languages), disabled: !c.languages.length },
        settings('xc-key'),
        settings('ai-assistants'),
        settings('ai-no-ask'),
    ]);

    const view = tidy([
        ...c.spaces.map((s, i) => ({ id: `space:${s.id}`, label: s.title, checked: s.id === c.activeSpace, hint: i < 9 ? `Ctrl ${i + 1}` : undefined })),
        sep,
        { label: 'Panels', disabled: c.panels.length < 2, submenu: c.panels.map((p) => ({ id: `toggle-panel:${p.id}`, label: p.title, checked: p.open, disabled: p.fixed })) },
        c.sides.left.any && { id: 'side:left', label: 'Left column', checked: c.sides.left.shown, hint: 'Ctrl B' },
        c.sides.right.any && { id: 'side:right', label: 'Right column', checked: c.sides.right.shown, hint: 'Ctrl Alt B' },
        { id: 'maximize', label: 'Maximise panel', checked: c.maximized, hint: 'Ctrl Shift M' },
        { label: 'Layouts', submenu: [
            ...c.layouts.map((n) => ({ id: `layout:${n}`, label: n })),
            ...(c.layouts.length ? [sep] : []),
            { id: 'layout-save', label: 'Save this layout…' },
            ...(c.layouts.length ? [{ label: 'Delete', submenu: c.layouts.map((n) => ({ id: `layout-delete:${n}`, label: n, danger: true })) }] : []),
            sep,
            { id: 'layout-standard', label: 'Standard layout of this page' },
            { id: 'settings:reset-layout', label: 'Standard layout of every page…' },
        ] },
        sep,
        { id: 'zoom:in', label: 'Zoom in', disabled: !inEditor },
        { id: 'zoom:out', label: 'Zoom out', disabled: !inEditor },
        { id: 'zoom:fit', label: 'Fit recording', disabled: !inEditor },
        { id: 'zoom:label', label: 'Zoom to label', disabled: !inEditor || !c.hasLabel },
        { label: 'Display preset', disabled: !inEditor || !c.presets.length, submenu: choices('preset', c.presets) },
        sep,
        { id: 'settings:theme', label: 'Dark theme', checked: c.settings.dark },
        settings('fullscreen'),
    ]);

    const play = tidy([
        { id: 'play:toggle', label: c.playing ? 'Pause' : 'Play', hint: 'Space', disabled: !inEditor },
        { id: 'play:stop', label: 'Stop', disabled: !inEditor },
        { id: 'play:loop', label: 'Loop', checked: c.loop, disabled: !inEditor },
        sep,
        { id: 'play:start', label: 'Go to start', hint: 'Home', disabled: !inEditor },
        { id: 'play:end', label: 'Go to end', hint: 'End', disabled: !inEditor },
        sep,
        { label: 'Speed', disabled: !inEditor || !c.speeds.length, submenu: choices('speed', c.speeds) },
        { id: 'play:normalize', label: 'Normalise volume', checked: c.normalize, disabled: !inEditor },
        { label: 'Follow the playhead', disabled: !inEditor, submenu: choices('follow', c.follow) },
        sep,
        { id: 'next-recording', label: 'Next recording', hint: 'N', disabled: !inEditor },
        { id: 'prev-recording', label: 'Previous recording', hint: 'P', disabled: !inEditor },
    ]);

    const label = tidy([
        { id: 'label:draw', label: 'Draw label', hint: 'Shift + drag', disabled: !inEditor },
        { id: 'label:time-only', label: 'Mark time only', checked: c.timeOnly, disabled: !inEditor },
        { id: 'label:snap', label: 'Snap to call', disabled: !inEditor },
        { id: 'label:stamp', label: 'Stamp', hint: 'Ctrl D', disabled: !inEditor },
        sep,
        { id: 'label:similar', label: 'Find similar calls', hint: 'F', disabled: !inEditor || !c.hasLabel },
        { id: 'panel:labels', label: 'Label table' },
        { id: 'panel:reference', label: 'Reference recordings' },
        sep,
        { id: 'mark-done', label: 'Mark recording done', hint: 'D', disabled: !inEditor || !c.inView },
    ]);

    const analyse = tidy([
        { heading: 'Detect' },
        { id: 'run-birdnet', label: 'BirdNET on this recording', hint: 'B', disabled: !rec || !c.canAnalyze },
        { id: 'birdnet-view', label: 'BirdNET on the view…', hint: c.viewCount ? `${c.viewCount} recordings` : '', disabled: !c.viewCount },
        { id: 'panel:detector', label: 'Detectors…', hint: 'energy, level, template' },
        { id: 'find-like', label: 'Find calls like the selected label', disabled: !inEditor || !c.hasLabel || !c.viewCount },
        c.reviewReady && { id: 'space:review', label: 'Review suggestions' },
        c.project.hasCatalog && { heading: 'Sort' },
        c.project.hasCatalog && { id: 'group-calls', label: 'Group similar calls…', disabled: !c.viewCount },
        c.project.hasCatalog && { id: 'name-calls', label: 'Name calls by my labels…', disabled: !c.viewCount },
        c.project.hasCatalog && { heading: 'Measure' },
        c.project.hasCatalog && { id: 'space:analyse', label: 'Calls: measurements and activity', disabled: !c.viewCount },
        c.project.hasCatalog && { id: 'space:soundscape', label: 'Soundscape: indices and levels', disabled: !c.viewCount },
        { heading: 'Explore' },
        c.project.hasCatalog && { id: 'panel:lib-stats', label: 'Statistics of the view' },
        { id: 'panel:similar', label: 'Similar calls & embeddings' },
        sep,
        settings('prefetch-model'),
    ]);

    const help = tidy([
        { id: 'help:shortcuts', label: 'Shortcuts & help', hint: '?' },
        { id: 'help:docs', label: 'Documentation', hint: 'browser' },
        { id: 'help:tips', label: 'Daily tips' },
        { id: 'help:demo', label: 'Load demo recording' },
        { id: 'help:setup', label: 'Run setup again' },
        sep,
        { id: 'help:community', label: 'Community on Telegram' },
        { id: 'help:report', label: 'Report a problem…' },
        { id: 'help:web', label: 'Open the web version' },
        sep,
        settings('check-updates'),
        { id: 'help:privacy', label: 'Privacy policy' },
        { id: 'help:sponsor', label: 'Sponsor SignaVis' },
        { id: 'help:about', label: 'About SignaVis' },
    ]);

    return [
        { id: 'file', label: 'File', entries: file },
        { id: 'edit', label: 'Edit', entries: edit },
        { id: 'view', label: 'View', entries: view },
        { id: 'play', label: 'Play', entries: play },
        { id: 'label', label: 'Label', entries: label },
        { id: 'analyse', label: 'Analyse', entries: analyse },
        { id: 'help', label: 'Help', entries: help },
    ];
}

/** Every entry that does something, with the menus it sits in ("View › Layouts"); off when one of those is. */
export function leaves(menus: BarMenu[]): { entry: MenuEntry; path: string }[] {
    const out: { entry: MenuEntry; path: string }[] = [];
    const walk = (entries: MenuEntry[], path: string, off: boolean) => {
        for (const e of entries) {
            if (e.submenu) walk(e.submenu, `${path} › ${e.label}`, off || !!e.disabled);
            else if (e.id) out.push({ entry: off ? { ...e, disabled: true } : e, path });
        }
    };
    for (const m of menus) walk(m.entries, m.label, false);
    return out;
}
