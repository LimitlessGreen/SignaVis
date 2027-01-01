// ═══════════════════════════════════════════════════════════════════════
// app/lite/spaces.ts — Spaces in SignaVis Lite (page bar at the bottom, panels above)
//
// Each space has its own dock layout (dockview-core). A panel is one DOM
// element that lives in exactly one space: the editor (player + both
// sidebars) in Annotate, the library in Browse, the embedding map in
// Embeddings. Switching spaces only hides the others, so Browse keeps its
// filter and scroll position while a recording is open in Annotate.
// Layout and active space are stored per project (spaces-state.ts).
// Web and phone keep the plain layout; this is only built in Lite.
// ═══════════════════════════════════════════════════════════════════════

import type { DockviewApi, IContentRenderer } from 'dockview-core';
import '../../styles/vendor/dockview.css';
import {
    closedPanels, isVisible, layoutUsable, missingPanels, parseSpacesState, stringifySpacesState,
    type SpaceDef, type SpacesState, type StoredSpace, GAP, samePanels, sideWidths, withGaps } from './spaces-state.ts';

export interface PanelDef {
    id: string;
    title: string;
    /** Called once, the first time the panel is placed; fills `host`. */
    mount: (host: HTMLElement) => void;
    /** The panel became visible (its space is shown and its tab is active). */
    onShow?: () => void;
}

export interface SpacesStorage {
    load: () => Promise<string | null>;
    save: (text: string) => Promise<void>;
}

export interface SpacesShellOptions {
    /** Element that takes the space tabs (the page bar at the bottom). */
    tabsHost: Element;
    /** Element whose place the spaces take (it is moved into its panel by that panel's mount). */
    replace: HTMLElement;
    spaces: SpaceDef[];
    panels: PanelDef[];
    storage: SpacesStorage;
    defaultActive: string;
    /** Spaces built right away, even when another one is shown (Annotate: the editor must be in the page). */
    eager?: string[];
    /** Bar above the spaces (the current view), in every space. */
    bar?: HTMLElement;
    /** After a space was shown (e.g. resize the player). */
    onSpaceShown?: (id: string) => void;
    /** The user went to a space with its tab (not: something in it was brought to the front). */
    onTab?: (id: string) => void;
    /** Side columns were hidden or shown, a panel was closed, opened or maximised. */
    onSidesChanged?: () => void;
}

interface SpaceRuntime {
    def: SpaceDef;
    el: HTMLElement;
    tab: HTMLButtonElement;
    api: DockviewApi | null;
    /** Default layout built while hidden (eager): its sizes are applied when it is first shown. */
    sizesPending?: boolean;
    /** Folded groups (by group id) and the height each had before folding. */
    folded: Map<string, number>;
    /** Groups hidden by toggleSide (they have no place on the page to tell the side from). */
    hiddenSides?: Map<string, 'left' | 'right'>;
    /** Widths of the side columns before a narrow window shrank them. */
    wanted?: Map<string, number>;
    /** Widths of the side columns when they were last visible (group ids repeat from space to space). */
    widths: Map<string, number>;
    /** Panels whose groups fold once the space is shown with a size. */
    foldPending?: string[];
    /** A layout is being put in: the changes it causes are not the user's. */
    loading?: boolean;
}

/** Height of a folded group: its tab row plus the group border. */
const FOLDED_H = 32;
const UNFOLDED_MIN_H = 100;   // dockview's own minimum for a group

const SAVE_DELAY_MS = 600;

export class SpacesShell {
    readonly el: HTMLElement;
    #o: SpacesShellOptions;
    #state: SpacesState;
    #spaces = new Map<string, SpaceRuntime>();
    #panels = new Map<string, { def: PanelDef; host: HTMLElement; mounted: boolean; title: string }>();
    #tabs: HTMLElement;
    #dv: typeof import('dockview-core') | null = null;
    #saveTimer: ReturnType<typeof setTimeout> | null = null;

    private constructor(o: SpacesShellOptions, state: SpacesState) {
        this.#o = o;
        this.#state = state;
        this.el = document.createElement('div');
        this.el.className = 'spaces-host';
        this.#tabs = document.createElement('nav');
        this.#tabs.className = 'spaces-tabs';
        this.#tabs.setAttribute('role', 'tablist');
        this.#tabs.setAttribute('aria-label', 'Spaces');
        o.tabsHost.appendChild(this.#tabs);
        this.#tabs.addEventListener('keydown', (e) => this.#onTabKey(e));
        for (const p of o.panels) {
            const host = document.createElement('div');
            host.className = 'space-panel';
            host.dataset.panel = p.id;
            this.#panels.set(p.id, { def: p, host, mounted: false, title: p.title });
        }
        for (const def of o.spaces) {
            const el = document.createElement('section');
            el.className = 'space';
            el.dataset.space = def.id;
            el.id = `space-${def.id}`;
            el.setAttribute('role', 'tabpanel');
            el.setAttribute('aria-labelledby', `space-tab-${def.id}`);
            el.hidden = true;
            this.el.appendChild(el);
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'spaces-tab';
            tab.id = `space-tab-${def.id}`;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-controls', el.id);
            tab.dataset.space = def.id;
            tab.innerHTML = `${def.icon}<span></span>`;
            tab.querySelector('span')!.textContent = def.title;
            tab.addEventListener('click', () => void this.go(def.id));
            this.#tabs.appendChild(tab);
            this.#spaces.set(def.id, { def, el, tab, api: null, folded: new Map(), widths: new Map() });
        }
        if (o.bar) this.el.prepend(o.bar);
        o.replace.replaceWith(this.el);
        this.#syncTabs();
    }

    /**
     * Build the shell in place of `o.replace` and show the stored (or default) space.
     * On failure the page is left as it was (workspace back in place, no tabs) and the error is thrown.
     */
    static async create(o: SpacesShellOptions): Promise<SpacesShell> {
        let text: string | null = null;
        try { text = await o.storage.load(); } catch (e) { console.warn('[spaces] cannot read the layout', e); }
        const dv = await import('dockview-core');   // before anything in the page changes
        const shell = new SpacesShell(o, parseSpacesState(text, o.spaces, o.defaultActive));
        shell.#dv = dv;
        try {
            for (const id of o.eager ?? []) {
                const sp = shell.#spaces.get(id);
                if (sp && !sp.api) shell.#build(sp);
            }
            const first = shell.#spaces.get(shell.#state.active);
            await shell.show(first && isVisible(first.def, shell.#state) ? shell.#state.active : o.defaultActive);
        } catch (e) {
            shell.#undo();
            throw e;
        }
        return shell;
    }

    /** Put the replaced element back and remove the tabs (failed setup). */
    #undo() {
        for (const sp of this.#spaces.values()) { try { sp.api?.dispose(); } catch { /* half-built */ } }
        this.el.replaceWith(this.#o.replace);
        this.#tabs.remove();
    }

    get active(): string { return this.#state.active; }

    /** Spaces that can be shown now and their panels (for the Ctrl K search). */
    contents(): { spaces: { id: string; title: string }[]; panels: { id: string; title: string; space: string }[] } {
        const spaces: { id: string; title: string }[] = [];
        const panels: { id: string; title: string; space: string }[] = [];
        for (const sp of this.#spaces.values()) {
            if (sp.def.optional && !this.#state.spaces[sp.def.id]?.available) continue;
            spaces.push({ id: sp.def.id, title: sp.def.title });
            for (const id of sp.def.panels) {
                const p = this.#panels.get(id);
                if (p) panels.push({ id, title: p.def.title, space: sp.def.title });
            }
        }
        return { spaces, panels };
    }

    /** Put the view bar above the spaces later (the project got its catalog in this session). */
    setBar(el: HTMLElement) {
        this.el.querySelector(':scope > .view-bar')?.remove();
        this.el.prepend(el);
    }

    /** Make an optional space (Embeddings) available; it then stays. */
    setAvailable(id: string) {
        const s = this.#state.spaces[id] ?? (this.#state.spaces[id] = { layout: null });
        if (s.available) return;
        s.available = true;
        this.#syncTabs();
        this.#scheduleSave();
    }

    /** The user goes to a space (tab, key, menu, search): what is selected comes along (`onTab`). */
    async go(id: string) {
        const from = this.#state.active;
        await this.show(id);
        if (from !== id && this.#state.active === id) this.#o.onTab?.(id);
    }

    /** Show a space; builds its layout the first time. */
    async show(id: string) {
        const sp = this.#spaces.get(id);
        if (!sp) return;
        if (sp.def.optional) this.setAvailable(id);
        for (const other of this.#spaces.values()) other.el.hidden = other !== sp;
        if (this.#state.active !== id) {
            this.#state.active = id;
            this.#scheduleSave();
        }
        this.el.dataset.space = id;
        this.#syncTabs();
        if (!sp.api) this.#build(sp);
        else this.#resize(sp);
        if (sp.sizesPending && sp.el.clientWidth > 0) { sp.sizesPending = false; this.#applySizes(sp); }
        if (sp.foldPending?.length && sp.el.clientWidth > 0) this.#applyPendingFolds(sp);
        for (const p of sp.api?.panels ?? []) if (p.api.isVisible) this.#panels.get(p.id)?.def.onShow?.();
        this.#o.onSpaceShown?.(id);
    }

    /** Show the space that holds the panel and bring the panel to the front. */
    async reveal(panelId: string) {
        const sp = [...this.#spaces.values()].find((s) => s.def.panels.includes(panelId));
        if (!sp) return;
        await this.show(sp.def.id);
        if (sp.api?.hasMaximizedGroup()) sp.api.exitMaximizedGroup();
        if (sp.api && !sp.api.getPanel(panelId)) this.#place(sp, panelId);
        const panel = sp.api?.getPanel(panelId);
        const hidden = panel && sp.hiddenSides?.get(panel.group.id);
        if (hidden) this.toggleSide(hidden, true);
        panel?.api.setActive();
        if (panel && sp.folded.has(panel.group.id)) this.#unfold(sp, panel.group);
    }

    /** Count on a space tab (Review: open suggestions); '' removes it. */
    setSpaceBadge(spaceId: string, text: string) {
        const sp = this.#spaces.get(spaceId);
        if (!sp) return;
        let b = sp.tab.querySelector<HTMLElement>('.spaces-tab-badge');
        if (!text) { b?.remove(); return; }
        if (!b) { b = document.createElement('em'); b.className = 'spaces-tab-badge'; sp.tab.appendChild(b); }
        b.textContent = text;
    }

    /** Count or note after a panel's title in its tab (e.g. labels of the recording); '' removes it. */
    setBadge(panelId: string, text: string) {
        const p = this.#panels.get(panelId);
        if (!p) return;
        const title = text ? `${p.def.title} ${text}` : p.def.title;
        // A layout restored from storage brings its saved tab titles (e.g. an old count): compare with those too.
        const shown = [...this.#spaces.values()].map((sp) => sp.api?.getPanel(panelId)?.title).filter((t) => t != null);
        if (p.title === title && shown.every((t) => t === title)) return;
        p.title = title;
        for (const sp of this.#spaces.values()) sp.api?.getPanel(panelId)?.api.setTitle(title);
    }

    /** Forget every stored layout and fold (spaces start with their standard layout after a reload). */
    async resetLayouts() {
        for (const st of Object.values(this.#state.spaces)) { st.layout = null; delete st.collapsed; delete st.hidden; delete st.closed; }
        if (this.#saveTimer) { clearTimeout(this.#saveTimer); this.#saveTimer = null; }
        this.#resetting = true;   // the dock layouts still fire changes until the page goes
        await this.#save();
    }
    #resetting = false;

    /** Write pending changes now (window closes). */
    async flush() {
        if (!this.#saveTimer) return;
        clearTimeout(this.#saveTimer);
        this.#saveTimer = null;
        await this.#save();
    }

    #syncTabs() {
        for (const sp of this.#spaces.values()) {
            sp.tab.hidden = !isVisible(sp.def, this.#state);
            const on = sp.def.id === this.#state.active;
            sp.tab.classList.toggle('is-active', on);
            sp.tab.setAttribute('aria-selected', String(on));
            sp.tab.tabIndex = on ? 0 : -1;   // roving tabindex: one Tab stop for the tab list
        }
    }

    /** Arrow keys, Home and End move between the visible tabs and show the space (tabs pattern). */
    #onTabKey(e: KeyboardEvent) {
        const tabs = [...this.#spaces.values()].filter((s) => !s.tab.hidden);
        const i = tabs.findIndex((s) => s.tab === document.activeElement);
        if (i < 0) return;
        const j = e.key === 'ArrowRight' ? (i + 1) % tabs.length
            : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length
            : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
        if (j < 0) return;
        e.preventDefault();
        tabs[j].tab.focus();
        void this.go(tabs[j].def.id);
    }

    #build(sp: SpaceRuntime) {
        const dv = this.#dv!;
        const api = dv.createDockview(sp.el, {
            theme: { ...dv.themeAbyss, name: 'signavis', className: 'dockview-theme-signavis', gap: GAP },
            disableFloatingGroups: true,
            disableAutoResizing: true,   // #resize: the side columns keep their width
            createComponent: ({ id }) => this.#renderer(id),
        });
        sp.api = api;
        this.#load(sp);
        api.onDidLayoutChange(() => this.#syncHeaders(sp));
        sp.el.addEventListener('pointerdown', (e) => { if ((e.target as Element).closest?.('.dv-sash')) sp.wanted = undefined; }, true);   // the user sets the width
        new ResizeObserver(() => { if (!sp.el.hidden && sp.el.clientWidth > 0) this.#resize(sp); }).observe(sp.el);
        this.#watchFoldClicks(sp);
        // Double click on a tab: this panel fills the space, and back.
        sp.el.addEventListener('dblclick', (e) => {
            const tab = (e.target as Element).closest?.('.dv-tab');
            const g = tab && !(e.target as Element).closest('.dv-default-tab-action') ? api.groups.find((x) => x.element.contains(tab)) : null;
            if (g && !sp.folded.has(g.id)) this.toggleMaximize(g.activePanel?.id);
        });
        api.onDidLayoutChange(() => {
            if (sp.loading) return;
            const st = (this.#state.spaces[sp.def.id] ??= { layout: null });
            // a maximised panel is a moment, not the layout; a panel closed (or opened) meanwhile is one
            if (api.hasMaximizedGroup() && samePanels(st.layout, api.panels.map((p) => p.id))) return;
            st.layout = api.toJSON();
            const closed = closedPanels(sp.def, new Set(api.panels.map((p) => p.id)), st.closed);
            if (closed.length) st.closed = closed; else delete st.closed;
            this.#scheduleSave();
        });
        api.onDidMaximizedGroupChange(() => this.#o.onSidesChanged?.());
        api.onDidRemovePanel(() => { if (!sp.loading) this.#o.onSidesChanged?.(); });
        api.onDidActivePanelChange(({ panel }) => { if (panel && !sp.el.hidden) this.#panels.get(panel.id)?.def.onShow?.(); });
    }

    /** Put the stored (or the standard) layout into the dock; also after it was changed as a whole (Layouts). */
    #load(sp: SpaceRuntime) {
        const api = sp.api!;
        const st = this.#state.spaces[sp.def.id];
        sp.loading = true;
        if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
        if (api.panels.length) api.clear();
        sp.folded.clear();
        sp.widths.clear();
        sp.wanted = undefined;
        sp.sizesPending = false;
        const stored = st?.layout;
        // A panel belongs to the space that lists it, so restored and default layouts never share one.
        const own = new Set(sp.def.panels.filter((id) => this.#panels.has(id)));
        const onDemand = new Set(sp.def.onDemand ?? []);
        let restored = false;
        if (stored && layoutUsable(stored, own)) {
            // Built while hidden (no size): lay it out at its stored size, else every column shrinks to its minimum.
            const { width, height } = (stored as any).grid ?? {};
            if (!sp.el.clientWidth && width > 0 && height > 0) api.layout(width, height, true);
            const layout = withGaps(stored) as any;
            // titles as they are called now, not as when the layout was stored
            for (const [id, entry] of Object.entries<any>(layout.panels)) entry.title = this.#panels.get(id)?.title ?? entry.title;
            try { api.fromJSON(layout); restored = api.panels.length > 0; }
            catch (e) { console.warn(`[spaces] layout of ${sp.def.id} not usable, using the default`, e); api.clear(); }
        }
        if (!restored) {
            let first: string | null = null;
            for (const id of own) {
                if (onDemand.has(id)) continue;
                this.#place(sp, id, first);
                first ??= id;
            }
            for (const id of sp.def.front ?? []) api.getPanel(id)?.api.setActive();
            if (first) api.getPanel(first)?.api.setActive();
            // Hidden (built eagerly): dockview splits a zero-size area evenly; set the sizes once it is shown.
            if (sp.el.clientWidth === 0) sp.sizesPending = true;
        }
        if (restored) for (const id of missingPanels(sp.def, new Set(api.panels.map((p) => p.id)), st?.closed)) {
            const front = api.activePanel;
            this.#place(sp, id);
            front?.api.setActive();
        }
        const hidden = restored ? st?.hidden ?? {} : {};
        sp.hiddenSides = new Map(Object.entries(hidden).filter(([id]) => api.groups.some((g) => g.id === id)));
        for (const g of api.groups) if (g.api.isVisible === sp.hiddenSides.has(g.id)) g.api.setVisible(!sp.hiddenSides.has(g.id));
        this.#syncHeaders(sp);
        // Folding sets sizes: a space built while hidden (size 0) folds once it is shown.
        sp.foldPending = restored ? [...(st?.collapsed ?? [])] : [...(sp.def.startCollapsed ?? [])];
        if (sp.el.clientWidth > 0) this.#applyPendingFolds(sp);
        sp.loading = false;
    }

    /** The panel a space is about (its first one): it gets the room, the columns beside it keep their width. */
    #main(sp: SpaceRuntime) { return sp.api?.getPanel(sp.def.panels[0])?.group ?? null; }

    /** Groups left or right of the main one. */
    #sides(sp: SpaceRuntime): { group: any; side: 'left' | 'right' }[] {
        const main = this.#main(sp)?.element.getBoundingClientRect();
        if (!main) return [];
        return sp.api!.groups.flatMap((group) => {
            const st = sp.hiddenSides?.get(group.id);
            if (st) return [{ group, side: st }];
            const r = group.element.getBoundingClientRect();
            return r.right <= main.left + 1 ? [{ group, side: 'left' as const }] : r.left >= main.right - 1 ? [{ group, side: 'right' as const }] : [];
        });
    }

    #resize(sp: SpaceRuntime) {
        const api = sp.api!, w = sp.el.clientWidth, height = sp.el.clientHeight;
        if (w === api.width) { api.layout(w, height, true); return; }
        // one entry per column: groups on top of each other share their width
        const columns = new Map<number, any>();
        if (api.width > 0 && !sp.sizesPending) {
            for (const { group } of this.#sides(sp)) if (group.api.isVisible) columns.set(Math.round(group.element.getBoundingClientRect().left), group);
        }
        const groups = [...columns.values()];
        const before = groups.map((g) => sp.wanted?.get(g.id) ?? g.api.width);
        api.layout(w, height, true);
        const after = sideWidths(before, w);
        groups.forEach((g, i) => g.api.setSize({ width: after[i] }));
        // narrower than wanted for now: back to it when there is room again
        sp.wanted = after.some((x, i) => x !== before[i]) ? new Map(groups.map((g, i) => [g.id, before[i]])) : undefined;
    }

    /** A main panel alone in its group needs no tab: its space already names it. */
    #syncHeaders(sp: SpaceRuntime) {
        const main = this.#main(sp);
        for (const g of sp.api!.groups) {
            const hide = g === main && g.panels.length === 1;
            if (g.model.header.hidden !== hide) g.model.header.hidden = hide;
            // the main panel cannot be closed: no × on its tab
            const tabs = g.element.querySelectorAll('.dv-tab');
            g.panels.forEach((p, i) => tabs[i]?.classList.toggle('is-main', p.id === sp.def.panels[0]));
        }
    }


    /** Hide or show the columns left / right of the main panel; returns whether they are shown now. */
    toggleSide(side: 'left' | 'right', show?: boolean): boolean {
        const sp = this.#spaces.get(this.#state.active);
        if (!sp?.api) return true;
        const all = this.#sides(sp);
        const groups = all.filter((x) => x.side === side).map((x) => x.group);
        // hiding hands the room to the neighbours in turn; the main panel is to have it, the other column stays
        for (const { group } of all) {
            const w = group.api.width, was = sp.widths.get(group.id);
            if (group.api.isVisible && !(was && Math.abs(was - w) <= 4)) sp.widths.set(group.id, w);   // rounding must not add up
        }
        const on = show ?? groups.some((g) => !g.api.isVisible);
        sp.hiddenSides ??= new Map();
        for (const g of groups) {
            if (on) sp.hiddenSides.delete(g.id); else sp.hiddenSides.set(g.id, side);
            g.api.setVisible(on);
        }
        for (const { group } of all) {
            const w = sp.widths.get(group.id);
            if (w && group.api.isVisible) group.api.setSize({ width: w });
        }
        const st = (this.#state.spaces[sp.def.id] ??= { layout: null });
        if (sp.hiddenSides.size) st.hidden = Object.fromEntries(sp.hiddenSides); else delete st.hidden;
        this.#scheduleSave();
        this.#o.onSidesChanged?.();
        return on;
    }

    /** Side columns of the shown space: exist / shown. */
    sides(): Record<'left' | 'right', { any: boolean; shown: boolean }> {
        const sp = this.#spaces.get(this.#state.active);
        const all = sp?.api ? this.#sides(sp) : [];
        const of = (side: 'left' | 'right') => {
            const g = all.filter((x) => x.side === side);
            return { any: g.length > 0, shown: g.some((x) => x.group.api.isVisible) };
        };
        return { left: of('left'), right: of('right') };
    }

    /** Add a panel to the layout: by its `arrange` entry if that panel is placed, else as a tab next to `fallback`. */
    #place(sp: SpaceRuntime, id: string, fallback: string | null = sp.api?.panels[0]?.id ?? null) {
        const api = sp.api!;
        const p = this.#panels.get(id);
        if (!p) return;
        const at = sp.def.arrange?.[id];
        const ref = at && api.getPanel(at.ref) ? at : null;
        const size = ref?.size ? (ref.dir === 'left' || ref.dir === 'right' ? { initialWidth: ref.size } : { initialHeight: ref.size }) : {};
        api.addPanel({
            id, component: id, title: p.title,
            ...(ref ? { position: { referencePanel: ref.ref, direction: ref.dir }, ...size }
                : fallback ? { position: { referencePanel: fallback } } : {}),
        });
    }

    /** Group of a collapsible panel that holds `target` (a click in its tab row), else null. */
    #foldableGroupAt(sp: SpaceRuntime, target: EventTarget | null) {
        const el = target instanceof Element ? target : null;
        if (!el?.closest('.dv-tab') || !sp.api) return null;
        const g = sp.api.groups.find((x) => x.element.contains(el));
        // Also a group that is folded now (its collapsible panel may have been dragged away): it must be able to open.
        return g && (sp.folded.has(g.id) || sp.def.collapsible?.some((c) => g.panels.some((p) => p.id === c))) ? g : null;
    }

    /** A click on the active tab folds its group; any tab of a folded group unfolds it. */
    #watchFoldClicks(sp: SpaceRuntime) {
        let before: { group: string; panel: string | undefined } | null = null;
        sp.el.addEventListener('pointerdown', (e) => {
            const g = this.#foldableGroupAt(sp, e.target);
            before = g ? { group: g.id, panel: g.activePanel?.id } : null;
        }, true);
        sp.el.addEventListener('click', (e) => {
            const g = this.#foldableGroupAt(sp, e.target);
            const was = before;
            before = null;
            if (!g || !was || was.group !== g.id) return;
            if (sp.folded.has(g.id)) this.#unfold(sp, g);
            else if (g.activePanel?.id === was.panel) this.#fold(sp, g);
        });
        // Enter / Space on a tab: the dock activates the panel without a click; fold and unfold the same way.
        sp.el.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const g = this.#foldableGroupAt(sp, e.target);
            if (!g) return;
            const tabs = [...g.element.querySelectorAll('.dv-tab')];
            const tab = (e.target as Element).closest('.dv-tab');
            const wasActive = g.panels[tabs.indexOf(tab!)]?.id === g.activePanel?.id;
            const folded = sp.folded.has(g.id);
            queueMicrotask(() => {
                if (folded) this.#unfold(sp, g);
                else if (wasActive) this.#fold(sp, g);
            });
        }, true);
    }

    #fold(sp: SpaceRuntime, g: any, unfoldTo?: number) {
        if (sp.folded.has(g.id)) return;
        const h = g.api.height;
        sp.folded.set(g.id, unfoldTo ?? (h > FOLDED_H + 8 ? h : UNFOLDED_MIN_H * 3));
        g.element.classList.add('is-folded');
        g.api.setConstraints({ minimumHeight: FOLDED_H, maximumHeight: FOLDED_H });
        g.api.setSize({ height: FOLDED_H });
        this.#noteFolds(sp);
    }

    #unfold(sp: SpaceRuntime, g: any) {
        const h = sp.folded.get(g.id);
        if (h == null) return;
        sp.folded.delete(g.id);
        g.element.classList.remove('is-folded');
        g.api.setConstraints({ minimumHeight: UNFOLDED_MIN_H, maximumHeight: Number.MAX_SAFE_INTEGER });
        g.api.setSize({ height: h });
        this.#noteFolds(sp);
    }

    /** Fold the groups of the stored (or start) panels; only while the space has a size. */
    #applyPendingFolds(sp: SpaceRuntime) {
        const ids = sp.foldPending ?? [];
        sp.foldPending = undefined;
        for (const id of ids) {
            const g = sp.api?.getPanel(id)?.group;
            if (g && sp.def.collapsible?.some((c) => g.panels.some((p) => p.id === c))) this.#fold(sp, g, UNFOLDED_MIN_H * 3);
        }
    }

    #noteFolds(sp: SpaceRuntime) {
        const ids = [...sp.folded.keys()].flatMap((gid) => sp.api?.groups.find((x) => x.id === gid)?.panels.map((p) => p.id) ?? []);
        const st = (this.#state.spaces[sp.def.id] ??= { layout: null });
        if (ids.length) st.collapsed = ids; else delete st.collapsed;
        this.#scheduleSave();
    }

    /** Panels of the shown space for the menu; the main panel is always open. */
    panelList(): { id: string; title: string; open: boolean; fixed: boolean }[] {
        const sp = this.#spaces.get(this.#state.active);
        if (!sp?.api) return [];
        return sp.def.panels.flatMap((id, i) => {
            const p = this.#panels.get(id);
            return p ? [{ id, title: p.def.title, open: !!sp.api!.getPanel(id), fixed: i === 0 }] : [];
        });
    }

    /** Close an open panel of the shown space, or open (and show) a closed one. */
    togglePanel(id: string) {
        const sp = this.#spaces.get(this.#state.active);
        if (!sp?.api || !sp.def.panels.includes(id)) return;
        const panel = sp.api.getPanel(id);
        if (!panel) { void this.reveal(id).then(() => this.#o.onSidesChanged?.()); return; }
        if (id !== sp.def.panels[0]) panel.api.close();
    }

    get maximized(): boolean { return !!this.#spaces.get(this.#state.active)?.api?.hasMaximizedGroup(); }

    /** The panel in use (or the one given) fills the space; again: back to the layout. */
    toggleMaximize(panelId?: string) {
        const api = this.#spaces.get(this.#state.active)?.api;
        if (!api) return;
        if (api.hasMaximizedGroup()) { api.exitMaximizedGroup(); return; }
        const panel = (panelId ? api.getPanel(panelId) : null) ?? api.activePanel;
        if (panel) api.maximizeGroup(panel);
    }

    /** The arrangement of the shown space, to keep under a name. */
    currentLayout(): { space: string; state: Omit<StoredSpace, 'available'> } | null {
        const sp = this.#spaces.get(this.#state.active);
        if (!sp?.api) return null;
        if (sp.api.hasMaximizedGroup()) sp.api.exitMaximizedGroup();
        const { available: _a, ...st } = this.#state.spaces[sp.def.id] ?? { layout: null };
        return { space: sp.def.id, state: structuredClone({ ...st, layout: sp.api.toJSON() }) };
    }

    /** Use a kept arrangement (or, with null, the standard one) for a space and show it. */
    async applyLayout(space: string, state: Omit<StoredSpace, 'available'> | null) {
        const sp = this.#spaces.get(space);
        if (!sp) return;
        const available = this.#state.spaces[space]?.available;
        this.#state.spaces[space] = { ...(state ? structuredClone(state) : { layout: null }), ...(available ? { available } : {}) };
        await this.show(space);
        if (sp.api) {
            this.#load(sp);
            if (sp.sizesPending) { sp.sizesPending = false; this.#applySizes(sp); }
            else if (!state) this.#applySizes(sp);
            this.#resize(sp);
            for (const p of sp.api.panels) if (p.api.isVisible) this.#panels.get(p.id)?.def.onShow?.();
        }
        this.#scheduleSave();
        this.#o.onSidesChanged?.();
    }

    /** Standard sizes of the arranged panels (after a build without a real size). */
    #applySizes(sp: SpaceRuntime) {
        for (const [id, at] of Object.entries(sp.def.arrange ?? {})) {
            if (!at.size) continue;
            const group = sp.api?.getPanel(id)?.group;
            if (!group) continue;
            group.api.setSize(at.dir === 'left' || at.dir === 'right' ? { width: at.size } : { height: at.size });
        }
    }

    #renderer(id: string): IContentRenderer {
        const p = this.#panels.get(id);
        if (!p) {
            const el = document.createElement('div');
            el.className = 'space-panel space-panel--missing';
            el.textContent = 'This panel is not available.';
            return { element: el, init() {} };
        }
        return {
            element: p.host,
            init: () => {
                if (p.mounted) return;
                p.mounted = true;
                p.def.mount(p.host);
            },
        };
    }

    #scheduleSave() {
        if (this.#resetting) return;
        if (this.#saveTimer) clearTimeout(this.#saveTimer);
        this.#saveTimer = setTimeout(() => { this.#saveTimer = null; void this.#save(); }, SAVE_DELAY_MS);
    }

    async #save() {
        try { await this.#o.storage.save(stringifySpacesState(this.#state)); }
        catch (e) { console.warn('[spaces] cannot save the layout', e); }
    }
}
