// app/lite/analysis-types.ts — answers and parameters of the Lite analysis commands (src-tauri-lite/src/analysis.rs, export.rs)

import type { CallSource } from './calls-analysis.ts';

export interface Segment {
    t0: number; seconds: number;
    aci: number; adi: number; aei: number; bi: number; ndsi: number; h: number; hf: number; ht: number;
    leq: number; l10: number; l50: number; l90: number; peak: number;
    /** Third-octave levels from 50 Hz, long-term spectrum from 0 to Nyquist (dB). */
    thirds: number[]; ltsa: number[];
}

export interface SoundscapeRow {
    recordingId: number; site: string | null; path: string | null;
    startMs: number | null; localOffsetMin: number | null; sampleRate: number; segments: Segment[];
}

export interface DetectParams {
    freqMin: number; freqMax: number; minDuration: number; maxDuration: number; minGap: number; minOccupancy: number;
    snrDb: number; noiseBlock: number; noisePercentile: number;
    /** Fixed threshold (dB re full scale) instead of the background. */
    levelDb: number | null;
    tighten: boolean;
}
export interface Signal { t0: number; t1: number; f0: number; f1: number; snrDb: number; score: number }

export interface Template { f0: number; f1: number; seconds: number; step: number; bands: number; data: number[] }
export interface TemplateMatch { t0: number; t1: number; score: number }

export type ExportWhat =
    | { kind: 'clips'; source: CallSource; classes: string[]; padS: number }
    | { kind: 'recordings'; splitS: number }
    | { kind: 'tables'; source: CallSource; classes: string[]; table: 'raven' | 'audacity' | 'csv'; floorHz?: number };
export interface ExportJob {
    what: ExportWhat; folder: string; name: string; format: 'pcm16' | 'pcm24' | 'float32';
    sampleRate: number; mono: boolean; lowHz: number | null; highHz: number | null; bandOfCall: boolean; peakDb: number | null; table: boolean;
}
export interface ExportPreview {
    files: number; calls: number; recordings: number; seconds: number;
    /** Recordings whose files were not read yet: length unknown, so files and seconds are at least these. */
    unread: number;
    /** Seconds × channels, × sample rate, × both, as recorded. */
    channelSeconds: number; samplesMono: number; samples: number;
    examples: string[]; classes: [string, number][];
}
