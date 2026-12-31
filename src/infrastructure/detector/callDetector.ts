// ═══════════════════════════════════════════════════════════════════════
// infrastructure/detector/callDetector.ts — SignaVis' own call detector for the app
//
// The worker client of BirdBox with another worker and model: raw rows of a
// recording (domain/detector/callDetector.ts), 32 kHz mono in. No live mode.
// ═══════════════════════════════════════════════════════════════════════

import { onDemandUrl } from '../tauri/runtime.ts';
import wasmUrl from '../wasm-dsp/pkg/aw_dsp_wasm_bg.wasm?url';
import { BirdBoxDetector } from './birdboxDetector.ts';
import CallDetectorWorker from './callDetector.worker.ts?worker&inline';

/** models/call-detector-v31/README.md: training, measurements, license. */
export const CALL_DETECTOR_MODEL_URL = onDemandUrl('models/call-detector-v31/', '../models/call-detector-v31/');

export class CallDetector extends BirdBoxDetector {
    protected override readonly name = 'Call detector';
    protected override readonly modelUrl = CALL_DETECTOR_MODEL_URL;
    protected override spawn(): Worker { return new CallDetectorWorker(); }
    protected override initExtras(): object {
        return { dspUrl: new URL(wasmUrl, globalThis.location?.href).href };
    }
}
