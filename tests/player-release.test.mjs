// A destroyed player must not keep the recording in memory (an embed creates a new one each time).
import test from 'node:test';
import assert from 'node:assert/strict';
import { SpectrogramController } from '../src/app/SpectrogramController.ts';
import { releaseThemeRedraw } from '../src/ui/components/waveform/waveform.ts';

test('the spectrogram lets go of the audio and its tiles', () => {
    let disposed = 0;
    const c = Object.assign(Object.create(SpectrogramController.prototype), {
        _sfProcessor: { dispose() {} }, colorizer: { dispose() {} }, _wasmSvc: null,
        _audioBuffer: {}, _sourceFile: {}, _data: {}, _tileManager: { dispose() { disposed++; } },
    });
    c.destroy();
    assert.deepEqual([disposed, c._audioBuffer, c._sourceFile, c._data, c._tileManager], [1, null, null, null, null]);
});

test('the theme listeners of a canvas end', () => {
    let ended = 0;
    const canvas = { _aw_themeObserver: { disconnect() { ended++; } }, _aw_themeOff() { ended++; }, _aw_lastRender: { audioBuffer: {} } };
    releaseThemeRedraw(canvas);
    assert.deepEqual([ended, canvas._aw_lastRender], [2, null]);
    releaseThemeRedraw(canvas);
});
