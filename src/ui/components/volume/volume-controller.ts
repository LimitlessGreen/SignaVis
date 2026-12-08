import type { OnFn, UiController } from '../shared/controller.types.ts';
import type { DomRefs } from '../../../app/domRefs.ts';

export interface VolumeHost {
    muted: boolean;
    _setVolume(v: number): void;
    _toggleMute(): void;
    _toggleNormalize(): void;
    _setTimeExpansion(factor: number): void;
    _selectListenMode(value: string): void;
    _applyUltrasoundSuggestion(): void;
    _setListenCarrier(kHz: number): void;
    _setListenDivisor(n: number): void;
}

export class VolumeController implements UiController {
    private d: DomRefs;
    private host: VolumeHost;
    constructor(d: DomRefs, host: VolumeHost) { this.d = d; this.host = host; }

    bind(on: OnFn): void {
        on(this.d.volumeSlider, 'input', (e: Event) => {
            this.host.muted = false;
            this.host._setVolume(parseFloat((e.target as HTMLInputElement).value) / 100);
        });
        on(this.d.volumeToggleBtn, 'click', () => this.host._toggleMute());
        on(this.d.normalizeBtn, 'click', () => this.host._toggleNormalize());
        on(this.d.slowdownSelect, 'change', (e: Event) => {
            this.host._selectListenMode((e.target as HTMLSelectElement).value);
        });
        on(this.d.listenCarrier, 'change', (e: Event) => {
            this.host._setListenCarrier(parseFloat((e.target as HTMLInputElement).value));
        });
        on(this.d.listenDivisor, 'change', (e: Event) => {
            this.host._setListenDivisor(parseInt((e.target as HTMLSelectElement).value, 10));
        });
        on(this.d.ultrasoundChip, 'click', () => this.host._applyUltrasoundSuggestion());
    }
}
