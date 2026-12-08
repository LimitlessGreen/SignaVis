// Listening controls for ultrasonic recordings: toolbar item 'ultrasound', German texts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPlayerHTML } from '../src/ui/template.ts';
import { PlayerState } from '../src/app/PlayerState.ts';

const de = JSON.parse(readFileSync(new URL('../src/locales/de.json', import.meta.url), 'utf8'));
const german = (s) => de.text[s] ?? de.patterns.some(([re]) => new RegExp(re).test(s));

const fakeState = () => Object.assign(Object.create(PlayerState.prototype), {
    d: { listenParam: {}, listenCarrierField: {}, listenCarrier: {}, listenDivisor: {} },
    detectorSettings: { carrierHz: 29000, divisor: 10, envelope: false, pitchFactor: 10 },
    _engine: {
        audioBuffer: { sampleRate: 384000 }, listenMode: { kind: 'heterodyne', carrierHz: 29000 },
        setListenMode(m) { this.listenMode = m; },
    },
});

test('the tuned frequency is limited and an unusable entry is reverted', () => {
    const s = fakeState();
    for (const [entry, shown] of [[35, '35'], [999, '192'], [NaN, '192'], [-3, '192'], [2, '10']]) {
        s._setListenCarrier(entry);
        assert.equal(s.d.listenCarrier.value, shown);
    }
});

test('each mode shows its own setting', () => {
    const s = fakeState();
    s._updateListenParam({ kind: 'expansion', factor: 10 });
    assert.equal(s.d.listenParam.hidden, true);
    s._updateListenParam({ kind: 'pitch', factor: 16 });
    assert.deepEqual([s.d.listenParam.hidden, s.d.listenCarrierField.hidden, s.d.listenDivisor.value], [false, true, '16']);
});

test('the player has the controls', () => {
    assert.match(createPlayerHTML(), /data-aw="listenCarrier"/);
});

test('slower playback reads as a fraction', () => {
    const html = createPlayerHTML();
    assert.deepEqual(['1', '2', '10'].map((v) => html.match(new RegExp(`<option value="${v}">([^<]*)`))[1]), ['1×', '1/2×', '1/10×']);
    assert.ok(german(html.match(/data-aw="slowdownSelect"[^>]*title="([^"]*)"/)[1]));
});

test('chip and dialog have German texts', () => {
    for (const s of ['Ultrasound ≈ 29 kHz — listen…', 'Heterodyne at 29 kHz  · recommended', 'Time expansion ×10', 'Not now',
        'Calls around 29 kHz, recognised from the spectrum. How do you want to listen?']) assert.ok(german(s), s);
});

test('without the prompt the chip only says what was detected', () => {
    const s = Object.assign(fakeState(), { ultrasoundPrompt: false, ultrasoundInfo: { isUltrasonic: true, storedExpansion: 1, peakHz: 29000, source: 'spectrum' } });
    s.d.ultrasoundChip = { classList: { toggle() {} } };
    s._engine.listenMode = { kind: 'expansion', factor: 1 };
    let opened = 0;
    s.openUltrasoundDialog = () => { opened++; };
    s._updateUltrasoundChip();
    s._applyUltrasoundSuggestion();
    s._offerUltrasoundListening();
    assert.equal(opened, 0);
    assert.deepEqual([s.d.ultrasoundChip.textContent, s.d.ultrasoundChip.disabled], ['Ultrasound ≈ 29 kHz', true]);
    assert.ok(german(s.d.ultrasoundChip.title));
});

test('the Auto button as a switch remembers the choice', () => {
    const stored = new Map();
    globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) };
    const attrs = {};
    const s = Object.assign(fakeState(), { options: {}, autoFreqToggle: true, autoFreqView: true, _freqZoom: { reset() {}, refresh() {} } });
    s.d.freqAutoBtn = { setAttribute: (k, v) => { attrs[k] = v; } };
    s.toggleAutoFreqView();
    assert.deepEqual([s.autoFreqView, attrs['aria-pressed'], stored.get('aw.autoFreqView')], [false, 'false', '0']);
    delete globalThis.localStorage;
});
