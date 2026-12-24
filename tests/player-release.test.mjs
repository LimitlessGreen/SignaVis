// A destroyed player must not keep the recording in memory (an embed creates a new one each time).
import test from 'node:test';
import assert from 'node:assert/strict';
import { SpectrogramController } from '../src/app/SpectrogramController.ts';
import { AudioEngine } from '../src/infrastructure/audio/AudioEngine.ts';
import { PlayerState } from '../src/app/PlayerState.ts';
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

test('a load that ends after the player was destroyed brings nothing back', async () => {
    const engine = Object.assign(Object.create(AudioEngine.prototype), { _closeMediaGraph() {} });
    engine.destroy();
    assert.throws(() => engine._assertAlive());
    const shown = [];
    const s = Object.assign(Object.create(PlayerState.prototype), {
        loadGeneration: 0, _disposed: false, d: { fileInfo: { classList: { add() {} } } }, _setTransportState() {},
        _onAudioLoadError: () => shown.push('error'),
        _engine: { async loadFromFile() { s._disposed = true; engine._assertAlive(); } },
    });
    await s.loadFile({ name: 'a.wav' });
    assert.deepEqual(shown, []);
});

test('a generation waiting for its first frame stops when the player is destroyed', async () => {
    const before = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (f) => f();
    const c = Object.assign(Object.create(SpectrogramController.prototype), {
        _generateSeq: 0, _d: {}, _emit() {}, _sfProcessor: { dispose() {} }, colorizer: { dispose() {} }, _audioBuffer: { sampleRate: 48000 },
    });
    const run = c.generate();
    c.destroy();
    await run;
    globalThis.requestAnimationFrame = before;
});

test('of overlapping loads only the last one asked for comes in, whichever is ready first', async () => {
    const engine = Object.assign(Object.create(AudioEngine.prototype), { _destroyed: false, _loadSeq: 0, audioBuffer: null });
    const done = {}, shown = [], errors = [];
    engine._decodeBlob = async (file, name, seq) => {
        await new Promise((r) => { done[name] = r; });
        engine._assertCurrent(seq);
        engine.audioBuffer = { name, duration: 1, sampleRate: 1 };
        return engine.audioBuffer;
    };
    engine._setupWaveSurfer = async () => {};
    const s = Object.assign(Object.create(PlayerState.prototype), {
        loadGeneration: 0, _disposed: false, d: { fileInfo: { classList: { add() {} } } }, _setTransportState() {},
        _onAudioLoadError: (e) => errors.push(e), _onAudioLoaded: async (_r, name) => { shown.push(name); }, _engine: engine,
    });
    const a = s.loadFile({ name: 'a.wav' }), b = s.loadFile({ name: 'b.wav' });
    done['b.wav'](); await b;
    done['a.wav'](); await a;
    assert.deepEqual([shown, engine.audioBuffer.name, errors], [['b.wav'], 'b.wav', []]);
    // overtaken only after decoding, while the player gets ready
    let ready;
    engine._setupWaveSurfer = (_f, name) => (name === 'd.wav' ? new Promise((r) => { ready = r; }) : Promise.resolve());
    const d = s.loadFile({ name: 'd.wav' });
    done['d.wav'](); await new Promise((r) => setTimeout(r));
    const e = s.loadFile({ name: 'e.wav' });
    done['e.wav'](); await e;
    ready(); await d;
    assert.deepEqual([shown, errors], [['b.wav', 'e.wav'], []]);
    // the next one still has to be fetched: what is loading must not come in meanwhile
    const c = s.loadFile({ name: 'c.wav' });
    s.dropPendingLoad();
    done['c.wav'](); await c;
    assert.deepEqual([shown, engine.audioBuffer.name, errors], [['b.wav', 'e.wav'], 'e.wav', []]);
});
