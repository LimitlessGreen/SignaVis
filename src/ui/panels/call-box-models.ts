// ui/panels/call-box-models.ts — the detectors behind "Call boxes" (birdbox-panel.ts)
//
// Every model has its own locked label set (origin), settings and default confidence:
// their scores are not comparable. All give rows in the same columns; how rows become
// boxes and which windows a stretch needs is the model's.

import { fuseBoxes, type FusedBox, type FusionCache } from '../../domain/detector/fusion.ts';
import { callBoxes, nearTiles } from '../../domain/detector/callDetector.ts';
import { nearWindows } from '../../domain/detector/nearby.ts';
import { BirdBoxDetector, laterOf, type RawRows } from '../../infrastructure/detector/birdboxDetector.ts';
import { CallDetector } from '../../infrastructure/detector/callDetector.ts';
import { BIRDBOX_ORIGIN, CALL_DETECTOR_ORIGIN } from '../../domain/detector/boxOrigins.ts';

export interface CallBoxModel {
    /** Value of the model picker's button. */
    id: string;
    /** Origin of the labels and name of their set. */
    origin: string;
    /** Model and version saved with every box. */
    tag: string;
    color: string;
    idPrefix: string;
    defaultConf: number;
    defaultGap: number;
    prefsKey: string;
    create(): BirdBoxDetector;
    fuse(raw: RawRows, conf: number, gap: number, cache: FusionCache): FusedBox[];
    /** Windows around a snap click whose rows give the same calls there as the whole run (long phrases may be cut). */
    near(time: number): { from: number; to: number };
}

export const CALL_BOX_MODELS: readonly CallBoxModel[] = [
    {
        id: 'birdbox', origin: BIRDBOX_ORIGIN, tag: 'BirdBox Just-Bird FP16 (24632a5)', color: '#2fb8a8', idPrefix: 'bb',
        defaultConf: 0.15, defaultGap: 0.05, prefsKey: 'signavis.birdbox.v1',
        create: () => new BirdBoxDetector(),
        fuse: (raw, conf, gap, cache) => fuseBoxes(raw.data, raw.rows, conf, gap, cache, laterOf(raw)),
        near: nearWindows,
    },
    {
        // Confidence: best F1 on Powdermill (0.13–0.15 on its two halves, IoU 0.3)
        id: 'call-detector', origin: CALL_DETECTOR_ORIGIN, tag: 'SignaVis call detector v31 FP16', color: '#d98a2b', idPrefix: 'cd',
        defaultConf: 0.15, defaultGap: 0, prefsKey: 'signavis.calldetector.v1',
        create: () => new CallDetector(),
        fuse: (raw, conf, gap) => callBoxes(raw, conf, gap),
        near: nearTiles,
    },
];
