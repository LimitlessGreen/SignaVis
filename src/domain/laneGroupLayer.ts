// Group strips of the 'lanes' label display (laneGroups.ts) and the species list that opens on
// one: while it is hovered, or until a click elsewhere or Esc once it was clicked.

import { LANE_GAP, LANE_H } from './laneLayout.ts';
import { MIN_NAME_W, entryRows, type LaneGroup } from './laneGroups.ts';

/** Around the text of an entry: colour bar, gaps, the line to the next one. */
const ENTRY_PAD = 19;
/** The "+N" badge, its gaps and the padding of the strip. */
const MORE_W = 36;
/** Narrower strips leave out the confidences. */
const MIN_CONF_W = 110;
const FONT = '11px sans-serif';
const LIST_W = 240;
const OPEN_MS = 80;
const CLOSE_MS = 250;

export interface GroupLabel {
    id: string; start: number; end: number;
    label?: string; confidence?: number | null; color?: string;
}

export interface LaneGroupHost {
    hover(id: string | null): void;
    click(label: GroupLabel): void;
    colorOf(label: GroupLabel): string;
    /** Rows of names a strip may have. */
    rows(): number;
    /** Visible part of the overlay, in overlay px. */
    view(): { left: number; width: number; height: number };
}

export interface PlacedGroup { group: LaneGroup<GroupLabel>; left: number; width: number; }

const percent = (l: GroupLabel) => (Number.isFinite(l.confidence) ? `${Math.round(Number(l.confidence) * 100)}%` : '');
const keyOf = (g: LaneGroup<GroupLabel>) => `${g.start.toFixed(3)}|${g.members.map((m) => m.id).join(',')}`;

let measure: CanvasRenderingContext2D | null | undefined;
/** Text width in px, rounded up a little: the strip's font can differ from FONT. */
function textWidth(text: string): number {
    if (measure === undefined) {
        measure = document.createElement('canvas').getContext('2d');
        if (measure) measure.font = FONT;
    }
    return Math.ceil((measure?.measureText(text).width ?? text.length * 6.5) * 1.06);
}

function span(className: string, text: string): HTMLElement {
    const el = document.createElement('span');
    el.className = className;
    el.textContent = text;
    return el;
}

export class LaneGroupLayer {
    readonly el: HTMLElement;
    #host: LaneGroupHost;
    #list: HTMLElement;
    #groups = new Map<string, PlacedGroup>();
    #signature = '';
    #openKey: string | null = null;
    #pinned = false;
    #hovering = false;
    #timer: ReturnType<typeof setTimeout> | undefined;

    #onDown = (e: Event) => { if (!this.el.contains(e.target as Node)) this.#close(); };
    #onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape' || !this.#openKey) return;
        e.stopPropagation();
        this.#close();
    };

    constructor(host: LaneGroupHost) {
        this.#host = host;
        this.el = document.createElement('div');
        this.el.className = 'lane-groups';
        this.#list = document.createElement('div');
        this.#list.className = 'lane-group-list';
        this.#list.hidden = true;
        this.el.appendChild(this.#list);
        // A press here is none on the spectrogram (seek, pan), the wheel scrolls the list.
        for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick']) {
            this.el.addEventListener(type, (e) => e.stopPropagation());
        }
        this.#list.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
        this.#list.addEventListener('pointerenter', () => clearTimeout(this.#timer));
        this.#list.addEventListener('pointerleave', () => this.#closeSoon());
        document.addEventListener('pointerdown', this.#onDown, true);
        document.addEventListener('keydown', this.#onKey, true);
    }

    destroy() {
        this.#close();
        document.removeEventListener('pointerdown', this.#onDown, true);
        document.removeEventListener('keydown', this.#onKey, true);
        this.el.remove();
    }

    update(placed: PlacedGroup[], showConfidence: boolean) {
        const { width: viewW, height: viewH } = this.#host.view();
        const signature = JSON.stringify([showConfidence, this.#host.rows(), viewW, viewH, placed.map((p) => [keyOf(p.group), p.left, p.width,
            p.group.members.map((m) => [m.label, m.confidence, m.start, m.end, this.#host.colorOf(m)])])]);
        if (signature === this.#signature) return;
        this.#signature = signature;
        this.#groups = new Map(placed.map((p) => [keyOf(p.group), p]));
        this.el.querySelectorAll('.lane-group').forEach((s) => s.remove());
        for (const [key, p] of this.#groups) this.el.insertBefore(this.#strip(key, p, showConfidence), this.#list);
        if (!this.#openKey) return;
        const open = this.#groups.get(this.#openKey);
        if (open) { this.#fillList(open); this.#placeList(); }
        else this.#close();
    }

    #strip(key: string, { group, left, width }: PlacedGroup, showConfidence: boolean): HTMLElement {
        const { members } = group;
        const rows = this.#host.rows();
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'lane-group';
        el.style.left = `${left}px`;
        el.style.width = `${width}px`;
        el.setAttribute('aria-haspopup', 'true');
        el.setAttribute('aria-expanded', String(key === this.#openKey));
        el.setAttribute('aria-label', group.members.map((m) => `${m.label || 'Label'} ${percent(m)}`.trim()).join(', '));
        if (members.length > 1 && width < MIN_NAME_W) {
            el.classList.add('lane-group--count');
            el.append(span('lane-group-more', String(members.length)));
        } else {
            // A short name says more than the confidence of a cut-off one.
            const withConf = showConfidence && width >= MIN_CONF_W;
            const widths = members.map((m) => ENTRY_PAD + textWidth(m.label || 'Label')
                + (withConf && percent(m) ? 4 + textWidth(percent(m)) : 0));
            const counts = entryRows(widths, width - 4, MORE_W, rows);
            let shown = 0;
            let row: HTMLElement = el;
            for (const [i, m] of members.entries()) {
                if (i === shown) {
                    const count = counts[el.children.length];
                    if (!count) break;
                    shown += count;
                    row = span('lane-group-line', '');
                    el.append(row);
                }
                const entry = span('lane-group-entry', '');
                entry.style.setProperty('--label-c', this.#host.colorOf(m));
                entry.append(span('lane-group-name', m.label || 'Label'));
                if (withConf && percent(m)) entry.append(span('lane-group-conf', percent(m)));
                row.append(entry);
            }
            el.style.height = `${el.children.length * LANE_H - LANE_GAP}px`;
            if (shown < members.length) row.append(span('lane-group-more', `+${members.length - shown}`));
        }
        el.addEventListener('pointerenter', (e) => {
            if (e.pointerType === 'touch' || this.#pinned) return;
            clearTimeout(this.#timer);
            this.#timer = setTimeout(() => this.#open(key), OPEN_MS);
        });
        el.addEventListener('pointerleave', () => this.#closeSoon());
        el.addEventListener('click', () => {
            if (this.#pinned && this.#openKey === key) { this.#close(); return; }
            this.#open(key);
            this.#pinned = true;
        });
        return el;
    }

    #open(key: string) {
        clearTimeout(this.#timer);
        const placed = this.#groups.get(key);
        if (!placed) return;
        this.#unhover();
        this.#openKey = key;
        this.#pinned = false;
        this.#fillList(placed);
        this.#list.hidden = false;
        this.#markOpen();
        this.#placeList();
    }

    /** Writes the rows; scroll position and keyboard focus survive a rewrite. */
    #fillList(placed: PlacedGroup) {
        const scrollTop = this.#list.firstElementChild?.scrollTop ?? 0;
        const focused = [...this.#list.querySelectorAll('.lane-group-row')].indexOf(document.activeElement as Element);
        const rows = document.createElement('div');
        rows.className = 'lane-group-rows';
        for (const label of placed.group.members) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'lane-group-row';
            row.style.setProperty('--label-c', this.#host.colorOf(label));
            row.append(span('lane-group-name', label.label || 'Label'), span('lane-group-conf', percent(label)));
            const enter = () => { this.#hovering = true; this.#host.hover(label.id); };
            row.addEventListener('pointerenter', enter);
            row.addEventListener('pointerleave', () => this.#unhover());
            row.addEventListener('focus', enter);
            row.addEventListener('blur', () => this.#unhover());
            row.addEventListener('click', () => this.#host.click(label));
            rows.append(row);
        }
        this.#list.replaceChildren(rows);
        rows.scrollTop = scrollTop;
        (rows.children[focused] as HTMLElement | undefined)?.focus({ preventScroll: true });
    }

    #placeList() {
        const placed = this.#groups.get(this.#openKey!)!;
        const view = this.#host.view();
        const max = Math.max(view.left, view.left + view.width - LIST_W - 4);
        const strip = this.el.querySelector<HTMLElement>('.lane-group[aria-expanded="true"]');
        const bottom = LANE_GAP + (strip?.offsetHeight ?? LANE_H - LANE_GAP);
        // The hovered label shows below the tallest strip, above the list.
        const top = LANE_GAP + (this.#host.rows() + 1) * LANE_H;
        this.#list.style.top = `${bottom}px`;
        this.#list.style.paddingTop = `${top - bottom}px`;
        this.#list.style.width = `${LIST_W}px`;
        this.#list.style.left = `${Math.min(max, Math.max(view.left + 4, placed.left))}px`;
        this.#list.style.setProperty('--list-h', `${Math.max(60, view.height - top - 4)}px`);
    }

    #closeSoon() {
        clearTimeout(this.#timer);
        if (!this.#pinned) this.#timer = setTimeout(() => this.#close(), CLOSE_MS);
    }

    #close() {
        clearTimeout(this.#timer);
        this.#unhover();
        this.#openKey = null;
        this.#pinned = false;
        this.#list.hidden = true;
        this.#list.replaceChildren();
        this.#markOpen();
    }

    /** Ends a highlight this list started, not one from elsewhere. */
    #unhover() {
        if (!this.#hovering) return;
        this.#hovering = false;
        this.#host.hover(null);
    }

    #markOpen() {
        const keys = [...this.#groups.keys()];
        this.el.querySelectorAll('.lane-group').forEach((s, i) => s.setAttribute('aria-expanded', String(keys[i] === this.#openKey)));
    }
}
