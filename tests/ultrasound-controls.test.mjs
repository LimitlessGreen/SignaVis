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

test('chip and dialog have German texts', () => {
    for (const s of ['Ultrasound ≈ 29 kHz — listen…', 'Heterodyne at 29 kHz  · recommended', 'Time expansion ×10', 'Not now',
        'Calls around 29 kHz, recognised from the spectrum. How do you want to listen?']) assert.ok(german(s), s);
});
