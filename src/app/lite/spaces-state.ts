// ═══════════════════════════════════════════════════════════════════════
// app/lite/spaces-state.ts — what SignaVis Lite stores about its spaces
//
// A space is a tab at the top (Browse, Annotate, Embeddings, …) with its own
// panel layout. Stored per project in .signavis/spaces.json (folder
// projects) or in the prefs (default project). Pure functions, no DOM.
// ═══════════════════════════════════════════════════════════════════════

export interface SpaceDef {
    id: string;
    title: string;
    /** Inline SVG (lucide-static). */
    icon: string;
    /** Panels of a fresh layout, as tabs of one group, the first one active. */
    panels: string[];
    /** Hidden until something says it is useful (Embeddings: once embeddings exist). */
    optional?: boolean;
    /**
     * Fresh layout: where a panel goes relative to one placed before it (default: a tab next to the
     * previous one). Panels are placed in `panels` order; size in px across the split.
     */
    arrange?: Record<string, PanelPlacement>;
    /** Fresh layout: panels brought to the front of their tab group (default: the first panel). */
    front?: string[];
    /**
     * Panels of this space left out of a fresh layout; placed (by `arrange`) the first time they are
     * revealed, and then stored like the others. A stored layout may lack them.
     */
    onDemand?: string[];
    /**
     * Panels whose tab group folds to its tab row: a click on the active tab folds or unfolds it
     * (mockup B6: Analyse | Similar | Species | Upload below the right panels).
     */
    collapsible?: string[];
    /** Fresh layout: the groups of these panels start folded. */
    startCollapsed?: string[];
}

export interface PanelPlacement {
    ref: string;
    dir: 'left' | 'right' | 'above' | 'below' | 'within';
    size?: number;
}

export interface StoredSpace {
    /** Dockview layout (DockviewApi.toJSON()); null: the default layout. */
    layout: unknown | null;
    /** Optional space that was made available once (stays, so the tab does not jump in and out). */
    available?: boolean;
    /** Panels of folded groups (dockview stores sizes, not the fold, so it is kept here). */
    collapsed?: string[];
    /** Side columns hidden by the user: dock group id → side. */
    hidden?: Record<string, 'left' | 'right'>;
    /** Panels the user closed (View › Panels opens them again). */
    closed?: string[];
}

/** A named arrangement of one space, kept for every project (View › Layouts). */
export interface SavedLayout {
    name: string;
    space: string;
    state: Omit<StoredSpace, 'available'>;
}

/**
 * Generation of the standard layouts. A stored layout of an older generation is dropped, so a
 * reworked arrangement reaches existing projects; which optional spaces exist is kept.
 */
export const LAYOUT_REV = 2;

export interface SpacesState {
    version: 1;
    layoutRev: number;
    active: string;
    spaces: Record<string, StoredSpace>;
}

export const SPACES_FILE = '.signavis/spaces.json';

export function emptyState(active: string): SpacesState {
    return { version: 1, layoutRev: LAYOUT_REV, active, spaces: {} };
}

/** Parse stored text; anything unreadable gives the empty state (never throws). */
export function parseSpacesState(text: string | null | undefined, defs: readonly SpaceDef[], fallbackActive: string): SpacesState {
    const state = emptyState(fallbackActive);
    if (!text) return state;
    let raw: any;
    try { raw = JSON.parse(text); } catch { return state; }
    if (!raw || typeof raw !== 'object' || raw.version !== 1) return state;
    const ids = new Set(defs.map((d) => d.id));
    const current = raw.layoutRev === LAYOUT_REV;
    if (raw.spaces && typeof raw.spaces === 'object') {
        for (const [id, s] of Object.entries<any>(raw.spaces)) {
            if (!ids.has(id) || !s || typeof s !== 'object') continue;
            const collapsed = current && Array.isArray(s.collapsed) ? s.collapsed.filter((x: unknown) => typeof x === 'string') : [];
            const hidden = current && s.hidden && typeof s.hidden === 'object'
                ? Object.fromEntries(Object.entries(s.hidden).filter(([, v]) => v === 'left' || v === 'right')) as Record<string, 'left' | 'right'> : {};
            const closed = current && Array.isArray(s.closed) ? s.closed.filter((x: unknown) => typeof x === 'string') : [];
            state.spaces[id] = {
                layout: current && isLayout(s.layout) ? s.layout : null,
                ...(s.available === true ? { available: true } : {}),
                ...(collapsed.length ? { collapsed } : {}),
                ...(Object.keys(hidden).length ? { hidden } : {}),
                ...(closed.length ? { closed } : {}),
            };
        }
    }
    if (typeof raw.active === 'string' && ids.has(raw.active)) state.active = raw.active;
    return state;
}

/** A dockview layout has a grid and a panels map; anything else is dropped. */
export function isLayout(v: any): boolean {
    return !!v && typeof v === 'object' && !!v.grid && typeof v.grid === 'object' && !!v.panels && typeof v.panels === 'object';
}

export function stringifySpacesState(state: SpacesState): string {
    return `${JSON.stringify(state, null, 1)}\n`;
}

/** Panel ids a stored layout uses (dockview `panels` map), in no particular order. */
export function layoutPanelIds(layout: unknown): string[] {
    const panels = (layout as any)?.panels;
    return panels && typeof panels === 'object' ? Object.keys(panels) : [];
}

/**
 * A stored layout is only used when every panel in it belongs to this space
 * (a panel's element can live in one place only), every entry names the
 * panel it is stored under (dockview restores an entry by its own `id` and
 * `contentComponent`, not by the map key), and it holds the panel the space
 * is about (the first of `own`). Others may be missing: see missingPanels.
 */
export function layoutUsable(layout: unknown, own: ReadonlySet<string>): boolean {
    const panels = (layout as any)?.panels;
    if (!panels || typeof panels !== 'object') return false;
    const entries = Object.entries<any>(panels);
    const [main] = own;
    if (!(main in panels)) return false;
    return entries.length > 0 && entries.every(([key, e]) =>
        own.has(key) && !!e && typeof e === 'object' && e.id === key
        && (e.contentComponent === undefined || e.contentComponent === key));
}

/** Panels of a space that are not in its dock now: closed by the user. Panels on demand that were never shown do not count. */
export function closedPanels(def: SpaceDef, placed: ReadonlySet<string>, before: readonly string[] = []): string[] {
    const onDemand = new Set(def.onDemand ?? []);
    return def.panels.filter((id) => !placed.has(id) && (!onDemand.has(id) || before.includes(id)));
}

/** A stored layout holds exactly these panels. */
export function samePanels(layout: unknown, placed: readonly string[]): boolean {
    const stored = Object.keys((layout as any)?.panels ?? {});
    return stored.length === placed.length && placed.every((id) => stored.includes(id));
}

/** Panels a restored layout lacks although the user did not close them: added by an update, they get their standard place. */
export function missingPanels(def: SpaceDef, placed: ReadonlySet<string>, closed: readonly string[] = []): string[] {
    return closedPanels(def, placed).filter((id) => !closed.includes(id));
}

/** Saved layouts from the prefs; entries that cannot be one are dropped. */
export function parseLayouts(text: string | null | undefined): SavedLayout[] {
    if (!text) return [];
    let raw: any;
    try { raw = JSON.parse(text); } catch { return []; }
    if (raw?.layoutRev !== LAYOUT_REV || !Array.isArray(raw.layouts)) return [];
    return raw.layouts.filter((l: any) => l && typeof l.name === 'string' && typeof l.space === 'string' && isLayout(l.state?.layout));
}

export function stringifyLayouts(layouts: readonly SavedLayout[]): string {
    return JSON.stringify({ layoutRev: LAYOUT_REV, layouts });
}

/** `layouts` with `next` added; one of the same name and space is replaced. */
export function putLayout(layouts: readonly SavedLayout[], next: SavedLayout): SavedLayout[] {
    return [...layouts.filter((l) => l.space !== next.space || l.name !== next.name), next]
        .sort((a, b) => a.name.localeCompare(b.name));
}

export function isVisible(def: SpaceDef, state: SpacesState): boolean {
    return !def.optional || state.spaces[def.id]?.available === true;
}

/** Room between the panels (px). */
export const GAP = 4;

/**
 * A stored layout with the gaps put back into its sizes. dockview writes the sizes without the gaps
 * between the views but reads them as if they were included, so a column lost 2–3 px on every start.
 */
export function withGaps<T>(layout: T, gap = GAP): T {
    const out = structuredClone(layout) as any;
    const walk = (node: any, across: number, along: number) => {
        if (!Array.isArray(node?.data)) return;
        const shown = node.data.filter((c: any) => c.visible !== false);
        const missing = along - shown.reduce((a: number, c: any) => a + (c.size || 0), 0);
        if (shown.length > 1 && Math.abs(missing - gap * (shown.length - 1)) < 1) for (const c of shown) c.size += missing / shown.length;
        for (const c of node.data) walk(c, c.size, across);   // a branch in a branch runs the other way
    };
    const g = out?.grid;
    if (g) { if (g.orientation === 'VERTICAL') walk(g.root, g.width, g.height); else walk(g.root, g.height, g.width); }
    return out;
}

/**
 * Widths of the side columns after the space got `total` px wide: the columns keep what they had, the
 * main panel takes the rest. When it would fall below `minMain` (share), the columns shrink evenly.
 */
export function sideWidths(widths: readonly number[], total: number, minMain = 0.45): number[] {
    const sum = widths.reduce((a, b) => a + b, 0);
    const room = total * (1 - minMain);
    return sum <= room || !sum ? [...widths] : widths.map((w) => Math.round((w * room) / sum));
}
