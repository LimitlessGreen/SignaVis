// ui/components/virtual-table.ts — table of many rows: only the visible ones are in the page
//
// Click selects (Shift: range, Ctrl: add), ↑ ↓ Home End move, Enter / double-click opens; the head
// sorts and its right edge changes the width. Ctrl C copies the chosen rows as shown, right click opens a menu for them.

import { copyText, tsv } from './copy-rows.ts';

export interface VCol { key: string; label: string; title?: string; width: number; right?: boolean }

export interface VirtualTableOptions<T> {
    label: string;
    id: (row: T) => string;
    text: (row: T, col: string) => string;
    onSort: (col: string) => void;
    onSelect: (ids: Set<string>, focus: T | null) => void;
    onOpen: (row: T) => void;
    /** Chosen by a right click: like onSelect, but nothing should start to play. */
    onMark?: () => void;
    /** Right click or the menu key: `rows` = the chosen ones, in the order shown. */
    onMenu?: (x: number, y: number, rows: T[]) => void;
    onWidth?: (col: string, width: number) => void;
    /** Swatch before the first column. */
    swatch?: (row: T) => string | null;
}

const ROW = 25;
const el = (cls: string, text = '') => { const e = document.createElement('div'); e.className = cls; e.textContent = text; return e; };

export class VirtualTable<T> {
    readonly el = el('vt');
    #o: VirtualTableOptions<T>;
    #head = el('vt-head');
    #body = el('vt-body');
    #fill = el('vt-fill');
    #cols: VCol[] = [];
    #rows: T[] = [];
    #sort: { col: string; desc: boolean } | null = null;
    #sel = new Set<string>();
    #at = -1;
    #anchor = -1;
    #from = -1;
    #to = -1;

    constructor(o: VirtualTableOptions<T>) {
        this.#o = o;
        this.el.setAttribute('role', 'grid');
        this.el.setAttribute('aria-label', o.label);
        this.#body.tabIndex = 0;
        this.#body.append(this.#fill);
        this.el.append(this.#head, this.#body);
        this.#body.addEventListener('scroll', () => { this.#head.scrollLeft = this.#body.scrollLeft; this.#paint(); });
        new ResizeObserver(() => this.#paint()).observe(this.#body);
        this.#fill.addEventListener('mousedown', (e) => { if (e.shiftKey) e.preventDefault(); });
        this.#fill.addEventListener('click', (e) => { const i = this.#index(e); if (i >= 0) this.#pick(i, e.shiftKey, e.ctrlKey || e.metaKey); });
        this.#fill.addEventListener('dblclick', (e) => { const i = this.#index(e); if (i >= 0) this.#o.onOpen(this.#rows[i]); });
        this.#body.addEventListener('keydown', (e) => this.#key(e));
        this.#body.addEventListener('contextmenu', (e) => {
            if (!this.#o.onMenu) return;
            e.preventDefault();
            const key = e.button !== 2;   // the menu key: at the row that has the focus
            const i = key ? this.#at : this.#index(e);
            if (i < 0) return;
            if (!this.#sel.has(this.#o.id(this.#rows[i]))) {
                this.#sel = new Set([this.#o.id(this.#rows[i])]);
                this.#at = this.#anchor = i;
                this.#repaint();
                this.#o.onMark?.();
            } else if (i !== this.#at) { this.#at = i; this.#repaint(); }   // what the menu says of one row is about this one
            const r = this.#fill.getBoundingClientRect();
            this.#o.onMenu(key ? r.left + 40 : e.clientX, key ? r.top + (i + 1) * ROW : e.clientY, this.chosen);
        });
    }

    get selected(): ReadonlySet<string> { return this.#sel; }
    /** Chosen rows in the order shown. */
    get chosen(): T[] { return this.#rows.filter((r) => this.#sel.has(this.#o.id(r))); }
    get focused(): T | null { return this.#rows[this.#at] ?? null; }

    setColumns(cols: VCol[], sort: { col: string; desc: boolean } | null) {
        this.#cols = cols;
        this.#sort = sort;
        this.el.style.setProperty('--vt-cols', cols.map((c) => `${c.width}px`).join(' '));
        this.#head.replaceChildren(...cols.map((c) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `vt-th${c.right ? ' is-num' : ''}`;
            b.title = c.title || c.label;
            const on = sort?.col === c.key;
            b.setAttribute('aria-sort', on ? (sort!.desc ? 'descending' : 'ascending') : 'none');
            const t = document.createElement('span');
            t.textContent = c.label;
            b.append(t, on ? (sort!.desc ? ' ↓' : ' ↑') : '');
            b.onclick = () => this.#o.onSort(c.key);
            const grip = el('vt-grip');
            grip.onclick = (e) => e.stopPropagation();
            grip.onpointerdown = (e) => {
                e.preventDefault(); e.stopPropagation();
                grip.setPointerCapture(e.pointerId);
                const x0 = e.clientX, w0 = c.width;
                grip.onpointermove = (m) => { c.width = Math.max(40, w0 + m.clientX - x0); this.el.style.setProperty('--vt-cols', this.#cols.map((k) => `${k.width}px`).join(' ')); };
                grip.onpointerup = () => { grip.onpointermove = grip.onpointerup = null; this.#o.onWidth?.(c.key, c.width); };
            };
            b.append(grip);
            return b;
        }));
        this.#repaint();
    }

    /** Rows in the order shown; the selection keeps what is still there. */
    setRows(rows: T[], keepScroll = false) {
        const focus = this.focused ? this.#o.id(this.focused) : null;
        this.#rows = rows;
        const ids = new Set(rows.map((r) => this.#o.id(r)));
        for (const id of this.#sel) if (!ids.has(id)) this.#sel.delete(id);
        this.#at = this.#anchor = focus != null && ids.has(focus) ? rows.findIndex((r) => this.#o.id(r) === focus) : -1;
        this.#fill.style.height = `${rows.length * ROW}px`;
        if (!keepScroll) this.#body.scrollTop = 0;
        this.#repaint();
    }

    /** Select from outside (a plot); the first one is scrolled into view. */
    select(ids: Iterable<string>, reveal = true) {
        this.#sel = new Set(ids);
        this.#at = this.#anchor = this.#rows.findIndex((r) => this.#sel.has(this.#o.id(r)));
        if (reveal && this.#at >= 0) this.#reveal(this.#at, true);
        this.#repaint();
    }

    /** The chosen rows with the columns shown, for a spreadsheet. */
    copy(): boolean {
        const rows = this.chosen;
        return rows.length > 0 && copyText(tsv(this.#cols.map((c) => c.label), rows.map((r) => this.#cols.map((c) => this.#o.text(r, c.key)))));
    }

    selectAll() {
        this.#sel = new Set(this.#rows.map(this.#o.id));
        this.#repaint();
        this.#o.onSelect(new Set(this.#sel), this.focused);
    }

    focus() { this.#body.focus({ preventScroll: true }); }

    #index(e: MouseEvent) {
        const i = Math.floor((e.clientY - this.#fill.getBoundingClientRect().top) / ROW);
        return i >= 0 && i < this.#rows.length ? i : -1;
    }

    #pick(i: number, range: boolean, add: boolean) {
        const id = this.#o.id(this.#rows[i]);
        if (range && this.#anchor >= 0) {
            if (!add) this.#sel.clear();
            for (let k = Math.min(i, this.#anchor); k <= Math.max(i, this.#anchor); k++) this.#sel.add(this.#o.id(this.#rows[k]));
        } else {
            if (!add) { this.#sel.clear(); this.#sel.add(id); } else if (!this.#sel.delete(id)) this.#sel.add(id);
            this.#anchor = i;
        }
        this.#at = i;
        this.#repaint();
        this.#o.onSelect(new Set(this.#sel), this.#rows[i]);
    }

    #reveal(i: number, center = false) {
        const top = i * ROW, b = this.#body;
        if (top < b.scrollTop || top + ROW > b.scrollTop + b.clientHeight) b.scrollTop = center ? top - b.clientHeight / 2 : top < b.scrollTop ? top : top + ROW - b.clientHeight;
    }

    #key(e: KeyboardEvent) {
        const n = this.#rows.length, page = Math.max(1, Math.floor(this.#body.clientHeight / ROW) - 1);
        const to = ({ ArrowDown: this.#at + 1, ArrowUp: this.#at - 1, PageDown: this.#at + page, PageUp: this.#at - page, Home: 0, End: n - 1 } as Record<string, number>)[e.key];
        if (to != null && n) {
            e.preventDefault();
            const i = Math.min(n - 1, Math.max(0, to));
            this.#reveal(i);
            this.#pick(i, e.shiftKey, false);
        } else if (e.key === 'Enter' && this.#at >= 0) { e.preventDefault(); this.#o.onOpen(this.#rows[this.#at]); }
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && n) {
            e.preventDefault();
            this.selectAll();
        } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'c' && this.#sel.size) {
            e.preventDefault(); e.stopPropagation();   // not the label of the recording
            this.copy();
        }
    }

    #repaint() { this.#from = this.#to = -1; this.#paint(); }

    #paint() {
        const b = this.#body;
        const from = Math.max(0, Math.floor(b.scrollTop / ROW) - 4), to = Math.min(this.#rows.length, Math.ceil((b.scrollTop + b.clientHeight) / ROW) + 4);
        if (from === this.#from && to === this.#to) return;
        this.#from = from; this.#to = to;
        const out: HTMLElement[] = [];
        for (let i = from; i < to; i++) {
            const r = this.#rows[i];
            const id = this.#o.id(r);
            const row = el(`vt-row${this.#sel.has(id) ? ' is-sel' : ''}${i === this.#at ? ' is-at' : ''}`);
            row.setAttribute('role', 'row');
            row.setAttribute('aria-selected', String(this.#sel.has(id)));
            row.style.top = `${i * ROW}px`;
            this.#cols.forEach((c, k) => {
                const cell = el(`vt-td${c.right ? ' is-num' : ''}`, this.#o.text(r, c.key));
                cell.setAttribute('role', 'gridcell');
                const sw = k === 0 ? this.#o.swatch?.(r) : null;
                if (sw) { const s = document.createElement('i'); s.style.background = sw; cell.prepend(s); }
                row.append(cell);
            });
            out.push(row);
        }
        this.#fill.replaceChildren(...out);
    }
}
