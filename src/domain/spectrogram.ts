// ═══════════════════════════════════════════════════════════════════════
// spectrogram.js - Spectrogram computation, coloring, and rendering
// ═══════════════════════════════════════════════════════════════════════

import { MAX_BASE_SPECTROGRAM_WIDTH } from '../shared/constants.ts';
import { clamp, getTimeGridSteps, formatGridTime } from '../shared/utils.ts';
import { buildMelFrequencies } from './dsp.ts';
import { wasmMain } from '../infrastructure/wasm-dsp/wasmMain.ts';
import { CoordinateSystem, computeMaxBin } from './coordinateSystem.ts';
import {
    computeSpectralFeatures as _computeSpectralFeaturesFn,
    computeRidges as _computeRidgesFn,
    type SpectralFeatures,
    type Ridge,
} from './spectralFeatures.ts';

type NumArray = Float32Array | ArrayLike<number>;

type GrayInfo = { gray: Float32Array; width: number; height: number } | null | undefined;

interface BuildSpectrogramOpts {
    spectrogramData: NumArray;
    spectrogramFrames: number;
    spectrogramMels: number;
    sampleRateHz: number;
    maxFreq: number;
    spectrogramAbsLogMin: number;
    spectrogramAbsLogMax: number;
    scale?: string;
    /** Row centre frequencies from the engine; must match CoordinateSystem's binFreqs. */
    binFreqs?: ArrayLike<number> | null;
    colourScale?: string;
    noiseReduction?: boolean;
    clahe?: boolean;
    /** Per-band noise floor (dB) from the engine; noise reduction subtracts it instead of
     *  estimating its own (no half-wave rectification, values may go negative). */
    bandFloor?: ArrayLike<number> | null;
    /** Keep values as they are (dB) instead of mapping [absLogMin, absLogMax] → [0, 1];
     *  the contrast window is applied later (shader / colorizeRaw). */
    raw?: boolean;
}

// Worker constructor - loaded lazily via Vite's ?worker&inline.
// Dynamic import so Node.js tests (no Vite) don't crash on this module.
let _WorkerCtor: any = null;
let _workerCtorResolved: boolean = false;
async function getWorkerCtor() {
    if (_workerCtorResolved) return _WorkerCtor;
    _workerCtorResolved = true;
    try {
        const mod = await import('../infrastructure/spectralFeatures.worker.js?worker&inline');
        _WorkerCtor = mod.default;
    } catch {
        _WorkerCtor = null;
    }
    return _WorkerCtor;
}

// ─── Signal Utilities ───────────────────────────────────────────────

export function computeAmplitudePeak(channelData: NumArray) {
    let peak = 0;
    for (let i = 0; i < (channelData as any).length; i++) {
        const abs = Math.abs((channelData as any)[i]);
        if (abs > peak) peak = abs;
    }
    return Math.max(1e-6, peak);
}

// ─── Color Maps (private) ───────────────────────────────────────────

const COLOR_MAPS = {
    inferno: [
        [0, 0, 4],
        [31, 12, 72],
        [85, 15, 109],
        [136, 34, 106],
        [186, 54, 85],
        [227, 89, 51],
        [249, 140, 10],
        [252, 201, 40],
        [252, 255, 164],
    ],
    // Keep this table in sync with `web-demo/src/spectrogram.ts` (VIRIDIS_COLORS).
    viridis: [
          [68, 1, 84], [68, 2, 86], [69, 4, 87], [69, 5, 89], [70, 7, 90],
          [70, 8, 92], [70, 10, 93], [70, 11, 94], [71, 13, 96], [71, 14, 97],
          [71, 16, 99], [71, 17, 100], [71, 19, 101], [72, 20, 103], [72, 22, 104],
          [72, 23, 105], [72, 24, 106], [72, 26, 108], [72, 27, 109], [72, 28, 110],
          [72, 29, 111], [72, 31, 112], [72, 32, 113], [72, 33, 115], [72, 35, 116],
          [72, 36, 117], [72, 37, 118], [72, 38, 119], [72, 40, 120], [72, 41, 121],
          [71, 42, 122], [71, 44, 122], [71, 45, 123], [71, 46, 124], [71, 47, 125],
          [70, 48, 126], [70, 50, 126], [70, 51, 127], [69, 52, 128], [69, 53, 129],
          [69, 55, 129], [68, 56, 130], [68, 57, 131], [68, 58, 131], [67, 60, 132],
          [67, 61, 132], [66, 62, 133], [66, 63, 133], [66, 64, 134], [65, 66, 134],
          [65, 67, 135], [64, 68, 135], [64, 69, 136], [63, 71, 136], [63, 72, 137],
          [62, 73, 137], [62, 74, 137], [62, 76, 138], [61, 77, 138], [61, 78, 138],
          [60, 79, 139], [60, 80, 139], [59, 82, 139], [59, 83, 140], [58, 84, 140],
          [58, 85, 140], [57, 86, 141], [57, 88, 141], [56, 89, 141], [56, 90, 141],
          [55, 91, 142], [55, 92, 142], [54, 94, 142], [54, 95, 142], [53, 96, 142],
          [53, 97, 143], [52, 98, 143], [52, 99, 143], [51, 101, 143], [51, 102, 143],
          [50, 103, 144], [50, 104, 144], [49, 105, 144], [49, 106, 144], [49, 108, 144],
          [48, 109, 144], [48, 110, 144], [47, 111, 145], [47, 112, 145], [46, 113, 145],
          [46, 114, 145], [45, 116, 145], [45, 117, 145], [44, 118, 145], [44, 119, 145],
          [44, 120, 146], [43, 121, 146], [43, 122, 146], [42, 123, 146], [42, 125, 146],
          [42, 126, 146], [41, 127, 146], [41, 128, 146], [40, 129, 146], [40, 130, 146],
          [40, 131, 146], [39, 132, 146], [39, 133, 146], [38, 134, 146], [38, 136, 146],
          [38, 137, 146], [37, 138, 146], [37, 139, 146], [36, 140, 146], [36, 141, 146],
          [36, 142, 146], [35, 143, 146], [35, 144, 146], [35, 145, 146], [34, 146, 146],
          [34, 147, 146], [33, 148, 146], [33, 149, 146], [33, 150, 146], [32, 151, 145],
          [32, 152, 145], [32, 153, 145], [31, 154, 145], [31, 155, 145], [31, 156, 145],
          [30, 157, 144], [30, 158, 144], [30, 159, 144], [30, 160, 144], [29, 161, 143],
          [29, 162, 143], [29, 163, 143], [29, 164, 142], [28, 165, 142], [28, 166, 142],
          [28, 167, 141], [28, 168, 141], [28, 169, 141], [27, 170, 140], [27, 171, 140],
          [27, 172, 139], [27, 173, 139], [27, 174, 138], [27, 175, 138], [27, 176, 137],
          [27, 177, 137], [27, 178, 136], [27, 179, 136], [27, 180, 135], [27, 181, 135],
          [27, 182, 134], [27, 183, 133], [28, 184, 133], [28, 185, 132], [28, 186, 131],
          [29, 187, 131], [29, 188, 130], [29, 189, 129], [30, 190, 129], [30, 190, 128],
          [31, 191, 127], [31, 192, 126], [32, 193, 126], [33, 194, 125], [33, 195, 124],
          [34, 196, 123], [35, 197, 123], [36, 198, 122], [37, 198, 121], [37, 199, 120],
          [38, 200, 119], [39, 201, 118], [40, 202, 118], [41, 203, 117], [42, 203, 116],
          [44, 204, 115], [45, 205, 114], [46, 206, 113], [47, 207, 112], [49, 207, 111],
          [50, 208, 110], [51, 209, 109], [53, 210, 108], [54, 210, 107], [56, 211, 106],
          [57, 212, 105], [59, 213, 104], [60, 213, 103], [62, 214, 102], [64, 215, 101],
          [65, 215, 100], [67, 216, 98], [69, 217, 97], [70, 217, 96], [72, 218, 95],
          [74, 219, 94], [76, 219, 93], [78, 220, 91], [80, 221, 90], [82, 221, 89],
          [83, 222, 88], [85, 222, 86], [87, 223, 85], [89, 224, 84], [91, 224, 83],
          [94, 225, 81], [96, 225, 80], [98, 226, 79], [100, 226, 77], [102, 227, 76],
          [104, 227, 75], [106, 228, 73], [109, 228, 72], [111, 229, 71], [113, 229, 69],
          [115, 230, 68], [118, 230, 66], [120, 231, 65], [122, 231, 64], [125, 232, 62],
          [127, 232, 61], [129, 232, 59], [132, 233, 58], [134, 233, 56], [137, 234, 55],
          [139, 234, 53], [141, 235, 52], [144, 235, 50], [146, 235, 49], [149, 236, 47],
          [151, 236, 46], [154, 236, 45], [156, 237, 43], [159, 237, 42], [161, 237, 40],
          [163, 238, 39], [166, 238, 38], [168, 238, 36], [171, 239, 35], [173, 239, 34],
          [176, 239, 32], [178, 239, 31], [181, 240, 30], [183, 240, 29], [186, 240, 28],
          [188, 240, 27], [191, 241, 26], [193, 241, 25], [195, 241, 24], [198, 241, 23],
          [200, 241, 23], [203, 241, 22], [205, 242, 22], [207, 242, 21], [210, 242, 21],
          [212, 242, 21], [214, 242, 21], [217, 242, 20], [219, 242, 20], [221, 243, 20],
          [224, 243, 21], [226, 243, 21], [228, 243, 21], [230, 243, 22], [232, 243, 22],
          [235, 243, 23], [237, 244, 24], [239, 244, 25], [241, 244, 26], [243, 244, 27],
          [245, 244, 28], [247, 244, 30], [249, 244, 31], [251, 245, 33], [253, 245, 35],
    ],
    magma: [
        [0, 0, 4],
        [28, 16, 68],
        [79, 18, 123],
        [129, 37, 129],
        [181, 54, 122],
        [229, 80, 100],
        [251, 135, 97],
        [254, 194, 135],
        [252, 253, 191],
    ],
    plasma: [
        [13, 8, 135],
        [75, 3, 161],
        [125, 3, 168],
        [168, 34, 150],
        [203, 70, 121],
        [229, 107, 93],
        [248, 148, 65],
        [253, 195, 40],
        [240, 249, 33],
    ],
    // Jet (matplotlib): dark blue → blue → cyan → yellow → red → dark red,
    // sampled at nine even steps of its segment data.
    jet: [
        [0, 0, 128],
        [0, 0, 255],
        [0, 128, 255],
        [0, 255, 226],
        [123, 255, 123],
        [226, 255, 21],
        [255, 151, 0],
        [255, 33, 0],
        [128, 0, 0],
    ],
    // Ember: warm-body palette
    // black → deep brown → warm red → orange → yellow → white
    ember: [
        [0, 0, 0],
        [30, 10, 5],
        [65, 20, 10],
        [110, 35, 15],
        [160, 55, 15],
        [200, 85, 20],
        [230, 130, 30],
        [245, 180, 60],
        [255, 220, 110],
        [255, 245, 180],
        [255, 255, 255],
    ],
};

// ─── Color Utilities (private) ──────────────────────────────────────

function sampleColorMap(stops: number[][], t: number) {
    if (!stops || stops.length === 0) return { r: 0, g: 0, b: 0 };
    if (stops.length === 1) return { r: stops[0][0], g: stops[0][1], b: stops[0][2] };

    const pos = clamp(t, 0, 1) * (stops.length - 1);
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = stops[idx];
    const b = stops[Math.min(stops.length - 1, idx + 1)];
    return {
        r: Math.round(a[0] + (b[0] - a[0]) * frac),
        g: Math.round(a[1] + (b[1] - a[1]) * frac),
        b: Math.round(a[2] + (b[2] - a[2]) * frac),
    };
}

/** Every colour scheme getSpectrogramColor() draws (others fall back to inferno). */
export const SPECTROGRAM_COLOR_SCHEMES: readonly string[] = Object.freeze([
    'grayscale', 'grayscaleInv', 'spectroflare', 'fire', 'highlight', ...Object.keys(COLOR_MAPS),
]);

// ─── Highlight scheme (Raven/Kaleidoscope-style "red call") ─────────
// Quiet background, cool blue for weak energy and the highlight colour reserved for
// the loudest part of the range, so calls stand out. Parameters travel inside the
// scheme string ("highlight:#e8001c:75:#000010"), so every LUT / tile cache keyed
// by the scheme is renewed when one of them changes.

export interface HighlightOptions {
    /** Colour of the loudest energy (CSS hex). */
    color: string;
    /** Where the highlight colour is reached, in percent of the contrast range (40–95). */
    from: number;
    /** Background colour of the quietest energy (CSS hex). */
    background: string;
}

export const HIGHLIGHT_DEFAULTS: Readonly<HighlightOptions> = Object.freeze({
    color: '#e8001c', from: 85, background: '#000010',
});

const HEX_RE = /^#[0-9a-f]{6}$/i;

function hexToRgb(hex: string): number[] {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixRgb(a: number[], b: number[], t: number): number[] {
    return a.map((v, i) => v + (b[i] - v) * t);
}

/** Clamps / falls back so a stored or typed value can never break the colour map. */
export function normalizeHighlightOptions(o: Partial<HighlightOptions> | null | undefined): HighlightOptions {
    const D = HIGHLIGHT_DEFAULTS;
    const from = Number(o?.from);
    return {
        color: typeof o?.color === 'string' && HEX_RE.test(o.color) ? o.color.toLowerCase() : D.color,
        from: Number.isFinite(from) ? clamp(Math.round(from), 40, 95) : D.from,
        background: typeof o?.background === 'string' && HEX_RE.test(o.background) ? o.background.toLowerCase() : D.background,
    };
}

/** Scheme string carrying the highlight options. */
export function highlightSchemeKey(o: Partial<HighlightOptions> | null | undefined): string {
    const n = normalizeHighlightOptions(o);
    return `highlight:${n.color}:${n.from}:${n.background}`;
}

/** Parses a "highlight[:color:from:background]" scheme; null for other schemes. */
export function parseHighlightScheme(scheme: string): HighlightOptions | null {
    if (scheme !== 'highlight' && !scheme.startsWith('highlight:')) return null;
    const [, color, from, background] = scheme.split(':');
    return normalizeHighlightOptions({ color, from: from === undefined ? undefined : Number(from), background });
}

const BLUE = [42, 111, 192];
const YELLOW = [242, 232, 90];
const _highlightKnots = new Map<string, Array<[number, number[]]>>();

/** Positions/colours of the highlight map (cached per option set). */
function highlightKnots(o: HighlightOptions): Array<[number, number[]]> {
    const key = `${o.color}:${o.from}:${o.background}`;
    const hit = _highlightKnots.get(key);
    if (hit) return hit;
    const s = o.from / 100;
    const bg = hexToRgb(o.background), hi = hexToRgb(o.color);
    const knots: Array<[number, number[]]> = [
        [0, bg],
        [0.45 * s, mixRgb(bg, BLUE, 0.35)],
        [0.68 * s, BLUE],
        [0.84 * s, YELLOW],
        [0.93 * s, mixRgb(YELLOW, hi, 0.5)],
        [s, hi],                              // full highlight colour at the threshold
        [s + (1 - s) * 0.5, hi],
        [1, hi.map(v => v * 0.7)],
    ];
    _highlightKnots.set(key, knots);
    return knots;
}

function highlightColorAt(o: HighlightOptions, x: number) {
    const knots = highlightKnots(o);
    let k = 1;
    while (k < knots.length - 1 && knots[k][0] < x) k++;
    const [t0, c0] = knots[k - 1], [t1, c1] = knots[k];
    const c = mixRgb(c0, c1, t1 > t0 ? clamp((x - t0) / (t1 - t0), 0, 1) : 1);
    return { r: Math.round(c[0]), g: Math.round(c[1]), b: Math.round(c[2]) };
}

export function getSpectrogramColor(value: number, colorScheme: string) {
    const x = clamp(value, 0, 1);
    if (colorScheme === 'grayscale') {
        const v = Math.round((1 - x) * 255);
        return { r: v, g: v, b: v };
    }
    // Inverse of B/W: white signal on black background.
    if (colorScheme === 'grayscaleInv') {
        const v = Math.round(x * 255);
        return { r: v, g: v, b: v };
    }
    // spectrolipi's default "SpectroFlare": black → purple → red → orange → white.
    if (colorScheme === 'spectroflare') {
        let u;
        if (x < 0.3) { u = x / 0.3; return { r: Math.round(120 * u), g: 0, b: Math.round(150 * u) }; }
        if (x < 0.6) { u = (x - 0.3) / 0.3; return { r: Math.round(120 + 100 * u), g: Math.round(50 * u), b: Math.round(150 - 100 * u) }; }
        if (x < 0.8) { u = (x - 0.6) / 0.2; return { r: Math.round(220 + 35 * u), g: Math.round(50 + 150 * u), b: Math.round(50 - 50 * u) }; }
        u = (x - 0.8) / 0.2;
        return { r: 255, g: Math.round(200 + 55 * u), b: Math.round(255 * u) };
    }
    if (colorScheme === 'viridis') {
        const palette = COLOR_MAPS.viridis;
        const idx = Math.min(palette.length - 1, Math.floor(x * (palette.length - 1)));
        const color = palette[idx];
        return { r: color[0], g: color[1], b: color[2] };
    }
    if (colorScheme === 'fire') {
        const r = Math.round(255 * Math.pow(x, 0.7));
        const g = Math.round(255 * clamp((x - 0.15) / 0.85, 0, 1));
        const b = Math.round(255 * clamp((x - 0.45) / 0.55, 0, 1));
        return { r, g, b };
    }
    const hl = parseHighlightScheme(colorScheme);
    if (hl) return highlightColorAt(hl, x);
    const maps = COLOR_MAPS as Record<string, number[][]>;
    return sampleColorMap(maps[colorScheme] || COLOR_MAPS.inferno, x);
}

// ─── GPU-accelerated Colorizer (WebGL2) ─────────────────────────────

const _VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
    v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
    gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const _FS = `#version 300 es
precision highp float;
uniform sampler2D u_gray;
uniform sampler2D u_lut;
uniform float u_floor;
uniform float u_rcpRange;
in vec2 v_uv;
out vec4 fragColor;
void main() {
    float g = texture(u_gray, v_uv).r;
    float t = clamp((g - u_floor) * u_rcpRange, 0.0, 1.0);
    fragColor = texture(u_lut, vec2(t, 0.5));
}`;

export class GpuColorizer {
    length = 0;
    _canvas: HTMLCanvasElement;
    _gl: WebGL2RenderingContext | null = null;
    _maxTex = 0;
    _prog: WebGLProgram | null = null;
    _uFloor: WebGLUniformLocation | null = null;
    _uRcpRange: WebGLUniformLocation | null = null;
    _uGray: WebGLUniformLocation | null = null;
    _uLut: WebGLUniformLocation | null = null;
    _vao: WebGLVertexArrayObject | null = null;
    _grayTex: WebGLTexture | null = null;
    _lutTex: WebGLTexture | null = null;
    _w = 0;
    _h = 0;
    _lutScheme: string | null = null;
    gray: Float32Array | null = null;
    width = 0;
    height = 0;
    smoothState?: Float32Array;
    constructor() {
        this._canvas = document.createElement('canvas');
        const gl = this._canvas.getContext('webgl2', {
            premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false,
        });
        if (!gl) { this._gl = null; return; }
        this._gl = gl;
        this._maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);

        const vs = this._sh(gl.VERTEX_SHADER, _VS);
        const fs = this._sh(gl.FRAGMENT_SHADER, _FS);
        if (!vs || !fs) { this._gl = null; return; }

        const p = gl.createProgram();
        gl.attachShader(p, vs); gl.attachShader(p, fs);
        gl.linkProgram(p);
        gl.deleteShader(vs); gl.deleteShader(fs);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { this._gl = null; return; }
        /** @type {WebGLProgram | null} */
        this._prog = p;

        /** @type {WebGLUniformLocation | null} */
        this._uFloor    = gl.getUniformLocation(p, 'u_floor');
        /** @type {WebGLUniformLocation | null} */
        this._uRcpRange = gl.getUniformLocation(p, 'u_rcpRange');
        /** @type {WebGLUniformLocation | null} */
        this._uGray     = gl.getUniformLocation(p, 'u_gray');
        /** @type {WebGLUniformLocation | null} */
        this._uLut      = gl.getUniformLocation(p, 'u_lut');

        // Fullscreen quad VAO
        /** @type {WebGLVertexArrayObject | null} */
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(p, 'a_pos');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        this._vao = vao;

        /** @type {WebGLTexture | null} */
        this._grayTex = gl.createTexture();
        /** @type {WebGLTexture | null} */
        this._lutTex  = gl.createTexture();
        /** @type {number} */
        this._w = 0;
        /** @type {number} */
        this._h = 0;
        this._lutScheme = null;
    }

    /** @private */ _sh(type: number, src: string): WebGLShader | null {
        const gl = this._gl;
        if (!gl) return null;
        const s = gl.createShader(type);
        if (!s) return null;
        gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { gl.deleteShader(s); return null; }
        return s;
    }

    get ok()     { return !!this._gl; }
    get canvas() { return this._canvas; }

    /** Upload Float32 grayscale map (values 0-1) as a R32F texture. Returns success. */
    uploadGrayscale(gray: Float32Array, width: number, height: number): boolean {
        const gl = this._gl;
        if (!gl || width > this._maxTex || height > this._maxTex) return false;
        this._w = width;  this._h = height;
        this._canvas.width = width; this._canvas.height = height;

        gl.bindTexture(gl.TEXTURE_2D, this._grayTex);
        // Float32Array → R32F (full precision, no 8-bit quantisation)
        gl.texImage2D(gl.TEXTURE_2D, 0, (gl as any).R32F, width, height, 0, gl.RED, gl.FLOAT, gray);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return true;
    }

    /** Build 256-entry RGBA color look-up texture from a color scheme. */
    uploadColorLut(scheme: string) {
        if (scheme === this._lutScheme) return;
        const gl = this._gl;  if (!gl) return;
        this._lutScheme = scheme;

        const d = new Uint8Array(256 * 4);
        for (let i = 0; i < 256; i++) {
            const c = getSpectrogramColor(i / 255, scheme);
            const o = i * 4;
            d[o] = c.r; d[o+1] = c.g; d[o+2] = c.b; d[o+3] = 255;
        }
        gl.bindTexture(gl.TEXTURE_2D, this._lutTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, d);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    /** Render colorized spectrogram. floor01/ceil01 ∈ [0,1]. ~0.1 ms. */
    render(floor01: number, ceil01: number) {
        const gl = this._gl;
        if (!gl || !this._w || !this._prog || !this._vao) return;
        gl.viewport(0, 0, this._w, this._h);
        gl.useProgram(this._prog);
        gl.bindVertexArray(this._vao);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this._grayTex);
        gl.uniform1i(this._uGray, 0);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this._lutTex);
        gl.uniform1i(this._uLut, 1);

        gl.uniform1f(this._uFloor, floor01);
        gl.uniform1f(this._uRcpRange, 1 / Math.max(1e-4, ceil01 - floor01));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    dispose() {
        const gl = this._gl; if (!gl) return;
        if (this._grayTex) gl.deleteTexture(this._grayTex);
        if (this._lutTex) gl.deleteTexture(this._lutTex);
        if (this._prog) gl.deleteProgram(this._prog);
        if (this._vao) gl.deleteVertexArray(this._vao);
        this._gl = null;
    }
}

// ─── Spectrogram Stats ──────────────────────────────────────────────

export function updateSpectrogramStats(spectrogramData: NumArray) {
    if (!spectrogramData || spectrogramData.length === 0) {
        return { logMin: 0, logMax: 1 };
    }

    let minLog = Number.POSITIVE_INFINITY;
    let maxLog = Number.NEGATIVE_INFINITY;
    const stride = Math.max(1, Math.floor(spectrogramData.length / 120000));
    for (let i = 0; i < spectrogramData.length; i += stride) {
        const mapped = (spectrogramData as any)[i] || 0;
        if (mapped < minLog) minLog = mapped;
        if (mapped > maxLog) maxLog = mapped;
    }

    if (!Number.isFinite(minLog) || !Number.isFinite(maxLog) || maxLog - minLog < 1e-6) {
        return { logMin: 0, logMax: 1 };
    }

    return { logMin: minLog, logMax: maxLog };
}

// ─── Auto-Contrast (percentile-based) ───────────────────────────────

/**
 * Computes tighter logMin/logMax from the PCEN data using percentiles,
 * cutting away noise-floor and rare hot-spots for better visual contrast.
 * @param {Float32Array} spectrogramData  - flat PCEN output (nFrames × nMels)
 * @param {number} [loPercentile=2]       - lower percentile (black point)
 * @param {number} [hiPercentile=98]      - upper percentile (white point)
 */
export function autoContrastStats(spectrogramData: NumArray, loPercentile = 2, hiPercentile = 98) {
    if (!spectrogramData || spectrogramData.length === 0) return { logMin: 0, logMax: 1 };

    // Sub-sample for speed - max ~200k values
    const stride = Math.max(1, Math.floor(spectrogramData.length / 200000));
    const mapped = new Float64Array(Math.ceil(spectrogramData.length / stride));
    for (let i = 0, j = 0; i < spectrogramData.length; i += stride) {
        mapped[j++] = (spectrogramData as any)[i] || 0;
    }
    mapped.sort();

    const loIdx = Math.floor(mapped.length * loPercentile / 100);
    const hiIdx = Math.min(mapped.length - 1, Math.floor(mapped.length * hiPercentile / 100));
    const logMin = mapped[loIdx];
    const logMax = mapped[hiIdx];

    if (!Number.isFinite(logMin) || !Number.isFinite(logMax) || logMax - logMin < 1e-6) {
        return { logMin: 0, logMax: 1 };
    }
    return { logMin, logMax };
}

/**
 * Contrast range for dBFS / PCEN data (v2 engine): black point at the median
 * — the noise floor of sparse recordings such as bird song — and white point
 * at the 99.9th percentile. Matches the pyramid stats (median / p999).
 */
export function noiseFloorStats(spectrogramData: NumArray) {
    return autoContrastStats(spectrogramData, 50, 99.9);
}

/**
 * Values of frames [f0, f1) and bins [0, bins) of row-major [frame][stride]
 * data, minus the limited per-band floor when given (noise reduction), so
 * auto contrast sees what is actually drawn. Sub-sampled to ~maxSamples.
 */
export function sampleFrameValues(
    data: NumArray, stride: number, f0: number, f1: number, bins: number,
    bandFloor: ArrayLike<number> | null, maxSamples = 200000,
): Float32Array {
    const nf = Math.max(0, f1 - f0);
    const nb = Math.max(0, Math.min(bins, stride));
    if (nf === 0 || nb === 0) return new Float32Array(0);
    const step = Math.max(1, Math.floor((nf * nb) / maxSamples));
    const floor = bandFloor ? limitBandFloor(bandFloor) : null;
    const out = new Float32Array(Math.ceil((nf * nb) / step));
    let n = 0;
    for (let k = 0; k < nf * nb; k += step) {
        const f = f0 + Math.floor(k / nb), b = k % nb;
        const v = (data as any)[f * stride + b];
        if (!Number.isFinite(v)) continue;
        out[n++] = floor ? v - floor[b] : v;
    }
    return out.subarray(0, n);
}

/**
 * Auto contrast from visible values: black point a little above the noise
 * floor (median), white point at `whitePercentile`. Null when there is too little signal.
 */
export function visibleContrastPoints(values: Float32Array, blackMarginDb = 3, whitePercentile = 99.5, scaleMargin = true): { black: number; white: number } | null {
    if (values.length < 16) return null;
    const s = Float32Array.from(values).sort();
    const at = (p: number) => s[Math.min(s.length - 1, Math.floor(s.length * p / 100))];
    const median = at(50);
    const white = at(whitePercentile);
    if (!(white > median)) return null;
    // Margin scaled down for value ranges much smaller than dB (e.g. PCEN); dB data takes it as is.
    const black = median + (scaleMargin ? Math.min(blackMarginDb, (white - median) * 0.1) : blackMarginDb);
    return { black, white };
}

// ─── Auto-Frequency Detection ───────────────────────────────────────

/**
 * Detects the effective upper frequency boundary by finding the highest
 * bin that carries meaningful energy above the noise floor.
 * Returns a frequency in Hz suitable as maxFreq.
 * @param {Float32Array} spectrogramData
 * @param {number} nFrames
 * @param {number} nMels
 * @param {number} sampleRate
 * @param {string} [scale='mel'] - 'mel' or 'linear'
 * @param {number} [energyThreshold=0.08] - fraction of peak-bin energy
 */
export function detectMaxFrequency(spectrogramData: NumArray, nFrames: number, nMels: number, sampleRate: number, scale = 'mel', energyThreshold = 0.08,
                                   binFreqs: ArrayLike<number> | null = null) {
    if (!spectrogramData || nFrames <= 0 || nMels <= 0) return sampleRate / 2;

    // Accumulate mean energy per bin
    const binEnergy = new Float64Array(nMels);
    const stride = Math.max(1, Math.floor(nFrames / 2000)); // subsample frames
    let sampledFrames = 0;
    for (let f = 0; f < nFrames; f += stride) {
        const base = f * nMels;
        for (let m = 0; m < nMels; m++) {
            binEnergy[m] += (spectrogramData as any)[base + m] || 0;
        }
        sampledFrames++;
    }
    for (let m = 0; m < nMels; m++) binEnergy[m] /= sampledFrames;

    // Find peak energy value
    let peakEnergy = -Infinity;
    for (let m = 0; m < nMels; m++) {
        if (binEnergy[m] > peakEnergy) peakEnergy = binEnergy[m];
    }
    if (!isFinite(peakEnergy)) return sampleRate / 2;
    // For positive data (PCEN/linear): zero-check + multiplicative fraction
    // For negative data (dB scale):    dB offset below peak
    if (peakEnergy >= 0 && peakEnergy < 1e-12) return sampleRate / 2;

    const threshold = peakEnergy < 0
        ? peakEnergy + 10 * Math.log10(Math.max(1e-10, energyThreshold))
        : peakEnergy * energyThreshold;

    // Collect all active bins and use the 95th percentile as the upper bound.
    // This is more robust than a single top-down scan which can be thrown off
    // by isolated noise in a single high bin.
    const activeBins: number[] = [];
    for (let m = 0; m < nMels; m++) {
        if (binEnergy[m] > threshold) activeBins.push(m);
    }
    if (activeBins.length === 0) return sampleRate / 2;

    const p95Idx = Math.min(activeBins.length - 1,
        Math.ceil(activeBins.length * 0.95) - 1);
    const upperBin = activeBins[p95Idx];

    // Map bin to Hz
    let detectedHz: number;
    if (binFreqs && binFreqs.length === nMels) {
        detectedHz = binFreqs[Math.min(nMels - 1, upperBin)];
    } else if (scale === 'linear') {
        const binHz = (sampleRate / 2) / nMels;
        detectedHz = Math.min(nMels - 1, upperBin) * binHz;
    } else {
        const melFreqs = buildMelFrequencies(sampleRate, nMels);
        detectedHz = melFreqs[Math.min(nMels - 1, upperBin)] || sampleRate / 2;
    }
    const withMargin = detectedHz * 1.1;

    // Snap to nearest standard step
    const steps = [2000, 3000, 4000, 5000, 6000, 8000, 10000, 12000, 16000, 20000, 22050];
    const nyquist = sampleRate / 2;
    let best = nyquist;
    for (const s of steps) {
        if (s >= withMargin && s <= nyquist) { best = s; break; }
    }
    return best;
}

// ─── Pixel → Frequency mapping ──────────────────────────────────────

/**
 * Converts a display-space Y pixel to a frequency in Hz.
 * Mirrors the bin mapping used by buildSpectrogramGrayscale so the
 * crosshair readout matches the rendered image exactly.
 * @param {number} displayY       - Y pixel in the rendered canvas (0 = top)
 * @param {number} displayHeight  - Total rendered canvas height (e.g. 200)
 * @param {number} maxFreq        - Currently selected max frequency (Hz)
 * @param {number} sampleRateHz   - Audio sample rate
 * @param {number} spectrogramMels - Number of mel/linear bins
 * @param {string} scale - 'mel' or 'linear'
 * @returns {number} Frequency in Hz
 */
export function pixelYToFrequency(displayY: number, displayHeight: number, maxFreq: number, sampleRateHz: number, spectrogramMels: number, scale: string) {
    if (displayHeight <= 1 || spectrogramMels <= 0) return 0;
    const cs = new CoordinateSystem({
        canvasHeight: displayHeight, maxFreq, sampleRate: sampleRateHz,
        spectrogramMels, scale,
    });
    return cs.pixelYToFrequency(displayY);
}

/**
 * Inverse of pixelYToFrequency: maps a frequency (Hz) → display pixel Y.
 */
export function frequencyToPixelY(freq: number, displayHeight: number, maxFreq: number, sampleRateHz: number, spectrogramMels: number, scale: string) {
    if (displayHeight <= 1 || spectrogramMels <= 0) return 0;
    const cs = new CoordinateSystem({
        canvasHeight: displayHeight, maxFreq, sampleRate: sampleRateHz,
        spectrogramMels, scale,
    });
    return cs.frequencyToPixelY(freq);
}

// ─── Time Grid (private helper) ─────────────────────────────────────

// scrollLeft: how many px the canvas-wrapper is scrolled (viewport offset).
// Grid lines are drawn in viewport coords (x = absoluteX - scrollLeft).
export function drawTimeGrid({ ctx, width, height, duration, pixelsPerSecond, scrollLeft = 0 }: { ctx: CanvasRenderingContext2D; width: number; height: number; duration: number; pixelsPerSecond: number; scrollLeft?: number }) {
    if (width <= 0) return;
    const { majorStep, minorStep } = getTimeGridSteps(pixelsPerSecond);

    ctx.save();
    ctx.font = '600 11px monospace';
    ctx.textBaseline = 'bottom';

    // Start at the first visible minor line instead of walking the whole file.
    // One path per line style instead of one stroke per line.
    const major = new Path2D();
    const minor = new Path2D();
    const ticks = new Path2D();
    const labels: [number, number][] = [];
    const tStart = Math.max(0, Math.floor(scrollLeft / pixelsPerSecond / minorStep)) * minorStep;
    for (let t = tStart; t <= duration; t += minorStep) {
        const absX = Math.round(t * pixelsPerSecond);
        const x = absX - scrollLeft + 0.5;
        if (x < 0) continue;
        if (x > width) break;
        const isMajor = Math.abs((t / majorStep) - Math.round(t / majorStep)) < 0.0001;
        const path = isMajor ? major : minor;
        path.moveTo(x, 0);
        path.lineTo(x, height);
        ticks.moveTo(x, height);
        ticks.lineTo(x, height - (isMajor ? 12 : 5));
        if (isMajor) labels.push([t, x]);
    }
    ctx.strokeStyle = 'rgba(148,163,184,0.18)';
    ctx.stroke(minor);
    ctx.strokeStyle = 'rgba(148,163,184,0.35)';
    ctx.stroke(major);
    // White with a dark outline reads on every colour scheme, light or dark; at the bottom,
    // because detection lanes cover the top.
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    ctx.stroke(ticks);
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#fff';
    ctx.stroke(ticks);
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    ctx.fillStyle = '#fff';
    for (const [t, x] of labels) {
        const text = formatGridTime(t, majorStep);
        ctx.strokeText(text, x + 5, height - 1);
        ctx.fillText(text, x + 5, height - 1);
    }
    ctx.restore();
}

// ─── Base Image Builder (2-stage pipeline) ──────────────────────────

/**
 * Stage 1 - Expensive, done ONCE per audio / fftSize / maxFreq change.
 * Converts spectrogram data → 8-bit grayscale image (Uint8Array).
 * Frame-averaging and mel→y mapping happens here.
 * The `colourScale` parameter controls how raw values map to pixel brightness:
 *   - 'dbSquared' / 'db' / PCEN: linear range mapping (existing behavior)
 *   - 'linear': proportional magnitude mapping
 *   - 'phase': −π…+π → 0…255
 */
export function buildSpectrogramGrayscale({
    spectrogramData, spectrogramFrames, spectrogramMels,
    sampleRateHz, maxFreq,
    spectrogramAbsLogMin, spectrogramAbsLogMax,
    scale = 'mel',
    binFreqs = null,
    colourScale = 'dbSquared',
    noiseReduction = false,
    clahe = false,
    raw = false,
    bandFloor = null,
}: BuildSpectrogramOpts) {
    if (!spectrogramData || spectrogramFrames <= 0 || spectrogramMels <= 0) return null;

    const width  = clamp(spectrogramFrames, 1, MAX_BASE_SPECTROGRAM_WIDTH);
    const height = spectrogramMels;
    const framesPerPixel = spectrogramFrames / width;
    const table = binFreqs && binFreqs.length === spectrogramMels ? Float32Array.from(binFreqs) : null;
    const isLinear = !table && scale === 'linear';

    const boundedMaxFreq = Math.min(maxFreq, sampleRateHz / 2);

    const melFreqs = table ?? (isLinear ? null : buildMelFrequencies(sampleRateHz, spectrogramMels));
    const maxBin = computeMaxBin({
        isLinear,
        nyquist: sampleRateHz / 2,
        spectrogramMels,
        boundedMaxFreq,
        melFreqs,
    });

    // Y-axis: bilinear interpolation between mel bins (avoids staircase artifacts)
    const yBinLo   = new Int16Array(height);
    const yBinHi   = new Int16Array(height);
    const yBinFrac = new Float32Array(height);
    for (let y = 0; y < height; y++) {
        const fracBin = (height - 1 - y) / (height - 1) * maxBin;
        const lo = clamp(Math.floor(fracBin), 0, maxBin);
        const hi = Math.min(maxBin, lo + 1);
        yBinLo[y]   = lo;
        yBinHi[y]   = hi;
        yBinFrac[y] = fracBin - lo;
    }

    // ── Spectral subtraction (median noise floor estimation) ──
    // For each mel bin, estimate the noise floor as the median value
    // across all frames, then subtract it.
    let cleanData = spectrogramData;
    if (noiseReduction && colourScale !== 'phase') {
        cleanData = bandFloor && bandFloor.length === spectrogramMels
            ? subtractBandFloor(spectrogramData, spectrogramMels, bandFloor)
            : spectralSubtract(spectrogramData, spectrogramFrames, spectrogramMels);
    }

    const dataRange = Math.max(1e-6, spectrogramAbsLogMax - spectrogramAbsLogMin);
    // ── Float32 grayscale (0.0 – 1.0) for full precision ──
    const gray = new Float32Array(width * height);

    for (let x = 0; x < width; x++) {
        const frameStart = Math.round(x * framesPerPixel);
        const frameEnd   = Math.max(frameStart + 1, Math.round((x + 1) * framesPerPixel));

        for (let y = 0; y < height; y++) {
            const binLo = yBinLo[y];
            const binHi = yBinHi[y];
            const frac  = yBinFrac[y];
            let sumLo = 0, sumHi = 0, count = 0;

            for (let frame = frameStart; frame < frameEnd; frame++) {
                const base = frame * spectrogramMels;
                sumLo += cleanData[base + binLo] || 0;
                sumHi += cleanData[base + binHi] || 0;
                count++;
            }

            const value = (sumLo + (sumHi - sumLo) * frac) / Math.max(1, count);
            let pixel;

            if (raw) {
                gray[y * width + x] = value;
                continue;
            } else if (colourScale === 'phase') {
                pixel = (value + Math.PI) / (2 * Math.PI);
            } else {
                pixel = (value - spectrogramAbsLogMin) / dataRange;
            }

            gray[y * width + x] = clamp(pixel, 0, 1);
        }
    }

    // ── CLAHE (Contrast Limited Adaptive Histogram Equalization) ──
    if (clahe && !raw && colourScale !== 'phase') {
        const wasm = wasmMain();
        if (wasm) wasm.clahe(gray, width, height, 8, 4, 2.5);
        else applyCLAHE(gray, width, height);
    }

    return { gray, width, height };
}

// ─── Spectral Subtraction (Median Noise Floor) ─────────────────────

/**
 * Estimate per-bin noise floor via median across all frames,
 * then subtract it so stationary noise is suppressed.
 * Returns a new Float32Array with the same layout.
 */
export function spectralSubtract(spectrogramData: NumArray, nFrames: number, nMels: number) {
    const result = new Float32Array((spectrogramData as any).length);

    for (let m = 0; m < nMels; m++) {
        // Sample up to 2000 frames for median estimation (speed)
        const stride = Math.max(1, Math.floor(nFrames / 2000));
        const vals: number[] = [];
        for (let f = 0; f < nFrames; f += stride) {
            vals.push((spectrogramData as any)[f * nMels + m]);
        }
        vals.sort((a, b) => a - b);
        const median = vals[Math.floor(vals.length / 2)] || 0;

        // Subtract median (half-wave rectification)
        for (let f = 0; f < nFrames; f++) {
            const idx = f * nMels + m;
            result[idx] = Math.max(0, (spectrogramData as any)[idx] - median);
        }
    }
    return result;
}

/** Bands may be lifted at most this far above the typical (median) band floor. */
const MAX_BAND_LIFT_DB = 20;

/** Band floor with near-empty bands raised to median − MAX_BAND_LIFT_DB. */
export function limitBandFloor(bandFloor: ArrayLike<number>): Float32Array {
    const sorted = Float32Array.from(bandFloor).sort();
    const minFloor = sorted[sorted.length >> 1] - MAX_BAND_LIFT_DB;
    return Float32Array.from(bandFloor, (f) => Math.max(f, minFloor));
}

/**
 * Values minus the per-band floor (dB), as aw_dsp::display::subtract_band_floor.
 * Near-empty bands (e.g. above an MP3 low-pass) have a very low floor; without a
 * limit, subtracting it would lift their residue to full brightness.
 */
function subtractBandFloor(data: NumArray, bins: number, bandFloor: ArrayLike<number>): Float32Array {
    const floor = limitBandFloor(bandFloor);
    const out = Float32Array.from(data as ArrayLike<number>);
    for (let i = 0; i < out.length; i += bins) {
        for (let b = 0; b < bins; b++) out[i + b] -= floor[b];
    }
    return out;
}

// ─── CLAHE (Contrast Limited Adaptive Histogram Equalization) ───────

/**
 * Apply CLAHE in-place on a Float32Array grayscale image (values 0-1).
 * Divides the image into tiles, computes clipped histograms per tile,
 * and bilinearly interpolates between tile mappings for smooth results.
 *
 * @param {Float32Array} gray   - image data [0,1], modified in place
 * @param {number} width
 * @param {number} height
 * @param {number} [nTilesX=8]  - number of horizontal tiles
 * @param {number} [nTilesY=4]  - number of vertical tiles
 * @param {number} [clipLimit=2.5] - contrast limit (higher = more contrast, 1 = no enhancement)
 */
export function applyCLAHE(gray: Float32Array, width: number, height: number, nTilesX = 8, nTilesY = 4, clipLimit = 2.5) {
    const nBins = 256;
    const tilesX = Math.min(nTilesX, width);
    const tilesY = Math.min(nTilesY, height);
    if (tilesX < 1 || tilesY < 1) return;

    const tileW = width / tilesX;
    const tileH = height / tilesY;

    // Build CDF for each tile
    const cdfs = new Array(tilesY * tilesX);
    for (let ty = 0; ty < tilesY; ty++) {
        for (let tx = 0; tx < tilesX; tx++) {
            const x0 = Math.floor(tx * tileW);
            const x1 = Math.min(width, Math.floor((tx + 1) * tileW));
            const y0 = Math.floor(ty * tileH);
            const y1 = Math.min(height, Math.floor((ty + 1) * tileH));
            const nPixels = (x1 - x0) * (y1 - y0);
            if (nPixels === 0) { cdfs[ty * tilesX + tx] = new Float32Array(nBins); continue; }

            // Build histogram
            const hist = new Float64Array(nBins);
            for (let yy = y0; yy < y1; yy++) {
                for (let xx = x0; xx < x1; xx++) {
                    const bin = Math.min(nBins - 1, Math.floor(gray[yy * width + xx] * (nBins - 1)));
                    hist[bin]++;
                }
            }

            // Clip histogram & redistribute
            const limit = Math.max(1, Math.floor(clipLimit * nPixels / nBins));
            let excess = 0;
            for (let i = 0; i < nBins; i++) {
                if (hist[i] > limit) { excess += hist[i] - limit; hist[i] = limit; }
            }
            const perBin = excess / nBins;
            for (let i = 0; i < nBins; i++) hist[i] += perBin;

            // Build CDF (normalized 0-1)
            const cdf = new Float32Array(nBins);
            cdf[0] = hist[0];
            for (let i = 1; i < nBins; i++) cdf[i] = cdf[i - 1] + hist[i];
            const cdfMin = cdf[0];
            const cdfRange = Math.max(1, cdf[nBins - 1] - cdfMin);
            for (let i = 0; i < nBins; i++) cdf[i] = (cdf[i] - cdfMin) / cdfRange;
            cdfs[ty * tilesX + tx] = cdf;
        }
    }

    // Apply with bilinear interpolation between tile CDFs
    for (let y = 0; y < height; y++) {
        // Tile center coordinate
        const tyF = (y + 0.5) / tileH - 0.5;
        const ty0 = clamp(Math.floor(tyF), 0, tilesY - 1);
        const ty1 = Math.min(tilesY - 1, ty0 + 1);
        const fy = tyF - ty0;

        for (let x = 0; x < width; x++) {
            const txF = (x + 0.5) / tileW - 0.5;
            const tx0 = clamp(Math.floor(txF), 0, tilesX - 1);
            const tx1 = Math.min(tilesX - 1, tx0 + 1);
            const fx = txF - tx0;

            const val = gray[y * width + x];
            const bin = clamp(Math.floor(val * (nBins - 1)), 0, nBins - 1);

            // Bilinear interpolation of 4 surrounding tile CDFs
            const c00 = cdfs[ty0 * tilesX + tx0][bin];
            const c10 = cdfs[ty0 * tilesX + tx1][bin];
            const c01 = cdfs[ty1 * tilesX + tx0][bin];
            const c11 = cdfs[ty1 * tilesX + tx1][bin];
            const top = c00 + (c10 - c00) * fx;
            const bot = c01 + (c11 - c01) * fx;
            gray[y * width + x] = clamp(top + (bot - top) * fy, 0, 1);
        }
    }
}

/** Maps raw (dB) values to [0, 1] over [lo, hi] — CPU stand-in for the shader window. */
export function windowGrayscale(grayInfo: NonNullable<GrayInfo>, lo: number, hi: number): NonNullable<GrayInfo> {
    const { gray, width, height } = grayInfo;
    const out = new Float32Array(gray.length);
    const rcp = 1 / Math.max(1e-6, hi - lo);
    for (let i = 0; i < gray.length; i++) out[i] = clamp((gray[i] - lo) * rcp, 0, 1);
    return { gray: out, width, height };
}

/**
 * Stage 2 - Cheap JS fallback, called on every floor/ceil/colorScheme change.
 * Builds a 256-entry RGBA look-up table, then paints the Float32 grayscale map.
 */
export function colorizeSpectrogram(grayInfo: GrayInfo, floor01: number, ceil01: number, colorScheme: string) {
    if (!grayInfo) return null;
    const { gray, width, height } = grayInfo;

    const lut = new Uint32Array(256);
    const range = Math.max(1e-6, ceil01 - floor01);
    const view = new DataView(lut.buffer);
    for (let i = 0; i < 256; i++) {
        const raw = i / 255;
        const remapped = clamp((raw - floor01) / range, 0, 1);
        const c = getSpectrogramColor(remapped, colorScheme);
        view.setUint32(i * 4, (255 << 24) | (c.b << 16) | (c.g << 8) | c.r, true);
    }

    const canvas = document.createElement('canvas');
    canvas.width  = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const imageData = ctx.createImageData(width, height);
    const pixels = new Uint32Array(imageData.data.buffer);
    const len = width * height;
    for (let i = 0; i < len; i++) {
        // Float32 gray [0,1] → LUT index [0,255]
        const idx = clamp(Math.round(gray[i] * 255), 0, 255);
        pixels[i] = lut[idx];
    }

    ctx.putImageData(imageData, 0, 0);
    return canvas;
}

// ─── Render Spectrogram to Canvas ───────────────────────────────────

export function renderSpectrogram({
    duration,
    spectrogramCanvas,
    pixelsPerSecond,
    canvasHeight,
    baseCanvas,
    freqViewSrcCrop,
    // Viewport-rendering params. When provided the canvas is sized to the
    // visible viewport only (huge perf win for long recordings at high zoom).
    canvasSizer,      // HTMLElement — sets the scrollable width
    scrollLeft = 0,   // canvasWrapper.scrollLeft
    viewportWidth,    // canvasWrapper.clientWidth (null → legacy full-width)
    totalWidth: explicitTotalWidth, // override computed width (sync to waveform width)
}: { duration: number; spectrogramCanvas: HTMLCanvasElement; pixelsPerSecond: number; canvasHeight: number; baseCanvas: HTMLCanvasElement; freqViewSrcCrop?: { srcY?: number; srcH?: number } | null; canvasSizer?: HTMLElement | null; scrollLeft?: number; viewportWidth?: number; totalWidth?: number }) {
    if (!baseCanvas) return;
    const ctx = spectrogramCanvas.getContext('2d');
    if (!ctx) return;

    const totalWidth = (explicitTotalWidth ?? 0) > 0
        ? explicitTotalWidth!
        : Math.max(1, Math.round(duration * pixelsPerSecond));
    const height = Math.max(140, Math.floor(canvasHeight));

    // Update the sizer so the scroll container knows the full scrollable range.
    if (canvasSizer) canvasSizer.style.width = `${totalWidth}px`;

    // Canvas width = visible viewport (capped at totalWidth).
    // Falls back to full-width if viewportWidth is not supplied.
    const vw = (viewportWidth ?? 0);
    const width = vw > 0 ? Math.min(vw, totalWidth) : totalWidth;
    const sl = vw > 0 ? (scrollLeft ?? 0) : 0; // scroll offset applied in drawing

    spectrogramCanvas.width = width;
    spectrogramCanvas.height = height;

    ctx.clearRect(0, 0, width, height);

    // Draw the spectrogram image stretched to exactly [0, totalWidth] so that
    // the time axis matches the waveform pixel-for-pixel. Any sub-frame rounding
    // error (<< 1 hop ≈ 10ms) is imperceptible for audio visualization.
    const x0 = -sl;           // image starts at absolute pixel 0, viewport-relative: -scrollLeft
    const drawWidth = totalWidth;

    // Source region of baseCanvas (supports vertical zoom via frequency viewport crop).
    const srcY = freqViewSrcCrop?.srcY ?? 0;
    const srcH = freqViewSrcCrop?.srcH ?? baseCanvas.height;

    // Clip to visible viewport so we only blit what's on screen.
    const visLeft  = Math.max(0, -x0);                    // pixels into draw region that are visible
    const visRight = Math.min(drawWidth, width - x0);     // right edge (in draw region coords)
    if (visRight > visLeft) {
        const srcFrac0 = visLeft  / drawWidth;
        const srcFrac1 = visRight / drawWidth;
        const clipSrcX = srcFrac0 * baseCanvas.width;
        const clipSrcW = (srcFrac1 - srcFrac0) * baseCanvas.width;
        const dstX = x0 + visLeft;
        const dstW = visRight - visLeft;

        // Two-pass rendering: crisp horizontal pixels + smooth vertical interpolation.
        const wantCrispH = drawWidth >= baseCanvas.width;
        const needsVerticalScale = height !== srcH;

        if (wantCrispH && needsVerticalScale) {
            // Pass 1: crop the visible horizontal slice + scale vertically (bilinear).
            const oc = typeof OffscreenCanvas !== 'undefined'
                ? new OffscreenCanvas(Math.ceil(clipSrcW), height)
                : (() => { const c = document.createElement('canvas'); c.width = Math.ceil(clipSrcW); c.height = height; return c; })();
            const octx = oc.getContext('2d');
            if (!octx) return;
            octx.imageSmoothingEnabled = true;
            octx.imageSmoothingQuality = 'high';
            octx.drawImage(baseCanvas,
                clipSrcX, srcY, clipSrcW, srcH,
                0, 0, Math.ceil(clipSrcW), height);
            // Pass 2: scale horizontally with nearest-neighbor (crisp time axis).
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(oc,
                0, 0, Math.ceil(clipSrcW), height,
                dstX, 0, dstW, height);
        } else {
            ctx.imageSmoothingEnabled = !wantCrispH;
            ctx.drawImage(baseCanvas,
                clipSrcX, srcY, clipSrcW, srcH,
                dstX, 0, dstW, height);
        }
    }

    drawTimeGrid({ ctx, width, height, duration, pixelsPerSecond, scrollLeft: sl });
}

// ─── Worker-based Spectral Features Processor ───────────────────────
//
// Offloads computeSpectralFeatures + computeRidges to a worker so they
// do not block the main thread.

export function createSpectralFeaturesProcessor() {
    type Pending<T> = { resolve: (v: T) => void; reject: (e: any) => void };

    let worker: Worker | null = null;
    let workerFailed = false;
    let requestCounter = 0;
    const pendingFeatures = new Map<number, Pending<SpectralFeatures>>();
    const pendingRidges   = new Map<number, Pending<Ridge[]>>();

    const ensureWorker = async () => {
        if (worker || workerFailed) return;
        try {
            const Ctor = await getWorkerCtor();
            if (!Ctor) throw new Error('Worker unavailable');
            worker = new Ctor() as Worker;
            worker.onmessage = (event: MessageEvent) => {
                const { type, requestId } = event.data as any;
                if (type === 'spectralFeaturesResult') {
                    const p = pendingFeatures.get(requestId);
                    pendingFeatures.delete(requestId);
                    p?.resolve({
                        centroid: new Float32Array(event.data.centroid),
                        f0:       new Float32Array(event.data.f0),
                    });
                } else if (type === 'spectralFeaturesError') {
                    const p = pendingFeatures.get(requestId);
                    pendingFeatures.delete(requestId);
                    p?.reject(new Error(event.data.message || 'spectralFeatures worker error'));
                } else if (type === 'ridgesResult') {
                    const p = pendingRidges.get(requestId);
                    pendingRidges.delete(requestId);
                    p?.resolve((event.data.ridges as any[]).map((r: any) => ({
                        frames:   new Uint32Array(r.frames),
                        freqHz:   new Float32Array(r.freqHz),
                        strength: new Float32Array(r.strength),
                    })));
                } else if (type === 'ridgesError') {
                    const p = pendingRidges.get(requestId);
                    pendingRidges.delete(requestId);
                    p?.reject(new Error(event.data.message || 'ridges worker error'));
                }
            };
            worker.onerror = (err: any) => {
                workerFailed = true;
                worker?.terminate();
                worker = null;
                pendingFeatures.forEach(({ reject }) => reject(err));
                pendingFeatures.clear();
                pendingRidges.forEach(({ reject }) => reject(err));
                pendingRidges.clear();
            };
        } catch {
            workerFailed = true;
        }
    };

    const computeFeatures = async (
        channelData: Float32Array,
        sampleRate: number,
        hopSize: number,
        windowSize: number,
        nFrames: number,
    ): Promise<SpectralFeatures> => {
        if (workerFailed) return _computeSpectralFeaturesFn(channelData, sampleRate, hopSize, windowSize, nFrames);
        await ensureWorker();
        if (workerFailed) return _computeSpectralFeaturesFn(channelData, sampleRate, hopSize, windowSize, nFrames);
        const requestId = ++requestCounter;
        const copy = channelData.slice();
        return new Promise<SpectralFeatures>((resolve, reject) => {
            pendingFeatures.set(requestId, { resolve, reject });
            (worker as Worker).postMessage(
                { type: 'spectralFeatures', requestId, channelData: copy.buffer, sampleRate, hopSize, windowSize, nFrames },
                { transfer: [copy.buffer] },
            );
        });
    };

    const computeRidgesWorker = async (
        channelData: Float32Array,
        sampleRate: number,
        hopSize: number,
        windowSize: number,
        nFrames: number,
    ): Promise<Ridge[]> => {
        if (workerFailed) return _computeRidgesFn(channelData, sampleRate, hopSize, windowSize, nFrames);
        await ensureWorker();
        if (workerFailed) return _computeRidgesFn(channelData, sampleRate, hopSize, windowSize, nFrames);
        const requestId = ++requestCounter;
        const copy = channelData.slice();
        return new Promise<Ridge[]>((resolve, reject) => {
            pendingRidges.set(requestId, { resolve, reject });
            (worker as Worker).postMessage(
                { type: 'ridges', requestId, channelData: copy.buffer, sampleRate, hopSize, windowSize, nFrames },
                { transfer: [copy.buffer] },
            );
        });
    };

    const dispose = () => {
        worker?.terminate();
        worker = null;
        pendingFeatures.forEach(({ reject }) => reject(new Error('Disposed')));
        pendingFeatures.clear();
        pendingRidges.forEach(({ reject }) => reject(new Error('Disposed')));
        pendingRidges.clear();
    };

    return { computeFeatures, computeRidges: computeRidgesWorker, dispose };
}

// ─── Overview (whole-file thumbnail) ────────────────────────────────

/**
 * Pools `nFrames` frame-major frames (`bins` values each) into `cols`
 * columns, keeping each bin's maximum, so short calls stay visible in a
 * whole-file overview. Returns the data unchanged when it has no more
 * frames than columns.
 */
export function poolFramesMax(data: ArrayLike<number>, nFrames: number, bins: number, cols: number,
                              mode: 'max' | 'sample' = 'max'): { data: Float32Array; frames: number } {
    const n = Math.max(0, Math.min(nFrames, Math.floor(data.length / Math.max(1, bins))));
    if (n <= cols || cols <= 0) {
        return { data: data instanceof Float32Array ? data.subarray(0, n * bins) : Float32Array.from({ length: n * bins }, (_, i) => data[i]), frames: n };
    }
    if (mode === 'sample') {
        // Phase: the maximum angle means nothing; take the frame at each column's centre.
        const out = new Float32Array(cols * bins);
        for (let c = 0; c < cols; c++) {
            const f = Math.min(n - 1, Math.floor((c + 0.5) * n / cols));
            for (let b = 0; b < bins; b++) out[c * bins + b] = data[f * bins + b];
        }
        return { data: out, frames: cols };
    }
    const out = new Float32Array(cols * bins).fill(-Infinity);
    for (let c = 0; c < cols; c++) {
        const f0 = Math.floor(c * n / cols);
        const f1 = Math.max(f0 + 1, Math.floor((c + 1) * n / cols));
        const o = c * bins;
        for (let f = f0; f < f1; f++) {
            const s = f * bins;
            for (let b = 0; b < bins; b++) {
                const v = data[s + b];
                if (v > out[o + b]) out[o + b] = v;
            }
        }
    }
    return { data: out, frames: cols };
}

export interface OverviewImageOpts {
    data: ArrayLike<number>;
    nFrames: number;
    bins: number;
    cols: number;
    sampleRateHz: number;
    maxFreq: number;
    /** Value window [black, white] of `data`. */
    lo: number;
    hi: number;
    scale: string;
    binFreqs: ArrayLike<number> | null;
    colourScale: string;
    noiseReduction: boolean;
    bandFloor: ArrayLike<number> | null;
    colorScheme: string;
    /** Phase values: sampled instead of max-pooled; the window is [floor01, ceil01] of −π…π. */
    floor01?: number;
    ceil01?: number;
}

/** Colored whole-file spectrogram image (one column per overview pixel, max-pooled). */
export function buildOverviewImage(o: OverviewImageOpts) {
    const phase = o.colourScale === 'phase';
    const pooled = poolFramesMax(o.data, o.nFrames, o.bins, o.cols, phase ? 'sample' : 'max');
    if (pooled.frames <= 0) return null;
    const grayInfo = buildSpectrogramGrayscale({
        spectrogramData:      pooled.data,
        spectrogramFrames:    pooled.frames,
        spectrogramMels:      o.bins,
        sampleRateHz:         o.sampleRateHz,
        maxFreq:              o.maxFreq,
        spectrogramAbsLogMin: o.lo,
        spectrogramAbsLogMax: o.hi,
        scale:                o.scale,
        binFreqs:             o.binFreqs,
        colourScale:          o.colourScale,
        noiseReduction:       o.noiseReduction,
        bandFloor:            o.bandFloor,
        clahe:                false,
    });
    if (!grayInfo) return null;
    // Phase maps −π…π to 0…1 in the grayscale stage; the sliders window that range.
    return phase
        ? colorizeSpectrogram(grayInfo, o.floor01 ?? 0, o.ceil01 ?? 1, o.colorScheme)
        : colorizeSpectrogram(grayInfo, 0, 1, o.colorScheme);
}
