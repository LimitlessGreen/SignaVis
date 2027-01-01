// As much of a page as the small panels of Lite need to be built and pressed in a test.
export class Node {
    children = []; style = {}; dataset = {}; value = ''; cls = new Set(); parentNode = null; isConnected = true; #text = '';
    set textContent(v) { this.#text = String(v); this.children = []; }
    get textContent() { return this.#text + this.children.map((c) => (c instanceof Node ? c.textContent : c)).join(''); }
    set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get className() { return [...this.cls].join(' '); }
    classList = { add: (c) => this.cls.add(c), remove: (c) => this.cls.delete(c), contains: (c) => this.cls.has(c), toggle: (c, on) => (on ? this.cls.add(c) : this.cls.delete(c)) };
    get childElementCount() { return this.children.filter((c) => c instanceof Node).length; }
    append(...x) { this.children.push(...x); }
    appendChild(x) { this.children.push(x); return x; }
    prepend(...x) { this.children.unshift(...x); }
    replaceChildren(...x) { this.#text = ''; this.children = x; }
    setAttribute() {} addEventListener() {}
    /** By one class only. */
    querySelector(s) { return this.all.find((e) => e.cls.has(s.replace(/^\./, ''))) ?? null; }
    get all() { return this.children.flatMap((c) => (c instanceof Node ? [c, ...c.all] : [])); }
}
globalThis.document = { createElement: () => new Node(), createElementNS: () => new Node() };
globalThis.window = globalThis;
globalThis.Option = class extends Node { constructor(text, value) { super(); this.textContent = text; this.value = value; } };
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
