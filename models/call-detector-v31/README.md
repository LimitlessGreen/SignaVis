# SignaVis call detector v31

Draws a box (time and frequency) around bird calls, without species. One of the two models behind
**Analyse → Call boxes**; experimental. Unlike the other folders here it is committed: it has no
upstream to fetch it from.

| | |
|---|---|
| Network | CenterNet-style box detector, MobileNetV3 small, distilled from an EfficientNetV2-S teacher |
| File | `call_detector_fp16.onnx` (16-bit floats); input `spec [1, 1, 128, 1024]`, outputs `peaks`, `size`, `offset` |
| Input | 32 kHz mono, 128 mel bands 50–16,000 Hz, 100 frames/s, dB above each band's noise floor (20th percentile of 60 s segments), −3 … 45 dB → 0 … 1 |
| Boxes | 10 s tiles every 2.5 s, weighted box fusion over the tiles (`src/domain/detector/callDetector.ts`) |

## Measurements

Powdermill (77 recordings of 5 min, 16,052 boxes; not used for training, but used to compare training
runs, so slightly optimistic). App code, no phrase joining:

| Model | AP@0.3 | AP@0.5 | best F1 (IoU 0.3) |
|---|---|---|---|
| call detector v31 | 0.574 | 0.298 | 0.583 |
| BirdBox Just-Bird (November 2026) | 0.443 | 0.255 | 0.531 |

On other field recordings (five Zenodo sets) v31 scores below our larger models, and those sets were
part of BirdBox's training, so there is no fair comparison there: which model is better depends on
the recording. Reproduce with `scripts/call-detector/detect-wavs.mjs`.

## License

Trained on Xeno-canto recordings and annotation sets, mostly CC BY-NC-SA: treat the weights as
non-commercial, share-alike.
