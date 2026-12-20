// Spectrogram settings saved by older versions (localStorage) must not distort today's display.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateSavedSettings, SETTINGS_VERSION } from '../src/domain/dsp/DspSettings.ts';
import { PresetManager } from '../src/domain/PresetManager.ts';
import { InMemoryStorageAdapter } from '../src/infrastructure/storage/InMemoryStorageAdapter.ts';

const OLD = { scale: 'linear', windowSize: 2048, pcenSmoothing: 0.025, colorScheme: 'xenocanto', gainMode: 'fixed', gainFloor: 49, gainCeil: 100 };
const NEW = { scale: 'linear', windowSize: 1024, pcenTimeConstant: 0.4, colorScheme: 'ember', gainMode: 'fixed', gainFloor: 10, gainCeil: 60 };

test('a fixed contrast in percent becomes automatic, the rest is kept', () => {
    const m = migrateSavedSettings(OLD);
    assert.equal(m.gainMode, 'auto');
    assert.equal('gainFloor' in m || 'gainCeil' in m, false);
    assert.equal(m.windowSize, 2048);
    assert.equal(m.colorScheme, 'ember');
    assert.equal(OLD.gainMode, 'fixed');
});

test('a fixed contrast in dB is kept, with and without a version', () => {
    const versioned = { ...NEW, settingsVersion: SETTINGS_VERSION };
    assert.deepEqual(migrateSavedSettings(NEW), versioned);
    assert.deepEqual(migrateSavedSettings(versioned), versioned);
    // The version decides, not the fields that happen to be there.
    const { pcenTimeConstant, ...partial } = versioned;
    assert.deepEqual(migrateSavedSettings(partial), partial);
});

test('settings of a newer version are left alone', () => {
    const newer = { ...OLD, settingsVersion: SETTINGS_VERSION + 1 };
    assert.deepEqual(migrateSavedSettings(newer), newer);
});

test('last-used settings and user presets are migrated when read', () => {
    const storage = new InMemoryStorageAdapter();
    storage.setItem('aw-last-settings', JSON.stringify(OLD));
    storage.setItem('aw-user-presets', JSON.stringify({ old: OLD, now: NEW, broken: null }));
    const d = { gainModeSelect: { value: '' }, floorSlider: { value: '0' }, ceilSlider: { value: '70' }, colorSchemeSelect: { value: '' } };
    const pm = new PresetManager(d, { onRegenerateSpectrogram() {}, onStage1Rebuild() {}, storage });
    pm.applyFavouritePresetControls();
    assert.equal(d.gainModeSelect.value, 'auto');
    assert.equal(d.floorSlider.value, '0');
    assert.equal(d.colorSchemeSelect.value, 'ember');
    assert.equal(pm.currentColorScheme, 'ember');
    const presets = pm.loadUserPresets();
    assert.equal(presets.old.gainMode, 'auto');
    assert.deepEqual(presets.now, { ...NEW, settingsVersion: SETTINGS_VERSION });
    assert.equal(presets.broken, null);
    pm.persistCurrentSettings();
    assert.equal(JSON.parse(storage.getItem('aw-last-settings')).settingsVersion, SETTINGS_VERSION);
});
