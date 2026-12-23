// ═══════════════════════════════════════════════════════════════════════
// app/lite/app-menu.ts — the Lite menu bar on the running app
//
// Reads the state the menus show (menuContext) and runs their entries. What
// belongs to the labeling app comes in as `app` (main.js); player and spaces
// are used directly. The same ids are offered by the Ctrl K search.
// ═══════════════════════════════════════════════════════════════════════

import { MenuBar } from '../../ui/components/menu-bar/menu-bar.ts';
import { appConfirm, appPrompt } from '../../ui/components/modal/dialogs.ts';
import { leaves, menuBar, type Choice, type MenuBarContext } from './menu-bar-model.ts';
import { parseLayouts, putLayout, stringifyLayouts, type SavedLayout } from './spaces-state.ts';
import type { SpacesShell } from './spaces.ts';
import type { ProjectMenuContext, SettingsMenuContext } from './top-menus.ts';

const LAYOUTS_PREF = 'signavis.lite.layouts';

type At = { x: number; y: number };
type Actions = Record<string, ((at: At) => unknown) | undefined>;

export interface AppMenuHost {
    shell: SpacesShell;
    player: any;
    prefs: { get(key: string): string | null; set(key: string, value: string): void };
    mac: boolean;
    project: () => ProjectMenuContext;
    settings: () => SettingsMenuContext;
    projectActions: Actions;
    settingsActions: Actions;
    recents: () => { name: string; kind: string }[];
    languages: () => Choice[];
    setLanguage: (id: string) => void;
    state: () => Pick<MenuBarContext, 'hasRecording' | 'inView' | 'canAnalyze' | 'viewCount' | 'timeOnly' | 'reviewReady'>;
    /** Everything else by id (`run-birdnet`, `help:docs`, `recent:0` → `recent` with the rest as argument). */
    actions: Record<string, ((arg: string) => unknown) | undefined>;
    /** Where a menu opened by an entry goes ("Open recent ▸" from the search). */
    menuAt: () => At;
    status: (text: string) => void;
}

const optionsOf = (sel: HTMLSelectElement | null | undefined): Choice[] =>
    [...(sel?.options ?? [])].filter((o) => !o.disabled && !o.hidden).map((o) => ({ id: o.value, label: o.textContent?.trim() || o.value, on: o.value === sel!.value }));

function choose(sel: HTMLSelectElement | null | undefined, value: string) {
    if (!sel) return;
    sel.value = value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
}

export class AppMenu {
    readonly bar: MenuBar;
    #h: AppMenuHost;

    constructor(h: AppMenuHost) {
        this.#h = h;
        const menus = () => menuBar(this.context());
        this.bar = new MenuBar({
            titles: menus().map(({ id, label }) => ({ id, label })),
            entries: (id) => menus().find((m) => m.id === id)?.entries ?? [],
            run: (id) => this.run(id),
            mac: h.mac,
        });
        document.addEventListener('keydown', (e) => this.#onKey(e));
        // no "Back / Reload" of the web view; its menu stays where there is text to cut, copy or paste
        document.addEventListener('contextmenu', (e) => {
            const field = (e.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]');
            if (!field && !getSelection()?.toString()) e.preventDefault();
        });
    }

    context(): MenuBarContext {
        const { shell, player } = this.#h;
        const st = player?._state;
        const { spaces } = shell.contents();
        return {
            ...this.#h.state(),
            project: this.#h.project(), settings: this.#h.settings(), recents: this.#h.recents(), languages: this.#h.languages(),
            spaces, activeSpace: shell.active, panels: shell.panelList(), sides: shell.sides(), maximized: shell.maximized,
            layouts: this.#layouts().filter((l) => l.space === shell.active).map((l) => l.name),
            canUndo: !!player?._undoStack?.canUndo, canRedo: !!player?._undoStack?.canRedo, hasLabel: !!player?._activeLabelId,
            playing: !!player?.isPlaying, loop: !!st?.loopPlayback, normalize: !!st?.normalize,
            follow: [['free', 'Off'], ['follow', 'Page by page'], ['smooth', 'Smoothly']].map(([id, label]) => ({ id, label, on: st?.followMode === id })),
            speeds: optionsOf(st?.d?.slowdownSelect), presets: optionsOf(st?.d?.presetSelect),
        };
    }

    /** What the search offers: every entry that can be used now, except those it has anyway. */
    searchEntries() {
        return leaves(menuBar(this.context()))
            .filter(({ entry }) => !entry.disabled && !/^(project|settings|space|panel|recent|language):|^search$|^mark-done$|^(next|prev)-recording$|^run-birdnet$/.test(entry.id!));
    }

    run(id: string) {
        const h = this.#h;
        const [kind, ...rest] = id.split(':');
        const arg = rest.join(':');
        try {
            if (kind === 'project') return void h.projectActions[arg]?.(h.menuAt());
            if (kind === 'settings') return void h.settingsActions[arg]?.(h.menuAt());
            if (kind === 'space') return void h.shell.show(arg);
            if (kind === 'panel') return void h.shell.reveal(arg);
            if (kind === 'toggle-panel') return h.shell.togglePanel(arg);
            if (kind === 'side') return void h.shell.toggleSide(arg as 'left' | 'right');
            if (kind === 'language') return h.setLanguage(arg);
            if (id === 'maximize') return h.shell.toggleMaximize();
            if (kind === 'layout') return void this.#useLayout(arg);
            if (kind === 'layout-delete') return void this.#deleteLayout(arg);
            if (id === 'layout-save') return void this.#saveLayout();
            if (id === 'layout-standard') return void h.shell.applyLayout(h.shell.active, null);
            if (this.#player(kind, arg)) return;
            (h.actions[id] ?? h.actions[kind])?.(arg);
        } catch (e) { console.warn('[menu]', id, e); }
    }

    #player(kind: string, arg: string): boolean {
        const p = this.#h.player;
        const d = p?._state?.d ?? {};
        const click = (name: string) => { d[name]?.click(); };
        const key = (k: string, mods: KeyboardEventInit = {}) => {
            (document.activeElement as HTMLElement | null)?.blur?.();
            document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
        };
        const map: Record<string, Record<string, () => void>> = {
            // by key: the shown page decides what they act on (Review has its own undo)
            edit: {
                undo: () => key('z', { ctrlKey: true }), redo: () => key('Z', { ctrlKey: true, shiftKey: true }),
                copy: () => key('c', { ctrlKey: true }), paste: () => key('v', { ctrlKey: true }), delete: () => key('Delete'),
            },
            play: {
                toggle: () => click('playPauseBtn'), stop: () => click('stopBtn'), loop: () => click('loopToggleBtn'),
                start: () => click('jumpStartBtn'), end: () => click('jumpEndBtn'), normalize: () => click('normalizeBtn'),
            },
            zoom: {
                in: () => click('zoomInBtn'), out: () => click('zoomOutBtn'), fit: () => click('fitViewBtn'),
                label: () => {
                    const l = p.spectrogramLabels?.labels?.find((x: any) => x.id === p._activeLabelId);
                    if (!l) return;
                    const pad = Math.max(0.1, (l.end - l.start) * 0.5);
                    p.zoomToTimeRange(Math.max(0, l.start - pad), l.end + pad);
                },
            },
            label: {
                draw: () => p.setDrawMode(!p.root?.classList.contains('draw-mode-active')),
                snap: () => p.labelToolButtons()[0]?.click(), stamp: () => p.labelToolButtons()[1]?.click(),
                similar: () => key('f'),
            },
        };
        const fn = map[kind]?.[arg];
        if (fn) { fn(); return true; }
        if (kind === 'speed') { choose(d.slowdownSelect, arg); return true; }
        if (kind === 'preset') { choose(d.presetSelect, arg); return true; }
        if (kind === 'follow') {
            for (let i = 0; i < 3 && p._state.followMode !== arg; i++) click('followToggleBtn');
            return true;
        }
        return false;
    }

    #layouts(): SavedLayout[] { return parseLayouts(this.#h.prefs.get(LAYOUTS_PREF)); }
    #keep(list: SavedLayout[]) { this.#h.prefs.set(LAYOUTS_PREF, stringifyLayouts(list)); }

    async #saveLayout() {
        const cur = this.#h.shell.currentLayout();
        if (!cur) return;
        const name = (await appPrompt('Name of the layout. It is kept for this page in every project.', '', { title: 'Save layout', okLabel: 'Save' }))?.trim();
        if (!name) return;
        const all = this.#layouts();
        if (all.some((l) => l.space === cur.space && l.name === name)
            && !await appConfirm(`Replace the layout “${name}”?`, { title: 'Save layout', okLabel: 'Replace' })) return;
        this.#keep(putLayout(all, { name, ...cur }));
        this.#h.status(`Layout “${name}” saved (View › Layouts)`);
    }

    async #useLayout(name: string) {
        const space = this.#h.shell.active;
        const l = this.#layouts().find((x) => x.space === space && x.name === name);
        if (l) await this.#h.shell.applyLayout(space, l.state);
    }

    async #deleteLayout(name: string) {
        const space = this.#h.shell.active;
        if (!await appConfirm(`Delete the layout “${name}”?`, { title: 'Delete layout', okLabel: 'Delete' })) return;
        this.#keep(this.#layouts().filter((l) => l.space !== space || l.name !== name));
    }

    /** Ctrl 1 … 9: pages; Ctrl Shift M: maximise; no text selection by Ctrl A. In every page, also while a field has the focus. */
    #onKey(e: KeyboardEvent) {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || document.body.classList.contains('lite-home')) return;
        if (document.querySelector('.app-modal-backdrop:not([hidden])')) return;
        const n = e.shiftKey ? NaN : Number(e.code.replace('Digit', ''));
        if (n >= 1 && n <= 9) {
            const s = this.#h.shell.contents().spaces[n - 1];
            if (!s) return;
            e.preventDefault();
            void this.#h.shell.show(s.id);
        } else if (e.shiftKey && e.key.toLowerCase() === 'm') {
            e.preventDefault();
            this.#h.shell.toggleMaximize();
        } else if (!e.shiftKey && !e.defaultPrevented && e.key.toLowerCase() === 'a' && !(e.target as Element).closest?.('input, textarea, [contenteditable="true"]')) {
            e.preventDefault();   // the web view would mark every word of the window as text
        }
    }
}
