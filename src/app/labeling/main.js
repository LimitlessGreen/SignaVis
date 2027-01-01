// @ts-nocheck — not type-checked yet (930 strict errors when moved here); types follow as
// parts are split out into their own modules.
//
// SignaVis labeling app: wires the panels from src/ui and the logic from src/app and
// src/domain together. Markup lives in demo/labeling-app.html.

import '../../styles/main.scss';
import { BirdNETPlayer } from '../../app/BirdNETPlayer.ts';
import { colorForName, getOverlayColorStyle } from '../../domain/annotations.ts';
import { TaxonomyResolver } from '../../infrastructure/taxonomyResolver.ts';
import { AnalysisBackendProxy, resolveAnalysisBackend } from '../../infrastructure/analysis/index.ts';
import ModalManager from '../../ui/components/modal/modal-manager.ts';
import { appAlert, appConfirm, appPrompt } from '../../ui/components/modal/dialogs.ts';
import { createReferenceCallsModal } from '../../ui/components/reference-calls-modal/reference-calls-modal.ts';
import { initDailyTips, showTip } from '../../ui/components/daily-tips/daily-tips.ts';

import { Sidebar } from '../../ui/panels/sidebar.ts';
import { MobileApp } from '../../ui/mobile/mobile-app.ts';
import { t as mt } from '../../ui/mobile/i18n.ts';
import { populateLanguageSelect, createSuggestionProvider, createSpeciesSearchWidget, normalizeSearch, altNameMatch } from '../../ui/components/taxonomy-ui/taxonomy-ui.ts';
import { matchTier, MATCH, LOCAL_THRESHOLD } from '../../ui/components/taxonomy-ui/species-ranking.ts';
import { createSpeciesGeoCache, geoContextKey } from '../../ui/components/taxonomy-ui/species-geo-cache.ts';
import { LabelList } from '../../ui/panels/label-list.ts';
import { LabelGrid } from '../../ui/panels/label-grid.ts';
import { buildLabelExport } from '../../infrastructure/export/labelTableFormats.ts';
import { BirdNETPanel } from '../../ui/panels/birdnet-panel.ts';
import { geoWeek, unusualHintText } from '../../ui/components/geo-season.ts';
import { openRangeMap } from '../../ui/components/geo-range-map/geo-range-map.ts';
import { BirdBoxPanel, savedCallBoxModel } from '../../ui/panels/birdbox-panel.ts';
import { isBoxOrigin } from '../../domain/detector/boxOrigins.ts';
import { initModeTiles } from '../../ui/panels/mode-tiles.ts';
import { initModelPicker } from '../../ui/panels/model-picker.ts';
import { saveSessionSets as saveSessionSetsLegacy, restoreSessionSets } from '../../app/session-sets.ts';
import { ProjectConflictError } from '../../infrastructure/project/DirectoryProjectStore.ts';
import { isFolderAccessSupported, folderStore, pickProjectFolder, ensurePermission, rememberFolder, recentFolder, openDefaultProjectStore } from '../../infrastructure/project/FolderAccess.ts';
import { isLite, isTauri, installExternalLinkHandler } from '../../infrastructure/tauri/runtime.ts';
import { pickAudioFile, readAudioPath } from '../../infrastructure/tauri/nativeFiles.ts';
import { saveFile } from '../../infrastructure/saveFile.ts';
import { ProjectAutosaver, acquireTabLock, readBetweenEdits } from '../../app/project-autosave.ts';
import { FileReplacements } from '../../app/file-replacements.ts';
import { serializeProject, toProjectRecording, deserializeProject, filesNotInProject, folderFileEntry, projectRelativePath, xcRecordingPath, xcMetaPath } from '../../domain/project/workspaceProject.ts';
import { ProjectLocationPanel } from '../../ui/panels/project-location.ts';
import { validateAnnotaPayload } from '../../infrastructure/xeno-canto/annotaPayload.ts';
import { adoptionPlan, withoutKnownBoxes, boxSetsBoundsOf, callBoxesOf } from '../../app/adopt-detection.ts';
import { fitToCall } from '../../domain/snapToCall.ts';
import { buildSuggestions, suggestionKey, searchBand, SIMILAR_ORIGIN, correctionOf, hitMove, meanCorrection, applyCorrection } from '../../app/suggest-similar.ts';
import { bandSpectrogram, callPatches, SimilarSession } from '../../app/similarSpectrogram.ts';
import { callFeature, groupCalls, DEFAULT_CUT } from '../../domain/similar/cluster.ts';
import { timeIoU, templateFrom } from '../../domain/similar/ncc.ts';
import { GroupReview } from '../../ui/components/similar-review/group-review.ts';
import { openLabelNameEditor } from '../../domain/annotations.ts';
import { SimilarReview } from '../../ui/components/similar-review/similar-review.ts';
import { keyScope, setKeyTarget } from '../../shared/keymap.ts';
import { installOverlayPeekKey } from '../../ui/components/similar-review/overlay-peek.ts';
import { newLabelId, isOwnSet, normalizeSet, setStatusFromValidation, adoptLabels, labelsToAdopt, adoptedSourceIds, withoutAdopted, labelsInBox, applyPlayerRestore, migrateSessionState, setDisplayName, takeOutSetLabels, soloHidden, isSoloSet } from '../../app/annotation-sets.ts';
import { OWN_SOURCE_ID, DEFAULT_LAYER_ID, migrateToOwnSource, activeLayerId, asOwnLabel, isOwnLabel, ownLayers, addLayer, renameLayer, setActiveLayer, removeLayer, setLayerAnnotator } from '../../app/label-sources.ts';
import { XenoCantoPanel, defaultSetInfo, SET_LICENSES } from '../../ui/panels/xc-panel.ts';
import { AnnotatorProfile, onboardingPending } from '../../app/annotator-profile.ts';
import { openOnboardingWizard } from '../../ui/components/onboarding/onboarding-wizard.ts';
import { RecordingManager, defaultRecordingEntry } from '../../app/recording-manager.ts';
import { toXcId, xcNumber, sameXcId } from '../../domain/xc/xcId.ts';
import { RecordingExplorer } from '../../ui/panels/recording-explorer.ts';
import { SpectrogramSettingsPanel } from '../../ui/panels/spectrogram-panel.ts';
import { spectrogramCache } from '../../infrastructure/SpectrogramCache.js';
import { PropertiesPanel } from '../../ui/panels/properties-panel.ts';
import { SnrComputer } from '../../ui/components/snr-computer/snr-computer.ts';
import { CallMeasureComputer } from '../callMeasureComputer.ts';
import { measureKey, needsMeasure } from '../../domain/callMeasurements.ts';
import { CustomTagStore } from '../../app/custom-tag-store.ts';
import { TAG_PRESETS, setTagPresetOptions } from '../../ui/panels/label-table.ts';
import { createTemplateTags } from '../../ui/components/label-template/template-tags.ts';
import { TagVocabularyCache, recordingGroup } from '../../app/tag-vocabulary.ts';
import { fetchXcGroupProperties } from '../../infrastructure/xeno-canto/xcGroupProperties.ts';
import { createAboutPanel } from '../../ui/panels/about-panel.ts';
import { ExplorePanel } from '../../ui/panels/explore-panel.ts';
import { showContextMenu } from '../../ui/components/context-menu/context-menu.ts';
import { showUndoToast } from '../../ui/components/toast/undo-toast.ts';
import { ReviewUndo } from '../review-undo.ts';
import { resolveRecordingContext, formatCoords, CONTEXT_SOURCE_TEXT } from '../../app/recording-context.ts';
import { RecordingContextBlock } from '../../ui/panels/recording-context-block.ts';
import {
  loadAnalysisBackendConfig,
  normalizeAnalysisBackendConfig,
  saveAnalysisBackendConfig,
  loadPlatformLocalFlag,
} from '../../app/analysis-backend-config.ts';
import { createProjectRepositoryRuntime } from '../../infrastructure/tauri/project-repository-runtime.ts';
import { getDesktopRuntimeInfo } from '../../infrastructure/tauri/desktop-runtime-info.ts';
import { Tags, Bird, Globe, CircleHelp, SlidersHorizontal, Info, Volume2, FolderOpen, AudioLines, ListChecks, Library, LayoutGrid, PenLine, ChartScatter, PanelLeft, PanelRight } from 'lucide-static';
import { SpeciesListStore, speciesFilterSet } from '../../domain/species-lists.ts';
import { SpeciesListsPanel } from '../../ui/panels/species-lists-panel.ts';
import { SimilarPanel } from '../../ui/panels/similar-panel.ts';
import { LibraryView } from '../../ui/panels/library/library-view.ts';
import { catalogApi } from '../../infrastructure/tauri/catalogApi.ts';
import { formatBytes } from '../../domain/catalog/catalog-types.ts';
import {
  buildLiteLink, linkTargetFromSearch, isHandoffAvailable, shouldAutoRedirect,
  getAutoOpen, setAutoOpen, getStayInBrowser, setStayInBrowser, openLiteLink,
} from '../../app/lite-handoff.ts';
import { loadRecent, saveRecent, addRecent, recentMenuItems } from '../../app/recent-items.ts';
import { RenderScheduler } from './render-scheduler.ts';
import { LabelStore, labelsToStore } from './label-store.ts';
import { installThemeToggle, installAccent, createAccentSection } from './features/theme.ts';
import { createRavenExport } from './features/raven-export.ts';
import { installAnnotaImport } from './features/annota-import.ts';
import { installFileDrop } from './features/file-drop.ts';
import { installMicRecording } from './features/mic-recording.ts';
import { createXcUpload } from './features/xc-upload.ts';
import { dedupeLabels } from './dedupe-labels.ts';
import { initSponsorCard } from './sponsor-card.ts';
import { initCommunityHint, COMMUNITY_URL } from './community-hint.ts';
import { initNewVersionHint, sameSavedContent } from './new-version.ts';
import { SIGNAVIS_VERSION } from '../../version.ts';
import { initHelpMenu, HELP_ICONS } from './help-menu.ts';
import { formatMinSec } from '../../shared/utils.ts';
import { prefs, prefsStorage } from '../../infrastructure/storage/prefs.ts';

// Xeno-canto export/upload (features/xc-upload.ts), installed further down. Declared here, before
// anything that may call the forwarders during startup (e.g. the sidebar restoring the Upload tab);
// until then they do nothing — the module refreshes on install.
let xcUpload = null;
function collectSetLabels() { return xcUpload ? xcUpload.collectSetLabels() : []; }
function refreshUploadChecklist() { xcUpload?.refresh(); }
function uploadBlockReason() { return xcUpload ? xcUpload.blockReason() : ''; }


// ── Hand-over to the SignaVis Lite desktop app (web only) ─────────
// Runs before anything is loaded: with "always open in the app" switched on, the page
// hands its link (?xc=, ?lang=) to Lite and stops here, so nothing is downloaded twice.
{
  const available = isHandoffAvailable(navigator.userAgent, '__TAURI_INTERNALS__' in window);
  const ls = prefsStorage;
  const ss = (() => { try { return sessionStorage; } catch { return null; } })();
  const currentLink = () => {
    const target = linkTargetFromSearch(window.location.search);
    let lang = target.lang || document.getElementById('taxonomyLangSelect')?.value || null;
    if (!target.lang) lang = prefs.get('birdnet-taxonomy-lang') || lang;
    return { link: buildLiteLink({ xc: target.xc, lang }), xc: target.xc };
  };

  const banner = document.getElementById('liteBanner');
  const bannerText = document.getElementById('liteBannerText');
  const stayBtn = document.getElementById('liteBannerStay');
  const offBtn = document.getElementById('liteBannerOff');
  const reloadHere = () => { setStayInBrowser(ss); window.location.reload(); };
  function showBanner(kind) {
    if (kind === 'opened') {
      // Focus loss = the browser's "open SignaVis Lite?" prompt or the app itself — a page cannot tell which.
      bannerText.textContent = 'Handed over to SignaVis Lite — confirm the browser’s prompt if it asks.';
      stayBtn.textContent = 'Continue in the browser';
      stayBtn.onclick = reloadHere;
      offBtn.onclick = () => { setAutoOpen(ls, false); reloadHere(); };
    } else {
      bannerText.textContent = 'SignaVis Lite did not open — is it installed on this computer?';
      stayBtn.textContent = 'Dismiss';
      stayBtn.onclick = () => { banner.hidden = true; };
      offBtn.onclick = () => { setAutoOpen(ls, false); banner.hidden = true; };
    }
    banner.hidden = false;
  }

  // Button + dialog
  const btn = document.getElementById('liteOpenBtn');
  const modal = document.getElementById('liteHandoffModal');
  const status = document.getElementById('liteHandoffStatus');
  const auto = document.getElementById('liteHandoffAuto');
  const openText = document.getElementById('liteHandoffOpenText');
  const modalManager = new ModalManager({ backdrop: modal, dialog: modal.querySelector('.app-modal') });
  btn.hidden = !available;
  btn.addEventListener('click', () => {
    const { xc } = currentLink();
    openText.textContent = xc ? `Opens ${xc} in the app.` : 'Starts the app.';
    auto.checked = getAutoOpen(ls);
    status.textContent = '';
    modalManager.open();
  });
  auto.addEventListener('change', () => {
    setAutoOpen(ls, auto.checked);
    status.textContent = auto.checked
      ? 'SignaVis links will open in the app. Add ?browser=1 to a link to stay in the browser.'
      : 'SignaVis links stay in the browser.';
  });
  document.getElementById('liteHandoffOpenBtn').addEventListener('click', async () => {
    status.textContent = 'Opening SignaVis Lite…';
    const opened = await openLiteLink(currentLink().link, { timeoutMs: 4000 });
    status.textContent = opened
      ? 'Handed over to SignaVis Lite (confirm the browser’s prompt if it asks).'
      : 'SignaVis Lite did not respond. Install it (Download above), then try again.';
  });

  if (available && shouldAutoRedirect({ autoOpen: getAutoOpen(ls), stay: getStayInBrowser(ss), search: window.location.search })) {
    const opened = await openLiteLink(currentLink().link, { timeoutMs: 4000 });
    if (opened) {
      showBanner('opened');
      await new Promise(() => {});   // the app has it — do not load anything here
    }
    showBanner('missing');
  }
}

// ── Page older than the deployed site (web only) ──────────────────
// Vite reports a part of the app that could not be loaded; showLoadError covers the rest (WASM file).
const checkNewVersion = isTauri() ? async () => false : initNewVersionHint({
  running: SIGNAVIS_VERSION,
  versionUrl: new URL('../version.json', window.location.href).href,
  banner: document.getElementById('newVersionBanner'),
  text: document.getElementById('newVersionText'),
  reloadBtn: document.getElementById('newVersionReload'),
  laterBtn: document.getElementById('newVersionLater'),
  save: async () => {
    saveCurrentAnnotationsIfNeeded();
    if (!projectAutosaver) return saveProjectSnapshotVerified();
    await projectAutosaver.flush();
    // Read-only: another tab owns the project, edits made here are not saved.
    return !projectAutosaver.readOnly && !projectAutosaver.hasUnsavedChanges;
  },
  reload: () => window.location.reload(),
});
window.addEventListener('vite:preloadError', () => { checkNewVersion(); });

// ── Player ────────────────────────────────────────────────────────
// Waveform above the spectrogram is optional; applied on load. The overview below shows a waveform or the whole spectrogram.
const SHOW_WAVEFORM_KEY = 'signavis.labeling.show-waveform.v1';
const OVERVIEW_MODE_KEY = 'signavis.labeling.overview-mode.v1';
const SHOW_CONF_KEY = 'signavis.labeling.show-confidence.v1';
const AUTO_FREQ_VIEW_KEY = 'signavis.labeling.auto-freq-view.v1';
const NORMALIZE_KEY = 'signavis.labeling.normalize.v1';
const ULTRASOUND_PROMPT_KEY = 'signavis.labeling.ultrasound-prompt.v1';
const BIRDNET_SHOW_LABELS_KEY = 'signavis.labeling.birdnet-show-labels.v1';
const readFlag = (key, fallback) => prefs.flag(key, fallback);
const writeFlag = (key, on) => prefs.setFlag(key, on);
// Lite: off unless switched on, the strip below the spectrogram shows the waveform already.
const showMainWaveform = isLite() ? prefs.get(SHOW_WAVEFORM_KEY) === '1' : prefs.get(SHOW_WAVEFORM_KEY) !== '0';
const player = new BirdNETPlayer(document.getElementById('playerRoot'), {
  showFileOpen: false,
  enableProgressiveSpectrogram: true,
  showOverview: true,
  overviewMode: prefs.get(OVERVIEW_MODE_KEY) === 'spectrogram' ? 'spectrogram' : 'waveform',
  viewMode: showMainWaveform ? 'both' : 'spectrogram',
  showTransport: true,
  // BirdNET detections (no frequency bounds) as strips along the top edge
  labelDisplay: 'lanes',
  labelConfidence: readFlag(SHOW_CONF_KEY, true),
  normalize: readFlag(NORMALIZE_KEY, false),
});
await player.ready;
if (player._state) {
  player._state.autoFreqView = readFlag(AUTO_FREQ_VIEW_KEY, true);
  player._state.ultrasoundPrompt = readFlag(ULTRASOUND_PROMPT_KEY, true);
}

// Initialize daily tips (shows one tip per day unless disabled; Lite: only from the start screen and Help) — not on first run: the onboarding comes first
const _onboardingAtStart = onboardingPending();
if (!_onboardingAtStart && !isLite()) { try { initDailyTips({ host: player.root }); } catch (e) { /* ignore */ } }

/** Show the daily tips now (Help panel, help menu). */
function showDailyTips() {
  try { initDailyTips({ host: player.root, force: true }); } catch (e) { /* ignore */ }
}
document.getElementById('helpShowDailyTipsBtn')?.addEventListener('click', showDailyTips);

// ── XC download progress bar ──────────────────────────────────────
const _xcBar  = document.getElementById('xcDownloadBar');
const _xcFill = document.getElementById('xcDownloadFill');
let   _xcHideTimer = null;
let   _xcRunning = false;

function xcProgressStart() {
  _xcRunning = true;
  clearTimeout(_xcHideTimer);
  if (_xcFill) { _xcFill.style.width = '0%'; _xcFill.style.opacity = '1'; }
}
function xcProgressUpdate(fraction) {
  if (!_xcFill) return;
  if (fraction == null) {
    // Indeterminate: animate a shimmer by cycling 0→70→0
    _xcFill.style.transition = 'width 1.2s ease-in-out';
    _xcFill.style.width = '70%';
  } else {
    _xcFill.style.transition = 'width 0.15s ease';
    _xcFill.style.width = `${Math.min(95, fraction * 100).toFixed(1)}%`; // cap at 95% until done
  }
}
function xcProgressDone() {
  if (!_xcFill || !_xcRunning) return;
  _xcRunning = false;
  _xcFill.style.transition = 'width 0.2s ease';
  _xcFill.style.width = '100%';
  _xcHideTimer = setTimeout(() => {
    _xcFill.style.transition = 'opacity 0.4s ease';
    _xcFill.style.opacity = '0';
    setTimeout(() => { _xcFill.style.width = '0%'; }, 450);
  }, 300);
}

// ── Long-recording warning modal ─────────────────────────────────
const MAX_SUPPORTED_DURATION_SEC = 10 * 60; // 10 minutes

const longRecordingModal     = document.getElementById('longRecordingModal');
const longRecordingMsg       = document.getElementById('longRecordingMsg');
const longRecordingCloseBtn  = document.getElementById('longRecordingCloseBtn');
const longRecordingManager   = new ModalManager({
  backdrop: longRecordingModal,
  dialog:   longRecordingModal?.querySelector('.app-modal'),
});
longRecordingCloseBtn?.addEventListener('click', () => longRecordingManager.close());

function showLongRecordingWarning(durationSec) {
  const limit = MAX_SUPPORTED_DURATION_SEC / 60;
  if (longRecordingMsg) longRecordingMsg.textContent =
    `This recording is ${formatMinSec(durationSec)} long. ` +
    `Recordings over ${limit} minute${limit !== 1 ? 's' : ''} are not fully supported yet and may be slow or incomplete.`;
  longRecordingManager.open();
}

// ── XC not-found modal ────────────────────────────────────────────
const xcNotFoundModal      = document.getElementById('xcNotFoundModal');
const xcNotFoundMsg        = document.getElementById('xcNotFoundMsg');
const xcNotFoundCloseBtn   = document.getElementById('xcNotFoundCloseBtn');
const xcNotFoundManager    = new ModalManager({
  backdrop: xcNotFoundModal,
  dialog:   xcNotFoundModal?.querySelector('.app-modal'),
});
xcNotFoundCloseBtn?.addEventListener('click', () => xcNotFoundManager.close());

// Audio URLs of other recordings for own references (one blob per recording).
const _ownRefAudio = new Map();
async function ownRefAudioUrl(entry) {
  if (_ownRefAudio.has(entry.id)) return _ownRefAudio.get(entry.id);
  let url = null;
  const folderFile = entry.path && projectStore ? await projectStore.readAudio(entry.path) : null;
  if (folderFile) {
    url = URL.createObjectURL(folderFile);
  } else if (entry.xcId && (!entry.audioUrl || /xeno-canto\.org/i.test(entry.audioUrl))) {
    const audio = await xcPanel.fetchAudio(entry.xcId);
    url = URL.createObjectURL(new Blob([audio.buffer], { type: 'audio/mpeg' }));
  } else if (entry.audioUrl) {
    url = entry.audioUrl;  // blob URLs of local files live for this session only
  }
  if (url) _ownRefAudio.set(entry.id, url);
  return url;
}

// ── Reference Calls modal (lazy init after xcPanel + taxonomy are ready) ─
let _referenceCallsModal = null;
function getRefCallsModal() {
  if (!_referenceCallsModal) {
    _referenceCallsModal = createReferenceCallsModal({
      xcPanel,
      // Wrap so the modal always calls the current getSuggestions —
      // avoids capturing the empty fallback if modal is opened before taxonomy loads.
      getSuggestions: (q, n) => getSuggestions(q, n),
      BirdNETPlayer,
      getMainPlayer: () => player,
      getCoords: () => birdnetPanel?.getCoords?.() ?? null,
      isLabelLocked: (id) => _computeLockedIds().includes(id),
      onUpdateLabel: (patch) => {
        if (!state.labels.some((l) => l.id === patch.id) || _computeLockedIds().includes(patch.id)) return null;
        upsertLabel(patch, ALL_LABEL_VIEWS);
        return state.labels.find((l) => l.id === patch.id) || null;
      },
      // Confirmed labels of the same species: current recording + other recordings.
      getOwnReferences: (sci, excludeId) => {
        if (!sci) return [];
        const same = (l) => l && l.id !== excludeId && l.scientificName === sci && l.tags?.verified === 'yes'
          && Number.isFinite(l.start) && Number.isFinite(l.end);
        const active = recordingManager.getActive();
        const refs = state.labels.filter(same).map((l) => ({
          ...l, recordingName: active?.filename || 'This recording', soundType: l.tags?.soundType || '',
          getAudioUrl: async () => _lastAudioUrl,
        }));
        for (const entry of recordingManager.getAll()) {
          if (entry.id === recordingManager.activeId) continue;
          for (const l of (entry.annotations || []).filter(same)) {
            refs.push({
              ...l, recordingName: entry.filename || toXcId(entry.xcId) || 'Recording',
              soundType: l.tags?.soundType || '',
              getAudioUrl: () => ownRefAudioUrl(entry),
            });
          }
        }
        return refs;
      },
      // Next unconfirmed, editable label in time order (wraps around).
      getNextLabel: (currentId) => {
        const locked = new Set(_computeLockedIds());
        const open = state.labels
          .filter((l) => !locked.has(l.id) && (l.scientificName || l.label) && l.tags?.verified !== 'yes')
          .sort((a, b) => a.start - b.start);
        if (!open.length) return null;
        const cur = state.labels.find((l) => l.id === currentId);
        return open.find((l) => l.id !== currentId && cur && l.start > cur.start)
          || open.find((l) => l.id !== currentId) || null;
      },
      taxonomy,
      getLang: () => state.taxonomyLang,
      // Resolve vernacular → scientific name by searching all taxonomy records.
      resolveSci: (name) => {
        if (!taxonomy?.records) return '';
        const q = name.trim().toLowerCase();
        for (const rec of taxonomy.records) {
          const names = rec.n ? Object.values(rec.n) : [];
          if (names.some(n => n.toLowerCase() === q) || rec.s?.toLowerCase() === q) {
            return rec.s || '';
          }
        }
        return '';
      },
    });
  }
  return _referenceCallsModal;
}

function showXcError(err) {
  const isNotFound = err?.code === 'XC_NOT_FOUND';
  const msg = err?.message || String(err);
  if (isNotFound) {
    if (xcNotFoundMsg) xcNotFoundMsg.textContent = msg;
    fileLabel.textContent = recordingManager.getActive()?.filename || 'No file loaded';   // no longer "Downloading…"
    xcNotFoundManager.open();
  } else {
    showLoadError(msg, 'XC load failed');
  }
}

/** Header status for a failed load: short prefix + reason (full text in the tooltip); Xeno-canto download addresses become links. */
function showLoadError(msg, prefix = 'Could not load audio') {
  const esc = String(msg).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const linked = esc.replace(/https:\/\/xeno-canto\.org\/\d+\/download/g,
    (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color:inherit">${url}</a>`);
  fileLabel.innerHTML = `<span style="color:var(--color-error,#ef4444)" title="${esc}">&#9888; ${prefix}: ${linked}</span>`;
  checkNewVersion();
}

/**
 * If an API key is available, fetch the XC recording duration and show the
 * "too long" modal early (before download). Returns true if the load should
 * continue, false if the caller should abort.
 * Falls back silently (returns true) on any error so download still proceeds.
 */
async function checkXcDuration(xcId) {
  // Long recordings are rendered by the WASM tile pipeline when available — no need to
  // block, so skip the API round-trip entirely and start the download right away.
  const wasmTiling = typeof WebAssembly !== 'undefined' && typeof Worker !== 'undefined';
  if (wasmTiling) return true;
  if (xcPanel.apiKey) player.showLoadingOverlay(`Checking ${toXcId(xcId)}…`, { detail: 'Fetching recording metadata', progress: null });
  const durationSec = await xcPanel.fetchRecordingDurationSec(xcId).catch(() => null);
  if (durationSec !== null && durationSec > MAX_SUPPORTED_DURATION_SEC) {
    player.hideLoadingOverlay();
    showLongRecordingWarning(durationSec);
    return false;
  }
  // API check ran (even if within limit) — suppress the fallback ready-event check.
  if (durationSec !== null) state._longRecordingChecked = true;
  return true;
}

function fmtMB(bytes) {
  const mb = bytes / 1048576;
  return mb.toFixed(mb < 10 ? 1 : 0);
}

/**
 * Progress reporter for an XC load: download (bytes, speed, source) → decode → spectrogram.
 * Writes to the top bar, the file label and the spectrogram overlay.
 */
function makeXcProgress(xcId) {
  const epoch = _activations;
  const outdated = () => epoch !== _activations;   // another recording was opened: the display is its
  xcProgressStart();
  const title = `Downloading XC${String(xcId).replace(/^xc/i, '')}…`;
  let source = 'Direct';
  let t0 = performance.now();
  let lastPaint = 0;
  const show = (text, opts = {}) => {
    fileLabel.textContent = opts.detail ? `${text} ${opts.detail}` : text;
    player.showLoadingOverlay(text, opts);
  };
  show(title, { detail: 'Connecting…', progress: null });
  return {
    onStatus: (msg) => {
      if (outdated()) return;
      // xcPanel reports "Loading XC123 (Direct)…" / "(SignaVis proxy)…" when it (re)tries a source.
      const m = /\(([^)]+)\)/.exec(msg);
      if (m && m[1] !== source) { source = m[1]; t0 = performance.now(); }
      show(title, { detail: source === 'Direct' ? 'Connecting…' : `Direct download failed — trying ${source}…`, progress: null });
    },
    onProgress: (fraction, received = 0, total = 0) => {
      if (outdated()) return;
      xcProgressUpdate(fraction);
      if (!received) return;
      const now = performance.now();
      if (now - lastPaint < 100) return;
      lastPaint = now;
      const secs = (now - t0) / 1000;
      const parts = [total > 0 ? `${fmtMB(received)} / ${fmtMB(total)} MB` : `${fmtMB(received)} MB`];
      if (total > 0) parts.push(`${Math.round(fraction * 100)}%`);
      if (secs > 0.3) parts.push(`${fmtMB(received / secs)} MB/s`);
      if (source !== 'Direct') parts.push(`via ${source}`);
      show(title, { detail: parts.join(' · '), progress: total > 0 ? fraction : null });
    },
    decoding: (bytes) => {
      xcProgressDone();
      show(`Decoding XC${String(xcId).replace(/^xc/i, '')}…`, { detail: `${fmtMB(bytes)} MB downloaded`, progress: null });
    },
    fail: () => {
      xcProgressDone();
      player.hideLoadingOverlay();
    },
  };
}

// ── DOM refs ──────────────────────────────────────────────────────
const fileLabel       = document.getElementById('fileLabel');
// Recording switches (activateRecordingEntry): a carried-label search drops a 'ready' that is out of date.
// Up here because a session restore can switch before the similar-calls code below has run.
let _activations = 0;
const fileInput       = document.getElementById('fileInput');
const browseBtn       = document.getElementById('browseBtn');
const loadSampleBtn   = document.getElementById('loadSampleBtn');
const exportMenuBtn   = document.getElementById('exportMenuBtn');
const selectionMeta   = document.getElementById('selectionMeta');
const taxonomyLangSelect = document.getElementById('taxonomyLangSelect');
const taxonomyMeta    = document.getElementById('taxonomyMeta');
const themeToggleBtn  = document.getElementById('themeToggleBtn');
const analysisModeSelect = document.getElementById('analysisModeSelect');
const analysisEndpointInput = document.getElementById('analysisEndpointInput');
const analysisApplyBtn = document.getElementById('analysisApplyBtn');

const taxonomy = new TaxonomyResolver();
installExternalLinkHandler();   // Lite: web links open in the system browser
const projectRuntime = await createProjectRepositoryRuntime();
const PROJECT_AUTOSAVE_ID = 'labeling-app-autosave';
let projectCreatedAt = Date.now();

// Debounced autosave to avoid writing on every single UI event.
let _projectAutosaveTimer = null;

const platformLocalFlag = loadPlatformLocalFlag();
const initialAnalysisConfig = normalizeAnalysisBackendConfig(loadAnalysisBackendConfig());
const desktopRuntimeInfo = await getDesktopRuntimeInfo();
const canUseDesktopGrpc = Boolean(desktopRuntimeInfo?.grpcEnabled);
const initialResolvedBackend = resolveAnalysisBackend({
  mode: initialAnalysisConfig.mode,
  endpoint: initialAnalysisConfig.endpoint,
  useTauriGrpc: canUseDesktopGrpc,
});
const birdnet = new AnalysisBackendProxy(initialResolvedBackend.backend);

function describeResolvedMode(resolved) {
  if (resolved.requestedMode === resolved.effectiveMode) {
    return resolved.effectiveMode;
  }
  return `${resolved.requestedMode} -> ${resolved.effectiveMode}`;
}

function applyAnalysisBackendConfig(config, { persist = true } = {}) {
  const normalized = normalizeAnalysisBackendConfig(config);
  const resolved = resolveAnalysisBackend({
    mode: normalized.mode,
    endpoint: normalized.endpoint,
    useTauriGrpc: canUseDesktopGrpc,
  });
  birdnet.setBackend(resolved.backend);
  if (analysisModeSelect) analysisModeSelect.value = normalized.mode;
  if (analysisEndpointInput) analysisEndpointInput.value = normalized.endpoint;
  if (persist) saveAnalysisBackendConfig(normalized);
  const modeLabel = describeResolvedMode(resolved);
  const endpointSuffix = resolved.effectiveMode === 'local' ? '' : ` @ ${normalized.endpoint || 'desktop'}`;
  selectionMeta.textContent = `Analysis backend: ${modeLabel}${endpointSuffix}`;
  return normalized;
}

// Apply config from URL/prefs and sync controls.
applyAnalysisBackendConfig(initialAnalysisConfig, { persist: false });

// If running in desktop mode with configured passthrough endpoint,
// prefill the endpoint input for easier backend switching.
if (desktopRuntimeInfo?.analysisHttpEndpoint && analysisEndpointInput && !analysisEndpointInput.value) {
  analysisEndpointInput.value = desktopRuntimeInfo.analysisHttpEndpoint;
}

if (desktopRuntimeInfo?.grpcEnabled) {
  const parts = [];
  if (selectionMeta.textContent) parts.push(selectionMeta.textContent);
  parts.push(`Desktop gRPC: ${desktopRuntimeInfo.grpcAddr || 'enabled'}`);
  if (desktopRuntimeInfo.analysisHttpEndpoint) {
    parts.push(`passthrough: ${desktopRuntimeInfo.analysisHttpEndpoint}`);
  }
  selectionMeta.textContent = parts.join(' | ');
}

if (platformLocalFlag) {
  const parts = [];
  if (selectionMeta.textContent) parts.push(selectionMeta.textContent);
  parts.push('Platform Local API: enabled');
  selectionMeta.textContent = parts.join(' | ');
}

analysisApplyBtn?.addEventListener('click', () => {
  try {
    applyAnalysisBackendConfig({
      mode: analysisModeSelect?.value || 'local',
      endpoint: analysisEndpointInput?.value || '',
    });
  } catch (err) {
    selectionMeta.textContent = `Backend config error: ${err?.message || String(err)}`;
  }
});

// ── Sidebar ───────────────────────────────────────────────────────
const ICONS = {
  labels:  Tags,
  birdnet: Bird,
  xc:      Globe,
  about:   Info,
  help:    CircleHelp,
  audio:   Volume2,
  // Binoculars / explore icon (inline SVG string — same format as lucide-static exports)
  project: FolderOpen,
  explore: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="14" r="4"/><circle cx="18" cy="14" r="4"/><path d="M2 14h4M18 14h4M10 14a2 2 0 0 1 2-2 2 2 0 0 1 2 2"/><path d="M6 10V6l6-2 6 2v4"/></svg>`,
};

const sidebar = new Sidebar(document.getElementById('workspace'), {
  onResize: () => player?.resize?.(),
});

// Tabs follow the XC model: Project (set + recordings) → Labels → Analyse → Upload.
sidebar.addPanel('project', { icon: ICONS.project, label: 'Project', hint: 'Recordings and where they are saved', element: document.getElementById('panelProject') });
sidebar.addPanel('labels',  { icon: ICONS.labels,  label: 'Labels',  hint: 'Every label of this recording', element: document.getElementById('panelLabels') });
sidebar.addPanel('analyse', {
  icon: ICONS.birdnet, label: 'Analyse', hint: 'Let a model find species or calls', element: document.getElementById('panelBirdnet'),
  // Explore ("expected species here") lives below the BirdNET run; created further down.
  onActivate: () => { try { explorePanel.activate(); } catch (e) { /* not created yet */ } },
});
// ── Species lists: the user's own BirdNET species list (--slist), the active one limits Analyse ──
const speciesLists = new SpeciesListStore();
let speciesListSearchFactory = null;   // set once the taxonomy is loaded
const taxonomyLangSafe = () => { try { return state.taxonomyLang; } catch { return 'en'; } };
const speciesListsPanel = new SpeciesListsPanel({
  store: speciesLists,
  commonName: (sci) => {
    const rec = taxonomy.data ? taxonomy.resolve(sci) : null;
    return rec ? (taxonomy.resolveCommonName(rec, taxonomyLangSafe()) || '') : '';
  },
  // BirdNET-Analyzer matches whole label lines, so export the model's English names.
  modelLabelName: (sci) => {
    const rec = taxonomy.data ? taxonomy.resolve(sci) : null;
    return rec?.n?.en_uk || '';
  },
  canonical: (name) => (taxonomy.data ? taxonomy.resolve(name)?.s || '' : name),
  speciesSearchFactory: () => speciesListSearchFactory,
  getExpectedSpecies: async (minScore) => {
    // Place and date of the same recording, read before any await.
    const c = birdnetPanel.getCoords?.();
    const date = birdnetPanel.getRecordingDate?.() || undefined;
    if (!c) return null;
    if (!birdnet.loaded) await birdnetPanel.loadModel();
    if (!birdnet.hasAreaModel) return null;
    const res = await birdnet.setLocation(c.lat, c.lon, { date });
    if (!res?.ok) throw new Error('location not accepted');
    const all = await birdnet.getAllSpecies();
    const species = all.filter((sp) => (sp.geoscore ?? 0) >= minScore)
      .sort((a, b) => b.geoscore - a.geoscore).map((sp) => sp.scientific);
    const week = res.week ? `week ${res.week}` : 'all year';
    return { species, place: `${c.lat.toFixed(2)}, ${c.lon.toFixed(2)} · ${week}` };
  },
  getLabelledSpecies: () => {
    const all = [...(state.labels || [])];
    for (const e of recordingManager?.getAll?.() || []) all.push(...(e.annotations || []));
    return [...new Set(all.map((l) => String(l?.scientificName || '').trim()).filter(Boolean))];
  },
});
function renderAnalyseListChip() {
  const chip = document.getElementById('birdnetSpeciesListChip');
  if (!chip) return;
  const l = speciesLists.active;
  chip.querySelector('strong').textContent = l ? l.name : 'All species';
  chip.querySelector('small').textContent = l ? `${l.species.length} species` : 'no list';
  chip.classList.toggle('is-filtered', !!l);
  sidebar.setBadge('species', l ? String(l.species.length) : '');
}
let activeListSet = speciesFilterSet(speciesLists.active);
speciesLists.onChange(() => { activeListSet = speciesFilterSet(speciesLists.active); });
speciesLists.onChange(renderAnalyseListChip);
sidebar.addPanel('species', {
  icon: ListChecks, label: 'Species', hint: 'Your species lists — limit what BirdNET reports',
  element: speciesListsPanel.el, onActivate: () => speciesListsPanel.refresh(),
});
document.getElementById('birdnetSpeciesListChip')?.addEventListener('click', () => sidebar.setActive('species'));
renderAnalyseListChip();
sidebar.addPanel('upload',  { icon: ICONS.xc,      label: 'Upload',  hint: 'Send your labels to Xeno-canto', element: document.getElementById('panelXc'),
  // May fire during startup (restored last tab) before `state` exists; refreshed later anyway.
  onActivate: () => { try { refreshUploadChecklist(); } catch (e) { /* not initialised yet */ } } });

// ── "?" menu: help, about and tips open in a dialog instead of sidebar tabs ──
const aboutPanelEl = createAboutPanel();
const helpPanelEl = document.getElementById('panelHelp');
const privacyPanelEl = document.getElementById('panelPrivacy');
function openInfoDialog(el, title) {
  const backdrop = document.createElement('div');
  backdrop.className = 'app-modal-backdrop';
  const dialog = document.createElement('div');
  dialog.className = 'app-modal help-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-label', title);
  const placeholder = document.createComment('info-dialog');
  el.replaceWith(placeholder);
  el.hidden = false;
  dialog.append(el);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  // Put the panel back where it was so it can be shown again next time
  const mm = new ModalManager({ backdrop, dialog, onClose: () => {
    mm.close(); mm.dispose();
    el.hidden = true; placeholder.replaceWith(el); backdrop.remove();
  } });
  mm.open();
}
const sponsorCard = initSponsorCard();

const SPONSOR_URL = 'https://github.com/sponsors/LimitlessGreen';
const ISSUES_URL = 'https://github.com/LimitlessGreen/SignaVis/issues/new/choose';
const showShortcuts = () => openInfoDialog(helpPanelEl, 'Help');
initHelpMenu({
  button: document.getElementById('helpMenuBtn'),
  shortcutsRoot: helpPanelEl,
  onShowShortcuts: showShortcuts,
  items: [
    { group: 'Learn', icon: HELP_ICONS.Keyboard, label: 'Shortcuts & help', hint: 'Every key and mouse gesture', kbd: '?', keywords: 'keyboard keys mouse', action: showShortcuts },
    { group: 'Learn', icon: HELP_ICONS.Lightbulb, label: 'Daily tips', hint: 'Small things worth knowing', keywords: 'tip hint', action: () => showDailyTips() },
    { group: 'Learn', icon: HELP_ICONS.PlayCircle, label: 'Load demo recording', hint: 'Try SignaVis on a sample', keywords: 'example sample try', action: () => loadDemoRecording() },
    { group: 'Learn', icon: HELP_ICONS.RotateCcw, label: 'Run setup again', hint: 'Language, region and model', keywords: 'onboarding wizard start', action: () => runOnboarding() },
    ...(isLite() ? [
      { group: 'Learn', icon: HELP_ICONS.PlayCircle, label: 'Documentation', hint: 'In the browser', keywords: 'manual guide docs', action: () => void liteMenuAction('docs') },
      { group: 'SignaVis', icon: HELP_ICONS.Info, label: 'Open the web version', keywords: 'browser online', action: () => void liteMenuAction('web-app') },
    ] : []),
    { group: 'SignaVis', icon: HELP_ICONS.Info, label: 'About SignaVis', keywords: 'version license credits', action: () => openInfoDialog(aboutPanelEl, 'About') },
    { group: 'SignaVis', icon: HELP_ICONS.MessagesSquare, label: 'Community on Telegram', hint: 'Questions, ideas, recordings', keywords: 'chat forum telegram discuss help support', action: () => window.open(COMMUNITY_URL, '_blank', 'noopener') },
    { group: 'SignaVis', icon: HELP_ICONS.Bug, label: 'Report a problem', hint: 'Opens GitHub issues', keywords: 'bug issue feedback idea', action: () => window.open(ISSUES_URL, '_blank', 'noopener') },
    { group: 'SignaVis', icon: HELP_ICONS.Shield, label: 'Privacy policy', keywords: 'gdpr data datenschutz', action: () => openInfoDialog(privacyPanelEl, 'Privacy policy') },
    { group: 'SignaVis', icon: HELP_ICONS.Heart, label: 'Sponsor SignaVis', keywords: 'donate support', action: () => { sponsorCard?.startSponsor(); window.open(SPONSOR_URL, '_blank', 'noopener'); } },
  ],
});

// Telegram community: one non-modal hint from the second start on (help menu + About keep the link).
// Started here, not after project loading, so a slow restore does not hold it back; the veto is read
// lazily and waits while the phone viewer or the onboarding is up (or not yet initialised).
if (!isLite()) try {
  initCommunityHint({ suppress: () => { try { return mobileApp.isActive || _onboardingOpen; } catch { return true; } } });
} catch { /* ignore */ }

// About panel simplified to a GitHub link (no extra runtime handlers)

// ── Custom tag persistence ─────────────────────────────────────
const tagStore = new CustomTagStore();

function syncTagPresets() {
  const presets = TAG_PRESETS.map((p) => ({
    key: p.key,
    label: p.key,
    options: [...p.options, ...tagStore.getCustom(p.key)],
  }));
  player.setTagPresets(presets);
}
syncTagPresets();

// Re-sync player presets whenever the CustomTagStore changes (e.g. from PropertiesPanel)
window.addEventListener('aw:customTagStoreChanged', () => {
  try { syncTagPresets(); } catch (e) { /* ignore */ }
});

// ── Tag vocabulary: XC value lists (sound type / sex / life stage) per species group ──
const tagVocab = new TagVocabularyCache();
const _vocabRequested = new Set();

/** Use the lists of the active recording's group; load them from XC once per group. */
function applyTagVocabulary() {
  const entry = recordingManager?.getActive?.();
  const group = recordingGroup(entry?.xcRecordingMeta);
  setTagPresetOptions(tagVocab.get(group));
  syncTagPresets();
  try { propsPanel.refreshTagOptions(); } catch (e) { /* not ready yet */ }

  const nr = entry?.xcId;
  if (!nr || !xcPanel?.apiKey || (group && tagVocab.has(group)) || _vocabRequested.has(nr)) return;
  _vocabRequested.add(nr);
  fetchXcGroupProperties(nr, { apiKey: xcPanel.apiKey })
    .then((r) => {
      if (!r) return;
      tagVocab.set(r.group || group, r.vocab);
      if (recordingManager.getActive()?.xcId === nr) applyTagVocabulary();
    })
    .catch(() => { /* keep fallback lists */ });
}

// Keys 1–9 set the selected label's sound type to the n-th value of the current list
keyScope('app').addEventListener('keydown', (e) => {
  if (!/^[1-9]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
  const editable = (l) => l && !l.readonly && !state.labelSets.get(l.setId)?.locked;
  // A multi-selection gets the value on every label, otherwise the one shown in Properties
  const selected = [...(labelList?.multiSelectedIds || [])].map((id) => state.labels.find((l) => l.id === id));
  const targets = (selected.length > 1 ? selected : [propsPanel.displayedLabel]).filter(editable);
  if (!targets.length) return;
  const value = TAG_PRESETS.find((p) => p.key === 'soundType')?.options[Number(e.key) - 1];
  if (!value) return;
  e.preventDefault();
  for (const lbl of targets) propsPanel.onChange(lbl.id, { tags: { ...(lbl.tags || {}), soundType: value } });
  selectionMeta.textContent = `Sound type: ${value} (key ${e.key}${targets.length > 1 ? `, ${targets.length} labels` : ''})`;
});

// N / P next / previous recording, B BirdNET on the current one, U upload assistant, F similar calls to the selected label
keyScope('app').addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  // Annotate space with a recording of the catalog view open: N / P walk the view, D marks it done.
  if ((k === 'n' || k === 'p' || k === 'd') && viewList?.active && spaces?.active === 'annotate') {
    e.preventDefault();
    void (k === 'n' ? viewList.next() : k === 'p' ? viewList.prev() : viewList.toggleDone());
    return;
  }
  if (k === 'n' || k === 'p') {
    const all = recordingManager.getAll();
    const i = all.findIndex((r) => r.id === recordingManager.getActive()?.id);
    const next = all[i + (k === 'n' ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    activateRecordingEntry(next);
  } else if (k === 'b') {
    if (!birdnetPanel.canAnalyze) return;
    e.preventDefault();
    sidebar.setActive('analyse');
    birdnetPanel.analyze();
  } else if (k === 'u') {
    e.preventDefault();
    void openUpload();
  } else if (k === 'f') {
    const shown = propsPanel.displayedLabel;
    // A suggestion removed meanwhile (review closed) still leads to the label it was found from
    let lbl = state.labels.find((l) => l.id === shown?.id) || (shown?.origin === SIMILAR_ORIGIN ? shown : null);
    if (!lbl) return;
    // On a suggestion: search again from the label it was found from
    if (lbl.origin === SIMILAR_ORIGIN) lbl = state.labels.find((l) => l.id === lbl.similar?.sourceLabelId) || lbl;
    e.preventDefault();
    findSimilarCalls(lbl);   // explains in the status line when this label can't be an exemplar
  }
});

// ── Right sidebar ─────────────────────────────────────────────────
installAccent(); // early, so the first paint already has the chosen accent
const specPanel = new SpectrogramSettingsPanel(player);
specPanel.relocate();
specPanel.el.appendChild(createAccentSection());

// Add "Clear spectrogram cache" button at the bottom of the spectrogram settings panel
(() => {
  const sec = document.createElement('div');
  sec.className = 'settings-section';
  sec.dataset.expert = '';
  sec.style.cssText = 'padding:8px 14px;border-top:1px solid var(--color-border)';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'sidebar-action-btn secondary';
  btn.textContent = 'Clear spectrogram cache';
  btn.title = 'Delete all cached spectrogram data from IndexedDB';
  btn.addEventListener('click', async () => {
    await spectrogramCache.clear();
    btn.textContent = 'Cache cleared ✓';
    setTimeout(() => { btn.textContent = 'Clear spectrogram cache'; }, 2000);
  });
  sec.appendChild(btn);
  specPanel.el.appendChild(sec);

  const wf = document.createElement('div');
  wf.className = 'settings-section';
  wf.innerHTML = `
    <h3 class="settings-section-title">Layout</h3>
    <label class="field-check"><input type="checkbox" /> Show waveform above spectrogram</label>
    <p class="field-hint" hidden>Takes effect after reloading the page.</p>`;
  const check = wf.querySelector('input');
  check.checked = showMainWaveform;
  check.addEventListener('change', () => {
    prefs.setFlag(SHOW_WAVEFORM_KEY, check.checked);
    wf.querySelector('.field-hint').hidden = check.checked === showMainWaveform;
  });
  specPanel.el.insertBefore(wf, sec);

  // Overview strip: second row of the Layout section
  const ov = document.createElement('div');
  ov.className = 'settings-row';
  ov.innerHTML = `
    <label class="settings-label" for="overviewModeSelect">Overview</label>
    <select id="overviewModeSelect" class="settings-select" title="What the overview strip below the player shows. Spectrogram: the whole recording, with short calls kept visible.">
      <option value="waveform">Waveform</option>
      <option value="spectrogram">Spectrogram</option>
    </select>`;
  const ovSel = ov.querySelector('select');
  ovSel.value = player.overviewMode;
  ovSel.addEventListener('change', () => {
    prefs.set(OVERVIEW_MODE_KEY, ovSel.value);
    player.setOverviewMode(ovSel.value);
  });
  wf.appendChild(ov);

  // ── Automatic behaviour: what the app does by itself, each one switchable ──
  const auto = document.createElement('div');
  auto.className = 'settings-section';
  auto.innerHTML = '<h3 class="settings-section-title">Automatic behaviour</h3>';
  const addToggle = (text, hint, get, set) => {
    const row = document.createElement('label');
    row.className = 'field-check';
    row.title = hint;
    row.innerHTML = '<input type="checkbox" /> ';
    row.append(text);
    const box = row.querySelector('input');
    box.checked = get();
    box.addEventListener('change', () => set(box.checked));
    auto.appendChild(row);
    return box;
  };
  // Auto contrast is the player's gain mode (saved with the spectrogram settings); kept in sync both ways.
  const gainSel = player._state?.d?.gainModeSelect;
  const contrastBox = addToggle('Auto contrast for each recording',
    'Sets floor and range from the recording when it is loaded. Off: keeps your floor/range values.',
    () => (gainSel?.value || 'auto') === 'auto',
    (on) => { if (gainSel) { gainSel.value = on ? 'auto' : 'fixed'; gainSel.dispatchEvent(new Event('change', { bubbles: true })); } });
  gainSel?.addEventListener('change', () => { contrastBox.checked = gainSel.value === 'auto'; });
  addToggle('Fit frequency zoom to the calls',
    'Zooms the frequency axis to where the calls are when a recording is loaded. Off: shows the full range.',
    () => readFlag(AUTO_FREQ_VIEW_KEY, true),
    (on) => { writeFlag(AUTO_FREQ_VIEW_KEY, on); if (player._state) player._state.autoFreqView = on; });
  addToggle('Normalize playback',
    'Plays every recording normalized to -1 dBFS peak (up to +40 dB). Same as the toolbar button, remembered.',
    () => readFlag(NORMALIZE_KEY, false),
    (on) => { writeFlag(NORMALIZE_KEY, on); player.setNormalize(on); });
  addToggle('Ask how to play ultrasound recordings',
    'Offers slowed-down playback for bat/ultrasound recordings. Off: plays them as they are, unless you saved a choice in that dialog.',
    () => readFlag(ULTRASOUND_PROMPT_KEY, true),
    (on) => { writeFlag(ULTRASOUND_PROMPT_KEY, on); if (player._state) player._state.ultrasoundPrompt = on; });
  addToggle('Open the label list after BirdNET analysis',
    'Switches the sidebar to Labels when BirdNET has added its detections.',
    () => readFlag(BIRDNET_SHOW_LABELS_KEY, true),
    (on) => writeFlag(BIRDNET_SHOW_LABELS_KEY, on));
  addToggle('Show confidence on detections',
    'Shows each detection\'s confidence as a number and a coloured bar.',
    () => player.options.labelConfidence === true,
    (on) => { writeFlag(SHOW_CONF_KEY, on); player.options.labelConfidence = on; syncToPlayerSoft(); });
  specPanel.el.insertBefore(auto, sec);
})();

/** Opens "Sites & recorders" (set by installTopMenus). */
let openSitesEditor = null;

// Year profile of a label's species at the recording place (geomodel), cached per place.
const seasonProfiles = new Map(); // `${lat},${lon}\0${sci}` → Promise<number[]|null>
/** Range map of a species from the geomodel (loads BirdNET when needed). */
async function openSpeciesRangeMap(sci, week = null) {
  if (!sci) return;
  let bp = null;
  try { bp = birdnetPanel; } catch { return; }
  if (!birdnet.loaded) await bp.loadModel();
  if (!birdnet.hasAreaModel || !birdnet.getRangeGrid) { await appAlert('The loaded BirdNET model has no area model.', { title: 'Range map' }); return; }
  const record = taxonomy.resolve(sci);
  const title = (record && taxonomy.resolveCommonName(record, state.taxonomyLang)) || sci;
  const ep = (await geoGridRunner(bp._loadedModelUrl))?.ep || '';
  const gpu = ep === 'webgpu' || ep.startsWith('native');
  await openRangeMap({
    ...(gpu ? { fine: { cellPx: 5, max: 30000 }, playFine: true } : {}),
    backend: ep === 'webgpu' ? 'WebGPU' : ep === 'wasm' ? 'CPU (WASM)' : ep.startsWith('native-') ? `native ${ep.slice(7).toUpperCase()}` : 'CPU (BirdNET worker)',
    scientific: sci, title,
    place: bp.getCoords?.() || null,
    week: week ?? geoWeek(bp.getRecordingDate?.()),
    modelName: birdnet.geoModelName,
    minScore: bp.getGeoThreshold(),
    fetchGrid: async (grid, w) => {
      const fast = await geoGridRunner(bp._loadedModelUrl);
      // A trunk error is shown in the map: the full model on the BirdNET worker takes minutes on a phone.
      if (fast) return fast.grid(sci, grid, w);
      return birdnet.getRangeGrid(sci, grid, w);
    },
  });
}

/**
 * Trunk runner for the range map (WebGPU or WASM, own worker), one per model folder;
 * null when the model has no trunk files (then the BirdNET worker computes the grid).
 */
const _geoRunners = new Map();
function geoGridRunner(modelUrl) {
  if (!modelUrl) return Promise.resolve(null);
  if (!_geoRunners.has(modelUrl)) {
    _geoRunners.set(modelUrl, (async () => {
      try {
        const base = new URL(modelUrl.endsWith('/') ? modelUrl : `${modelUrl}/`, location.href).href;
        const cfg = await fetch(`${base}model_config.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        const { geoTrunkFor, GeoGridRunner, NativeGeoGridRunner } = await import('../../infrastructure/geo/geoGrid.ts');
        const src = geoTrunkFor(base, cfg?.geoModel?.labelsFile || null);
        if (!src) return null;
        let runner = null;
        if (isLite()) {
          try { runner = await NativeGeoGridRunner.create(src); } catch (err) { console.warn('[range map] native trunk failed, WASM instead:', err); }
        }
        runner ??= await GeoGridRunner.create(src);
        console.info(`[range map] geomodel trunk on ${runner.ep}`);
        return runner;
      } catch (err) {
        console.warn('[range map] no geomodel trunk:', err?.message || err);
        return null;
      }
    })());
  }
  return _geoRunners.get(modelUrl);
}
const propsPanel = new PropertiesPanel({
  onOpenRangeMap: (sci, week) => { openSpeciesRangeMap(sci, week).catch((e) => console.warn('[range map]', e)); },
  getSetInfo: (setId) => (setId === OWN_SOURCE_ID ? null : state.labelSets?.get(setId) || null),
  getSeason: (sci) => {
    let bp = null;
    try { bp = birdnetPanel; } catch { return null; } // not created yet during start-up
    const c = bp.getCoords?.();
    if (!c) return null;
    const week = geoWeek(bp.getRecordingDate?.());
    const threshold = bp.getGeoThreshold();
    const place = `${c.lat.toFixed(3)},${c.lon.toFixed(3)}`;
    return {
      key: `${place}\0${week}\0${threshold}\0${birdnet.loaded ? `${bp._loadedModelUrl || ''}\0${birdnet.hasAreaModel}` : 'unloaded'}`,
      load: async (allowModelLoad) => {
        if (!birdnet.loaded) {
          if (!allowModelLoad) return { needsModel: true };
          await bp.loadModel();
        }
        if (!birdnet.hasAreaModel || !birdnet.getYearProfile) return null;
        const k = `${bp._loadedModelUrl || ''}\0${place}\0${sci}`;
        if (!seasonProfiles.has(k)) {
          seasonProfiles.set(k, birdnet.getYearProfile(c.lat, c.lon, [sci]).then((p) => p?.[sci] || null)
            .catch((err) => { seasonProfiles.delete(k); throw err; }));
        }
        const scores = await seasonProfiles.get(k);
        return scores ? { scores, week, threshold, modelName: birdnet.geoModelName } : null;
      },
    };
  },
});
propsPanel.setTagStore(tagStore);

const snrComputer = new SnrComputer();
snrComputer.setOnResult((id, status, value) => {
  propsPanel.setSnr(id, status, value);
  // Keep the value on the label (shown in the table). Not an edit: updatedAt stays.
  const lbl = state.labels.find((l) => l.id === id);
  if (!lbl || lbl.readonly) return;
  const next = status === 'done' && Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
  if ((lbl.snr ?? null) === next) return;
  if (next == null) delete lbl.snr; else lbl.snr = next;
  try { labelTable?.updateLabel(lbl); } catch (e) { /* table not ready */ }
  saveCurrentAnnotationsIfNeeded();
});
// Raven-style measurements of the box (domain/callMeasurements.ts), kept on label.measure.
const measureComputer = new CallMeasureComputer();
measureComputer.setOnResult((id, m, curves) => {
  const lbl = state.labels.find((l) => l.id === id);
  if (!lbl || lbl.readonly) return;
  // measured for a box the label no longer has (moved, undone meanwhile): the sweep measures again
  if (m && m.box !== measureKey(lbl)) { scheduleMeasureSweep(); return; }
  propsPanel.setMeasureCurves(id, m?.box ?? '', curves);
  if (JSON.stringify(lbl.measure ?? null) === JSON.stringify(m)) return;
  if (m) lbl.measure = m; else delete lbl.measure;
  try { labelTable?.updateLabel(lbl); } catch (e) { /* table not ready */ }
  if (propsPanel.displayedLabel?.id === id) propsPanel.refreshLabel(lbl);
  saveCurrentAnnotationsIfNeeded();   // not an edit: updatedAt stays
});
/** Measure own labels whose values are missing or belong to an older box (debounced). */
let measureSweepTimer = null;
function scheduleMeasureSweep() {
  clearTimeout(measureSweepTimer);
  measureSweepTimer = setTimeout(() => {
    const ab = player._state?.audioBuffer;
    if (!ab) return;
    for (const l of state.labels) {
      if (!l.readonly && needsMeasure(l) && !measureComputer.isPending(l.id)) measureComputer.request(l, ab);
    }
  }, 400);
}
/** SNR + measurements of a label's box (both debounced per label). */
function requestBoxStats(lbl, ab) {
  if (!lbl || !ab) return;
  snrComputer.request(lbl, ab, ab.sampleRate);
  if (!lbl.readonly) measureComputer.request(lbl, ab);
}
function invalidateBoxStats(id) {
  snrComputer.invalidate(id);
  measureComputer.invalidate(id);
}
/** Compute SNR and measurements of every own label that has none yet (worker, debounced per label). */
function requestMissingSnr() {
  const ab = player._state?.audioBuffer;
  if (!ab) return;
  for (const l of state.labels) {
    if (!l.readonly && needsMeasure(l) && !measureComputer.isPending(l.id)) measureComputer.request(l, ab);
  }
  for (const l of state.labels) {
    if (l.readonly || Number.isFinite(l.snr)) continue;
    const st = snrComputer.getStatus(l.id);
    if (st && st.status !== 'done') continue;   // pending or failed (e.g. silence)
    snrComputer.request(l, ab, ab.sampleRate);
  }
}

// Closed by default (v2 key drops the old always-open state); opens on label selection
const rightBar = new Sidebar(document.getElementById('workspace'), {
  side: 'right',
  storageKey: 'signavis.sidebar-right.v2',
  onResize: () => player?.resize?.(),
});

rightBar.addPanel('spectrogram', { icon: SlidersHorizontal, label: 'Display',     hint: 'How the spectrogram looks', element: specPanel.el });
rightBar.addPanel('properties',  { icon: Info,              label: 'Properties',  hint: 'Details of the label and the recording', element: propsPanel.el });
rightBar.addPanel('audio',       { icon: ICONS.audio,       label: 'Audio',       hint: 'How the recording sounds', element: buildAudioPanel() });

// ── Audio panel: make ultrasound audible (playback only, the recording is untouched) ──
function buildAudioPanel() {
  const el = document.createElement('div');
  el.className = 'scroll-panel';
  el.innerHTML = `
    <div class="sidebar-section-header" title="Make ultrasonic calls audible. Only playback changes — spectrogram, labels and times stay in the original recording."><span>Playback</span><span class="audio-info" aria-hidden="true">ⓘ</span></div>
    <div class="audio-section">
      <select id="audioModeSelect" hidden aria-hidden="true" tabindex="-1">
        <option value="expansion">Time expansion</option>
        <option value="heterodyne">Heterodyne</option>
        <option value="division">Frequency division</option>
        <option value="pitch">Pitch shift</option>
      </select>
      <div class="audio-seg" id="audioModeSeg" role="radiogroup" aria-label="Method">
        <button type="button" class="audio-seg-btn" role="radio" data-value="expansion" title="Slow the recording down — keeps every detail of a call">
          <span class="audio-seg-title">Expand</span><span class="audio-seg-sub">Slowed down</span></button>
        <button type="button" class="audio-seg-btn" role="radio" data-value="heterodyne" title="Real-time detector tuned to one frequency">
          <span class="audio-seg-title">Heterodyne</span><span class="audio-seg-sub">Tuned, real time</span></button>
        <button type="button" class="audio-seg-btn" role="radio" data-value="division" title="Real-time detector, all calls at once">
          <span class="audio-seg-title">Divide</span><span class="audio-seg-sub">All calls, real time</span></button>
        <button type="button" class="audio-seg-btn" role="radio" data-value="pitch" title="Real-time pitch shift that keeps the rhythm">
          <span class="audio-seg-title">Pitch</span><span class="audio-seg-sub">Rhythm preserved</span></button>
      </div>
      <div class="audio-mode-opts">
        <div data-mode="expansion">
          <div class="audio-row" title="Pitch drops by the same factor: a 45 kHz call plays at 4.5 kHz with ×10.">
            <label class="field-label" for="audioExpansionSelect">Slowdown</label>
            <select id="audioExpansionSelect" class="field-select">
              ${[1, 2, 4, 8, 10, 16].map((f) => `<option value="${f}">×${f}</option>`).join('')}
            </select>
          </div>
          <p class="field-hint audio-hint">×10: 45 kHz → 4.5 kHz</p>
        </div>
        <div data-mode="heterodyne" hidden>
          <div class="audio-row" title="Calls within about ±6 kHz of the tuning sound as the difference tone.">
            <label class="field-label" for="audioCarrierInput">Tuning</label>
            <span class="audio-suffix">
              <input id="audioCarrierInput" class="input" type="number" min="10" max="150" step="1" value="40" /> kHz
            </span>
          </div>
          <p class="field-hint audio-hint">Drag the dashed line or Alt+click a call to tune</p>
        </div>
        <div data-mode="division" hidden>
          <div class="audio-row" title="Like a frequency-division detector: every call at once, all frequencies divided. Sounds rough by nature; quiet background stays silent.">
            <label class="field-label" for="audioDivisorSelect">Divide by</label>
            <select id="audioDivisorSelect" class="field-select">
              ${[5, 8, 10, 16, 20].map((n) => `<option value="${n}">÷${n}</option>`).join('')}
            </select>
          </div>
          <label class="field-check"><input id="audioEnvelopeCheck" type="checkbox" /> Keep loudness envelope</label>
        </div>
        <div data-mode="pitch" hidden>
          <div class="audio-row" title="Every frequency divided in real time — keeps the rhythm of a pass (pulse rate, feeding buzz). Single calls come out short; for their shape use time expansion.">
            <label class="field-label" for="audioPitchSelect">Lower pitch by</label>
            <select id="audioPitchSelect" class="field-select">
              ${[4, 8, 10, 16, 20, 32].map((n) => `<option value="${n}">÷${n}</option>`).join('')}
            </select>
          </div>
        </div>
      </div>
    </div>
    <div class="sidebar-section-header">Labels</div>
    <div class="audio-section">
      <label class="field-check" title="Clicking a label on the spectrogram plays only its frequency range, so calls stand out from the background. Off plays the unfiltered sound.">
        <input id="audioLabelBandpassCheck" type="checkbox" checked /> Filter to the label's frequency range
      </label>
    </div>
    <div class="sidebar-section-header">Recording</div>
    <div class="audio-section audio-section--facts">
      <div id="audioDetectStatus" class="audio-empty">No audio loaded.</div>
      <dl id="audioFacts" class="audio-facts"></dl>
      <div class="panel-actions">
        <button class="sidebar-action-btn" id="audioApplySuggestionBtn" type="button" hidden></button>
      </div>
      <details id="audioGuanoDetails" class="audio-guano" hidden>
        <summary>GUANO metadata</summary>
        <dl id="audioGuanoList" class="audio-facts"></dl>
      </details>
    </div>`;
  const modeSel = el.querySelector('#audioModeSelect');
  const expansionSel = el.querySelector('#audioExpansionSelect');
  const carrierInput = el.querySelector('#audioCarrierInput');
  const divisorSel = el.querySelector('#audioDivisorSelect');
  const envelopeCheck = el.querySelector('#audioEnvelopeCheck');
  const pitchSel = el.querySelector('#audioPitchSelect');
  // Auto band-pass when a label is played (default on, remembered)
  const bandpassCheck = el.querySelector('#audioLabelBandpassCheck');
  const BANDPASS_KEY = 'signavis.audio.labelBandpass';
  bandpassCheck.checked = prefs.get(BANDPASS_KEY) !== '0';
  player.labelBandpass = bandpassCheck.checked;
  bandpassCheck.addEventListener('change', () => {
    player.labelBandpass = bandpassCheck.checked;
    prefs.setFlag(BANDPASS_KEY, bandpassCheck.checked);
  });
  divisorSel.value = '10';
  pitchSel.value = '10';
  const statusEl = el.querySelector('#audioDetectStatus');
  const applyBtn = el.querySelector('#audioApplySuggestionBtn');
  const guanoDetails = el.querySelector('#audioGuanoDetails');
  const guanoList = el.querySelector('#audioGuanoList');

  const factsEl = el.querySelector('#audioFacts');
  const segBtns = [...el.querySelectorAll('.audio-seg-btn')];
  const showModeFields = (kind) => {
    for (const box of el.querySelectorAll('[data-mode]')) box.hidden = box.dataset.mode !== kind;
    for (const b of segBtns) {
      const on = b.dataset.value === kind;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  };
  for (const b of segBtns) {
    b.addEventListener('click', () => {
      if (modeSel.value === b.dataset.value) return;
      modeSel.value = b.dataset.value;
      modeSel.dispatchEvent(new Event('change'));
    });
  }
  el.querySelector('#audioModeSeg').addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const i = segBtns.findIndex((b) => b.dataset.value === modeSel.value);
    const next = segBtns[(i + step + segBtns.length) % segBtns.length];
    next.click();
    next.focus();
  });
  const addFact = (list, label, value) => {
    const dt = document.createElement('dt'); dt.textContent = label;
    const dd = document.createElement('dd');
    if (value instanceof Node) dd.append(value); else dd.textContent = value;
    list.append(dt, dd);
  };
  const badge = (text, active) => {
    const s = document.createElement('span');
    s.className = 'audio-badge' + (active ? ' is-active' : '');
    s.textContent = text;
    return s;
  };
  showModeFields(modeSel.value);
  const modeFromFields = () => {
    switch (modeSel.value) {
      case 'heterodyne': return { kind: 'heterodyne', carrierHz: (Number(carrierInput.value) || 40) * 1000 };
      case 'division': return { kind: 'division', divisor: Number(divisorSel.value), envelope: envelopeCheck.checked };
      case 'pitch': return { kind: 'pitch', factor: Number(pitchSel.value) };
      default: return { kind: 'expansion', factor: Number(expansionSel.value) };
    }
  };
  const applyFields = () => {
    showModeFields(modeSel.value);
    player.setListenMode(modeFromFields());
  };
  modeSel.addEventListener('change', () => {
    // Switching to time expansion from a detector: start with the suggestion, not ×1.
    if (modeSel.value === 'expansion' && Number(expansionSel.value) === 1) {
      expansionSel.value = String(player.ultrasoundInfo?.suggestedExpansion ?? 1);
    }
    applyFields();
  });
  for (const input of [expansionSel, carrierInput, divisorSel, envelopeCheck, pitchSel]) {
    input.addEventListener('change', applyFields);
  }
  applyBtn.addEventListener('click', () => {
    const f = player.ultrasoundInfo?.suggestedExpansion ?? 1;
    if (f > 1) player.setTimeExpansion(f);
  });

  const syncSuggestion = () => {
    const f = player.ultrasoundInfo?.suggestedExpansion ?? 1;
    const mode = player.listenMode;
    applyBtn.hidden = !(f > 1 && !(mode.kind === 'expansion' && mode.factor === f));
    applyBtn.textContent = `Play ×${f} slower`;
  };

  // The transport bar can change the mode too: mirror whatever is active.
  const syncFields = (mode) => {
    modeSel.value = mode.kind;
    if (mode.kind === 'expansion') expansionSel.value = String(mode.factor);
    if (mode.kind === 'heterodyne') carrierInput.value = String(Math.round(mode.carrierHz / 1000));
    if (mode.kind === 'division') {
      divisorSel.value = String(mode.divisor);
      envelopeCheck.checked = !!mode.envelope;
    }
    if (mode.kind === 'pitch') pitchSel.value = String(mode.factor);
    showModeFields(mode.kind);
    syncSuggestion();
  };
  player.on('listenmodechange', (e) => syncFields(e.detail.mode));

  player.on('ultrasoundinfo', (e) => {
    const info = e.detail;
    if (info?.peakHz) carrierInput.value = String(Math.round(info.peakHz / 1000));
    syncFields(player.listenMode);
    factsEl.replaceChildren();
    if (!info) {
      statusEl.hidden = false;
      statusEl.textContent = 'No audio loaded.';
      guanoDetails.hidden = true;
      syncSuggestion();
      return;
    }
    statusEl.hidden = true;
    if (info.storedExpansion > 1) {
      addFact(factsEl, 'Ultrasound', badge(`Already expanded ×${info.storedExpansion}`, false));
    } else if (info.isUltrasonic) {
      addFact(factsEl, 'Ultrasound', badge('Detected', true));
    } else {
      addFact(factsEl, 'Ultrasound', badge('Not detected', false));
    }
    if (info.peakHz != null) {
      addFact(factsEl, 'Peak frequency',
        `${(info.peakHz / 1000).toFixed(1)} kHz (${info.source === 'guano' ? 'GUANO' : 'spectrum'})`);
    }
    if (info.ultrasonicFraction > 0) addFact(factsEl, 'Energy > 18 kHz', `${Math.round(info.ultrasonicFraction * 100)} %`);
    if (info.device) addFact(factsEl, 'Device', info.device);

    guanoDetails.hidden = !info.guano;
    guanoList.replaceChildren(...Object.entries(info.guano || {}).flatMap(([k, v]) => {
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v;
      return [dt, dd];
    }));
    syncSuggestion();
  });

  return el;
}

// ── App state ─────────────────────────────────────────────────────
// Views that show state.labels. Changes call labelViews.invalidate(…) (usually via
// syncToPlayer / syncToPlayerSoft); all invalidations of one synchronous run are drawn
// once, in a microtask. Call labelViews.flush() before reading the views (rows, overlay).
const labelViews = new RenderScheduler([
  ['player', () => {
    player.setSpectrogramLabels(_playerLabels());
    _pushLockedIds(_computeLockedIds());
  }],
  ['list', () => labelList.render(_shownLabels())],      // also redraws the table (see labelTable below)
  ['table', (pending) => {
    if (pending.has('list')) return;                   // already drawn with the list
    try { labelTable?.render(state.labels); } catch (e) { /* table not ready */ }
  }],
  ['badge', () => sidebar.setBadge('labels', _shownLabels().length || '')],   // same count as the list
  ['explore', () => explorePanel.notifyLabelsChanged()],
  ['suggestions', () => { void refreshSuggestions(); }],
  ['props', () => {
    // Keep properties panel in sync with fresh label reference
    if (!propsPanel._pinnedLabel) return;
    const fresh = state.labels.find((l) => l.id === propsPanel._pinnedLabel.id);
    if (fresh) propsPanel.refreshLabel(fresh);
    else propsPanel.pinLabel(null);
  }],
]);

// What feature modules (./features) get; getters, so modules can be installed early.
/** @type {import('./app-context.ts').AppContext} */
const appCtx = {
  get state() { return state; },
  get labelStore() { return labelStore; },
  get recordingManager() { return recordingManager; },
  get player() { return player; },
  get selectionMeta() { return selectionMeta; },
  get fileLabel() { return fileLabel; },
  get projectStore() { return projectStore; },
  saveCurrentAnnotations: () => saveCurrentAnnotationsIfNeeded(),
  syncToPlayer: () => syncToPlayer(),
  showSidebarTab: (id) => sidebar.setActive(id),
};

let getSuggestions = (q, n) => [];  // populated after taxonomy loads
let _lastAudioUrl = null;           // track current audio URL for reference player

// Labels of the recording on screen and which recording they belong to. Change them only
// through labelStore (the array is frozen in development); state.labels reads it.
const labelStore = new LabelStore({ freeze: !!import.meta.env.DEV });

/** Labels of a recording: those on screen, or stored with it (also of the active one while it still loads). */
const labelsOf = (entry) => (labelStore.holds(entry.id) ? state.labels : (entry.annotations || []));
function setLabelsOf(entry, labels) {
  if (labelStore.holds(entry.id)) labelStore.replaceAll(labels);
  else recordingManager.update(entry.id, { annotations: labels });
}

// Every label change: save it to its recording now, redraw the views in the next microtask.
// A change can name the views it needs (meta.views), e.g. leave out the player when the
// player made the change itself. load/clear show stored labels: nothing to save back.
const ALL_LABEL_VIEWS = ['player', 'list', 'badge', 'explore', 'props', 'suggestions'];
/** Views after an edit on the spectrogram / waveform (the explore panel catches up on the next full sync) */
const EDIT_VIEWS = ['player', 'list', 'badge', 'props', 'suggestions'];
// AI undo chain (Lite MCP): the person's input ends it. On window in capture and registered here,
// before every shortcut handler that stops the event (e.g. A/X/U for suggestions); not the toast's Undo.
let _aiUndoReset = null;
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, (e) => { if (_aiUndoReset && !e.target?.closest?.('.undo-toast')) _aiUndoReset(); }, true);
}
labelStore.subscribe((change) => {
  if (change.kind !== 'load' && change.kind !== 'clear') saveCurrentAnnotationsIfNeeded();
  // Labels added or changed by any path (adopt, undo/redo, import, …): measure what is missing or stale.
  if (change.kind !== 'remove' && change.kind !== 'clear' && change.kind !== 'touch') scheduleMeasureSweep();
  labelViews.invalidate(...(change.views ?? ALL_LABEL_VIEWS));
  scheduleProjectAutosave();
});

const state = {
  get labels() { return labelStore.labels; },
  /** Recording the labels belong to (see labelStore.entryId) */
  get _labelsEntryId() { return labelStore.entryId; },
  /** @type {Map<string, ReturnType<typeof defaultSetInfo>>} */
  labelSets: new Map(),
  /** ID of the currently active annotation set (new labels are assigned to it) */
  activeSetId: null,
  /** @type {Set<string>} setIds whose labels are hidden from the spectrogram */
  hiddenSetIds: new Set(),
  /** @type {Set<string>} `${setId}|${speciesName}` keys whose labels are hidden */
  hiddenSpeciesKeys: new Set(),
  /** @type {Set<string>} own layers hidden on the spectrogram */
  hiddenLayers: new Set(),
  /** Editable recording metadata for XC upload context */
  xcLabelPool: [],
  recordingMeta: null,
  selected: null,
  selectedLabelId: null,
  sampleRate: 32000,
  activeObjectUrl: null,
  taxonomyLang: 'en_uk',
  /**
   * RecordingEntry id whose annotations are currently loaded into state.labels.
   * null on page load until an entry's annotations have been explicitly loaded.
   * Guards against saving the empty initial state over persisted annotations.
   */
};

function serializeOverlayAnnotations() {
  const anns = player.annotations?.annotations;
  if (!Array.isArray(anns)) return [];
  return anns.map((a) => ({
    id: a.id,
    start: a.start,
    end: a.end,
    species: a.species,
    label: a.label,
    confidence: a.confidence,
    color: a.color,
    scientificName: a.scientificName,
    commonName: a.commonName,
    origin: a.origin,
    author: a.author,
    tags: a.tags || {},
  }));
}

function serializeAudioSource() {
  const active = recordingManager?.getActive?.();
  if (active?.xcId) {
    return { type: 'xeno-canto', xcId: toXcId(active.xcId), name: active.filename || '' };
  }
  if (active?.filename) {
    return { type: 'file', name: active.filename };
  }
  return { type: 'file', name: fileLabel?.textContent || 'Untitled' };
}

function buildProjectSnapshot() {
  return {
    id: PROJECT_AUTOSAVE_ID,
    name: 'Labeling App Autosave',
    createdAt: projectCreatedAt,
    updatedAt: Date.now(),
    audioSource: serializeAudioSource(),
    annotations: serializeOverlayAnnotations(),
    labels: labelsToSave().map((l) => ({ ...l })),   // without suggestions of an open review
    settings: {
      taxonomyLang: state.taxonomyLang,
      activeSetId: state.activeSetId,
      labelSets: [...state.labelSets.values()].map((s) => ({ ...s })),
    },
  };
}

async function saveProjectSnapshotNow() {
  if (projectAutosaver) return;   // the project store replaces the old autosave
  try {
    await projectRuntime.repo.save(buildProjectSnapshot());
  } catch (e) {
    // Non-fatal: autosave should never break the labeling flow.
  }
}

/** Legacy autosave, read back: the storage adapter swallows quota errors. */
async function saveProjectSnapshotVerified() {
  const snapshot = buildProjectSnapshot();
  await projectRuntime.repo.save(snapshot);
  return sameSavedContent(snapshot, await projectRuntime.repo.load(snapshot.id));
}

// ── Project storage: browser project (OPFS) or a project folder (File System Access).
// Recordings, sets and labels survive closing the tab. Replaces sessionStorage
// (RecordingManager), prefs sets and the autosave above; those only serve
// as a one-time migration source (project folder plan).
// Switching the location reloads the page, like "New…" does.
const PROJECT_LOCATION_KEY = 'signavis.project.location.v1';   // 'browser' | 'folder'
const XC_TO_FOLDER_KEY = 'signavis.project.xc-to-folder.v1';
let projectAutosaver = null;
let projectStore = null;
let openCatalogRecordingById = null;   // set once the library is there (Review: open a tile's recording)
let projectKind = 'none';            // 'browser' | 'folder' | 'none'
let projectStatus = '';
// Lite keeps its default project in the app data folder — "browser" would be wrong there
const DEFAULT_PROJECT_NAME = isLite() ? 'Default project' : 'Browser project';
let projectMeta = { id: 'browser-default', name: DEFAULT_PROJECT_NAME, createdAt: '' };
let projectFolderFiles = [];         // audio files found in the folder
let projectScanning = false;
let recentFolderHandle = null;       // remembered folder that still needs a click
let projectLocationPanel = null;
let _projectConflictOpen = false;
const lsGet = (k) => prefs.get(k);
const lsSet = (k, v) => prefs.set(k, v);
const xcToFolder = () => lsGet(XC_TO_FOLDER_KEY) !== '0';

function buildWorkspaceProject() {
  saveCurrentAnnotationsIfNeeded();
  return serializeProject({
    ...recordingManager.snapshot(),
    labelSets: state.labelSets,
    ownSetId: OWN_SOURCE_ID,
    activeSetId: state.activeSetId,
    settings: { taxonomyLang: state.taxonomyLang },
  }, projectMeta);
}

function saveSessionSets(st) {
  if (projectAutosaver) projectAutosaver.schedule();
  else saveSessionSetsLegacy(st);   // no OPFS: old prefs sets
}

/** Copy Xeno-canto downloads into the project folder (on: also the ones already loaded). */
function setXcToFolder(on) {
  lsSet(XC_TO_FOLDER_KEY, on ? '1' : '0');
  renderProjectLocation();
  if (on) copyAllXcToFolder();
}

function renderProjectLocation() {
  projectLocationPanel?.render({
    kind: projectKind,
    label: projectStore?.label || '',
    status: projectStatus,
    folderSupported: isFolderAccessSupported(),
    recentFolder: recentFolderHandle?.name || null,
    xcToFolder: xcToFolder(),
    unadded: projectKind === 'folder' ? filesNotInProject(projectFolderFiles, recordingManager.getAll()) : [],
    scanning: projectScanning,
    lite: isLite(),
  });
  try { recordingExplorer.render(); } catch (e) { /* explorer not created yet */ }
}

async function scanProjectFolder() {
  if (projectKind !== 'folder') return;
  projectScanning = true; renderProjectLocation();
  try { projectFolderFiles = await projectStore.listAudio(); }
  catch (e) { console.warn('[project] folder scan failed', e); projectFolderFiles = []; }
  projectScanning = false; renderProjectLocation();
}

async function handleProjectConflict() {
  if (_projectConflictOpen) return;
  _projectConflictOpen = true;
  projectStatus = 'conflict'; renderProjectLocation();
  const reload = await appConfirm(
    `project.signavis.json in “${projectStore.label}” was changed outside this tab (another program or device).\n\n` +
    'Reload from folder: changes made here since the last save are lost.\n' +
    'Keep mine: keep this version and overwrite the file.',
    { title: 'Project changed elsewhere', okLabel: 'Reload from folder', cancelLabel: 'Keep mine' });
  if (reload) { window.location.reload(); return; }
  await projectStore.acceptExternalChange();
  _projectConflictOpen = false;
  projectAutosaver.flush({ force: true });
}

/** Session state from a stored project (recordings, sets, language). */
function applyWorkspaceProject(project) {
  projectMeta = { id: project.id || projectMeta.id, name: project.name || projectMeta.name, createdAt: project.createdAt };
  const snap = deserializeProject(project);
  forgetBirdboxResults();
  recordingManager.replaceAll(snap.entries, snap.activeId);
  if (snap.labelSets.size) {
    state.labelSets.clear();
    for (const [id, set] of snap.labelSets) state.labelSets.set(id, normalizeSet(set));
  }
  ensureOwnSource(snap.ownSetId);
  setActiveSet(OWN_SOURCE_ID);
  if (snap.settings?.taxonomyLang && taxonomyLangSelect) {
    state.taxonomyLang = snap.settings.taxonomyLang;
    taxonomyLangSelect.value = state.taxonomyLang;
  }
  labelStore.clear();
}

function showReadOnlyBanner() {
  const banner = document.createElement('div');
  banner.className = 'project-readonly-banner';
  banner.setAttribute('role', 'status');
  banner.textContent = 'This project is open in another tab — changes made here are not saved.';
  banner.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:1000;'
    + 'padding:6px 12px;border-radius:6px;font-size:13px;background:#b45309;color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.3)';
  document.body.appendChild(banner);
}

/** Open the stored project location. Returns true when session state was restored from it. */
async function openProject() {
  projectLocationPanel = new ProjectLocationPanel(document.getElementById('projectLocationMount'), {
    onOpenFolder: () => chooseProjectFolder(),
    onReopenRecent: () => reopenRecentFolder(),
    onUseBrowserProject: async () => {
      await flushPage();
      lsSet(PROJECT_LOCATION_KEY, 'browser');
      window.location.reload();
    },
    onToggleXcToFolder: (on) => setXcToFolder(on),
    onAddFiles: (paths) => addFolderFiles(paths),
    onRescan: () => scanProjectFolder(),
  });

  if (isFolderAccessSupported()) {
    const handle = await recentFolder();
    if (handle && lsGet(PROJECT_LOCATION_KEY) === 'folder' && await ensurePermission(handle) === 'granted') {
      projectStore = folderStore(handle);
      projectKind = 'folder';
      projectMeta = { id: projectMeta.id, name: handle.name, createdAt: '' };
    } else {
      recentFolderHandle = handle;
    }
  }
  if (!projectStore) {
    projectStore = await openDefaultProjectStore();
    projectKind = projectStore ? 'browser' : 'none';
  }
  if (!projectStore) { renderProjectLocation(); return false; }  // no OPFS → legacy storage only

  const owner = await acquireTabLock(projectKind === 'folder' ? `signavis-folder:${projectStore.label}` : 'signavis-browser-project');
  projectAutosaver = new ProjectAutosaver({
    store: projectStore,
    build: buildWorkspaceProject,
    onStatus: (status, err) => {
      if (status === 'error' && err instanceof ProjectConflictError) { handleProjectConflict(); return; }
      if (status === 'error') console.warn('[project] save failed', err);
      if (status === 'pending' && projectStatus === 'pending') return;
      projectStatus = status;
      renderProjectLocation();
    },
  });
  recordingManager.disableSessionPersistence();   // sessionStorage was only the migration source
  recordingManager.addEventListener('change', () => { projectAutosaver.schedule(); renderProjectLocation(); });
  recordingManager.addEventListener('activechange', () => projectAutosaver.schedule());
  watchRunsOnOpen();
  if (!owner) {
    projectAutosaver.setReadOnly(true);
    showReadOnlyBanner();
  }
  let project = null;
  try { project = await projectStore.loadProject(); }
  catch (e) {
    console.warn('[project] cannot read project', e);
    if (projectKind === 'folder') {
      await appAlert(`Could not read project.signavis.json in “${projectStore.label}”: ${e?.message || e}\n\nSwitching back to the ${isLite() ? 'default project' : 'browser project'}.`, { title: 'Project could not be read' });
      lsSet(PROJECT_LOCATION_KEY, 'browser');
      window.location.reload();
      return false;
    }
  }
  renderProjectLocation();
  if (projectKind === 'folder') scanProjectFolder();
  if (!project) {
    projectAutosaver.schedule();  // first save = migration of the legacy session state
    return false;
  }
  for (const r of project.recordings) _runsChecked.add(r.id);   // loadProject brought their runs (before applying: that opens one)
  applyWorkspaceProject(project);
  void countLegacyBirdnet(project);
  return true;
}

// ── BirdNET results in the catalog (Lite 2.0 phase 4): project-file sets move on request ──
let _legacyBirdnet = 0;
async function countLegacyBirdnet(project) {
  try { _legacyBirdnet = (await projectStore?.legacyBirdnetSets?.(project) || []).reduce((n, s) => n + s.labels, 0); }
  catch { _legacyBirdnet = 0; }
}

async function migrateBirdnetSets() {
  if (!projectStore?.migrateBirdnetSets) return;
  const project = buildWorkspaceProject();
  const sets = await projectStore.legacyBirdnetSets(project);
  const n = sets.reduce((k, s) => k + s.labels, 0);
  if (!n) return;
  if (!await appConfirm(`Move ${n} BirdNET detection${n === 1 ? '' : 's'} from ${sets.length === 1 ? `the set “${sets[0].name}”` : `${sets.length} sets`} into the catalog? `
    + 'Each set becomes a run; reviews and accepted labels come along. A copy of the project file is kept (project.signavis.json.bak-<date>). The app reloads afterwards.',
    { title: 'Move BirdNET results to the catalog', okLabel: 'Move' })) return;
  await projectAutosaver?.flush();
  projectAutosaver?.setReadOnly(true);   // the old state must not be saved over the moved one
  try {
    await projectStore.migrateBirdnetSets(buildWorkspaceProject());
  } catch (e) {
    projectAutosaver?.setReadOnly(false);
    await appAlert(`Moving the BirdNET results failed: ${e?.message || e}`, { title: 'Move BirdNET results' });
    return;
  }
  await flushPage();
  window.location.reload();
}

// recordings whose runs were looked up (at load or when first opened)
const _runsChecked = new Set();
function watchRunsOnOpen() {
  recordingManager.addEventListener('activechange', () => {
    const entry = recordingManager.getActive();
    if (entry && !_runsChecked.has(entry.id)) void loadFromCatalogOnOpen(entry);
  });
}

/**
 * First open of a recording (e.g. from the view list or the Review space): its own labels and newest
 * run as the catalog holds them. Own labels already in the editor (made before this) stay.
 */
async function loadFromCatalogOnOpen(entry) {
  _runsChecked.add(entry.id);
  if (!projectStore?.reloadFromCatalog) return;
  const [got] = await projectStore.reloadFromCatalog([toProjectRecording(entry)]).catch(() => [null]);
  if (!got || (!got.own?.length && !got.run)) return;
  if (got.run && !state.labelSets.has(got.run.set.id)) state.labelSets.set(got.run.set.id, got.run.set);
  const isRun = (l) => String(l?.setId || '').startsWith('run:');
  const list = labelsOf(entry);
  const have = new Set(list.filter(isOwnLabel).map((l) => String(l.id)));
  const next = [...list.filter((l) => !isRun(l)), ...(got.own ?? []).filter((l) => !have.has(String(l.id))), ...(got.run ? got.run.labels : list.filter(isRun))];
  setLabelsOf(entry, next);
  syncToPlayer();
  relocalizeAllLabels();
}

/** Editor BirdNET results of a catalog project become a run; null when they stay a project set. */
async function storeBirdnetRun(recordingId, labels, meta) {
  if (!meta || !recordingId || !(await projectStore?.catalogActive?.())) return null;
  const entry = recordingManager.getById(recordingId);
  if (!entry) return null;
  try {
    return await projectStore.storeRun({ kind: 'inference', model: meta.model, paramsJson: meta.paramsJson },
      toProjectRecording(entry), labels);
  } catch (e) {
    console.warn('[birdnet] run not stored in the catalog', e);
    return null;
  }
}

// ── Project folder recommendation: once per session while the project lives in the browser.
// "Don't show this again" hides it for good; the Project tab keeps the same offer.
const PROJECT_FOLDER_HINT_KEY = 'signavis.project-folder-hint.dismissed.v1';
const projectFolderModal = document.getElementById('projectFolderModal');
const projectFolderDismiss = document.getElementById('projectFolderDismiss');
function closeProjectFolderModal() {
  if (projectFolderDismiss.checked) lsSet(PROJECT_FOLDER_HINT_KEY, '1');
  projectFolderModalManager.close();
}
const projectFolderModalManager = new ModalManager({
  backdrop: projectFolderModal,
  dialog: projectFolderModal?.querySelector('.app-modal'),
  onClose: closeProjectFolderModal,
});
document.getElementById('projectFolderBrowserBtn').addEventListener('click', closeProjectFolderModal);
document.getElementById('projectFolderChooseBtn').addEventListener('click', () => {
  closeProjectFolderModal();
  if (recentFolderHandle) reopenRecentFolder(); else chooseProjectFolder();
});
function maybeShowProjectFolderModal() {
  if (projectKind !== 'browser' || !isFolderAccessSupported()) return;
  if (isLite()) return;   // Lite's default project already is a folder on disk
  if (lsGet(PROJECT_FOLDER_HINT_KEY) === '1') return;
  try { if (sessionStorage.getItem(PROJECT_FOLDER_HINT_KEY)) return; sessionStorage.setItem(PROJECT_FOLDER_HINT_KEY, '1'); } catch { /* ignore */ }
  if (document.querySelector('.app-modal-backdrop:not([hidden])')) return;   // another dialog is open
  document.querySelectorAll('.daily-tip-backdrop .daily-tip-close').forEach((b) => b.click());   // onboarding wins over the daily tip
  const title = projectFolderModal.querySelector('.pf-option-title');
  title.firstChild.textContent = recentFolderHandle ? `Reopen “${recentFolderHandle.name}” ` : 'Project folder ';
  projectFolderDismiss.checked = false;
  projectFolderModalManager.open();
  setTimeout(() => document.getElementById('projectFolderChooseBtn').focus(), 60);
}

/** Lite: project folder just created around existing recordings; Browse offers them right after the reload. */
const NEW_FOLDER_KEY = 'signavis.lite.new-folder';
/**
 * Pick a folder; a folder without project gets one (current session or empty). Then reload into it.
 * `preset`: a known folder handle (Lite "Open Recent") instead of the picker.
 */
async function chooseProjectFolder(preset = null) {
  let handle = preset;
  if (!handle) {
    try { handle = await pickProjectFolder(); }
    catch (e) { await appAlert(`Could not open the folder: ${e?.message || e}`, { title: 'Folder error' }); return; }
  }
  if (!handle) return;
  if (await ensurePermission(handle, { request: true }) !== 'granted') return;
  const store = folderStore(handle);
  let existing = null;
  try { existing = await store.loadProject(); }
  catch (e) { await appAlert(`“${handle.name}” contains a project.signavis.json that cannot be read: ${e?.message || e}`, { title: 'Project could not be read' }); return; }
  await projectAutosaver?.flush();
  if (!existing) {
    saveCurrentAnnotationsIfNeeded();
    let nFiles = 0;
    try { nFiles = (await store.listAudio()).length; } catch { /* count is only informative */ }
    const found = nFiles
      ? `“${handle.name}” contains ${nFiles} audio file${nFiles === 1 ? '' : 's'}. They stay where they are: nothing is moved or renamed.${isLite() ? '' : ' They appear in the recordings tree.'}`
      : `“${handle.name}” has no audio files yet.`;
    const adds = `The app only adds project.signavis.json (labels)${isLite() ? ', a .signavis folder (catalog)' : ''} and, for Xeno-canto downloads, an xc/ folder.`;
    const n = recordingManager.size;
    let takeOver = false;
    if (n > 0) {
      takeOver = await appConfirm(
        `${found}\n\n${adds}\n\nTake over the ${n} recording${n === 1 ? '' : 's'} open now (with labels; audio is copied into the folder), or start without them?`,
        { title: 'Create project in this folder', okLabel: `Take over ${n} recording${n === 1 ? '' : 's'}`, cancelLabel: 'Start without them' });
    } else if (!await appConfirm(`${found}\n\n${adds}`, { title: 'Create project in this folder', okLabel: 'Create project' })) {
      return;
    }
    const meta = { id: `folder-${Date.now().toString(36)}`, name: handle.name };
    const snap = takeOver
      ? { ...recordingManager.snapshot(), labelSets: state.labelSets, ownSetId: OWN_SOURCE_ID, activeSetId: state.activeSetId }
      : { entries: [], activeId: null, labelSets: new Map(), ownSetId: null, activeSetId: null };
    if (takeOver) snap.entries = await copyEntriesIntoFolder(store, snap.entries);
    try { await store.saveProject(serializeProject({ ...snap, settings: { taxonomyLang: state.taxonomyLang } }, meta)); }
    catch (e) { await appAlert(`Could not write to “${handle.name}”: ${e?.message || e}`, { title: 'Folder error' }); return; }
    if (isLite() && nFiles && !takeOver) { try { sessionStorage.setItem(NEW_FOLDER_KEY, store.rootPath); } catch { /* the empty Browse offers it as well */ } }
  }
  await rememberFolder(handle);
  await flushPage();
  lsSet(PROJECT_LOCATION_KEY, 'folder');
  window.location.reload();
}

/**
 * Free project path for a local file: an equal file (same name + size) already in the folder is reused,
 * otherwise audio/<name>, audio/<name> (2), …
 */
async function folderPathForFile(store, file, folderFiles = []) {
  const same = folderFiles.find((f) => f.path.split('/').pop() === file.name && f.size === file.size);
  if (same) return { path: same.path, exists: true };
  const dot = file.name.lastIndexOf('.');
  const stem = dot > 0 ? file.name.slice(0, dot) : file.name, ext = dot > 0 ? file.name.slice(dot) : '';
  for (let i = 1; ; i++) {
    const path = `audio/${i === 1 ? file.name : `${stem} (${i})${ext}`}`;
    const there = await store.readAudio(path);
    if (!there) return { path, exists: false };
    if (there.size === file.size) return { path, exists: true };
  }
}

/** Copy a local file into the project folder (unless it is already there). Returns its project path. */
async function copyFileIntoFolder(store, file, folderFiles = []) {
  const { path, exists } = await folderPathForFile(store, file, folderFiles);
  if (!exists) await store.writeAudio(path, await file.arrayBuffer());
  return path;
}

/**
 * "Take over" into a new project folder: session files (blob URLs, still alive before the reload) are copied
 * to audio/, XC downloads to xc/ (when switched on). Entries that cannot be copied stay as they are.
 */
async function copyEntriesIntoFolder(store, entries) {
  let folderFiles = [];
  try { folderFiles = await store.listAudio(); } catch { /* empty */ }
  const out = [];
  for (const [i, entry] of entries.entries()) {
    const e = { ...entry };
    selectionMeta.textContent = `Copying recordings into “${store.label}” (${i + 1}/${entries.length})…`;
    try {
      if (!e.path && e.xcId && e.source === 'xc' && xcToFolder()) {
        const audio = await xcPanel.fetchAudio(e.xcId);
        await store.writeAudio(xcRecordingPath(e.xcId), audio.buffer);
        const meta = e.xcRecordingMeta || { id: toXcId(e.xcId), url: `https://xeno-canto.org/${xcNumber(e.xcId)}` };
        await store.writeText(xcMetaPath(e.xcId), JSON.stringify(meta, null, 2) + '\n');
        e.path = xcRecordingPath(e.xcId);
      } else if (!e.path && typeof e.audioUrl === 'string' && e.audioUrl.startsWith('blob:')) {
        const blob = await (await fetch(e.audioUrl)).blob();
        const file = new File([blob], e.filename || 'recording.wav', { type: blob.type });
        e.path = await copyFileIntoFolder(store, file, folderFiles);
        e.source = 'file';
      }
    } catch (err) {
      console.warn('[project] could not copy recording into folder', e.filename, err);
    }
    out.push(e);
  }
  selectionMeta.textContent = '';
  return out;
}

/** Folder project: a picked local file is copied to audio/ (or matched in the folder) so it survives a reload. */
async function keepFileInProjectFolder(entry, file) {
  if (projectKind !== 'folder' || projectAutosaver?.readOnly || !entry || entry.path) return;
  try {
    const path = await copyFileIntoFolder(projectStore, file, projectFolderFiles);
    recordingManager.update(entry.id, { path, source: 'file' });
    if (!projectFolderFiles.some((f) => f.path === path)) {
      projectFolderFiles = [...projectFolderFiles, { path, size: file.size, lastModified: Date.now() }];
    }
    selectionMeta.textContent = `${file.name} is kept in the project folder (${path})`;
    renderProjectLocation();
  } catch (e) {
    console.warn('[project] could not copy file into folder', e);
    selectionMeta.textContent = `Could not copy ${file.name} into the project folder — it is kept for this session only`;
  }
}

/** Before the page goes: store Review decisions still waiting, then the project and the panel layouts. */
async function flushPage() {
  await _reviewView?.drain();
  await projectAutosaver?.flush();
  await spaces?.flush();
}

async function reopenRecentFolder() {
  if (!recentFolderHandle) return;
  const perm = await ensurePermission(recentFolderHandle, { request: true });
  if (perm !== 'granted') return;
  await flushPage();
  lsSet(PROJECT_LOCATION_KEY, 'folder');
  window.location.reload();
}

/**
 * BirdNET over a folder: open each recording in turn and run the BirdNET panel on it
 * (same settings, geo filter from each recording's context). Unopened files are kept (pinned)
 * because they get labels. Stop = click the status toast.
 */
let _folderBirdnetStop = null;
async function runBirdnetOnFolder({ entries, paths }) {
  if (_folderBirdnetStop) { _folderBirdnetStop(); return; }
  const total = entries.length + paths.length;
  if (!total || !await appConfirm(`Run BirdNET on ${total} recording${total === 1 ? '' : 's'}? Each one is opened and analyzed in turn with the settings of the BirdNET tab.`, { title: 'Run BirdNET', okLabel: 'Run' })) return;
  let stopped = false;
  _folderBirdnetStop = () => { stopped = true; };
  const todo = [...entries];
  for (const path of paths) {
    const existing = recordingManager.getAll().find((e) => e.path === path);
    todo.push(existing || recordingManager.add(folderFileEntry(path)));
  }
  let done = 0;
  let failed = false;
  // Another BirdNET run (key b, phone UI) may be going: wait for it, analyze() would skip
  const birdnetIdle = async () => {
    while (!stopped && !birdnetPanel.canAnalyze) await new Promise((r) => setTimeout(r, 150));
  };
  // Open the entry and wait until the player has decoded it ('ready' may come later); returns its buffer
  const openDecoded = async (entry) => {
    const before = player._state?.audioBuffer || null;
    const wasActive = recordingManager.activeId === entry.id;
    if (!wasActive) await activateRecordingEntry(entry);
    const t0 = Date.now();
    while (!stopped && Date.now() - t0 < 120000) {
      const buf = player._state?.audioBuffer;
      if (buf && (wasActive || buf !== before)) return buf;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  };
  try {
    for (const entry of todo) {
      // The user may switch recordings while we wait for a foreign run: open the entry again then
      for (let attempt = 0; attempt < 3 && !stopped; attempt++) {
        await birdnetIdle();
        if (stopped) break;
        selectionMeta.textContent = `BirdNET ${done + 1}/${todo.length}: ${entry.filename || toXcId(entry.xcId) || ''} — click "Run BirdNET" again to stop`;
        const buf = await openDecoded(entry);
        if (stopped || !buf) break;
        await birdnetIdle();
        if (stopped) break;
        if (recordingManager.activeId !== entry.id || player._state?.audioBuffer !== buf) continue;
        // Only an analyzed recording counts; a failed run (no model, error) stops the folder run
        if (await birdnetPanel.analyze()) {
          recordingManager.update(entry.id, { pinned: true });
          done++;
        } else failed = true;
        break;
      }
      if (stopped || failed) break;
    }
  } finally {
    _folderBirdnetStop = null;
    selectionMeta.textContent = failed
      ? `BirdNET failed after ${done} of ${todo.length} recordings: ${birdnetPanel.statusEl?.textContent || ''}`
      : stopped
        ? `BirdNET stopped after ${done} of ${todo.length} recordings`
        : `BirdNET done for ${done} of ${todo.length} recordings`;
    renderProjectLocation();
  }
}

async function addFolderFiles(paths) {
  const added = [];
  for (const path of paths) {
    if (recordingManager.getAll().some((e) => e.path === path)) continue;
    // pinned false: kept in the project once it has a label or "+" is clicked (workspaceProject.keepRecording)
    added.push(recordingManager.add(folderFileEntry(path, { pinned: false })));
  }
  renderProjectLocation();
  if (added.length === 1) await activateRecordingEntry(added[0]);
}

/** Folder recordings: read the audio file from the project folder into a blob URL. */
const fileReplacements = new FileReplacements();
async function resolveProjectAudio(entry) {
  // Lite: a local file outside the project, remembered by its absolute path.
  if (isLite() && entry?.filePath && !entry.path && !entry.audioUrl) {
    try {
      const file = await fileReplacements.read(() => readAudioPath(entry.filePath));
      if (file) recordingManager.update(entry.id, { audioUrl: URL.createObjectURL(file), isBlobUrl: true });
      else selectionMeta.textContent = `File not found: ${entry.filePath}`;
    } catch (e) {
      selectionMeta.textContent = `Could not read ${entry.filePath}: ${e?.message || e}`;
    }
    return;
  }
  if (!projectStore || !entry?.path) return;
  if (entry.audioUrl?.startsWith('blob:')) return;
  const file = await fileReplacements.read(() => projectStore.readAudio(entry.path));
  if (!file) {
    if (entry.source !== 'xc') selectionMeta.textContent = `File missing in project folder: ${entry.path}`;
    return;
  }
  recordingManager.update(entry.id, { audioUrl: URL.createObjectURL(file), isBlobUrl: true });
}

/** After switching "XC downloads in folder" on: copy the XC recordings already in the project. */
async function copyAllXcToFolder() {
  const todo = recordingManager.getAll().filter((e) => e.source === 'xc' && e.xcId && !e.path);
  for (const [i, entry] of todo.entries()) {
    selectionMeta.textContent = `Copying ${toXcId(entry.xcId)} to the project folder (${i + 1}/${todo.length})…`;
    await persistXcToFolder(entry);
  }
  if (todo.length) selectionMeta.textContent = `${todo.length} XC recording${todo.length === 1 ? '' : 's'} copied to xc/`;
  renderProjectLocation();
}

// ── Raven selection tables (one per audio file) ──────────────────
const ravenExport = createRavenExport(appCtx);

/** Copy an XC download (from the audio cache) into the folder: xc/XC123.mp3 + .json metadata. */
async function persistXcToFolder(entry) {
  if (projectKind !== 'folder' || !xcToFolder() || projectAutosaver?.readOnly) return;
  if (!entry?.xcId || entry.path || entry.source !== 'xc') return;
  try {
    const audio = await xcPanel.fetchAudio(entry.xcId);   // cache hit right after loading
    const path = xcRecordingPath(entry.xcId);
    await projectStore.writeAudio(path, audio.buffer);
    const meta = entry.xcRecordingMeta || {
      id: toXcId(entry.xcId), url: `https://xeno-canto.org/${xcNumber(entry.xcId)}`,
      note: 'Full metadata (license, recordist) needs an XC API key; see the URL.',
    };
    await projectStore.writeText(xcMetaPath(entry.xcId), JSON.stringify(meta, null, 2) + '\n');
    recordingManager.update(entry.id, { path });
    if (!projectFolderFiles.some((f) => f.path === path)) {
      projectFolderFiles = [...projectFolderFiles, { path, size: audio.buffer.byteLength, lastModified: Date.now() }];
    }
    projectAutosaver?.schedule();
  } catch (e) {
    console.warn('[project] could not save XC audio to folder', e);
  }
}

function scheduleProjectAutosave() {
  projectAutosaver?.schedule();
  clearTimeout(_projectAutosaveTimer);
  _projectAutosaveTimer = setTimeout(() => {
    saveProjectSnapshotNow();
  }, 250);
}

async function restoreProjectSnapshotIfPossible() {
  try {
    const params = new URLSearchParams(window.location.search || '');
    const hasExternalLoad =
      params.has('xc') || params.has('XC') || params.has('xcid') || params.has('XCID');
    if (hasExternalLoad) return;

    const project = await projectRuntime.repo.load(PROJECT_AUTOSAVE_ID);
    if (!project) return;

    projectCreatedAt = Number(project.createdAt) || Date.now();

    if (project.settings?.taxonomyLang && taxonomyLangSelect) {
      state.taxonomyLang = project.settings.taxonomyLang;
      taxonomyLangSelect.value = state.taxonomyLang;
    }

    if (Array.isArray(project.settings?.labelSets) && project.settings.labelSets.length) {
      state.labelSets.clear();
      for (const s of project.settings.labelSets) {
        if (s?.id) state.labelSets.set(s.id, normalizeSet(s));
      }
      ensureOwnSource(project.settings?.activeSetId || null);
    }

    if (Array.isArray(project.labels) && project.labels.length) {
      labelStore.load(dedupeLabels(project.labels.map((l) => ({ ...l }))), recordingManager?.activeId || null);
      syncActiveSimilar();   // a suggestion stays unlocked only while its review is open
      ensureOwnSource();
      selectionMeta.textContent = `Restored autosave (${projectRuntime.backend})`;
    }

    if (project.settings?.activeSetId) {
      state.activeSetId = project.settings.activeSetId;
    }
  } catch (e) {
    // Ignore malformed autosave content.
  }
}

// Old multi-file/standalone mode is gone: a session always holds 1…n recordings.
migrateSessionState(state);

// ── Label set CRUD ────────────────────────────────────────────────
function _genSetId() { return 'set_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7); }

/** Set the active annotation set ID. With single-set model, this is called once on init. */
function setActiveSet(id) {
  state.activeSetId = id || null;
}

function createLabelSet(partial = {}, { silent = false } = {}) {
  const set = normalizeSet(defaultSetInfo({ id: _genSetId(), ...partial }));
  if (!set.id) set.id = _genSetId();
  state.labelSets.set(set.id, set);
  if (!silent) {
    syncToPlayer();
    xcPanel._rebuildSetSection?.();
    try { saveSessionSets(state); } catch (e) { /* ignore */ }
  }
  return set;
}

function renameLabelSet(id, newName) {
  // Route name changes through the central updateSet path so all
  // dependent UI (label list, XC panel, recording explorer, props)
  // is notified and persistence happens via the debounced updateSet.
  // Imported sets keep `name` (XC re-import matches by it) and get a display name.
  const s = state.labelSets.get(id);
  if (s && id !== OWN_SOURCE_ID && (s.origin || 'manual') !== 'manual') updateSet(id, { displayName: newName });
  else updateSet(id, { name: newName });
}

/**
 * Remove a set's labels from the recording on screen or from all recordings, with Undo.
 * Other sets disappear from the registry once no recording uses them; the own set stays
 * (it is the upload set) and only loses its labels.
 */
function removeLabelSet(id, where = 'all') {
  const s = state.labelSets.get(id);
  const own = id === OWN_SOURCE_ID;
  const name = setDisplayName(s, own ? 'My labels' : 'set');
  const undo = snapshotLabels();   // saves the recording on screen first
  const activeId = recordingManager.activeId || null;
  const r = takeOutSetLabels(id, where, OWN_SOURCE_ID, labelStore, recordingManager);
  if (!own && !r.usedElsewhere) {
    // Call-box detectors keep their raw rows to re-fuse on slider changes: drop them with the set
    if (isBoxOrigin(s?.origin)) forgetBirdboxResults(undefined, s.origin);
    state.labelSets.delete(id);
    state.hiddenSetIds?.delete(id);
    if (state.activeSetId === id) state.activeSetId = null;
  } else if (isBoxOrigin(s?.origin) && activeId) forgetBirdboxResults(activeId, s.origin);
  if (own) touchOwnSet(OWN_SOURCE_ID);
  saveSessionSets(state);
  syncToPlayer();
  recordingExplorer.render();
  xcPanel._rebuildSetSection?.();
  const scope = where === 'recording' ? ' from this recording' : '';
  const what = own ? `Cleared ${r.removed} of my labels${scope}` : `Removed "${name}"${scope} (${r.removed} label${r.removed === 1 ? '' : 's'})`;
  showUndoToast(what, undo);
}

/** Show/hide one set on the spectrogram (both tabs). */
function setSetHidden(id, hide) {
  if (hide) state.hiddenSetIds.add(id);
  else state.hiddenSetIds.delete(id);
  labelList.setHiddenSets(state.hiddenSetIds);
  syncToPlayer();
  recordingExplorer.render();
}

/** "Show only this set" — again: show all. */
function toggleSoloSet(id) {
  state.hiddenSetIds = soloHidden(state.hiddenSetIds, [...state.labelSets.keys()], id);
  labelList.setHiddenSets(state.hiddenSetIds);
  syncToPlayer();
  recordingExplorer.render();
}
function toggleLockSet(id, lock) {
  const s = state.labelSets.get(id);
  if (!s) return;
  s.locked = lock ?? !s.locked;
  _pushLockedIds(_computeLockedIds());
  saveSessionSets(state);
  labelViews.invalidate('list');
  recordingExplorer.render();
}
const isSetSolo = (id) => isSoloSet(state.hiddenSetIds, [...state.labelSets.keys()], id);

/** Recordings with labels of a set (the one on screen counted from the live labels). */
function setRecordingCount(id) {
  const activeId = recordingManager.activeId;
  const inSet = (l) => (l?.setId || OWN_SOURCE_ID) === id;
  let n = 0;
  for (const e of recordingManager.getAll()) {
    if (labelsOf(e).some(inSet)) n++;
  }
  if (!activeId && state.labels.some(inSet)) n++;
  return n;
}

function assignLabelToSet(labelId, setId) {
  const lbl = state.labels.find((l) => l.id === labelId);
  if (!lbl) return;
  // Move all occurrences of the same species from the same source set together,
  // so the species group doesn't appear split across two sets.
  const sourceSetId = lbl.setId ?? null;
  const speciesName = lbl.label || null;
  const siblings = speciesName
    ? state.labels.filter(l => l.label === speciesName && (l.setId ?? null) === sourceSetId)
    : [lbl];
  for (const l of siblings) l.setId = setId || null;
  syncToPlayer();
}

function convertSetToManual(setId) {
  const s = state.labelSets.get(setId);
  if (s) { s.origin = 'manual'; updateSet(setId, {}); }
}

/**
 * Note a change to own labels or the upload metadata: re-run the local check.
 * Changes after an upload show up in the Upload tab ("changed" snapshot).
 */
function touchOwnSet(setId) {
  const s = state.labelSets.get(setId);
  if (!isOwnSet(s)) return;
  scheduleOwnSetStatus();
}

// Re-check the own set like XC's "Verify" (debounced): no errors → 'ready', else 'draft'.
let _setStatusTimer = null;
function scheduleOwnSetStatus() {
  clearTimeout(_setStatusTimer);
  _setStatusTimer = setTimeout(() => {
    const s = state.labelSets.get(OWN_SOURCE_ID);
    if (!s) return;
    try {
      const payload = xcPanel.buildAnnotationSetPayload(collectSetLabels(), state.labelSets);
      setStatusFromValidation(s, validateAnnotaPayload(payload));
    } catch (e) { /* keep previous status */ }
    try { saveSessionSets(state); } catch (e) { /* ignore */ }
    try { recordingExplorer.render(); } catch (e) { /* not ready yet */ }
    refreshUploadChecklist();
  }, 400);
}

// Origin of the picked call-box model. The recording list counts labels to copy while the page is
// still being set up, before birdboxPanel exists.
let callBoxOrigin = savedCallBoxModel().origin;

/** Label template (top bar) for copies of detections: species for unnamed call boxes, tags. */
function adoptTemplate() {
  try { return player.getSpeciesBarSelection?.() || null; } catch { return null; }
}

/** Sources for adoptLabels(): detections get their call box / species (adopt-detection.ts), copies already made are left out. */
function adoptSources(labels, all, mode) {
  const template = adoptTemplate();
  const sources = labels.flatMap((l) => adoptionPlan(l, all, { mode, template, boxOrigin: callBoxOrigin }).sources);
  return withoutKnownBoxes(labelsToAdopt(sources, all, OWN_SOURCE_ID), all, OWN_SOURCE_ID);
}

/**
 * Copy a single imported label into the own labels (✓ in the label list / on the box).
 * A BirdNET detection becomes its best call box not copied yet (`mode: 'all'`: every
 * box in its window); a call box gets the species of the BirdNET detection around it.
 */
/** `batch`: part of a larger adoption — no own undo step, toast or prompt; returns the number of copies. */
function adoptOneLabel(labelId, { mode = 'best', batch = false } = {}) {
  const lbl = state.labels.find((l) => l.id === labelId);
  if (!lbl || !OWN_SOURCE_ID || lbl.setId === OWN_SOURCE_ID) return 0;
  const plan = adoptionPlan(lbl, state.labels, { mode, template: adoptTemplate(), boxOrigin: callBoxOrigin });
  // Boxes not copied yet, best first: every further ✓ takes the next one
  const open = adoptSources([lbl], state.labels, 'all');
  const todo = mode === 'all' ? open : open.slice(0, 1);
  if (!todo.length) { if (!batch) selectionMeta.textContent = 'This label is already in my labels'; return 0; }
  const more = mode === 'best' && open.length > 1
    ? { label: `Also the other ${open.length - 1}`, run: () => adoptOneLabel(labelId, { mode: 'all' }) } : null;
  const undo = batch ? null : snapshotLabels();
  const copies = adoptLabels(todo, OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets));
  labelStore.add(copies);
  // A copied similar-call suggestion is done: drop it from the suggestions and the review
  if (lbl.origin === SIMILAR_ORIGIN) {
    feedSimilarDecisions([lbl.id], true);
    // Its correction counts only within its own review (an earlier group's box may still be on screen)
    const d = similarReview.has(lbl.id) ? correctionOf(lbl) : null;
    if (d) _similarCorrections.push(d);
    labelStore.remove(lbl.id);
    if (d) spreadSimilarCorrections();
    similarReview.retain(new Set(state.labels.filter((l) => l.origin === SIMILAR_ORIGIN).map((l) => l.id)), { decided: true });
  }
  touchOwnSet(OWN_SOURCE_ID);
  const n = copies.length;
  if (batch) return n;
  selectionMeta.textContent = `Converted into ${n === 1 ? 'my label' : `${n} of my labels`}`;
  // The detection is gone from view (converted); undo brings it back
  showUndoToast(mode === 'all' || n > 1 ? `Converted into ${n} call box${n === 1 ? '' : 'es'} as ${lbl.label}`
    : plan.candidates > 1 ? `Converted 1 of ${plan.candidates} call boxes as ${lbl.label}` : `Converted ${lbl.label} into my label`,
    undo, more ? { action: more }
      // a window without call box: offer to put the label over the call
      : (n === 1 && isFullBandOwn(copies[0])) ? { action: { label: 'Fit to call', run: () => fitLabelToCall(copies[0].id, { undo }) } }
      : undefined);
  // A call box nobody could name: ask right away
  if (plan.needsName) { labelViews.flush(); player.spectrogramLabels?._renameSpectrogramLabelPrompt?.(copies[0].id); }
  return n;
}

/** A label of my own without frequency bounds (e.g. a converted BirdNET window). */
function isFullBandOwn(lbl) {
  // converted BirdNET windows saved before 'fullBand' existed have no flag (see _playerLabels)
  return !!lbl && lbl.setId === OWN_SOURCE_ID
    && (lbl.fullBand === true || (lbl.fullBand === undefined && lbl.adoptedFrom?.origin === 'BirdNET' && !lbl.adoptedFrom.box));
}

/**
 * Fit a full-band label to the strongest call in its time window (signal, snapToCall.ts fitToCall).
 * One undo step; without a clear call the label stays as it is.
 */
function fitLabelToCall(id, { undo = snapshotLabels(), toast = true } = {}) {
  const lbl = state.labels.find((l) => l.id === id);
  if (!isFullBandOwn(lbl)) return false;
  const mid = (lbl.start + lbl.end) / 2, half = (lbl.end - lbl.start) / 2 + 0.25;
  const patch = player.computeSnapPatch?.(mid, half) ?? null;
  if (!patch) { selectionMeta.textContent = 'Fit to call: audio analysis not ready yet'; return false; }
  const r = fitToCall(patch, { start: lbl.start, end: lbl.end });
  if (!r.ok) { selectionMeta.textContent = 'Fit to call: no clear call in this label'; return false; }
  labelStore.patch(id, { start: r.box.start, end: r.box.end, freqMin: r.box.freqMin, freqMax: r.box.freqMax, fullBand: false });
  touchOwnSet(OWN_SOURCE_ID);
  // the call can lie anywhere in a long window: show and select the label where it is now
  selectLabel(id);
  selectionMeta.textContent = `Fitted ${lbl.label} to the call`;
  if (toast) showUndoToast(`Fitted ${lbl.label} to the call`, undo);
  return true;
}

function adoptSetLabels(setId) {
  if (!OWN_SOURCE_ID || setId === OWN_SOURCE_ID) return;
  saveCurrentAnnotationsIfNeeded();
  let total = 0, found = 0;
  for (const entry of recordingManager.getAll()) {
    const all = labelsOf(entry);
    const inSet = all.filter((l) => l.setId === setId);
    found += inSet.length;
    const src = adoptSources(inSet, all, 'all');   // already copied ones are skipped
    if (!src.length) continue;
    const copies = adoptLabels(src, OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets));
    total += copies.length;
    setLabelsOf(entry, [...all, ...copies]);
  }
  if (!recordingManager.activeId) {
    const inSet = state.labels.filter((l) => l.setId === setId);
    found += inSet.length;
    const copies = adoptLabels(adoptSources(inSet, state.labels, 'all'), OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets));
    total += copies.length;
    labelStore.add(copies);
  }
  if (!total) {
    if (found) selectionMeta.textContent = 'These labels are already in my labels';
    return 0;
  }
  touchOwnSet(OWN_SOURCE_ID);
  syncToPlayer();
  saveCurrentAnnotationsIfNeeded();
  selectionMeta.textContent = `Copied ${total} label${total === 1 ? '' : 's'} into my labels`;
  return total;
}

// ── Central set update — call whenever any set field changes ──────
// Debounced so fast typing doesn't re-render on every keystroke.
let _setRenderTimer = null;
function updateSet(setId, updates) {
  const s = state.labelSets.get(setId);
  if (!s) return;
  Object.assign(s, updates);
  if (Object.keys(updates || {}).length) touchOwnSet(setId);
  saveSetProfile(s);
  clearTimeout(_setRenderTimer);
  _setRenderTimer = setTimeout(() => {
    syncToPlayer();                                      // incl. set header name/license in label list
    xcPanel._rebuildSetSection?.();                      // set form in XC tab
    // Ensure the recording explorer header updates live when a set field changes
    try { recordingExplorer?.render?.(); } catch (e) {}
    const displayed = propsPanel.displayedLabel;
    if (displayed) propsPanel.refreshLabel(displayed);  // set section in Properties tab
    saveSessionSets(state);
  }, 300);
}

// Persist labeler-profile fields (creator, license, …) from manual sets
const PROFILE_FIELDS = ['creator', 'creatorId', 'license', 'owner'];
const PROFILE_KEY = 'audio-workbench.labeler-profile.v1';
function saveSetProfile(s) {
  if (s.origin !== 'manual') return;
  const prev = prefs.json(PROFILE_KEY, {});
  if (typeof prev !== 'object') return;
  let changed = false;
  for (const k of PROFILE_FIELDS) {
    if (s[k] != null && s[k] !== '') { prev[k] = s[k]; changed = true; }
  }
  if (changed) prefs.setJson(PROFILE_KEY, prev);
}
function loadSetProfile() {
  return prefs.json(PROFILE_KEY, {});
}

// Persist/restore session sets — delegated to src/app/session-sets.ts

// No local last-click tracking needed; clear/add highlight by querying overlay.

// ── Annotator profile ─────────────────────────────────────────────
const annotatorProfile = new AnnotatorProfile();

// ── Xeno-canto panel ──────────────────────────────────────────────
/** XC ID of the currently loaded recording (survives failed label import). */
let currentXcId = null;

const xcPanel = new XenoCantoPanel({
  keyInput:              document.getElementById('xcApiKeyInput'),
  saveBtn:               document.getElementById('xcApiSaveBtn'),
  setContainerEl:        document.getElementById('xcSetContainer'),
  authorContainerEl:     document.getElementById('xcAuthorContainer'),
  onboardingBannerEl:    document.getElementById('xcOnboardingBanner'),
  uploadBtn:             document.getElementById('xcUploadBtn'),
  exportSetBtn:          document.getElementById('xcExportSetBtn'),
  statusEl:              document.getElementById('xcStatus'),
  annotatorProfile,
  getLabelSets:          () => state.labelSets,
  onSetChange:           (setId, updates) => updateSet(setId, updates),
  onCreateSet:           (partial) => createLabelSet(partial),
  getUploadBlockReason:  () => uploadBlockReason(),
});

xcPanel.onKeyChange = () => {
  updateXcKeyIndicator();
  refreshUploadChecklist();
  applyTagVocabulary();
  xcUpload?.setUploadEnabled(!!xcPanel.apiKey);
};

// ── Recording Manager + Session Set ─────────────────────────────
const recordingManager = new RecordingManager();

// One own (editable) annotation set for the whole session — shared across all recordings,
// new labels land there. Imported XC/BirdNET sets are separate and locked.
function createOwnSet({ silent = false } = {}) {
  const _sp = loadSetProfile();
  return createLabelSet({
    id: OWN_SOURCE_ID,
    name: annotatorProfile.name ? `${annotatorProfile.name}'s Annotations` : 'My Annotations',
    origin: 'manual',
    creator:   _sp.creator   || annotatorProfile.name      || '',
    creatorId: _sp.creatorId || annotatorProfile.xcUsername || '',
    license:   _sp.license   || annotatorProfile.license   || '',
    owner:     _sp.owner     || annotatorProfile.owner     || '',
  }, { silent });
}
/**
 * Own labels live in the fixed source OWN_SOURCE_ID (no own set to create or pick).
 * Migrates older data: own set → own source, further own sets → layers (see label-sources.ts).
 */
function ensureOwnSource(preferredId = null) {
  let entries = [];
  try { entries = recordingManager.getAll(); } catch { /* manager not created yet */ }
  const lists = [state.labels, ...entries.map((e) => e.annotations || [])];
  const changed = migrateToOwnSource(state.labelSets, lists, { preferredId, create: () => createOwnSet({ silent: true }) });
  if (changed) for (const e of entries) recordingManager.update(e.id, {});
  return OWN_SOURCE_ID;
}
ensureOwnSource(); // UI not ready yet — skip syncToPlayer
setActiveSet(OWN_SOURCE_ID);

/** Pages Analyse, Soundscape and Deliver (app/lite/workbench.ts). */
let workbench = null;
/**
 * Switch the player to a different RecordingEntry.
 * Saves current labels, loads the new entry's audio, restores its labels.
 */
async function activateRecordingEntry(entry) {
  // Loading takes a while, and another recording may be opened meanwhile: that one is shown then,
  // and this call ends without touching anything (its labels are with its entry).
  const epoch = ++_activations;
  const outdated = () => epoch !== _activations;
  player._state?.dropPendingLoad?.();
  leaveHome();
  xcProgressDone();   // of a download this one overtakes
  closeSimilarReview();
  try { groupReview.close(); } catch { /* before the overview exists */ }
  // 1. Save current labels into the leaving entry (guarded helper avoids
  //    accidental overwrites on page reload and handles edge-cases).
  saveCurrentAnnotationsIfNeeded();

  // 2. Reset per-recording state (keep labelSets — session set + imported XC sets persist)
  labelStore.clear();
  state.xcLabelPool = [];
  state.recordingMeta = entry.xcRecordingMeta || null;
  // Use the stored sample rate for this recording immediately so any UI reads
  // before player.on('ready') fires still see the correct value.
  state.sampleRate = entry.sampleRate || 0;
  state.selected = null;
  selectionMeta.textContent = '';
  currentXcId = entry.xcId || null;
  xcPanel._activeSetId = OWN_SOURCE_ID;
  setActiveSet(OWN_SOURCE_ID);
  // Revoke any previous blob object URL
  if (state.activeObjectUrl) {
    try { URL.revokeObjectURL(state.activeObjectUrl); } catch {}
    state.activeObjectUrl = null;
  }

  // 3. Mark new entry as active
  recordingManager.setActive(entry.id);
  workbench?.recordingChanged();   // what was found in the one before must not be kept in this one

  // 4. Load audio
  let _audioFailed = false, _audioThere = false;
  try { await resolveProjectAudio(entry); }
  catch (e) {
    if (outdated()) return false;
    _audioFailed = true;
    player.hideLoadingOverlay();
    selectionMeta.textContent = `Could not load audio: ${e?.message || e}`;
    showLoadError(e?.message || e);
  }
  if (outdated()) return false;
  if (!entry.audioUrl && !entry.xcId) player.hideLoadingOverlay();   // of the one opened before
  if (!_audioFailed && (entry.audioUrl || entry.xcId)) {
    try {
      // Local files linked to an XC number keep playing their own audio
      if (entry.xcId && (!entry.audioUrl || /xeno-canto\.org/i.test(entry.audioUrl))) {
        // Re-fetch through xcPanel so the CORS proxy is used
        const _go = await checkXcDuration(entry.xcId);
        if (outdated()) return false;
        if (!_go) { player.unload(); return; }
        const _xcp1 = makeXcProgress(entry.xcId);
        const audio = await xcPanel.fetchAudio(entry.xcId, _xcp1.onStatus, _xcp1.onProgress);
        if (outdated()) return false;
        _xcp1.decoding(audio.buffer.byteLength);
        const blob = new Blob([audio.buffer], { type: 'audio/mpeg' });
        _lastAudioUrl = URL.createObjectURL(blob);
        await player.loadFile(new File([blob], entry.filename, { type: 'audio/mpeg' }));
      } else {
        // Blob URL (local file) — same origin, no CORS issue
        _lastAudioUrl = entry.audioUrl?.startsWith('blob:') ? entry.audioUrl : null;
        player.showLoadingOverlay('Loading…');
        if (_lastAudioUrl) {
          // As a File with its name, so a start time in the file name is found again.
          const blob = await (await fetch(entry.audioUrl)).blob();
          if (outdated()) return false;
          await player.loadFile(new File([blob], (entry.filename || 'audio').split('/').pop(), { type: blob.type }));
        } else {
          await player.loadUrl(entry.audioUrl);
        }
      }
      _audioThere = true;
    } catch (e) {
      if (outdated()) return false;
      _audioFailed = true;
      xcProgressDone();
      player.hideLoadingOverlay();
      if (e?.code === 'XC_NOT_FOUND') showXcError(e);
      else {
        selectionMeta.textContent = `Could not load audio: ${e?.message || e}`;
        showLoadError(e?.message || e);
      }
    }
  }
  if (outdated()) return false;
  // Its labels must not meet the audio of the recording before: they would be measured on it.
  if (!_audioThere) player.unload();
  // Keep the status bar's load error visible instead of the plain filename.
  if (!_audioFailed) fileLabel.textContent = entry.filename;

  // 5. Restore annotations — mark state.labels as belonging to this entry
  labelStore.load((entry.annotations || []).map(a => ({ ...a })), entry.id);
  syncActiveSimilar();
  relocalizeAllLabels();

  // 6. Update all per-recording displays
  if (entry.xcId) {
    xcPanel.xcId = entry.xcId;
    xcPanel.recordingMeta = entry.xcRecordingMeta || null;
    xcPanel._updateUploadState?.();
    updateUrlXcId(entry.xcId);

    // Restore species bar and background species from stored XC metadata
    const meta = entry.xcRecordingMeta;
    const gen = meta?.gen || '';
    const sp  = meta?.sp  || '';
    const en  = meta?.en  || '';
    const isSoundscape = gen.toLowerCase() === 'sonus';
    if (!isSoundscape && en) {
      const sciName = (gen && sp) ? `${gen} ${sp}`.trim() : '';
      const localizedName = localizeSpeciesName(sciName, en);
      player.setSpeciesBar(localizedName, { scientificName: sciName });
    } else {
      player.setSpeciesBar('', {});
    }
    const also = meta?.also;
    player.setBackgroundSpecies(Array.isArray(also) ? also : []);
    birdnetPanel.setLocationFromMeta(meta);
    propsPanel.refreshSeason();
  } else {
    updateUrlXcId(null);
    player.setSpeciesBar('', {});
    player.setBackgroundSpecies([]);
    birdnetPanel.setLocationFromMeta(null);
    propsPanel.refreshSeason();
  }
  xcPanel._rebuildSetSection?.();
  try { renderRecordingContext(); } catch (e) { /* not initialized yet */ }
  try { applyTagVocabulary(); } catch (e) { /* not initialized yet */ }
  const _entryMeta = entry.xcRecordingMeta;
  const _entryGen  = _entryMeta?.gen || '';
  const _entryEn   = _entryMeta?.en  || '';
  const _isSoundscape = _entryGen.toLowerCase() === 'sonus';
  propsPanel.setRecordingMeta(state.recordingMeta, {
    source: toXcId(entry.xcId) || '',
    sampleRate: entry.sampleRate || state.sampleRate,
    duration: player.duration || 0,
    filename: entry.filename,
    species: _isSoundscape ? '' : _entryEn,
    fileMetadata: player.fileMetadata || [],
  });

  syncToPlayer();

  // 7. If this recording was flagged for re-import (e.g. after a reset), do it now
  if (entry.needsXcImport && entry.xcId) {
    recordingManager.update(entry.id, { needsXcImport: false });
    player.showLoadingOverlay('Importing XC labels…');
    try {
      const r = await importXenoCantoLabels(entry.xcId);
      selectionMeta.textContent = r.imported > 0
        ? `Imported ${r.imported} XC labels`
        : `No XC labels for XC${r.xcId}`;
    } catch (err) {
      if (!handleInvalidKeyError(err))
        selectionMeta.textContent = `XC import failed: ${err?.message || err}`;
    } finally {
      player.hideLoadingOverlay();
    }
  }
  return !_audioFailed;   // false: the audio could not be loaded (the entry is active, but empty)
}

/**
 * Snapshot of all labels + sets of the session; returns a function restoring it (for Undo).
 */
function snapshotLabels() {
  saveCurrentAnnotationsIfNeeded();
  const sets = new Map([...state.labelSets].map(([id, s]) => [id, { ...s }]));
  const perEntry = recordingManager.getAll().map((e) => [e.id, (e.annotations || []).map((a) => ({ ...a })), e.needsXcImport]);
  const labels = state.labels.map((l) => ({ ...l }));
  const labelsEntryId = state._labelsEntryId;
  const activeAt = recordingManager.activeId || null;
  return () => {
    state.labelSets = sets;
    for (const [id, anns, needsXcImport] of perEntry) {
      if (recordingManager.getById(id)) recordingManager.update(id, { annotations: anns, needsXcImport });
    }
    const active = recordingManager.activeId || null;
    if (active && !labelStore.holds(active)) {
      labelStore.clear();   // still loading: its labels are with its entry and come in with its audio
    } else if (active === activeAt && labelsEntryId === active) {
      labelStore.load(labels, labelsEntryId);
      syncActiveSimilar();   // the one under review stays editable
    } else {
      // Another recording is on screen by now: `labels` belong to the one active at snapshot
      // time and would be saved into this one. Show this recording's own restored labels.
      const own = perEntry.find(([id]) => id === active);
      if (own) {
        labelStore.load(own[1].map((a) => ({ ...a })), active);
        syncActiveSimilar();
      }
    }
    saveSessionSets(state);
    syncToPlayer();
    recordingExplorer.render();
    xcPanel._rebuildSetSection?.();
  };
}

// ── Single- vs. multi-recording loading ──
// Single mode: a new recording replaces the current one — always ask first, never replace silently;
// "keep both" switches multi-recording labeling on deliberately.
function removeRecordingWithUndo(entry) {
  saveCurrentAnnotationsIfNeeded();
  const wasActive = entry.id === recordingManager.activeId;
  const snapshot = { ...recordingManager.getById(entry.id) };
  recordingManager.remove(entry.id);
  forgetBirdboxResults(entry.id);
  showUndoToast(`Removed ${toXcId(entry.xcId) || entry.filename} from the session`, () => {
    recordingManager.add(snapshot);
    // Not if another one was opened since: the labels on screen are that one's.
    if (wasActive && !recordingManager.activeId) recordingManager.setActive(snapshot.id);
  });
}

function askReplaceOrKeep(oldName, nLabels) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'app-modal-backdrop';
    back.innerHTML = `<div class="app-modal" role="dialog" aria-modal="true">
      <h3>Open another recording</h3>
      <p></p>
      <div class="app-modal-actions">
        <button class="tb-btn" type="button" data-v="replace">Replace</button>
        <button class="tb-btn" type="button" data-v="keep">Keep both (label several recordings)</button>
        <button class="tb-btn ghost" type="button" data-v="cancel">Cancel</button>
      </div></div>`;
    back.querySelector('p').textContent = nLabels
      ? `${oldName} has ${nLabels} label${nLabels === 1 ? '' : 's'} of yours. Replace it (undo possible) or keep both?`
      : `Replace ${oldName} with the new recording (undo possible) or keep both?`;
    const done = (v) => { back.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); done('cancel'); } };
    back.addEventListener('click', (e) => {
      const v = e.target.closest?.('[data-v]')?.dataset.v;
      if (v) done(v); else if (e.target === back) done('cancel');
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(back);
    back.querySelector('[data-v="keep"]').focus();
  });
}

/** Before loading a new recording: returns { cancel } or { replace: entry|null }. */
async function prepareRecordingLoad() {
  if (recordingExplorer.isMultiMode()) return { replace: null };
  const old = recordingManager.getAll()[0];
  if (!old) return { replace: null };
  // Phone UI: „New“ always adds to the list (no replace dialog there).
  if (mobileApp?.isActive) { recordingExplorer.setMultiMode(true); return { replace: null }; }
  // state.labels belong to the entry only once it is loaded (at startup it may be active but not loaded yet)
  const live = old.id === recordingManager.activeId && state._labelsEntryId === old.id;
  const anns = (live ? state.labels : old.annotations) || [];
  const n = anns.filter((a) => a.setId === OWN_SOURCE_ID).length;
  const v = await askReplaceOrKeep(toXcId(old.xcId) || old.filename, n);
  if (v === 'cancel') return { cancel: true };
  if (v === 'keep') { recordingExplorer.setMultiMode(true); return { replace: null }; }
  return { replace: old };
}

/** After the new recording is active: drop the one it replaces. */
function finishRecordingLoad(prep) {
  leaveHome();
  if (prep?.replace && recordingManager.getById(prep.replace.id)) removeRecordingWithUndo(prep.replace);
}

const recordingExplorer = new RecordingExplorer({
  container:  document.getElementById('recordingExplorerMount'),
  manager:    recordingManager,
  getProjectName: () => projectMeta?.name || 'Project',
  isProjectFolder: () => projectKind === 'folder',
  getFolderFiles: () => (projectKind === 'folder' ? filesNotInProject(projectFolderFiles, recordingManager.getAll()) : []),
  onOpenFile: (path) => addFolderFiles([path]),
  onFolderKeepAll: ({ entries, paths }) => {
    for (const e of entries) recordingManager.update(e.id, { pinned: true });
    for (const path of paths) {
      if (recordingManager.getAll().some((e) => e.path === path)) continue;
      recordingManager.add(folderFileEntry(path));
    }
    selectionMeta.textContent = `${entries.length + paths.length} file${entries.length + paths.length === 1 ? '' : 's'} kept in the project`;
    renderProjectLocation();
    scheduleProjectAutosave?.();
  },
  onFolderBirdnet: (what) => runBirdnetOnFolder(what),
  getMissingContext: (entry) => {
    const ctx = resolveRecordingContext({
      manual: entry.context, xc: entry.xcRecordingMeta, guano: entry.guano, start: entry.recordingStart, filename: entry.filename,
    });
    return [!ctx.coords.value && 'location', !ctx.date.value && 'date'].filter(Boolean);
  },
  onOpenContext: async (entry) => {
    if (entry.id !== recordingManager.activeId) await activateRecordingEntry(entry);
    rightBar.setActive('properties');
    propsPanel.showRecordingContext();
  },
  getSetName: () => state.labelSets.get(OWN_SOURCE_ID)?.name || 'My Annotations',
  getSetStatus: () => state.labelSets.get(OWN_SOURCE_ID)?.status || 'draft',
  getOwnSetId: () => OWN_SOURCE_ID,
  onRenameSet: (id, name) => renameLabelSet(id, name),
  onRemoveSet: (id) => removeLabelSet(id, 'all'),
  onSoloSet: (id) => toggleSoloSet(id),
  isSetSolo: (id) => isSetSolo(id),
  onToggleLockSet: (id) => toggleLockSet(id),
  onActivate: (entry) => activateRecordingEntry(entry),
  getEntryLabels: (entry) => labelsOf(entry),
  getSetInfo: (setId) => state.labelSets.get(setId),
  isSetHidden: (setId) => state.hiddenSetIds.has(setId),
  // Same rule as "Copy to mine": detections count by the call boxes still to copy
  countAdoptable: (labels, all) => adoptSources(labels, all, 'all').length,
  onToggleSetHidden: (setId) => setSetHidden(setId, !state.hiddenSetIds.has(setId)),
  onAdoptSet: (setId) => {
    const undo = snapshotLabels();
    const n = adoptSetLabels(setId);
    recordingExplorer.render();
    if (n) showUndoToast(`Copied ${n} label${n === 1 ? '' : 's'} into my labels`, undo);
  },
  onRemoveRecording: (entry) => removeRecordingWithUndo(entry),
  onResetRecording: async (entry) => {
    const undo = snapshotLabels();
    showUndoToast(`Cleared labels of ${toXcId(entry.xcId) || entry.filename}`, undo);
    // Remove XC fallback sets tied to this recording (named XC sets stay — re-import matches by uri/name)
    for (const [id, s] of [...state.labelSets]) {
      if (s.origin === 'xeno-canto' && sameXcId(s.xcFallbackId, entry.xcId)) state.labelSets.delete(id);
    }
    if (entry.id === recordingManager.activeId) {
      // Active recording: clear live state, sync, then re-import from XC
      labelStore.clear(entry.id);
      recordingManager.update(entry.id, { annotations: [], needsXcImport: false });
      syncToPlayer();
      if (entry.xcId) {
        player.showLoadingOverlay('Importing XC labels…');
        try {
          const r = await importXenoCantoLabels(entry.xcId);
          selectionMeta.textContent = r.imported > 0
            ? `Imported ${r.imported} XC labels`
            : `No XC labels for XC${r.xcId}`;
        } catch (err) {
          if (!handleInvalidKeyError(err))
            selectionMeta.textContent = `XC import failed: ${err?.message || err}`;
        } finally {
          player.hideLoadingOverlay();
        }
      }
    } else {
      // Not active: clear stored annotations and mark for re-import on next activation
      recordingManager.update(entry.id, { annotations: [], needsXcImport: !!entry.xcId });
    }
  },
  onResetSet: async () => {
    const undo = snapshotLabels();
    showUndoToast('Cleared all labels in this session', undo);
    // Remove all XC fallback sets (named sets stay — re-import will match them by uri/name)
    for (const [id, s] of [...state.labelSets]) {
      if (s.origin === 'xeno-canto') state.labelSets.delete(id);
    }
    // Clear all entries; mark non-active XC recordings for re-import
    for (const e of recordingManager.getAll()) {
      const isActive = e.id === recordingManager.activeId;
      recordingManager.update(e.id, { annotations: [], needsXcImport: !isActive && !!e.xcId });
    }
    if (recordingManager.activeId) {
      labelStore.clear(recordingManager.activeId);
      syncToPlayer();
      const _active = recordingManager.getActive();
      if (_active?.xcId) {
        player.showLoadingOverlay('Importing XC labels…');
        try {
          const r = await importXenoCantoLabels(_active.xcId);
          selectionMeta.textContent = r.imported > 0
            ? `Imported ${r.imported} XC labels`
            : `No XC labels for XC${r.xcId}`;
        } catch (err) {
          if (!handleInvalidKeyError(err))
            selectionMeta.textContent = `XC import failed: ${err?.message || err}`;
        } finally {
          player.hideLoadingOverlay();
        }
      }
    }
  },
});
recordingExplorer.render();

// Keep session set metadata in sync with annotator profile changes
annotatorProfile.addEventListener('change', () => {
  const s = state.labelSets.get(OWN_SOURCE_ID);
  if (s) {
    if (annotatorProfile.name) s.name = `${annotatorProfile.name}'s Annotations`;
    if (annotatorProfile.name)      s.creator   = annotatorProfile.name;
    if (annotatorProfile.xcUsername) s.creatorId = annotatorProfile.xcUsername;
    if (annotatorProfile.license)   s.license   = annotatorProfile.license;
    if (annotatorProfile.owner)     s.owner     = annotatorProfile.owner;
  }
  recordingExplorer.render();
  xcPanel._rebuildSetSection?.();
  scheduleOwnSetStatus();
});

// ── XC key visibility toggle (eye button inside input) ────────────
const xcKeyToggleVisibility = document.getElementById('xcKeyToggleVisibility');
const xcApiKeyInput = document.getElementById('xcApiKeyInput');
function updateXcKeySavedDisplay() {
  // Populate input from saved key on load / after external save
  if (xcPanel.apiKey && !xcApiKeyInput.value) {
    xcApiKeyInput.value = xcPanel.apiKey;
  }
  const visible = !xcApiKeyInput.classList.contains('xc-key-masked');
  xcKeyToggleVisibility.classList.toggle('revealed', visible);
}
xcKeyToggleVisibility.addEventListener('click', () => {
  const isHidden = xcApiKeyInput.classList.contains('xc-key-masked');
  xcApiKeyInput.classList.toggle('xc-key-masked', !isHidden);
  xcKeyToggleVisibility.title = isHidden ? 'Hide key' : 'Show key';
  xcKeyToggleVisibility.classList.toggle('revealed', isHidden);
  xcApiKeyInput.focus();
});
// Pre-fill if key was previously saved
if (xcPanel.apiKey) xcApiKeyInput.value = xcPanel.apiKey;
updateXcKeySavedDisplay();

// ── Helpers ───────────────────────────────────────────────────────
function fmt(sec) { return Number(sec).toFixed(2) + 's'; }

function resolveName(lbl) {
  const record = lbl.scientificName ? taxonomy.resolve(lbl.scientificName) : null;
  const lang = state.taxonomyLang;
  const localized = record
    ? (lang === 'scientific' ? record.s : taxonomy.resolveCommonName(record, lang))
    : '';
  return {
    display: localized || lbl.commonName || lbl.label || 'Label',
    scientific: lbl.scientificName || '',
  };
}

// ── Theme toggle ──
installThemeToggle(themeToggleBtn);

// Centralized selection helper — seeks, highlights list rows, and pins
// the properties panel. Overlay highlight is owned by SpectrogramLabelLayer
// via the .selected CSS class (driven by labelfocus interaction:'click').
const DEFAULT_SEEK_MODE = 'middle'; // 'middle' | 'start' | 'none'
function selectLabel(labelId, opts = {}) {
  labelViews.flush();   // a label added just now needs its row before it can be highlighted
  const seekMode = (opts && typeof opts.seekMode !== 'undefined') ? opts.seekMode : DEFAULT_SEEK_MODE;
  const lbl = labelId ? state.labels.find((l) => l.id === labelId) : null;

  if (!lbl) {
    try { propsPanel.clearHover(); } catch (e) {}
    return;
  }

  // Seek to label (middle by default). If seekMode === 'none', skip seeking.
  if (seekMode !== 'none') {
    const start = Number(lbl.start) || 0;
    const end = Number(lbl.end) || start;
    const targetTime = (seekMode === 'start') ? start : ((start + end) / 2);
    if (player?._state?._seekToTime) {
      try { player._state._seekToTime(targetTime, true); } catch (e) { /* ignore */ }
    } else if (player?._state?.wavesurfer?.seekTo) {
      const dur = player.duration || player._state?.audioBuffer?.duration || 1;
      try { player._state.wavesurfer.seekTo(Math.max(0, Math.min(1, targetTime / dur))); } catch (e) { /* ignore */ }
    }
  }

  refTargetFromLabel(lbl);
  // Highlight list/table rows
  try { labelList.highlightRow(labelId); } catch (e) {}
  if (typeof labelTable !== 'undefined' && labelTable && typeof labelTable.highlightRow === 'function') {
    try { labelTable.highlightRow(labelId); } catch (e) {}
  }

  // Pin properties (open the right bar if it is closed)
  try { propsPanel.pinLabel(lbl); } catch (e) {}
  if (rightBar.collapsed) rightBar.setActive('properties');

  // Trigger non-blocking SNR computation for the selected label
  const _audioBuffer = player._state?.audioBuffer;
  if (lbl && _audioBuffer) {
    requestBoxStats(lbl, _audioBuffer);
  }
}

// ── Label list ────────────────────────────────────────────────────
/**
 * ⚠ tooltip for species unusual at the recording place in the recording week (geomodel score
 * below the area filter threshold). Only with a recording date and a loaded area model; uses
 * the scores of the species search cache (filled in the background, never loads BirdNET).
 */
function unusualHint(sci) {
  let bp = null;
  try { bp = birdnetPanel; } catch { return null; }
  const date = bp.getRecordingDate?.();
  const week = geoWeek(date);
  const c = bp.getCoords?.();
  if (!week || !c || !birdnet.loaded || !birdnet.hasAreaModel) return null;
  let cache = null;
  try { cache = speciesGeo; } catch { return null; } // not created yet during start-up
  if (cache.key !== geoContextKey({ lat: c.lat, lon: c.lon, date })) {
    // Scores of another place/date (or none yet): fetch after this render, re-render on arrival.
    if (!unusualHint.queued) {
      unusualHint.queued = true;
      queueMicrotask(() => { unusualHint.queued = false; refreshSpeciesGeoScores(); });
    }
    return null;
  }
  const score = speciesGeoScore(sci);
  if (score == null) return null;
  const threshold = bp.getGeoThreshold();
  return score < threshold ? unusualHintText(score, threshold, week) : null;
}
const labelList = new LabelList({
  unusualHint,
  container: document.getElementById('labelList'),
  emptyEl:   document.getElementById('labelsEmpty'),
  badgeEl:   document.getElementById('labelListCount'),
  resolveName,
  altNames: (sci) => Object.values(taxonomy.resolve(sci)?.n || {}),
  taxonomy,
  tagStore,
  accordion: true,
  onSync:  (opts) => opts?.structural ? syncToPlayer() : syncToPlayerSoft(),
  enterEdits: isLite(),
  onEdit:  (id) => {
    selectLabel(id, {});
    if (isLite()) { void openLabelModal(id); return; }   // label window (Annotate v2 M2)
    rightBar.setActive('properties');   // Properties is a tab of the right bar
    rightBar.flashTab('properties');
    // Delay so the panel is visible before scrolling + highlighting
    setTimeout(() => propsPanel.highlightLabelSection(), 60);
  },
  // Lite: several labels in the label window (M3); elsewhere the rename prompt
  onBulkEdit: (ids) => (isLite() && ids?.length > 1 ? void openLabelModal(ids[0], ids) : player.spectrogramLabels?._renameBulkPrompt?.(ids)),
  onMultiSelectionChange: (ids) => { syncMultiSelected(ids); },
  onFocus: (id, src) => {
    player._emit?.('labelfocus', { id, source: src || 'list', interaction: 'click' });
    try { selectLabel(id, { seekMode: 'start' }); } catch (e) { /* ignore */ }
  },
  onHover: (id, on) => {
    player._emit?.('labelfocus', { id: on ? id : null, source: 'list', interaction: 'hover' });
  },
  // ── Set management ──
  getSets: () => state.labelSets,
  onCreateSet: (partial) => createLabelSet(partial),
  onRenameSet: (id, name) => renameLabelSet(id, name),
  onRemoveSet: (id, where) => removeLabelSet(id, where),
  onSoloSet: (id) => toggleSoloSet(id),
  isSetSolo: (id) => isSetSolo(id),
  setRecordingCount: (id) => setRecordingCount(id),
  countPending: (id) => adoptSources(state.labels.filter((l) => l.setId === id), state.labels, 'all').length,
  onAssignSet: (labelId, setId) => assignLabelToSet(labelId, setId),
  onAssignSpecies: (labelId, representative) => {
    const lbl = state.labels.find(l => l.id === labelId);
    if (!lbl) return;
    // Don't do anything if dropped onto its own group
    if (lbl.label === representative.label) return;
    lbl.label = representative.label || lbl.label;
    lbl.scientificName = representative.scientificName || '';
    lbl.commonName = representative.commonName || '';
    lbl.color = representative.color || lbl.color;
    syncToPlayer();
  },
  // onConvertSetToManual: (setId) => convertSetToManual(setId),  // hidden for now
  // Labels tab: only the recording on screen (the count shown is for it)
  onAdoptSet: (setId) => {
    const undo = snapshotLabels();
    const src = adoptSources(state.labels.filter((l) => l.setId === setId), state.labels, 'all');
    if (!src.length) return;
    labelStore.add(adoptLabels(src, OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets)));
    touchOwnSet(OWN_SOURCE_ID);
    syncToPlayer();
    const n = src.length;
    showUndoToast(`Copied ${n} label${n === 1 ? '' : 's'} into my labels`, undo);
  },
  onAdoptLabel: (labelId) => adoptOneLabel(labelId),
  // converted detections are hidden; the set menu can show them again
  adoptedToggle: {
    get: () => _showAdopted,
    set: (on) => { _showAdopted = !!on; writeFlag(SHOW_ADOPTED_KEY, _showAdopted); syncToPlayer(); },
    hiddenIn: (setId) => {
      if (_showAdopted || !OWN_SOURCE_ID) return 0;
      const shown = new Set(_shownLabels().map((l) => l.id));
      return state.labels.filter((l) => l.setId === setId && !shown.has(l.id)).length;
    },
  },
  onPlaySegment: (lbl) => toggleSegmentPlay(lbl),
  onOpenRefCalls: (lbl) => openRefCalls(lbl),
  onToggleLockSet: (setId, lock) => toggleLockSet(setId, lock),
  onToggleSetVisibility: (setId, hide) => setSetHidden(setId, hide),
  onToggleSpeciesVisibility: (speciesKey, hide) => {
    if (hide) state.hiddenSpeciesKeys.add(speciesKey);
    else state.hiddenSpeciesKeys.delete(speciesKey);
    labelList.setHiddenSpecies(state.hiddenSpeciesKeys);
    syncToPlayer();
  },
  layers: {
    get: () => ({ layers: ownLayers(state.labelSets), active: activeLayerId(state.labelSets), hidden: state.hiddenLayers }),
    onSetActive: (id) => { setActiveLayer(state.labelSets, id); afterLayerChange(); },
    onAdd: async () => {
      const name = await appPrompt('Name of the new layer (e.g. annotator or pass):', '', { title: 'New layer', okLabel: 'Add' });
      if (name == null) return;
      const l = addLayer(state.labelSets, name);
      if (l) selectionMeta.textContent = `New labels now go to layer "${l.name}"`;
      afterLayerChange();
    },
    onRename: async (id) => {
      const cur = ownLayers(state.labelSets).find((l) => l.id === id);
      const name = await appPrompt('Layer name:', cur?.name || '', { title: 'Rename layer', okLabel: 'Rename' });
      if (name == null) return;
      renameLayer(state.labelSets, id, name);
      afterLayerChange();
    },
    onSetAnnotator: async (id) => {
      const cur = ownLayers(state.labelSets).find((l) => l.id === id);
      const name = await appPrompt('Annotator of this layer (name as on Xeno-canto; empty = use your profile):', cur?.annotator || '', { title: 'Layer annotator' });
      if (name == null) return;
      let xcId = '';
      if (name.trim()) {
        const v = await appPrompt(`XC user ID of ${name.trim()} (optional):`, cur?.annotatorXcId || '', { title: 'Layer annotator' });
        if (v == null) return;
        xcId = v;
      }
      setLayerAnnotator(state.labelSets, id, name, xcId);
      afterLayerChange();
    },
    onRemove: async (id) => {
      const cur = ownLayers(state.labelSets).find((l) => l.id === id);
      if (!await appConfirm(`Its labels move to "${ownLayers(state.labelSets)[0].name}".`, { title: `Remove layer "${cur?.name || id}"?`, okLabel: 'Remove', danger: true })) return;
      saveCurrentAnnotationsIfNeeded();
      removeLayer(state.labelSets, id, [state.labels, ...recordingManager.getAll().map((e) => e.annotations || [])]);
      for (const e of recordingManager.getAll()) recordingManager.update(e.id, {});
      state.hiddenLayers.delete(id);
      afterLayerChange();
    },
    onMove: (ids, layerId) => {
      const set = new Set(ids);
      for (const l of state.labels) if (set.has(l.id) && l.setId === OWN_SOURCE_ID) l.layer = layerId;
      touchOwnSet(OWN_SOURCE_ID);
      afterLayerChange();
    },
    onToggleHidden: (id) => {
      if (state.hiddenLayers.has(id)) state.hiddenLayers.delete(id);
      else state.hiddenLayers.add(id);
      afterLayerChange();
    },
  },
});

/** Redraw after a layer change (layer list lives on the own source entry → saved with the sets). */
function afterLayerChange() {
  saveSessionSets(state);
  syncToPlayer();
  try { refreshUploadChecklist(); } catch (e) { /* not ready yet */ }
}
// ── Label list: play one segment (▶ in a row), filter, view switch ──
let _segPlay = null;   // { id, start, end, raf, t0, lastT, lastMove }
function stopSegmentTracking() {
  if (_segPlay?.raf) cancelAnimationFrame(_segPlay.raf);
  _segPlay = null;
  labelList.setPlaying(null);
}
function toggleSegmentPlay(lbl) {
  if (_segPlay?.id === lbl.id) { player.pause(); player.stop?.(); stopSegmentTracking(); return; }
  stopSegmentTracking();
  selectLabel(lbl.id, {});
  labelViews.flush();
  labelList.highlightRow(lbl.id);
  player.playSegment(lbl.start, lbl.end, { labelId: lbl.id });
  const now = performance.now();
  _segPlay = { id: lbl.id, start: lbl.start, end: lbl.end, raf: 0, t0: now, lastT: NaN, lastMove: now };
  labelList.setPlaying(lbl.id);
  const tick = () => {
    if (!_segPlay || _segPlay.id !== lbl.id) return;
    const t = Number(player.currentTime) || 0;
    const ts = performance.now();
    if (t !== _segPlay.lastT) { _segPlay.lastT = t; _segPlay.lastMove = ts; }
    const span = Math.max(0.01, _segPlay.end - _segPlay.start);
    labelList.setPlayProgress((t - _segPlay.start) / span);
    const ended = t >= _segPlay.end - 0.02 || t < _segPlay.start - 0.05;
    const stalled = ts - _segPlay.t0 > 600 && ts - _segPlay.lastMove > 500;
    if (ended || stalled) { stopSegmentTracking(); return; }
    _segPlay.raf = requestAnimationFrame(tick);
  };
  _segPlay.raf = requestAnimationFrame(tick);
}

const labelFilterInput = document.getElementById('labelFilterInput');
labelFilterInput?.addEventListener('input', () => labelList.setFilter(labelFilterInput.value));
labelFilterInput?.addEventListener('keydown', (e) => {
  e.stopPropagation();   // typing must not trigger player shortcuts
  if (e.key === 'Escape') { labelFilterInput.value = ''; labelList.setFilter(''); }
});
const labelViewBtns = { source: document.getElementById('labelViewSourceBtn'), time: document.getElementById('labelViewTimeBtn') };
function applyLabelView(view) {
  for (const [k, b] of Object.entries(labelViewBtns)) b?.setAttribute('aria-pressed', String(k === view));
}
for (const [k, b] of Object.entries(labelViewBtns)) {
  b?.addEventListener('click', () => { labelList.setView(k); applyLabelView(k); });
}
applyLabelView(labelList.view);

labelList.onRemove = (lbl) => {
  labelStore.remove(lbl.id);
};

// ── Phones: own mobile UI (src/ui/mobile/mobile-app.ts) ──
// Review queue with accept (copy into My labels) / discard; strings in src/ui/mobile/i18n.ts.
const mobileApp = new MobileApp({
  player,
  openRangeMap: (sci) => { openSpeciesRangeMap(sci).catch((e) => console.warn('[range map]', e)); },
  playerRoot: document.getElementById('playerRoot'),
  getRecordings: () => recordingManager.getAll().map((e) => ({
    id: e.id,
    title: e.xcId ? `${e.xcId}${e.xcRecordingMeta?.en ? ' · ' + e.xcRecordingMeta.en : ''}` : (e.filename || 'Aufnahme'),
    meta: e.xcId ? 'Xeno-canto' : (e.sampleRate ? `${Math.round(e.sampleRate / 100) / 10} kHz` : mt('rec.audioFile')),
    labels: labelsOf(e),
    active: e.id === recordingManager.activeId,
    duration: e.duration ?? null,
    thumb: e.thumb ?? null,
    audioUrl: e.audioUrl ?? null,
    ...(() => {
      const ctx = resolveRecordingContext({ manual: e.context, xc: e.xcRecordingMeta, guano: e.guano, start: e.recordingStart, filename: e.filename });
      const c = ctx.coords.value;
      return {
        date: ctx.date.value, time: ctx.time.value, addedAt: e.addedAt ?? null,
        place: ctx.locality.value || (c ? `${c.lat.toFixed(2)}, ${c.lon.toFixed(2)}` : null),
      };
    })(),
  })),
  openRecording: async (id) => {
    const entry = recordingManager.getById(id);
    if (entry) await activateRecordingEntry(entry);
  },
  getLabels: () => _shownLabels(),   // adopted detections are converted, not shown twice
  resolveName,
  altNames: (sci) => Object.values(taxonomy.resolve(sci)?.n || {}),
  isOwn: (l) => l.setId === OWN_SOURCE_ID,
  addFile: () => openFile(),
  addXenoCanto: (raw) => loadXenoCanto(raw),   // same path as the desktop field
  setRecordingInfo: (id, info) => { recordingManager.update(id, info); mobileApp.refresh(); },
  acceptLabel: (id) => adoptOneLabel(id),
  discardLabel: (id) => {
    const lbl = state.labels.find((l) => l.id === id);
    if (!lbl) return null;
    invalidateBoxStats(id);
    touchOwnSet(lbl.setId);
    labelStore.remove(id);
    return { ...lbl };
  },
  restoreLabel: (lbl) => {
    if (!lbl || state.labels.some((l) => l.id === lbl.id)) return;
    labelStore.add({ ...lbl });
    touchOwnSet(lbl.setId);
  },
  getDetails: () => {
    const e = recordingManager.getActive();
    const context = currentRecordingContext();
    if (!e || !context) return null;
    const meta = { ...(e.xcRecordingMeta || {}), ...(state.recordingMeta || {}) };
    const isSoundscape = String(meta.gen || '').toLowerCase() === 'sonus';
    const sci = !isSoundscape && meta.gen ? `${meta.gen} ${meta.sp || ''}`.trim() : '';
    const name = sci ? resolveName({ scientificName: sci, label: meta.en || sci }) : null;
    let duration = e.duration ?? null;
    let channels = null;
    try { duration = player.duration || duration; channels = player._state?.audioBuffer?.numberOfChannels ?? null; } catch { /* not ready */ }
    const labels = state.labels;
    const own = labels.filter((l) => l.setId === OWN_SOURCE_ID);
    return {
      title: e.xcId ? toXcId(e.xcId) : (e.filename || mt('rec.audioFile')),
      xcId: e.xcId ? xcNumber(e.xcId) : null,
      scientific: sci || null,
      common: name?.display || meta.en || null,
      meta,
      fileMetadata: player.fileMetadata || [],
      file: { filename: e.filename || null, sampleRate: e.sampleRate || state.sampleRate || null, duration, channels },
      context,
      labels: {
        total: labels.length,
        own: own.length,
        detections: labels.length - own.length,
        species: new Set(labels.map((l) => l.scientificName || l.label).filter(Boolean)).size,
      },
    };
  },
  setContext: (field, value) => recordingContextBlock.onChange(field, value),
  xcKey: {
    get: () => xcPanel.apiKey || '',
    set: async (key) => { await applyXcKey(key); mobileApp.refresh(); },
  },
  analysis: {
    confInput: document.getElementById('birdnetConfidence'),
    overlapSelect: document.getElementById('birdnetOverlap'),
    mergeCheckbox: document.getElementById('birdnetMerge'),
    geoCheckbox: document.getElementById('birdnetGeoFilterEnabled'),
    locationLine: document.getElementById('birdnetLocationLine'),
    analyzeBtn: document.getElementById('birdnetAnalyzeBtn'),
    status: document.getElementById('birdnetStatus'),
    progressBar: document.getElementById('birdnetProgressBar'),
    birdboxBtn: document.getElementById('birdboxRunBtn'),
    birdboxStatus: document.getElementById('birdboxStatus'),
    birdboxProgressWrap: document.getElementById('birdboxProgressWrap'),
    birdboxProgressBar: document.getElementById('birdboxProgressBar'),
    modelSeg: document.getElementById('birdnetModelSeg'),
    birdboxConf: document.getElementById('birdboxConf'),
    birdboxGap: document.getElementById('birdboxGap'),
    birdboxModelSeg: document.getElementById('birdboxModelSeg'),
    run: (job) => { if (job === 'birdnet') birdnetPanel.analyze(); else birdboxPanel.run(); },
  },
  live: {
    prepare: (onStatus) => birdnetPanel.prepareLive(onStatus),
    save: (file) => loadLocalAudioFile(file),
    describe: () => {
      const c = birdnetPanel.getCoords?.();
      const geo = document.getElementById('birdnetGeoFilterEnabled')?.checked && c;
      return geo ? mt('live.geo', { lat: c.lat.toFixed(2), lon: c.lon.toFixed(2) }) : mt('live.noGeo');
    },
  },
  onModeChange: (phone) => {
    // No label editing on phones: draw mode goes off there.
    if (phone) player?.setDrawMode(false);
  },
});
// Desktop or mobile shell is in place now: reveal the page (guard in labeling-app.html).
document.documentElement.classList.remove('sv-booting');
{
  // Every label change ends in labelList.render — keep the phone UI in step.
  const render = labelList.render.bind(labelList);
  labelList.render = (labels) => { render(labels); mobileApp.refresh(); };
  recordingManager.addEventListener('change', () => mobileApp.refresh());
  recordingManager.addEventListener('activechange', () => mobileApp.refresh());
}

/** Copy several detections / imported labels into my labels in one step (one undo). */
function adoptLabelIds(ids) {
  const picked = ids.map((id) => state.labels.find((l) => l.id === id)).filter((l) => l && l.setId !== OWN_SOURCE_ID);
  if (picked.length === 1) { adoptOneLabel(picked[0].id); return; }
  if (picked.some((l) => l.origin === SIMILAR_ORIGIN)) {
    // Similar suggestions need their review bookkeeping per label; still one undo step for the whole selection.
    const undo = snapshotLabels();
    let n = 0;
    for (const l of picked) n += adoptOneLabel(l.id, { batch: true });
    if (!n) { selectionMeta.textContent = 'These labels are already in my labels'; return; }
    const msg = `Converted ${picked.length} labels into ${n} of my labels`;
    selectionMeta.textContent = msg;
    showUndoToast(msg, undo);
    return;
  }
  const src = adoptSources(picked, state.labels, 'best');
  if (!src.length) { selectionMeta.textContent = 'These labels are already in my labels'; return; }
  const undo = snapshotLabels();
  const copies = adoptLabels(src, OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets));
  labelStore.add(copies);
  touchOwnSet(OWN_SOURCE_ID);
  const msg = `Converted ${picked.length} labels into ${copies.length} of my labels`;
  selectionMeta.textContent = msg;
  showUndoToast(msg, undo);
}

/** App actions in the label table's row menu (the grid adds edit / fill / clear / delete). */
function labelTableRowMenu(ids, lbl) {
  const items = [];
  const labels = ids.map((id) => state.labels.find((l) => l.id === id)).filter(Boolean);
  if (ids.length === 1) {
    items.push({ label: 'Play segment', action: () => toggleSegmentPlay(lbl) });
    items.push({ label: 'Reference Calls', icon: ICON_REFS, action: () => openRefCalls(lbl) });
    if (refPanel && lbl.scientificName) items.push({ label: 'Compare with Xeno-canto', hint: 'R', icon: ICON_REFS, action: () => void revealReference(labelRefTarget(lbl)) });
    items.push({ label: 'Use as template', icon: ICON_TEMPLATE, action: () => useLabelAsTemplate(lbl) });
    if (canFindSimilar(lbl)) items.push({ label: 'Find similar calls', hint: 'F', icon: ICON_REFS, action: () => findSimilarCalls(lbl) });
  }
  const foreign = labels.filter((l) => l.setId !== OWN_SOURCE_ID);
  if (OWN_SOURCE_ID && foreign.length) {
    items.push({ label: foreign.length > 1 ? `Copy ${foreign.length} into my labels` : 'Copy into my labels', action: () => adoptLabelIds(foreign.map((l) => l.id)) });
  }
  const own = labels.filter((l) => l.setId === OWN_SOURCE_ID);
  const layers = ownLayers(state.labelSets);
  if (own.length && layers.length > 1) {
    const cur = new Set(own.map((l) => l.layer || DEFAULT_LAYER_ID));
    items.push({ label: own.length > 1 ? `Move ${own.length} to layer` : 'Move to layer', submenu: layers.map((ly) => ({
        label: ly.name, hint: cur.size === 1 && cur.has(ly.id) ? '✓' : undefined,
        action: () => {
          const undo = snapshotLabels();
          labelList._layers?.onMove(own.map((l) => l.id), ly.id);
          showUndoToast(`${own.length} label${own.length > 1 ? 's' : ''} → layer “${ly.name}”`, undo);
        },
      })) });
  }
  return items;
}

// ── Label table ("Table" tab below the overview) — label table view plan ──
const labelTableHost = player.enableLabelTable?.();
const labelTable = labelTableHost ? new LabelGrid({
  host: labelTableHost,
  unusualHint,
  tools: player.getLabelTableTools?.(),
  resolveName,
  tagStore,
  isLocked: (l) => !!(l.readonly || (l.setId && state.labelSets.get(l.setId)?.locked)),
  layerName: (l) => {
    if (!l.setId || l.setId === OWN_SOURCE_ID) {
      const layers = ownLayers(state.labelSets);
      return layers.length > 1 ? (layers.find((x) => x.id === (l.layer || DEFAULT_LAYER_ID))?.name || '') : '';
    }
    return state.labelSets.get(l.setId)?.name || '';
  },
  getViewRange: () => player.getVisibleTimeRange?.() ?? null,
  getDuration: () => player._state?.audioBuffer?.duration || 0,
  getMaxFreq: () => (player._state?.audioBuffer?.sampleRate || 0) / 2,
  onChange: (id, updates) => propsPanel.onChange?.(id, updates),
  onFocus: (id) => player._emit?.('labelfocus', { id, source: 'table', interaction: 'click' }),
  onHover: (id) => player._emit?.('labelfocus', { id, source: 'table', interaction: 'hover' }),
  onMultiSelectionChange: (ids) => {
    labelList._multiSelectedIds = new Set(ids);
    labelList._updateMultiVisual?.();
    labelList._updateBulkToolbar?.();
    syncMultiSelected(ids);
  },
  onDelete: async (ids) => {
    if (ids.length > 1 && !await appConfirm(`Delete ${ids.length} labels?`, { title: 'Delete labels', okLabel: 'Delete', danger: true })) return;
    const del = new Set(ids);
    for (const id of ids) { invalidateBoxStats(id); touchOwnSet(state.labels.find((l) => l.id === id)?.setId); }
    labelStore.remove(del);
    selectionMeta.textContent = `Deleted ${ids.length} label${ids.length > 1 ? 's' : ''}`;
  },
  onNotice: (msg) => { selectionMeta.textContent = msg; },
  onBatch: (summary, run) => {
    const undo = snapshotLabels();
    // Summary first: a notice from run() about refused values must stay visible
    selectionMeta.textContent = summary;
    run();
    showUndoToast(summary, undo);
  },
  rowMenu: (ids, lbl) => labelTableRowMenu(ids, lbl),
  onTogglePlay: () => { if (player.isPlaying) player.pause(); else player.play(); },
  onExport: (format, labels, columns) => {
    const entry = recordingManager.getActive();
    const file = (entry?.filename || fileLabel.textContent || 'labels').split('/').pop();
    const base = file.replace(/\.[^.]+$/, '') || 'labels';
    const out = buildLabelExport(format, labels, base, {
      sampleRate: entry?.sampleRate || state.sampleRate,
      setName: ravenExport.setName,
      recordingStart: entry?.recordingStart || player.recordingStart,
      columns,
      displayName: (l) => resolveName(l).display,
    });
    saveFile(out.text, out.name, out.mime).then((r) => {
      if (r) selectionMeta.textContent = `Exported ${labels.length} label${labels.length === 1 ? '' : 's'} → ${r.target}`;
    }).catch((e) => { selectionMeta.textContent = `Export failed: ${e?.message || e}`; });
  },
}) : null;
if (labelTable) {
  // Every place that redraws the label list redraws the table as well.
  const renderList = labelList.render.bind(labelList);
  labelList.render = (labels) => { renderList(labels); labelTable.render(labels); };
  player.on('timeupdate', (e) => { const t = Number(e.detail?.currentTime) || 0; labelTable.setPlayhead(t); propsPanel.setPlayhead(t); });
  player.on('labelfocus', (e) => {
    const d = e.detail || {};
    if (d.source === 'table') return;
    const interaction = d.interaction ?? ((d.source === 'list') ? 'click' : 'hover');
    if (interaction === 'hover') labelTable.setHover(d.id || null);
  });
  labelTable.render(state.labels);
}
propsPanel.onEditSet = () => sidebar.setActive('project');

player.on('labelfocus', (e) => {
  const id = e.detail?.id || null;
  // If the emitter didn't include an explicit interaction, treat
  // selections coming from the list/table as clicks so they trigger
  // the same click-path (row + overlay highlight).
  const rawInteraction = e.detail?.interaction;
  const source = e.detail?.source;
  const interaction = rawInteraction ?? ((source === 'list' || source === 'table') ? 'click' : 'hover');
  labelList.highlightHover(id);

  if (interaction === 'ctrl-click') {
    // Ctrl+Click: toggle multi-selection across all views.
    // On first ctrl-click, carry the currently single-selected label into the set.
    if (id) {
      if (labelList.multiSelectedIds.size === 0 && labelList.selectedId && labelList.selectedId !== id) {
        labelList.multiSelectedIds.add(labelList.selectedId);
      }
      if (labelList.multiSelectedIds.has(id)) {
        labelList.multiSelectedIds.delete(id);
      } else {
        labelList.multiSelectedIds.add(id);
      }
      labelList._updateMultiVisual();
      labelList._updateBulkToolbar();
      syncMultiSelected([...labelList.multiSelectedIds]);
    }
  } else if (interaction === 'click') {
    // Plain click clears any multi-selection in all views
    if (labelList.multiSelectedIds.size > 0) {
      labelList.clearMultiSelection();
      syncMultiSelected([]);
    }
    // Centralized selection: pick seek mode based on source to preserve
    // existing UX (overview=center, lists= start), but keep it
    // configurable via event.detail.seekMode.
    const source = e.detail?.source;
    const seekMode = e.detail?.seekMode || ((source === 'overview') ? 'middle' : 'start');
    selectLabel(id, { seekMode });
  } else {
    // hover
    if (id) {
      const lbl = state.labels.find((l) => l.id === id) || null;
      propsPanel.hoverLabel(lbl);
    } else {
      propsPanel.clearHover();
    }
  }
});

// ── BirdNET panel ─────────────────────────────────────────────────
initModeTiles(document.querySelector('#panelBirdnet .mode-tiles'), 'signavis.analyseMode');
const birdnetBackendToggle = document.getElementById('birdnetBackendToggle');
birdnetBackendToggle?.addEventListener('click', () => {
  const wrap = document.getElementById('birdnetBackendWrap');
  if (!wrap) return;
  wrap.hidden = !wrap.hidden;
  birdnetBackendToggle.setAttribute('aria-expanded', String(!wrap.hidden));
});
/** After an analysis: Lite decides on detections in Suggestions, elsewhere they are in the label list. */
function showDetections() {
  if (spaces) void spaces.reveal('suggestions'); else sidebar.setActive('labels');
}
const birdnetPanel = new BirdNETPanel({
  modelUrlInput:      document.getElementById('birdnetModelUrl'),
  modelPresetSelect:  document.getElementById('birdnetModelPreset'),
  confidenceInput:    document.getElementById('birdnetConfidence'),
  confidenceVal:      document.getElementById('birdnetConfidenceVal'),
  overlapSelect:      document.getElementById('birdnetOverlap'),
  mergeCheckbox:      document.getElementById('birdnetMerge'),
  getAuthor:          () => annotatorProfile.name || '',
  progressWrap:       document.getElementById('birdnetProgressWrap'),
  progressBar:        document.getElementById('birdnetProgressBar'),
  statusEl:           document.getElementById('birdnetStatus'),
  analyzeBtn:         document.getElementById('birdnetAnalyzeBtn'),
  getContext:         () => recordingContextForAnalysis(),
  geoThresholdInput:   document.getElementById('birdnetGeoThreshold'),
  geoThresholdVal:     document.getElementById('birdnetGeoThresholdVal'),
  geoFilterCheckbox:   document.getElementById('birdnetGeoFilterEnabled'),
  geoFilterSliderWrap: document.getElementById('birdnetGeoFilterSliderWrap'),
  getSpeciesFilter:    () => { const l = speciesLists.active; return l ? { name: l.name, set: speciesFilterSet(l) } : null; },
  birdnet,
  getAudioBuffer: () => player._state?.audioBuffer,
  resolveLabel: (det, audioBuffer) => {
    const record = det.scientific ? taxonomy.resolve(det.scientific) : null;
    const localized = record ? taxonomy.resolveCommonName(record, state.taxonomyLang) : null;
    return {
      label: localized || det.common || det.scientific,
      scientificName: det.scientific,
      commonName: det.common,
    };
  },
  getRecordingId: () => recordingManager?.activeId || null,
  onResults: async (labels, startedFor, meta) => {
    const _runFor = startedFor ?? recordingManager?.activeId ?? null;
    const run = await storeBirdnetRun(_runFor, labels, meta);
    if (run) {
      void checkReviewAvailable().then(() => _reviewView?.refresh());   // its finds are open in Review, too
      // the editor shows the newest run of a recording (as after a reload): it replaces the run shown so far
      if (!state.labelSets.has(run.set.id)) state.labelSets.set(run.set.id, run.set);
      const fresh = (list) => [...list.filter((l) => !String(l.setId || '').startsWith('run:')), ...run.labels];
      if (!labelStore.holds(_runFor) && _runFor) {   // another recording by now, or loading
        const entry = recordingManager.getById(_runFor);
        if (entry) recordingManager.update(_runFor, { annotations: fresh(entry.annotations || []) });
        recordingExplorer.render?.();
        mobileApp.refresh();
        return;
      }
      labelStore.replaceAll(fresh(state.labels));
      syncToPlayer();
      if (readFlag(BIRDNET_SHOW_LABELS_KEY, true)) showDetections();
      return;
    }
    // Find or lazily create the shared BirdNET set
    let birdnetSetId = [...state.labelSets.entries()].find(([id, s]) => s.origin === 'BirdNET' && !String(id).startsWith('run:'))?.[0];   // run sets are not saved in the file
    if (!birdnetSetId) {
      const set = createLabelSet({ name: 'BirdNET', origin: 'BirdNET', locked: true });
      birdnetSetId = set.id;
    }
    const _bnRecordingId = startedFor ?? recordingManager?.activeId ?? null;
    // Another recording was opened while BirdNET ran: the results belong to the one analysed.
    if (_bnRecordingId && !labelStore.holds(_bnRecordingId)) {
      const entry = recordingManager.getById(_bnRecordingId);
      if (entry) {
        const add = labels.map((lbl) => ({ ...lbl, setId: birdnetSetId, recordingId: _bnRecordingId }));
        recordingManager.update(_bnRecordingId, { annotations: [...(entry.annotations || []), ...add] });
        recordingExplorer.render?.();
        mobileApp.refresh();
      }
      return;
    }
    labelStore.add(labels.map((lbl) => ({ ...lbl, setId: birdnetSetId, recordingId: _bnRecordingId })));
    if (readFlag(BIRDNET_SHOW_LABELS_KEY, true)) showDetections();
  },
});
// Season block in Properties follows the threshold slider and a model loaded elsewhere.
birdnetPanel.onModelLoaded = () => { propsPanel.refreshSeason(); labelList.render(_shownLabels()); };
document.getElementById('birdnetGeoThreshold')?.addEventListener('change', () => { propsPanel.refreshSeason(); labelList.render(_shownLabels()); });
initModelPicker({
  seg: document.getElementById('birdnetModelSeg'),
  select: document.getElementById('birdnetModelPreset'),
  urlInput: document.getElementById('birdnetModelUrl'),
  note: document.getElementById('birdnetModelNote'),
});

// ── Call boxes panel (BirdBox or SignaVis' call detector) ─────────
// Each model's labels live in one locked set; every update replaces the recording's boxes.
let _callModelReady = false;   // the panel reports its restored model while it is being built
const birdboxPanel = new BirdBoxPanel({
  confInput:    document.getElementById('birdboxConf'),
  confVal:      document.getElementById('birdboxConfVal'),
  gapInput:     document.getElementById('birdboxGap'),
  gapVal:       document.getElementById('birdboxGapVal'),
  runBtn:       document.getElementById('birdboxRunBtn'),
  progressWrap: document.getElementById('birdboxProgressWrap'),
  progressBar:  document.getElementById('birdboxProgressBar'),
  statusEl:     document.getElementById('birdboxStatus'),
  modelSeg:     document.getElementById('birdboxModelSeg'),
  onModel: (model) => {
    callBoxOrigin = model.origin;
    const btn = document.querySelector(`#birdboxModelSeg [data-value="${model.id}"]`);
    document.getElementById('birdboxModelNote').textContent = btn?.dataset.note || '';
    document.getElementById('birdboxModelName').textContent = model.origin;
    document.getElementById('birdboxProgressWrap').setAttribute('aria-label', `${model.origin} progress`);
    if (_callModelReady) {
      // What is left to copy into my labels depends on the model's boxes
      labelList.render(_shownLabels());
      recordingExplorer.render();
    }
    if (!player.spectrogramLabels) return;
    player.spectrogramLabels.snapBoxName = model.origin;
    player.spectrogramLabels._snapBoxConf = model.defaultConf;
    // A snap box on screen came from the other model
    if (player.spectrogramLabels._snap) player.spectrogramLabels.refreshSnap();
  },
  getAudioBuffer: () => player._state?.audioBuffer,
  getRecordingId: () => recordingManager?.activeId || null,
  getAuthor:      () => annotatorProfile.name || '',
  onBoxes: (recordingId, labels, { running, model }) => {
    let setId = [...state.labelSets.entries()].find(([, s]) => s.origin === model.origin)?.[0];
    if (!setId) setId = createLabelSet({ name: model.origin, origin: model.origin, locked: true }, { silent: true }).id;
    const own = labels.map((lbl) => ({ ...lbl, setId, recordingId }));
    // Only the recording on screen has its labels in state.labels; another one (switched
    // away during detection) gets them in its stored entry
    if (recordingId ? !labelStore.holds(recordingId) : recordingManager?.activeId) {
      const entry = recordingId ? recordingManager.getById(recordingId) : null;
      if (!entry) return;
      const kept = (entry.annotations || []).filter((l) => l.setId !== setId);
      recordingManager.update(recordingId, { annotations: [...kept, ...own] });
      if (!running) scheduleProjectAutosave();
      return;
    }
    // While a detection runs, the list waits for the end (boxes arrive every few seconds)
    labelStore.replaceAll([...state.labels.filter((l) => l.setId !== setId), ...own],
      running ? { views: ['player', 'table', 'badge', 'props'] } : undefined);
  },
});
_callModelReady = true;

// ── Snap to call: the detector's box under the click, else the signal (annotations.ts _runSnap) ──
// Without a run of the picked model on the recording, a snap runs it on the seconds around the
// click only (no boxes shown) and snaps again once its rows are there; until then, and
// where it finds nothing, Snap follows the signal.
if (player.spectrogramLabels) {
  const layer = player.spectrogramLabels;
  let lastSnap = 0;   // a failed detection reports only if no later snap took its place
  layer.snapBoxSource = (time, freq, conf) => {
    const id = recordingManager?.activeId || null, snap = ++lastSnap;
    const found = birdboxPanel.boxAt(id, time, freq, conf);
    if (!found && !birdboxPanel.running && player._state?.audioBuffer) {
      const { origin } = birdboxPanel.model;   // another model may be picked meanwhile
      selectionMeta.textContent = `Snap: ${origin} looks for calls around the click…`;
      birdboxPanel.detectNear(id, time)
        .then((ran) => { if (ran && (recordingManager?.activeId || null) === id) layer.refreshSnap(); })
        .catch((err) => {
          if (snap === lastSnap && (recordingManager?.activeId || null) === id) selectionMeta.textContent = `Snap: ${origin} failed (${err?.message || err})`;
        });
    }
    return found;
  };
}

// ── Similar calls: suggestions from one own label (similar calls plan) ──
// Correlation over the whole recording (app/similarSpectrogram.ts), call boxes only refine
// bounds (app/suggest-similar.ts). Suggestions sit in a locked 'Similar' set, so they show and
// copy (✓) like detections; the review bar walks through them best first.
const _similarRejected = new Map();   // recordingId → Set of suggestionKey()
let _similarRun = 0;                  // newer search cancels an older one
let _similarSession = null;           // worker of the current search: re-ranks after each decision
const _similarHitOf = new Map();      // suggestion id → hit index in the session

function similarSetId() {
  let id = [...state.labelSets.entries()].find(([, s]) => s.origin === SIMILAR_ORIGIN)?.[0];
  if (!id) id = createLabelSet({ name: 'Similar calls', origin: SIMILAR_ORIGIN, locked: true }, { silent: true }).id;
  return id;
}

/** An own, named label with a box can be an exemplar. */
function canFindSimilar(lbl) {
  return !!lbl && lbl.origin !== SIMILAR_ORIGIN && !lbl.readonly && !state.labelSets.get(lbl.setId)?.locked
    && !!String(lbl.label || '').trim()
    && lbl.end > lbl.start && !lbl.fullBand && lbl.freqMax > lbl.freqMin;
}

/**
 * The suggestion under review stands out and can be resized (fine corrections before copying);
 * the others stay locked. `id` null: none (review closed).
 */
/** After labels were loaded or restored: only the item of an open review stays unlocked. */
function syncActiveSimilar() {
  let id = null;
  try {
    // Labels restored (e.g. undo): the review keeps only suggestions that still exist, closes without any
    if (similarReview.isOpen) {
      similarReview.retain(new Set(state.labels.filter((l) => l.origin === SIMILAR_ORIGIN).map((l) => l.id)));
      // The restore may have undone copies whose corrections were counted: start the mean afresh
      _similarCorrections.length = 0;
    }
    id = similarReview.currentId;
  } catch { /* before the review exists (early session restore) */ }
  setActiveSimilar(id && state.labels.some((l) => l.id === id) ? id : null);
}

function setActiveSimilar(id) {
  const ids = state.labels.filter((l) => l.origin === SIMILAR_ORIGIN && l.similar
    && (!!l.similar.active !== (l.id === id) || l.readonly === (l.id === id))).map((l) => l.id);
  if (ids.length) labelStore.update(ids, (l) => ({ ...l, readonly: l.id !== id, similar: { ...l.similar, active: l.id === id } }));
}

const _similarCorrections = [];   // corrections of copied suggestions in this review (suggest-similar.ts)

/**
 * Copied user-corrected suggestions: the ones the user has not edited move to their box as
 * found plus the mean correction (recomputed from `found` each time, so a new mean replaces the old).
 */
function spreadSimilarCorrections() {
  const d = meanCorrection(_similarCorrections);
  if (!d) return;
  const audio = player._state?.audioBuffer;
  const nyquist = (audio?.sampleRate || Infinity) / 2, duration = audio?.duration || Infinity;
  // Only this review's suggestions (an earlier group's may still be on screen)
  const ids = state.labels.filter((l) => l.origin === SIMILAR_ORIGIN && l.similar?.found && !l.similar.active
    && similarReview.has(l.id) && !correctionOf(l)).map((l) => l.id);
  if (!ids.length) return;
  labelStore.update(ids, (l) => {
    const box = applyCorrection(l.similar.found, d, nyquist, duration);
    return { ...l, ...box, similar: { ...l.similar, shown: box } };
  });
}

installOverlayPeekKey();   // hold H: hide bars and label captions to see the spectrogram under them
const similarReview = new SimilarReview({
  onFocus: (id) => {
    const lbl = state.labels.find((l) => l.id === id);
    if (!lbl) return;
    setActiveSimilar(id);
    player.selectLabel(id);
    player.playLabelSegment(lbl);
  },
  onPlay: (id) => { const lbl = state.labels.find((l) => l.id === id); if (lbl) player.playLabelSegment(lbl); },
  onAccept: (ids) => acceptSimilar(ids),
  onReject: (ids) => rejectSimilar(ids),
  onClose: () => {
    _similarCorrections.length = 0;
    endSimilarSession();
    dropUncopiedSimilar();
    groupReview.resume(_groupNamed); _groupNamed = false;
  },
  // Escape while resizing the box under review cancels the resize, not the review
  busy: () => !!player.spectrogramLabels?._editing,
  // Sits at the bottom of the spectrogram (low band, mostly noise) instead of over the label tracks
  anchor: () => player._state?.d?.canvasWrapper?.getBoundingClientRect() || null,
});

/** Leaving the review drops the suggestions not copied (copies are own labels by now; group previews stay). */
function dropUncopiedSimilar() {
  const left = new Set(state.labels.filter((l) => l.origin === SIMILAR_ORIGIN && l.similar && !l.similar.preview).map((l) => l.id));
  if (left.size) { labelStore.remove(left); syncToPlayer(); }
}

function closeSimilarReview() {
  // A session restore can switch recordings before the similar-calls code below has run (its lets are not set yet)
  try {
    similarReview.close();
    endSimilarSession();
    _similarRun++;
    selectionMeta.classList.remove('is-busy');
  } catch { /* before the review exists */ }
}

function endSimilarSession() {
  _similarSession?.dispose();
  _similarSession = null;
  _similarHitOf.clear();
}

/** Tell the search about decisions (accepted = more exemplars, rejected = counter-examples), then re-rank the review. */
let _similarFeed = Promise.resolve();
function feedSimilarDecisions(ids, accepted) {
  const session = _similarSession;
  // A corrected box (resized under review) tells where the call really sits
  const idx = ids.map((id) => ({ i: _similarHitOf.get(id), moved: hitMove(state.labels.find((l) => l.id === id)) }))
    .filter((x) => x.i !== undefined);
  if (!session || !idx.length) return;
  _similarFeed = _similarFeed.then(async () => {
    let ranks = null;
    for (const { i, moved } of idx) ranks = await session.decide(i, accepted, moved);
    if (session !== _similarSession || !ranks) return;
    const scores = new Map();
    for (const [id, i] of _similarHitOf) scores.set(id, ranks[i]);
    similarReview.rescore(scores);
  }).catch(() => { /* search closed meanwhile */ });
}

async function findSimilarCalls(exemplar, { template = null } = {}) {
  // With a template the exemplar is a label of another recording (carried)
  if (!template && !canFindSimilar(exemplar)) { selectionMeta.textContent = 'Find similar: needs a named label with a box (not full band)'; return; }
  const audio = player._state?.audioBuffer;
  if (!audio) return;
  const run = ++_similarRun, recordingId = recordingManager?.activeId || null;
  const searchToken = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  // One review at a time: both would take Enter
  try { groupReview.close(); } catch { /* before the overview exists */ }
  // A recording that gets its id only now (just loaded) is no switch
  const stale = () => run !== _similarRun || (!!recordingId && (recordingManager?.activeId || null) !== recordingId);
  selectionMeta.textContent = `Looking for calls like ${exemplar.label}…`;
  selectionMeta.classList.add('is-busy');
  try {
    // Spectrogram and correlation both run in the session's worker: the page stays usable
    endSimilarSession();
    const session = _similarSession = new SimilarSession();
    const hits = await session.findInAudio(audio, ...searchBand(exemplar, audio.sampleRate), template ? { template }
      : { start: exemplar.start, end: exemplar.end, freqMin: exemplar.freqMin, freqMax: exemplar.freqMax });
    if (stale()) { if (session === _similarSession) endSimilarSession(); return; }
    if (!hits) { endSimilarSession(); selectionMeta.textContent = 'Find similar: spectrogram not ready yet, try again in a moment'; return; }
    const setId = similarSetId();
    if (!_similarRejected.has(recordingId)) _similarRejected.set(recordingId, new Set());
    let n = 0;
    const suggestions = buildSuggestions(exemplar, hits, {
      labels: state.labels.filter((l) => l.setId !== setId),
      boxes: callBoxesOf(state.labels, birdboxPanel.model.origin),
      rejected: _similarRejected.get(recordingId),
      // Unique beyond this page load: copies keep adoptedFrom.id, a reused id would count as copied
      setId, recordingId, newId: () => `similar_${searchToken}_${++n}`,
      onPick: (sug, i) => _similarHitOf.set(sug.id, i),
    });
    // One exemplar at a time: its suggestions replace earlier ones (and their corrections)
    labelStore.replaceAll(state.labels.filter((l) => l.setId !== setId).concat(suggestions));
    _similarCorrections.length = 0;
    state.hiddenSetIds?.delete(setId);
    syncToPlayer();
    if (!suggestions.length) { selectionMeta.textContent = `No further calls like ${exemplar.label} found`; similarReview.close(); return; }
    selectionMeta.textContent = `${suggestions.length} call${suggestions.length === 1 ? '' : 's'} like ${exemplar.label}${template ? ' (label from another recording)' : ''}: Enter copies, X rejects`;
    similarReview.open(exemplar.label, suggestions.map((s) => ({ id: s.id, score: s.similar.score })));
  } catch (err) {
    console.error('Find similar failed', err);
    if (!stale()) selectionMeta.textContent = `Find similar failed (${err?.message || err})`;
  } finally {
    if (run === _similarRun) selectionMeta.classList.remove('is-busy');
  }
}

// ── Carry a label to other recordings ─────────────────────────────
// Its patch (template) goes along; every other recording opened afterwards is searched for it
// once and its review opens. In Lite, "Find similar in project" first lets Perch pick the
// recordings and spots (Similar panel); opening a hit then runs this search there.
let _carried = null;   // { exemplar, template, recordingId, searched: Set<recordingId> }

async function carrySimilarExemplar(lbl, { perch = false } = {}) {
  if (!canFindSimilar(lbl)) { selectionMeta.textContent = 'Needs a named label with a box (not full band)'; return; }
  const audio = player._state?.audioBuffer;
  if (!audio) return;
  const spec = await bandSpectrogram(audio, ...searchBand(lbl, audio.sampleRate));
  const template = spec && templateFrom(spec, lbl);
  if (!template) { selectionMeta.textContent = 'This label is too small to look for'; return; }
  const recordingId = recordingManager?.activeId || null;
  const exemplar = { id: lbl.id, label: lbl.label, scientificName: lbl.scientificName || '', commonName: lbl.commonName,
    color: lbl.color, start: lbl.start, end: lbl.end, freqMin: lbl.freqMin, freqMax: lbl.freqMax };
  _carried = { exemplar, template, recordingId, searched: new Set([recordingId]) };
  selectionMeta.textContent = perch
    ? `Perch looks for ${lbl.label} in the project; open a hit to check the calls there`
    : `Looking for ${lbl.label} in every recording you open next`;
  if (perch && similarPanel) {
    const entry = recordingManager.getActive();
    if (entry?.path) { sidebar.setActive('similar'); similarPanel.searchFor({ path: entry.path, start: lbl.start, end: lbl.end }); }
  }
}

/** M3 "Similar to these": the labels become Perch examples of their species, trained and ranked in Similar. */
async function similarToThese(ids) {
  const ls = state.labels.filter((l) => ids.includes(l.id) && l.end > l.start);
  const path = recordingManager.getActive()?.path;
  if (!ls.length || !similarPanel) return;
  if (!path) { selectionMeta.textContent = 'Similar to these: only for recordings of the project folder'; return; }
  sidebar.setActive('similar');
  await similarPanel.similarToThese(ls[0].label, ls.map((l) => ({ path, start: l.start, end: l.end })));
}

function stopCarrying() {
  if (_carried) selectionMeta.textContent = `Stopped looking for ${_carried.exemplar.label}`;
  _carried = null;
}

/** A recording became ready: search it for the carried label once. */
function searchCarried(readyAudio, epoch) {
  const id = recordingManager?.activeId || null;   // a local file gets its id only after 'ready'
  // Only the audio that became ready, and no switch to another recording since (its own 'ready' follows)
  if (!_carried || !id || _carried.searched.has(id) || !readyAudio
    || player._state?.audioBuffer !== readyAudio || epoch !== _activations) return;
  _carried.searched.add(id);
  findSimilarCalls(_carried.exemplar, { template: _carried.template });
}

function acceptSimilar(ids) {
  if (!OWN_SOURCE_ID) return;
  const want = new Set(ids);
  const picked = state.labels.filter((l) => want.has(l.id) && l.origin === SIMILAR_ORIGIN);
  const src = labelsToAdopt(picked, state.labels, OWN_SOURCE_ID);   // ✓ on the box may have copied it already
  if (!picked.length) return;
  if (!src.length) { labelStore.remove(want); return; }
  feedSimilarDecisions(picked.map((l) => l.id), true);
  const undo = snapshotLabels();
  for (const l of picked) { const d = correctionOf(l); if (d) _similarCorrections.push(d); }
  const copies = adoptLabels(src, OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets));
  labelStore.replaceAll(state.labels.filter((l) => !want.has(l.id)).concat(copies));
  if (picked.some((l) => correctionOf(l))) spreadSimilarCorrections();
  touchOwnSet(OWN_SOURCE_ID);
  const n = copies.length;
  showUndoToast(`Copied ${n} similar call${n === 1 ? '' : 's'} as ${src[0].label}`, () => {
    undo();
    // The snapshot holds the suggestions of then; the review is closed now (or closes here): drop them
    if (similarReview.isOpen) similarReview.close(); else dropUncopiedSimilar();
  });
}

function rejectSimilar(ids) {
  const want = new Set(ids);
  feedSimilarDecisions(ids, false);
  const rejected = _similarRejected.get(recordingManager?.activeId || null);
  for (const l of state.labels) if (want.has(l.id)) rejected?.add(l.similar?.key || suggestionKey(l.scientificName || l.label, l.start));
  labelStore.remove(want);
  similarReview.retain(new Set(state.labels.filter((l) => l.origin === SIMILAR_ORIGIN).map((l) => l.id)), { decided: true });
}

// ── Overview: groups of similar calls (domain/similar/cluster.ts) ──
// Call boxes (of the picked model) not yet labelled are grouped; the bar walks through the groups, largest first.
// The current group shows as dotted suggestions; naming it gives them the species and opens the
// member review (Enter / X / Shift+Enter as for similar calls). Strays are rejected there.
let _groups = null;          // { recordingId, boxes, features, groups, token, capped }
const MAX_GROUP_BOXES = 1500; // n × n distances: 1500 → 18 MB, about a second
let _groupNamed = false;     // member review was opened by naming a group

const groupReview = new GroupReview({
  onShow: (i) => showGroup(i),
  onPlay: (i) => {
    const g = _groups?.groups[i];
    const lbl = g && state.labels.find((l) => l.id === groupLabelId(i, 0));
    if (lbl) player.playLabelSegment(lbl);
    else if (g) player.playLabelSegment(_groups.boxes[g.members[0]]);
  },
  onName: (i) => nameGroup(i),
  onRegroup: (cut) => regroup(cut),
  onClose: () => {
    // Unnamed group previews go; named suggestions stay until copied or rejected
    labelStore.replaceAll(state.labels.filter((l) => !l.similar?.preview));
    _groups = null;
    syncToPlayer();
  },
  anchor: () => player._state?.d?.canvasWrapper?.getBoundingClientRect() || null,
});

// Unique per grouping run: copies keep adoptedFrom.id, and a later run's group 0 must not look copied
const groupLabelId = (gi, k) => `group_${_groups?.token}_${gi}_${k}`;

/** Call boxes of the recording on screen that no own label covers yet. */
/** Own labels; a call box with one over it (time IoU ≥ 0.5, overlapping band) counts as labelled. */
function coveredByOwn() {
  const own = state.labels.filter((l) => l.origin !== SIMILAR_ORIGIN && !isBoxOrigin(l.origin) && !l.readonly);
  return (b) => own.some((l) => timeIoU(b, l) >= 0.5 && Math.min(b.freqMax, l.freqMax) > Math.max(b.freqMin, l.freqMin));
}

function unlabelledBoxes() {
  const covered = coveredByOwn();
  return callBoxesOf(state.labels, birdboxPanel.model.origin).filter((b) => !covered(b));
}

async function groupSimilarCalls(cut = DEFAULT_CUT) {
  const audio = player._state?.audioBuffer;
  if (!audio) return;
  closeSimilarReview();
  let boxes = unlabelledBoxes();
  // Grouping keeps an n × n distance matrix: the most confident boxes only on very dense recordings
  const capped = boxes.length > MAX_GROUP_BOXES;
  if (capped) boxes = [...boxes].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)).slice(0, MAX_GROUP_BOXES);
  if (boxes.length < 2) {
    selectionMeta.textContent = boxes.length ? 'Only one call box without a label' : 'No call boxes yet: run "Detect calls" first';
    return;
  }
  const recordingId = recordingManager?.activeId || null;
  selectionMeta.textContent = `Grouping ${boxes.length} calls…`;
  const patches = await callPatches(audio, boxes, { yieldEvery: () => new Promise((r) => setTimeout(r, 0)) });
  if (!patches || (recordingManager?.activeId || null) !== recordingId) return;
  const keep = boxes.map((_, i) => i).filter((i) => patches[i]);
  const features = keep.map((i) => callFeature(patches[i]));
  _groups = { recordingId, boxes: keep.map((i) => boxes[i]), features, groups: [], token: '', capped };
  regroup(cut);
}

function regroup(cut) {
  if (!_groups) return;
  // Calls copied since the grouping started are labelled now: never offer them again (by geometry,
  // since a new run gives them new ids)
  const covered = coveredByOwn();
  const keep = _groups.boxes.map((_, i) => i).filter((i) => !covered(_groups.boxes[i]));
  _groups.boxes = keep.map((i) => _groups.boxes[i]);
  _groups.features = keep.map((i) => _groups.features[i]);
  _groups.groups = groupCalls(_groups.features, { cut });
  _groups.token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const n = _groups.groups.length, inGroups = _groups.groups.reduce((s, g) => s + g.members.length, 0);
  const cap = _groups.capped ? ` (the ${MAX_GROUP_BOXES} most confident boxes)` : '';
  if (!n) { selectionMeta.textContent = `No groups: every call is different at this setting${cap}`; groupReview.close(); return; }
  selectionMeta.textContent = `${inGroups} of ${_groups.boxes.length} calls in ${n} group${n === 1 ? '' : 's'}${cap}: Enter names a group`;
  groupReview.open(_groups.groups.map((g) => ({ size: g.members.length })), cut);
}

/** The group's members as dotted, unnamed suggestions (replacing the previous preview). */
function showGroup(gi) {
  const g = _groups?.groups[gi];
  if (!g) return;
  const setId = similarSetId();
  const preview = g.members.map((m, k) => {
    const b = _groups.boxes[m];
    return {
      id: groupLabelId(gi, k), start: b.start, end: b.end, freqMin: b.freqMin, freqMax: b.freqMax, fullBand: false,
      label: `Group ${gi + 1}`, origin: SIMILAR_ORIGIN, readonly: true, confidence: Math.round(g.scores[k] * 1000) / 1000,
      setId, ...(_groups.recordingId ? { recordingId: _groups.recordingId } : {}),
      similar: { sourceLabelId: null, score: g.scores[k], sources: ['group', b.origin], group: gi, preview: true,
        found: { start: b.start, end: b.end, freqMin: b.freqMin, freqMax: b.freqMax } },
    };
  });
  labelStore.replaceAll(state.labels.filter((l) => !l.similar?.preview).concat(preview));
  state.hiddenSetIds?.delete(setId);
  syncToPlayer();
  player.selectLabel(preview[0].id);
  player.playLabelSegment(preview[0]);
}

/** Name the group (template species, else the name dialog), then review its members. */
function nameGroup(gi) {
  const g = _groups?.groups[gi];
  if (!g) return;
  const apply = ({ name, color, scientificName = '', tags = {} }) => {
    if (!String(name || '').trim()) return;
    const ids = new Set(g.members.map((_, k) => groupLabelId(gi, k)));
    const items = [];
    for (const l of state.labels) {
      if (!ids.has(l.id)) continue;
      Object.assign(l, { label: name, scientificName: scientificName || '', ...(color ? { color } : {}),
        ...(tags && Object.keys(tags).length ? { tags: { ...tags } } : {}) });
      l.similar = { ...l.similar, preview: false };
      items.push({ id: l.id, score: l.similar.score });
    }
    syncToPlayer();
    _groupNamed = true;
    groupReview.suspend();
    similarReview.open(name, items);
  };
  const tpl = adoptTemplate();
  if (tpl?.name) { apply({ name: tpl.name, color: tpl.color, scientificName: tpl.scientificName, tags: tpl.tags }); return; }
  const layer = player.spectrogramLabels;
  openLabelNameEditor({
    layer, player,
    anchorEl: layer?.overlay?.querySelector?.(`.spectrogram-label-region[data-id="${groupLabelId(gi, 0)}"]`) || layer?.overlay,
    initialValue: '', initialColor: null, initialTags: {}, initialScientificName: '',
    title: `Name ${g.members.length} similar calls`,
    onSubmit: apply,
  });
}

document.getElementById('birdboxGroupBtn')?.addEventListener('click', () => groupSimilarCalls());

/** Drop the call-box detectors' kept rows (of one recording, or all; `origin`: of one model) so no slider change or late update brings removed boxes back. */
function forgetBirdboxResults(recordingId, origin) {
  let panel;
  try { panel = birdboxPanel; } catch { return; }   // a project restored before the panel exists
  if (recordingId === undefined) panel.forgetAll(origin); else panel.forget(recordingId, origin);
}

// ── Recording context (date/time, location, device) ──────────────
// One source for BirdNET's geo filter and Explore; manual values override XC / GUANO / file name.
const recordingContextBlock = new RecordingContextBlock({
  el: propsPanel.contextEl,
  mapEl: propsPanel.contextMapEl,
  onChange: (field, value) => {
    const entry = recordingManager.getActive();
    if (!entry) return;
    const manual = { ...(entry.context || {}) };
    if (value == null || value === '') delete manual[field]; else manual[field] = value;
    recordingManager.update(entry.id, { context: manual });
    renderRecordingContext();
  },
});

function currentRecordingContext() {
  const entry = recordingManager.getActive();
  if (!entry) return null;
  return resolveRecordingContext({
    manual: entry.context,
    xc: entry.xcRecordingMeta || state.recordingMeta,
    // The player's GUANO when the entry has none yet (a new file is added after its first load).
    guano: entry.guano || player.ultrasoundInfo?.guano || null,
    start: entry.recordingStart || player.recordingStart || null,
    filename: entry.filename,
  });
}

function recordingContextForAnalysis() {
  const ctx = currentRecordingContext();
  return ctx ? { coords: ctx.coords.value, date: ctx.date.value } : null;
}

function renderRecordingContext() {
  const ctx = currentRecordingContext();
  let durationSec = 0;
  try { durationSec = player.duration || 0; } catch { /* player not ready */ }
  recordingContextBlock.render(ctx, durationSec);
  void refreshEditorSun();
  const line = document.getElementById('birdnetLocationLine');
  if (ctx?.coords.value) {
    const date = ctx.date.value ? ` · ${ctx.date.value}` : '';
    line.textContent = `📍 ${formatCoords(ctx.coords.value, 3)}${date} (${CONTEXT_SOURCE_TEXT[ctx.coords.source]})`;
  } else {
    line.textContent = 'No location set — the geo filter needs one.';
  }
  propsPanel.refreshSeason();
}

document.getElementById('birdnetLocationEditBtn').addEventListener('click', () => { rightBar.setActive('properties'); propsPanel.showRecordingContext(); });
recordingManager.addEventListener('activechange', () => renderRecordingContext());
recordingManager.addEventListener('change', () => renderRecordingContext());
renderRecordingContext();

// GUANO metadata arrives with the ultrasound analysis of a loaded WAV
player.on('ultrasoundinfo', (e) => {
  const entry = recordingManager.getActive();
  const guano = e.detail?.guano || null;
  if (entry && JSON.stringify(entry.guano || null) !== JSON.stringify(guano)) {
    recordingManager.update(entry.id, { guano });
  }
  renderRecordingContext();
});

// ── Explore panel (species cards) ─────────────────────────────────
const explorePanel = new ExplorePanel({
  onOpenRangeMap: ({ scientificName }) => { openSpeciesRangeMap(scientificName).catch((e) => console.warn('[range map]', e)); },
  birdnet,
  getLabels:        () => state.labels,
  getLang:          () => state.taxonomyLang,
  taxonomy,
  getCoords:        () => birdnetPanel.getCoords(),
  getRecordingDate: () => birdnetPanel.getRecordingDate(),
  loadModel:        (onProgress) => birdnetPanel.loadModel(onProgress),
  onSpeciesSelect:  (item) => {
    player.setSpeciesBar(item.name, {
      color: colorForName(item.name),
      scientificName: item.scientificName || '',
    });
  },
  onOpenRefCalls: (item) => openRefCalls({ scientificName: item.scientificName, label: item.name }),
  getSpeciesLists: () => speciesLists.lists,
  onAddToSpeciesList: (id, sci) => {
    const before = [...(speciesLists.get(id)?.species || [])];
    speciesLists.add(id, [sci]);
    showUndoToast(`Added ${sci} to “${speciesLists.get(id)?.name}”`, () => {
      const l = speciesLists.get(id);
      if (l) { l.species.splice(0, l.species.length, ...before); speciesLists.add(id, []); }
    });
  },
});
explorePanel.el.classList.add('analyse-explore');

// ── Geo occurrence for species search ranking ─────────────────────
// Species search ranks locally occurring species first, using the same BirdNET
// area model, coordinates and recording date as the geo filter / Explore list.
const speciesGeo = createSpeciesGeoCache({
  getContext: () => {
    const c = birdnetPanel.getCoords?.();
    return c ? { lat: c.lat, lon: c.lon, date: birdnetPanel.getRecordingDate?.() || null } : null;
  },
  fetchScores: async (ctx) => {
    if (!birdnet.loaded) await birdnetPanel.loadModel();
    if (!birdnet.hasAreaModel) return null;
    const res = await birdnet.setLocation(ctx.lat, ctx.lon, { date: ctx.date || undefined });
    // A failed setLocation would leave the previous location's scores in the worker.
    if (!res?.ok) throw new Error('setLocation failed');
    const all = await birdnet.getAllSpecies();
    return new Map(all.filter((sp) => sp.geoscore != null).map((sp) => [sp.scientific, sp.geoscore]));
  },
  onUpdate: () => { speciesSearchWidgets.forEach((w) => w.refresh?.()); labelList.render(_shownLabels()); labelViews.invalidate('suggestions'); },
  onError: (err) => console.warn('[species search] geo ranking unavailable:', err?.message || err),
});
const speciesGeoScore = (sci) => speciesGeo.score(sci);
const refreshSpeciesGeoScores = () => speciesGeo.refresh();
/** Widgets that should re-render once geo scores arrive. */
const speciesSearchWidgets = new Set();
/** createSpeciesSearchWidget + geo refresh on focus. */
function createGeoAwareSpeciesSearch(opts) {
  const w = createSpeciesSearchWidget(opts);
  speciesSearchWidgets.add(w);
  w.input.addEventListener('focus', () => { refreshSpeciesGeoScores(); });
  const destroy = w.destroy;
  w.destroy = () => { speciesSearchWidgets.delete(w); destroy(); };
  return w;
}
document.getElementById('panelBirdnet').appendChild(explorePanel.el);
/** Lite spaces (src/app/lite/spaces.ts); null in the web app and until built. */
let spaces = null;
/** Spaces: the library's parts, one panel each (Browse). */
const LIB_PARTS = ['recordings', 'fields', 'map', 'stats', 'selection', 'calendar'];
const libraryHosts = Object.fromEntries(LIB_PARTS.map((k) => {
  const el = document.createElement('div');
  el.className = 'space-fill';
  return [k, el];
}));
const embedMapHost = document.createElement('div');
embedMapHost.className = 'space-fill';
let mountLibraryPanel = () => {};
/** Spaces: a library part's panel (map, stats) became visible. */
let libraryPartShown = (_part) => {};
let libraryQuiet = () => {};
let libraryForgetPictures = null;
/** Spaces: the new-dataset dialog of the library (view bar "Save as dataset"). */
let librarySaveAsDataset = () => {};
/** Open a catalog row in Annotate (Ctrl K recordings); set where the library lives. */
let libraryOpenRow = async (_row) => {};
/** Spaces: the one catalog view (filter, dataset, selection) all panels and the view bar share; null without a catalog. */
let catalogView = null;
/** Spaces: shortcuts of Browse while nothing in it has the focus. */
let browseKey = () => {};
/** Spaces: the Annotate panel "View" (list of the catalog view with review state); null until built. */
let viewList = null;
/** Catalog recording confirmed open: { entryId (recording manager), rowId (catalog) }; set only after it loaded. */
let catalogOpen = null;
/** Catalog id of the recording in the editor, null when the editor shows another one (Files, link). */
function openCatalogRowId() {
  return catalogOpen && recordingManager.getActive()?.id === catalogOpen.entryId ? catalogOpen.rowId : null;
}
const viewListHost = document.createElement('div');
viewListHost.className = 'space-fill';
let mountViewList = () => {};
let importProjectFolder = () => {};
/** Annotate shows what is selected: set once the library exists. */
let openSelectedRow = async () => {};
/** Current row when Annotate was left: a different one afterwards was selected on purpose. */
let _rowWhenLeft;
let _spaceShown = null;
/** Start screen of Lite, once it was shown. */
let _home = null;
const currentRowId = () => catalogView?.rows[catalogView.current]?.id ?? null;
let _embedMapOpened = false;
/** Store size the hosted map was last loaded for (null: not read yet). */
let _embedStoreKey = null;
// ── Similar (Perch-2 embeddings, Lite + folder project only) ──────
let similarPanel = null;   // Lite + folder project: Perch search over the project
if (isLite()) {
  similarPanel = new SimilarPanel({
    getRoot: () => (projectKind === 'folder' && projectStore?.rootPath) || null,
    contextOf: (path) => {
      const e = recordingManager.getAll().find((x) => x.path === path);
      return e ? { manual: e.context, xc: e.xcRecordingMeta } : null;
    },
    getQuery: () => {
      const entry = recordingManager.getActive();
      if (!entry?.path) return null;
      const sel = state.selected;
      if (sel && sel.end > sel.start) return { path: entry.path, start: sel.start, end: sel.end };
      const t = player.currentTime || 0;
      return { path: entry.path, start: t, end: t };
    },
    openHit: async (hit, play) => {
      let entry = recordingManager.getAll().find((e) => e.path === hit.path);
      if (!entry) {
        entry = recordingManager.add(folderFileEntry(hit.path, { pinned: false }));
        renderProjectLocation();
      }
      if (!play) void spaces?.reveal('editor');   // double-click on the map: open in Annotate
      if (recordingManager.getActive()?.id !== entry.id) await activateRecordingEntry(entry);
      if (play) player.playSegment(hit.start, hit.end);
      else { player.playSegment(hit.start, hit.end); player.pause(); }
    },
    // Read when the map is created: the panel once the spaces exist, else the overlay.
    get mapHost() {
      return spaces ? {
        mount: (el) => { embedMapHost.replaceChildren(el); },
        reveal: () => { _embedMapOpened = true; void spaces?.reveal('embeddings'); },
      } : undefined;
    },
    markHits: (hits, polarity) => markSimilarHits(hits, polarity),
    markOf: (hit) => similarMarkOf(hit),
    hitsToView: (paths) => similarHitsToView(paths),
    onInfo: (info) => {
      if (info?.windows) spaces?.setAvailable('embeddings');
      // New or removed windows: the hosted map reloads the next time it is shown.
      const key = info ? `${info.files}:${info.windows}:${info.hopS}` : '';
      if (_embedStoreKey !== null && key !== _embedStoreKey) _embedMapOpened = false;
      _embedStoreKey = key;
    },
  });
  labelStore.subscribe(() => similarPanel?.refreshMarks());
  sidebar.addPanel('similar', {
    icon: AudioLines, label: 'Similar', element: similarPanel.el,
    onActivate: () => similarPanel.refresh(),
  });
}
/** Similar → ✓ present / ✕ absent: time-only labels of the New labels species in the hits' recordings. */
async function markSimilarHits(hits, polarity) {
  const tpl = adoptTemplate();
  if (!tpl?.name) return 'Pick a species under “New labels” first – the hits get that name.';
  const { hitLabels } = await import('../../app/similar-marks.ts');
  const { newLabelId } = await import('../../app/annotation-sets.ts');
  saveCurrentAnnotationsIfNeeded();
  const entryOf = (path) => recordingManager.getAll().find((e) => e.path === path) || null;
  const byPath = hitLabels(hits, tpl, polarity, {
    setId: OWN_SOURCE_ID, layer: activeLayerId(state.labelSets), id: newLabelId,
    existing: (path) => { const e = entryOf(path); return e ? labelsOf(e) : []; },
  });
  const made = [];   // [entryId, ids]
  let n = 0;
  for (const [path, labels] of byPath) {
    let entry = entryOf(path);
    if (!entry) { entry = recordingManager.add(folderFileEntry(path, { pinned: false })); }
    setLabelsOf(entry, [...labelsOf(entry), ...labels]);
    made.push([entry.id, new Set(labels.map((l) => l.id))]);
    n += labels.length;
  }
  if (!n) return `Already marked ${polarity} as ${tpl.name}.`;
  renderProjectLocation();
  touchOwnSet(OWN_SOURCE_ID);
  syncToPlayer();
  scheduleProjectAutosave();
  const recs = byPath.size;
  const msg = `${n} window${n === 1 ? '' : 's'} labelled ${polarity === 'absent' ? 'absent: ' : ''}${tpl.name} in ${recs} recording${recs === 1 ? '' : 's'}`;
  showUndoToast(msg, () => {
    for (const [id, ids] of made) {
      const e = recordingManager.getById(id);
      if (e) setLabelsOf(e, labelsOf(e).filter((l) => !ids.has(l.id)));
    }
    syncToPlayer();
    scheduleProjectAutosave();
  });
  return msg + '.';
}

/** Finds of a detector as own labels of the open recording. */
function addFoundLabels(finds, origin) {
  if (!recordingManager.activeId || !finds.length) return 0;
  const at = new Date().toISOString(), layer = activeLayerId(state.labelSets);
  const labels = finds.map((f) => ({ ...f, id: newLabelId(), origin: 'manual', setId: OWN_SOURCE_ID, readonly: false, ...(layer ? { layer } : {}), createdAt: at, adoptedFrom: { id: null, setId: null, origin } }));
  labelStore.add(labels);
  touchOwnSet(OWN_SOURCE_ID);
  syncToPlayer();
  scheduleProjectAutosave();
  const ids = new Set(labels.map((l) => l.id)), entry = recordingManager.activeId;
  showUndoToast(`${labels.length} label${labels.length === 1 ? '' : 's'} added`, () => {
    if (recordingManager.activeId === entry) labelStore.remove((l) => ids.has(l.id));
    else {
      const e = recordingManager.getById(entry);
      if (e) recordingManager.update(entry, { annotations: (e.annotations || []).filter((l) => !ids.has(l.id)) });
    }
    syncToPlayer();
    scheduleProjectAutosave();
  });
  return labels.length;
}

/** Own label on a hit window (most of the window covered), for the tile badge. */
function similarMarkOf(hit) {
  const e = recordingManager.getAll().find((x) => x.path === hit.path);
  if (!e) return null;
  const all = labelsOf(e);
  const own = all.find((l) => l.setId === OWN_SOURCE_ID
    && Math.min(l.end, hit.end) - Math.max(l.start, hit.start) >= 0.5 * (hit.end - hit.start));
  return own ? { name: own.label || own.scientificName || '?', absent: own.polarity === 'absent' } : null;
}

/** Similar → View: the hits' recordings become a static dataset, opened as the view. */
async function similarHitsToView(paths) {
  const root = projectKind === 'folder' && projectStore?.rootPath;
  if (!root || !catalogView) return 'Hits become a view in projects with a catalog (Browse).';
  const abs = paths.map((p) => `${root.replace(/[\\/]+$/, '')}/${p}`);
  const ids = await catalogApi.idsForPaths(root, abs);
  if (!ids.length) return 'None of these recordings is in the catalog – import the folder in Browse first.';
  const t = new Date();
  const name = `Similar ${t.toLocaleDateString()} ${t.toLocaleTimeString()}`;
  const id = await catalogApi.createDataset(root, 'static', { name, description: `${ids.length} recordings with similar windows`, color: null, filter: null });
  try { await catalogApi.datasetAdd(root, id, { ids }); } catch (e) {
    // No empty dataset left behind (the next "→ View" would make another one); the add error is the one shown.
    await catalogApi.deleteDataset(root, id).catch((d) => console.warn('[similar] could not remove the empty dataset', d));
    throw e;
  }
  catalogView.datasetsChanged();
  await catalogView.setFilter({ datasetId: id }, { activeDs: id });
  return `View: ${ids.length} recording${ids.length === 1 ? '' : 's'} (dataset “${name}”)${ids.length < paths.length ? ` · ${paths.length - ids.length} not in the catalog` : ''}.`;
}
// ── Library (project catalog, Lite + folder project only) ─────────
if (isLite()) {
  const libRoot = () => (projectKind === 'folder' && projectStore?.rootPath) || null;
  const libPanel = document.createElement('div');
  libPanel.className = 'scroll-panel library-panel';
  let libView = null;
  const closeLibrary = () => { libView?.dispose(); libView?.el.remove(); libView = null; void refreshLibraryPanel(); };
  libraryPartShown = (part) => libView?.partShown(part);
  libraryQuiet = () => libView?.quiet();
  libraryForgetPictures = (ids) => libView?.forgetPictures(ids);
  librarySaveAsDataset = () => libView?.saveAsDataset();
  libraryOpenRow = async (row) => {
    const root = libRoot();
    if (!root || !row?.id) return;
    const entry = await openCatalogRecording(catalogRowPath(root, row.id), () => spaces?.reveal('editor'));
    if (entry) noteOpened(row, entry);
    return entry || null;
  };
  /** The file of a catalog row, or null (load error shown) when its folder is not on this computer. */
  async function catalogRowPath(root, id) {
    let why = '';
    // A recording on a server is fetched first (progress in the status line); that can fail.
    const path = await catalogApi.recordingPath(root, id).catch((e) => { why = String(e?.message || e); return null; });
    if (!path) {
      const msg = why || 'This recording\'s source folder is not located on this computer.';
      showLoadError(msg, 'Cannot open');
      // The file label is not shown outside Annotate (e.g. Ctrl K from Browse): say it in a dialog there.
      if (spaces && spaces.active !== 'annotate') void appAlert(msg, { title: 'Cannot open' });
    }
    return path || null;
  }
  /** Spaces: the library lives in Browse (built once, stays while a recording is open in Annotate). */
  mountLibraryPanel = () => {
    const root = libRoot();
    if (libView) return;
    if (!root) {
      libraryHosts.recordings.innerHTML = '<p class="lib-hint space-hint">The library manages large collections of recordings (sites, recorders, time ranges). Open a project folder first (Project tab in Annotate).</p>';
      return;
    }
    libView = new LibraryView({
      className: detectionClassName,
      projectRoot: root,
      embedded: true,
      split: true,
      clips: clipPlayer,
      view: catalogView ?? undefined,
      revealPart: (k) => void spaces?.reveal(`lib-${k}`),
      folderFiles: async () => (await projectStore?.listAudio?.())?.length ?? 0,
      openRecording: async (path, row) => {
        const entry = await openCatalogRecording(path, () => spaces?.reveal('editor'));
        if (entry) noteOpened(row, entry);
      },
    });
    browseKey = (e) => libView?.onSpaceKey(e);
    for (const k of LIB_PARTS) libraryHosts[k].replaceChildren(libView.parts[k]);
    // No catalog at startup (first import now): the library's view becomes the shared one, with its bar.
    if (!catalogView) {
      catalogView = libView.view;
      watchEditorView(catalogView);
      void makeViewBar(catalogView).then((el) => spaces?.setBar(el));
      mountViewList();
      ensureJobs();
    }
  };
  importProjectFolder = () => { mountLibraryPanel(); libView?.importFolder(libRoot()); };
  openCatalogRecordingById = async (id) => {
    const entry = await openCatalogRecording(catalogRowPath(libRoot(), id));
    if (entry) noteOpened({ id }, entry);
    return entry;
  };
  /** Opening a catalog recording marks it "open" in the review (never undoes "done"). */
  function noteOpened(row, entry) {
    const root = libRoot();
    if (row?.id && entry) {
      catalogOpen = { entryId: entry.id, rowId: row.id };
      catalogView?.setCurrentId(row.id);   // N / P go on from this recording, wherever it was opened from
    }
    refreshEditorPlace();
    if (!root || !row?.id || row.review) return;
    catalogApi.setReview(root, [row.id], 'open', true)
      .then(() => catalogView?.noteReview([row.id], 'open', true))
      .catch((e) => console.warn('[review] could not store', e));
  }
  /** Spaces: panel "View" in Annotate — the catalog view as a list to label through (N / P / D). */
  mountViewList = async () => {
    if (viewList) return;
    if (!catalogView) {
      viewListHost.innerHTML = '<p class="lib-hint space-hint">No recordings yet. Add them in Browse, then go through them here one by one.</p>';
      return;
    }
    const { ViewList } = await import('../../ui/panels/library/view-list.ts');
    if (viewList || !catalogView) return;
    const view = catalogView;
    const open = async (i) => {
      const row = view.rows[i];
      if (!row) return;
      view.select(i, { keepPicks: true });
      const entry = await openCatalogRecording(catalogRowPath(view.projectRoot, row.id));
      if (entry) noteOpened(row, entry);
    };
    openSelectedRow = async () => {
      const id = currentRowId();
      if (!recordingManager.getActive()) await open(Math.max(0, view.current));
      else if (id != null && _rowWhenLeft !== undefined && id !== _rowWhenLeft && id !== openCatalogRowId()) await open(view.current);
    };
    viewList = new ViewList(view, {
      open,
      openId: openCatalogRowId,
      setDone: async (ids, done) => {
        const review = done ? 'done' : 'open';
        await catalogApi.setReview(view.projectRoot, ids, review);
        view.noteReview(ids, review);
      },
    });
    viewListHost.replaceChildren(viewList.el);
  };
  let _catalogOpenSeq = 0;
  /**
   * Open a catalog recording in the editor, where it lies (never copied).
   * In the project folder: the same project-relative entry as the Project tab and
   * Similar use (reused if present). Outside: matched only by its absolute path.
   * A newer open wins; read errors are shown and the library stays open.
   * Returns the entry once the recording is loaded and active (path: a string or a promise of one).
   */
  async function openCatalogRecording(pathOrPromise, beforeActivate) {
    // The order is that of the requests: a path still being looked up belongs to its request.
    const seq = ++_catalogOpenSeq;
    const path = await pathOrPromise;
    if (seq !== _catalogOpenSeq || !path) return;
    const root = libRoot();
    const rel = root ? projectRelativePath(root, path) : null;
    let entry = recordingManager.getAll().find((e) => (rel ? e.path === rel : !e.path && e.filePath === path));
    let audio = null;
    if (!entry || (!rel && !entry.audioUrl)) {
      let file = null;
      try { file = await fileReplacements.read(() => (rel ? projectStore.readAudio(rel) : readAudioPath(path))); }
      catch (e) { if (seq === _catalogOpenSeq) showLoadError(`Could not read ${path}: ${e?.message || e}`, 'Cannot open'); return; }
      if (seq !== _catalogOpenSeq) return;
      if (!file) { showLoadError(`File not found: ${path}`, 'Cannot open'); return; }
      if (!rel) audio = { audioUrl: URL.createObjectURL(file), isBlobUrl: true };
    }
    if (seq !== _catalogOpenSeq) return;
    // not into "Open recent": it belongs to its project, which is listed there itself
    // pinned false: kept in the project only once it has labels (workspaceProject.keepRecording)
    if (!entry) {
      entry = recordingManager.add(rel ? folderFileEntry(rel, { pinned: false })
        : { source: 'file', filename: path.split(/[\\/]/).pop() || path, filePath: path, pinned: false, ...audio });
      renderProjectLocation();
    } else if (audio) {
      recordingManager.update(entry.id, audio);
    }
    await beforeActivate?.();
    if (seq !== _catalogOpenSeq) return;
    if (!await activateRecordingEntry(entry)) return;   // load error shown already; not "opened"
    return entry;
  }
  const openLibrary = (startImport = false) => {
    const root = libRoot();
    if (!root) return;
    if (spaces) {
      void spaces.reveal('lib-recordings').then(() => {
        libView?.focus();
        if (startImport) libView?.el.querySelector('[data-act="open-import"]')?.click();
      });
      return;
    }
    libView?.dispose();
    libView?.el.remove();
    libView = new LibraryView({
      className: detectionClassName,
      projectRoot: root,
      onClose: closeLibrary,
      clips: clipPlayer,
      openRecording: (path) => openCatalogRecording(path, closeLibrary),
    });
    document.body.appendChild(libView.el);
    libView.focus();
    if (startImport) libView.el.querySelector('[data-act="open-import"]')?.click();
  };
  async function refreshLibraryPanel() {
    const root = libRoot();
    if (!root) {
      libPanel.innerHTML = '<p class="lib-hint">The library manages large collections of recordings (sites, recorders, time ranges). Open a project folder first (Project tab).</p>';
      return;
    }
    let stats = '';
    try {
      const f = await catalogApi.facets(root, {});
      stats = f.total ? `${f.total.toLocaleString()} recordings · ${formatBytes(f.bytes)} · ${f.sites.length} sites · ${f.devices.length} recorders`
        : 'No recordings imported yet.';
    } catch (e) { stats = `Catalog error: ${e}`; }
    libPanel.innerHTML = `<div class="lib-panel-stats"></div><div class="lib-panel-actions">
      <button class="btn btn--primary" data-lib="open">Open library</button>
      <button class="btn" data-lib="import">Add recordings…</button></div>`;
    libPanel.querySelector('.lib-panel-stats').textContent = stats;
  }
  // Top bar pill "Receiving": open the library on "Phones".
  document.addEventListener('signavis:show-phones', () => {
    if (!libRoot()) return;
    openLibrary();
    const show = () => libView?.showPhones();
    if (spaces) void spaces.reveal('lib-recordings').then(show); else show();
  });
  libPanel.addEventListener('click', (e) => {
    const act = e.target.closest('[data-lib]')?.dataset.lib;
    if (act) openLibrary(act === 'import');
  });
  sidebar.addPanel('library', {
    icon: Library, label: 'Library', element: libPanel,
    onActivate: () => void refreshLibraryPanel(),
  });
}
// Project is the starting point: set + recordings
sidebar.setActive('project');

// ── Sync & export ─────────────────────────────────────────────────
/**
 * Save current state.labels into the active RecordingEntry when appropriate.
 * Guards against overwriting stored annotations with an empty in-memory state
 * on page reload. Also handles the case where state.labels contains labels
 * but state._labelsEntryId wasn't set (race/edge cases) by saving them
 * into the currently active entry and marking ownership.
 */
/**
 * Labels as saved with the recording: suggestions of a similar-calls review are left out
 * (they live only while the review is open; copies are own labels). Group previews stay.
 */
function labelsToSave() {
  return state.labels.filter((l) => !(l.origin === SIMILAR_ORIGIN && l.similar && !l.similar.preview));
}

function saveCurrentAnnotationsIfNeeded() {
  const activeId = recordingManager?.activeId;
  const todo = labelsToStore(labelStore.entryId, labelsToSave(), activeId, recordingManager?.getActive()?.annotations, labelStore.savedEarly);
  if (!todo) return;
  recordingManager.saveAnnotations(todo.labels);
  if (todo.claim) labelStore.claim(activeId);
  else labelStore.savedEarly = todo.early;
  scheduleProjectAutosave();   // saveAnnotations only updates the entry, not the project store
}
function _computeLockedIds() {
  return state.labels
    // The similar-call suggestion under review is resizable (fine corrections before copying)
    .filter(l => l.readonly || (l.setId && state.labelSets.get(l.setId)?.locked && !(l.origin === SIMILAR_ORIGIN && l.similar?.active)))
    .map(l => l.id);
}

function _pushLockedIds(lockedIds) {
  player.spectrogramLabels?.setLockedIds?.(lockedIds);
  player.annotations?.setLockedIds?.(lockedIds);
  propsPanel.setLockedIds?.(lockedIds);
  labelList.setLockedIds?.(lockedIds);
}

/** state.labels without detections already adopted (✓ converts them into own labels). */
const SHOW_ADOPTED_KEY = 'signavis-show-adopted';
let _showAdopted = readFlag(SHOW_ADOPTED_KEY, false);
function _shownLabels() {
  return OWN_SOURCE_ID && !_showAdopted ? withoutAdopted(state.labels, OWN_SOURCE_ID) : state.labels;
}

function _visibleLabels() {
  const hSets = state.hiddenSetIds;
  const hSpecies = state.hiddenSpeciesKeys;
  const hLayers = state.hiddenLayers;
  const shown = _shownLabels();
  if (!hSets.size && !hSpecies.size && !hLayers.size) return shown;
  return shown.filter((l) => {
    const setKey = l.setId || '';
    if (setKey && hSets.has(setKey)) return false;
    if (setKey === OWN_SOURCE_ID && hLayers.has(l.layer || DEFAULT_LAYER_ID)) return false;
    if (hSpecies.has(`${setKey}|${l.label || '(unlabeled)'}`)) return false;
    return true;
  });
}

// BirdNET detections cover the whole band; labels saved before 'fullBand' existed get it here
function _playerLabels() {
  return _visibleLabels().map((l) => ((l.origin === 'BirdNET' || isFullBandOwn(l)) && l.fullBand === undefined ? { ...l, fullBand: true } : l));
}

/** Something besides the labels changed (sets, visibility, locks): save, redraw every view. */
function syncToPlayer() {
  saveCurrentAnnotationsIfNeeded();
  labelViews.invalidate('player', 'list', 'badge', 'explore', 'props');
  scheduleProjectAutosave();
}

/** Like syncToPlayer, but leaves the label list alone (spectrogram, table, badge, properties). */
function syncToPlayerSoft() {
  labelViews.invalidate('player', 'table', 'badge', 'props');
}

/** Push a multi-selection change to every view that can show it. */
function syncMultiSelected(ids) {
  try { labelTable?.setMultiSelected(ids); } catch (e) {}
  try { player.spectrogramLabels?.setMultiSelected(ids); } catch (e) {}
  try { player.annotations?.setMultiSelected(ids); } catch (e) {}
  try { player.setMultiSelectedOverview?.(ids); } catch (e) {}
}

function toLabelExport() {
  const out = {
    labels: state.labels.map((l) => ({
      id: l.id,
      label: l.label,
      scientificName: l.scientificName || '',
      commonName: l.commonName || '',
      start: l.start,
      end: l.end,
      freqMin: l.freqMin,
      freqMax: l.freqMax,
      color: l.color || '',
      confidence: l.confidence != null ? l.confidence : '',
      origin: l.origin || '',
      author: l.author || '',
      tags: l.tags || {},
      ...(Number.isInteger(l.channel) && l.channel >= 0 ? { channel: l.channel } : {}),
    })),
  };
  if (state.recordingMeta) out.recordingMeta = state.recordingMeta;
  return out;
}

// ── File loading ──────────────────────────────────────────────────
async function loadFromArrayBuffer(arrayBuffer, filename = 'audio.wav', mimeType = 'audio/mpeg') {
  // Reset per-recording state; the session set is kept intact
  labelStore.clear();  // labels no longer belong to any entry
  state.xcLabelPool = [];
  xcPanel._activeSetId = OWN_SOURCE_ID;
  setActiveSet(OWN_SOURCE_ID);

  xcPanel._rebuildSetSection?.();
  syncToPlayer();
  if (state.activeObjectUrl) {
    try { URL.revokeObjectURL(state.activeObjectUrl); } catch {}
    state.activeObjectUrl = null;
  }
  const blob = new Blob([arrayBuffer], { type: mimeType });
  // Always create a blob URL so the reference player can load without CORS issues.
  const blobUrl = URL.createObjectURL(blob);
  state.activeObjectUrl = blobUrl;
  _lastAudioUrl = blobUrl;
  // Fixed lastModified keeps the WASM spectrogram cache key stable across re-downloads.
  // A decode error propagates to the caller (no loadUrl retry: it would decode the same bytes again).
  const file = new File([blob], filename, { type: mimeType, lastModified: 0 });
  const epoch = _activations;
  await player.loadFile(file);
  if (epoch === _activations) fileLabel.textContent = filename;
}

/**
 * Move each label's embedded annotationSet into the set registry (one locked set per original
 * XC set, matched by URI or name); labels without one go to a locked "XC{nr} Imported" set.
 */
function promoteXcAnnotationSets(labels, xcId) {
  const setIdMap = new Map(); // "uri||name" → setId
  // Fallback set key for XC labels without per-annotation set metadata
  const _xcFallbackKey = `xc-fallback-${xcId}`;
  for (const lbl of labels) {
    if (lbl.annotationSet) {
      const as = lbl.annotationSet;
      const key = as.uri || as.name || '';
      if (key && !setIdMap.has(key)) {
        // Find existing matching set in registry (by uri or name)
        let existingId = null;
        for (const [id, s] of state.labelSets) {
          if ((as.uri && s.uri === as.uri) || (as.name && s.name === as.name)) {
            existingId = id;
            // Ensure existing XC sets are locked
            if (!s.locked) s.locked = true;
            break;
          }
        }
        if (!existingId) {
          const newSet = createLabelSet({
            name: as.name || `XC${xcId}`,
            license: as.license || '',
            creator: as.creator || '',
            uri: as.uri || '',
            date: as.date || '',
            origin: 'xeno-canto',
            locked: true,
          });
          existingId = newSet.id;
        }
        setIdMap.set(key, existingId);
      }
      lbl.setId = key ? (setIdMap.get(key) || null) : null;
      delete lbl.annotationSet; // migrate to flat setId reference
    } else {
      // No per-annotation set metadata — group under a fallback "XC{id} Imported" set
      if (!setIdMap.has(_xcFallbackKey)) {
        let existingFallbackId = null;
        for (const [id, s] of state.labelSets) {
          if (s.origin === 'xeno-canto' && s.xcFallbackId === xcId) {
            existingFallbackId = id;
            if (!s.locked) s.locked = true;
            break;
          }
        }
        if (!existingFallbackId) {
          const fallbackSet = createLabelSet({
            name: `XC${xcId} Imported`,
            origin: 'xeno-canto',
            locked: true,
            xcFallbackId: xcId,
          });
          existingFallbackId = fallbackSet.id;
        }
        setIdMap.set(_xcFallbackKey, existingFallbackId);
      }
      lbl.setId = setIdMap.get(_xcFallbackKey);
    }
  }
}

async function importXenoCantoLabels(xcId) {
  const askedFor = recordingManager?.activeId ?? null, held = labelStore.holds(askedFor);
  const result = await xcPanel.importLabels(xcId, state.sampleRate);
  if ((recordingManager?.activeId ?? null) !== askedFor || (held && !labelStore.holds(askedFor))) {
    // Another recording is open by now, or this one is loading again: these are fetched again when it is shown.
    if (askedFor && recordingManager.getById(askedFor)) recordingManager.update(askedFor, { needsXcImport: true });
    return { xcId: result.xcId, imported: 0 };
  }
  state.xcLabelPool = XenoCantoPanel.buildLabelPool(result);
  state.recordingMeta = result.recordingMeta || null;
  birdnetPanel.setLocationFromMeta(state.recordingMeta);
  propsPanel.refreshSeason();
  try { renderRecordingContext(); } catch (e) { /* not initialized yet */ }
  try { applyTagVocabulary(); } catch (e) { /* not initialized yet */ }
  const recGen = result.recording?.gen || '';
  const recEn = result.recording?.en || '';
  propsPanel.setRecordingMeta(state.recordingMeta, {
    source: `XC${result.xcId}`,
    sampleRate: state.sampleRate,
    duration: player.duration || 0,
    species: recGen.toLowerCase() === 'sonus' ? '' : recEn,
    filename: fileLabel.textContent || '',
  });

  // Set species search bar to main species — skip soundscape pseudo-taxa (Sonus naturalis)
  const mainGen = result.recording?.gen || '';
  const isSoundscape = mainGen.toLowerCase() === 'sonus';
  if (!isSoundscape) {
    const mainSciName = mainGen && result.recording?.sp
      ? `${mainGen} ${result.recording.sp}`.trim() : '';
    const mainSpeciesEn = result.recording?.en || '';
    const mainSpecies = localizeSpeciesName(mainSciName, mainSpeciesEn);
    if (mainSpecies) {
      player.setSpeciesBar(mainSpecies, { scientificName: mainSciName });
    }
  }

  // Add XC "also" (background species) to search suggestions
  const also = result.recording?.also;
  if (Array.isArray(also) && also.length) {
    player.setBackgroundSpecies(also);
  }

  // Always persist XC recording metadata regardless of whether labels were found.
  // This ensures species info + location survive page reload via sessionStorage.
  const _activeEntryAfterImport = recordingManager.getActive();
  if (_activeEntryAfterImport) {
    const _metaToSave = result.recordingMeta ? { ...result.recordingMeta } : {};
    if (result.recording) {
      if (result.recording.gen)  _metaToSave.gen  = result.recording.gen;
      if (result.recording.sp)   _metaToSave.sp   = result.recording.sp;
      if (result.recording.en)   _metaToSave.en   = result.recording.en;
      if (result.recording.also) _metaToSave.also = result.recording.also;
    }
    recordingManager.update(_activeEntryAfterImport.id, {
      xcId: result.xcId,
      xcRecordingMeta: Object.keys(_metaToSave).length ? _metaToSave : null,
    });
  }

  if (!result.labels.length) return { xcId: result.xcId, imported: 0 };

  promoteXcAnnotationSets(result.labels, result.xcId);

  // What is there already stays, e.g. drawn while these were fetched
  const ids = new Set(result.labels.map((l) => l.id));
  const active = recordingManager?.getActive();
  const all = [...(active ? labelsOf(active) : state.labels).filter((l) => !ids.has(l.id)), ...result.labels];
  if (active) setLabelsOf(active, all);   // while it loads they wait with it: on screen there is still other audio
  else labelStore.replaceAll(all);
  relocalizeAllLabels();
  syncToPlayer();
  return { xcId: result.xcId, imported: result.labels.length };
}

/** Check if an error looks like an invalid API key and guide the user. */
function isInvalidKeyError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('invalid') || msg.includes('expired')
    || msg.includes('401') || msg.includes('403')
    || msg.includes('unauthorized') || msg.includes('forbidden');
}
function handleInvalidKeyError(err) {
  if (!isInvalidKeyError(err)) return false;
  selectionMeta.textContent = 'API key invalid — please update your key.';
  sidebar.setActive('upload');
  setTimeout(() => document.getElementById('xcApiKeyInput')?.focus(), 120);
  return true;
}

// ── XC API key topbar indicator ────────────────────────────────────
const xcKeyIndicator = document.getElementById('xcKeyIndicator');
const xcKeyLabel = document.getElementById('xcKeyLabel');
function updateXcKeyIndicator() {
  const hasKey = !!xcPanel.apiKey;
  xcKeyIndicator.classList.toggle('has-key', hasKey);
  xcKeyLabel.textContent = hasKey ? 'XC API ✓' : 'XC API Key';
  xcKeyIndicator.title = hasKey ? 'Xeno-canto API Key active' : 'Set Xeno-canto API Key';
}
updateXcKeyIndicator();
xcKeyIndicator.addEventListener('click', () => {
  sidebar.setActive('upload');
  setTimeout(() => document.getElementById('xcApiKeyInput')?.focus(), 120);
});

// ── First-run onboarding: one paged dialog instead of several stacked ones ──
let _onboardingOpen = false;
async function runOnboarding() {
  if (_onboardingOpen) return;
  _onboardingOpen = true;
  const offerFolder = projectKind === 'browser' && isFolderAccessSupported() && !isLite();
  const hadKey = !!xcPanel.apiKey;
  let res;
  try {
    res = await openOnboardingWizard({
      profile: annotatorProfile,
      licenses: SET_LICENSES,
      getApiKey: () => xcPanel.apiKey || '',
      saveApiKey: (key) => {
        xcPanel.setApiKey(key);
        xcApiKeyInput.value = key;
        updateXcKeyIndicator();
      },
      storage: offerFolder ? { recentName: recentFolderHandle?.name || null } : null,
    });
  } finally { _onboardingOpen = false; }
  annotatorProfile.onboardingDone = true;   // finished or skipped: don't ask again (Help › Run setup again)
  xcPanel._buildAuthorSection?.();
  // A key entered in the wizard: load the labels of an XC recording opened meanwhile
  const xcNow = currentXcId || xcPanel.xcId;
  if (!hadKey && xcPanel.apiKey && xcNow) {
    importXenoCantoLabels(xcNow).catch((err) => { if (!handleInvalidKeyError(err)) console.warn('[onboarding] XC label import failed', err); });
  }
  if (offerFolder) {
    try { sessionStorage.setItem(PROJECT_FOLDER_HINT_KEY, '1'); } catch { /* ignore */ }
    if (res.storage === 'browser') lsSet(PROJECT_FOLDER_HINT_KEY, '1');
    if (res.storage === 'folder') { if (recentFolderHandle) reopenRecentFolder(); else chooseProjectFolder(); }
  }
}

/** Upload tab; Lite asks for the author details here, when they are needed, instead of at the first start. */
async function openUpload() {
  if (isLite() && onboardingPending()) await runOnboarding();
  sidebar.setActive('upload');
}

// ── XC no-key modal ───────────────────────────────────────────────
const XC_NOKEY_DISMISSED_KEY = 'audio-workbench.xc-nokey-dismissed.v1';
const xcNokeyModal = document.getElementById('xcNokeyModal');
const xcNokeyDismiss = document.getElementById('xcNokeyDismiss');
const xcNokeyCloseBtn = document.getElementById('xcNokeyCloseBtn');
const xcNokeySetKeyBtn = document.getElementById('xcNokeySetKeyBtn');
const xcNokeyKeyInput = document.getElementById('xcNokeyKeyInput');
const xcNokeyModalManager = new ModalManager({ backdrop: xcNokeyModal, dialog: xcNokeyModal?.querySelector('.app-modal') });

// XC export modal is provided by src/ui/components/xc-export-modal/xc-export-modal.js (instantiated later)

let _xcNokeyShownThisSession = false;
function showXcNokeyModal() {
  if (xcPanel.apiKey || mobileApp.isActive) return false;
  if (_onboardingOpen || (_onboardingAtStart && !annotatorProfile.onboardingDone)) {   // the wizard asks for the key itself
    selectionMeta.textContent = 'No XC API key — add one in the setup or the Upload tab to load annotations.';
    return false;
  }
  const dismissed = prefs.flag(XC_NOKEY_DISMISSED_KEY);
  if (dismissed || _xcNokeyShownThisSession) {
    selectionMeta.textContent = 'No XC API key — add one in the Xeno Canto tab to load and upload annotations.';
    return false;
  }
  _xcNokeyShownThisSession = true;
  xcNokeyKeyInput.value = '';
  xcNokeySetKeyBtn.disabled = true;
  xcNokeyModalManager.open();
  setTimeout(() => xcNokeyKeyInput.focus(), 60);
  return true;
}
function closeXcNokeyModal() {
  if (xcNokeyDismiss.checked) {
    prefs.setFlag(XC_NOKEY_DISMISSED_KEY, true);
  }
  xcNokeyModalManager.close();
}
xcNokeyKeyInput.addEventListener('input', () => {
  xcNokeySetKeyBtn.disabled = !xcNokeyKeyInput.value.trim();
});
xcNokeyKeyInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') saveNokeyKey();
});
xcNokeyCloseBtn.addEventListener('click', closeXcNokeyModal);
xcNokeySetKeyBtn.addEventListener('click', () => saveNokeyKey());
/** "No API key" dialog: save the key, then import the labels of the open XC recording. */
async function saveNokeyKey() {
  const key = xcNokeyKeyInput.value.trim();
  if (!key) return;
  closeXcNokeyModal();
  await applyXcKey(key);
}
/** Save the XC API key, then import labels + metadata of the open XC recording (desktop dialog + phone settings). */
async function applyXcKey(key) {
  xcPanel.setApiKey(key);   // prefs + state + callbacks
  updateXcKeyIndicator();
  if (!key) return;
  // Re-import labels now that a key is available
  const xcId = currentXcId || xcPanel.xcId;
  if (xcId) {
    try {
      const labelResult = await importXenoCantoLabels(xcId);
      selectionMeta.textContent = labelResult.imported > 0
        ? `Imported ${labelResult.imported} XC labels`
        : `No XC labels for XC${labelResult.xcId}`;
      sidebar.setActive('labels');
    } catch (err) {
      if (!handleInvalidKeyError(err)) {
        selectionMeta.textContent = `XC label import failed: ${err?.message || String(err)}`;
      }
    }
  }
}
// Backdrop click handled by ModalManager (focus trap, Escape key, backdrop click)

/** Update URL to reflect current XC ID (or clear it). */
function updateUrlXcId(xcId) {
  const url = new URL(window.location.href);
  if (xcId) {
    url.searchParams.set('xcid', xcId);
  } else {
    url.searchParams.delete('xcid');
    url.searchParams.delete('XCID');
    url.searchParams.delete('xc');
    url.searchParams.delete('XC');
  }
  history.replaceState(null, '', url);
}

// ── Xeno-canto load from sidebar ──────────────────────────────────
const xcIdInput = document.getElementById('xcIdInput');
const xcLoadBtn = document.getElementById('xcLoadBtn');
xcLoadBtn.addEventListener('click', () => loadXenoCanto(xcIdInput.value));
xcIdInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); loadXenoCanto(xcIdInput.value); }
});
/** Load a Xeno-canto recording (number or URL) with its labels; switches to it if already in the session. */
// One load at a time: a second one could finish first and the first one's label import
// would then write into the second recording.
let _xcLoading = false;
/** Load a Xeno-canto recording (number or link). Resolves true once it is the open recording. */
async function loadXenoCanto(input) {
  const raw = String(input || '').trim();
  if (!raw || _xcLoading) return false;
  _xcLoading = true;
  try { return await _loadXenoCanto(raw); } finally { _xcLoading = false; }
}
/** Downloaded, but another recording was opened meanwhile: that one stays, this one joins the list. */
function listXcRecording({ xcId, audioUrl }) {
  if (recordingManager.findByXcId(xcId)) return;
  recordingManager.add({ xcId, filename: `XC${xcId}.mp3`, audioUrl: audioUrl || `https://xeno-canto.org/${xcId}/download`, isBlobUrl: false, needsXcImport: true });
}
/** The audio of a new recording is there: show its labels, which may have come while it loaded (import, drawn). */
function showStoredLabels(entry) {
  saveCurrentAnnotationsIfNeeded();
  labelStore.load((entry.annotations || []).map((a) => ({ ...a })), entry.id);
}
async function _loadXenoCanto(raw) {
  // Deduplicate: if this XC ID is already in the session, just switch to it.
  // The canonical parser, so a link with a query string (…/1089065?ref=2) finds it too.
  const _preCheckId = xcNumber(raw);
  const _preExisting = _preCheckId ? recordingManager.findByXcId(_preCheckId) : null;
  if (_preExisting) {
    if (_preExisting.id !== recordingManager.activeId) await activateRecordingEntry(_preExisting);
    sidebar.setActive('labels');
    return true;
  }
  const _prep = await prepareRecordingLoad();
  if (_prep.cancel) return false;
  xcLoadBtn.disabled = true;
  xcLoadBtn.textContent = '…';
  let epoch = _activations;
  try {
    if (!await checkXcDuration(raw)) { xcLoadBtn.disabled = false; xcLoadBtn.textContent = 'Load'; return false; }
    const _xcp2 = makeXcProgress(raw);
    xcPanel.prefetchRecording(raw); // labels/metadata load in parallel with the audio
    const audio = await xcPanel.fetchAudio(raw, _xcp2.onStatus, _xcp2.onProgress);
    if (epoch !== _activations) { listXcRecording(audio); return false; }   // another one was opened meanwhile
    _xcp2.decoding(audio.buffer.byteLength);
    currentXcId = audio.xcId;
    updateUrlXcId(audio.xcId);
    // Save current annotations to the leaving entry, then create a new RecordingEntry
    saveCurrentAnnotationsIfNeeded();
    const _xcEntry = recordingManager.add({
      xcId: audio.xcId,
      filename: `XC${audio.xcId}.mp3`,
      audioUrl: audio.audioUrl || `https://xeno-canto.org/${audio.xcId}/download`,
      isBlobUrl: false,
    });
    epoch = ++_activations;
    labelStore.clear();
    recordingManager.setActive(_xcEntry.id);
    await loadFromArrayBuffer(audio.buffer, `XC${audio.xcId}.mp3`, 'audio/mpeg');
    if (epoch !== _activations) { recordingManager.update(_xcEntry.id, { needsXcImport: true }); return false; }   // another one was opened meanwhile
    showStoredLabels(_xcEntry);
    finishRecordingLoad(_prep);
    showXcNokeyModal();
    try {
      const labelResult = await importXenoCantoLabels(audio.xcId);
      selectionMeta.textContent = labelResult.imported > 0
        ? `Imported ${labelResult.imported} XC labels`
        : `No XC labels for XC${labelResult.xcId}`;
    } catch (err) {
      if (!handleInvalidKeyError(err)) {
        selectionMeta.textContent = `XC label import failed: ${err?.message || String(err)}`;
      }
    }
    // Stay in the Project tab: the explorer now shows the XC set (read-only) under the recording.
    recordingExplorer.render();
    return true;
  } catch (err) {
    if (epoch === _activations) { xcProgressDone(); player.hideLoadingOverlay(); }
    showXcError(err);
    return false;
  } finally {
    xcLoadBtn.disabled = false;
    xcLoadBtn.textContent = 'Load';
  }
}

// ── Xeno-canto export & upload, set contents, upload assistant (features/xc-upload.ts) ──
xcUpload = createXcUpload(appCtx, {
  xcPanel,
  annotatorProfile,
  saveSets: () => saveSessionSets(state),
  refreshRecordings: () => recordingExplorer.render(),
  refreshLabelList: () => labelViews.invalidate('list'),
  activateRecording: (entry) => activateRecordingEntry(entry),
  selectLabel: (id, opts) => selectLabel(id, opts),
  projectName: () => projectMeta?.name || 'Project folder',
});
xcUpload.refresh();

// ── Taxonomy ──────────────────────────────────────────────────────
const LANG_STORAGE_KEY = 'birdnet-taxonomy-lang';

function getLangParam() {
  const p = new URLSearchParams(window.location.search || '');
  return p.get('lang') || p.get('LANG') || prefs.get(LANG_STORAGE_KEY) || '';
}

/** Resolve a scientific name to the current language, falling back to the English name. */
function localizeSpeciesName(sciName, fallbackEn = '') {
  if (!sciName || !taxonomy.data) return fallbackEn;
  const record = taxonomy.resolve(sciName);
  if (!record) return fallbackEn;
  return taxonomy.resolveCommonName(record, state.taxonomyLang) || record.s || fallbackEn;
}

/** Re-resolve all label display names to the current taxonomy language. */
function relocalizeAllLabels() {
  if (!taxonomy.data) return;
  for (const lbl of state.labels) {
    if (!lbl.scientificName) continue;
    if (state.taxonomyLang === 'scientific') {
      lbl.label = lbl.scientificName;
    } else {
      const record = taxonomy.resolve(lbl.scientificName);
      const localized = record ? taxonomy.resolveCommonName(record, state.taxonomyLang) : '';
      if (localized) lbl.label = localized;
    }
  }
}

/** Footer text: which species list is loaded (not which model runs). */
function formatTaxonomyMeta(tax, lang) {
  const v = tax.modelVersion || '';
  const name = /BirdNET/i.test(v) ? v : `BirdNET ${v}`;
  const extra = tax.data?.extraCount ? ` + ${tax.data.extraCount} more` : '';
  return `Species list: ${name} · ${tax.speciesCount} classes${extra} · ${lang}`;
}

async function loadBirdnetTaxonomy() {
  try {
    taxonomyMeta.textContent = 'Taxonomy loading…';
    const res = await fetch('./data/birdnet-taxonomy.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    taxonomy.load(data);
    // catalog labels name species by scientific name, also when a label only has a display name
    if (projectStore?.setClassResolver?.((name) => taxonomy.resolve(name)?.s || taxonomy.byCommonName(name)?.s || null)) {
      projectAutosaver?.schedule();
    }
    state.taxonomyLang = populateLanguageSelect(taxonomyLangSelect, taxonomy, getLangParam());
    taxonomyMeta.textContent = formatTaxonomyMeta(taxonomy, state.taxonomyLang);
    // Re-resolve any labels that were loaded before taxonomy was ready,
    // then push updated names to the player (overview + spectrogram).
    if (state.labels.length) {
      relocalizeAllLabels();
      syncToPlayer();
    }
    // Wire species search widget factory into label list + properties panel
    getSuggestions = createSuggestionProvider({
      taxonomy,
      getLang: () => state.taxonomyLang,
      getLabels: () => state.labels,
      getPool: () => state.xcLabelPool,
      getGeoScore: speciesGeoScore,
      isListed: (sci) => !!activeListSet?.has(String(sci).toLowerCase()),
    });
    const speciesSearchFactory = (anchor, onSelect) =>
      createGeoAwareSpeciesSearch({ getSuggestions, onSelect });
    labelList.setSpeciesSearchFactory(speciesSearchFactory);
    propsPanel.setSpeciesSearchFactory(speciesSearchFactory);
    _modalSearchFactory = speciesSearchFactory;
    labelTable?.setSpeciesSearchFactory(speciesSearchFactory);
    speciesListSearchFactory = (anchor, onSelect) =>
      createGeoAwareSpeciesSearch({ getSuggestions, onSelect, placeholder: 'Add a species…' });
    speciesListsPanel.refresh();
    labelViews.invalidate('list');
  } catch (err) {
    taxonomy.clear();
    taxonomyMeta.textContent = `Taxonomy unavailable: ${err?.message || String(err)}`;
  }
}

// ── URL params & startup ──────────────────────────────────────────
/** Open the XC recording named in `p` (page URL by default; Lite deep links pass their own). */
async function autoLoadFromParams(p = new URLSearchParams(window.location.search || '')) {
  const xcid = p.get('xcid') || p.get('XCID') || p.get('xc') || p.get('XC');
  if (!xcid) return;
  // Deduplicate: entry already in session (e.g. from previous page load) — just activate it
  const _autoNorm = xcid.replace(/^xc/i, '').replace(/\D/g, '').replace(/^0+/, '') || '0';
  const _autoExisting = recordingManager.findByXcId(_autoNorm);
  if (_autoExisting) {
    await activateRecordingEntry(_autoExisting);
    return;
  }
  // Restored session in single mode: the linked recording replaces the current one (ask if it has labels)
  const _prep = await prepareRecordingLoad();
  if (_prep.cancel) {
    // Keep the current recording: open it (startup skipped that because of the URL) and point the URL at it
    const _cur = recordingManager.getActive() || recordingManager.getAll()[0];
    updateUrlXcId(_cur?.xcId || null);
    if (_cur && (_cur.xcId || _cur.audioUrl || _cur.path)) await activateRecordingEntry(_cur);
    return;
  }
  let epoch = _activations;
  try {
    if (!await checkXcDuration(xcid)) return;
    const _xcp3 = makeXcProgress(xcid);
    xcPanel.prefetchRecording(xcid); // labels/metadata load in parallel with the audio
    const audio = await xcPanel.fetchAudio(xcid, _xcp3.onStatus, _xcp3.onProgress);
    if (epoch !== _activations) { listXcRecording(audio); return; }   // another one was opened meanwhile
    _xcp3.decoding(audio.buffer.byteLength);
    currentXcId = audio.xcId;
    updateUrlXcId(audio.xcId);
    // Create a RecordingEntry for this auto-loaded XC recording
    const _autoEntry = recordingManager.add({
      xcId: audio.xcId,
      filename: `XC${audio.xcId}.mp3`,
      audioUrl: audio.audioUrl || `https://xeno-canto.org/${audio.xcId}/download`,
      isBlobUrl: false,
    });
    epoch = ++_activations;
    recordingManager.setActive(_autoEntry.id);
    await loadFromArrayBuffer(audio.buffer, `XC${audio.xcId}.mp3`, 'audio/mpeg');
    if (epoch !== _activations) { recordingManager.update(_autoEntry.id, { needsXcImport: true }); return; }   // another one was opened meanwhile
    showStoredLabels(_autoEntry);
    finishRecordingLoad(_prep);
    showXcNokeyModal();
    try {
      const labelResult = await importXenoCantoLabels(audio.xcId);
      selectionMeta.textContent = labelResult.imported > 0
        ? `Imported ${labelResult.imported} XC labels`
        : `No XC labels found for XC${labelResult.xcId}`;
    } catch (err) {
      if (!handleInvalidKeyError(err)) {
        selectionMeta.textContent = `XC label import failed: ${err?.message || String(err)}`;
      }
    }
  } catch (err) {
    if (epoch === _activations) { xcProgressDone(); player.hideLoadingOverlay(); }
    showXcError(err);
  }
}

// ── Event listeners ───────────────────────────────────────────────
// "New" is the only way to drop recordings: loading a file/XC/demo always adds to the session.
document.getElementById('newSessionBtn')?.addEventListener('click', async () => {
  const nRec = recordingManager.getAll().length;
  saveCurrentAnnotationsIfNeeded();
  const nLabels = recordingManager.getAll().reduce((n, e) => n + (e.annotations?.length || 0), 0) || state.labels.length;
  if ((nRec || nLabels) && !await appConfirm(
    `This removes ${nRec} recording${nRec === 1 ? '' : 's'} and ${nLabels} label${nLabels === 1 ? '' : 's'} from ${isLite() || projectKind === 'folder' ? 'this project' : 'this browser'}. ` +
    'Export first if you want to keep them.',
    { title: isLite() ? 'Remove all recordings and labels?' : 'Start a new session?', okLabel: isLite() ? 'Remove all' : 'Remove and start new', danger: true })) return;
  recordingManager.setActive(null);
  recordingManager.clear();
  forgetBirdboxResults();
  labelStore.clear();
  state.xcLabelPool = [];
  state.recordingMeta = null;
  state.hiddenSetIds?.clear?.();
  state.labelSets.clear();
  ensureOwnSource();
  setActiveSet(OWN_SOURCE_ID);
  saveSessionSets(state);
  clearTimeout(_projectAutosaveTimer);
  await saveProjectSnapshotNow();
  await projectAutosaver?.flush({ force: true });
  // Reload without ?xc= so player, panels and caches start from the empty session.
  window.location.replace(window.location.pathname);
});

browseBtn.addEventListener('click', () => openFile());
/** Ask for an audio file and load it (browser: file input, Lite: native dialog). */
async function openFile() {
  if (!isLite()) { fileInput.click(); return; }
  // Lite: native dialog; the path is kept so the file reopens after a restart.
  let picked;
  try { picked = await pickAudioFile(); }
  catch (e) { showLoadError(e?.message || e, 'Cannot open'); return; }
  if (picked) await loadLocalAudioFile(picked.file, { filePath: picked.path });
}
// ── Microphone recording: live spectrogram, then added like a local file ──
installMicRecording(appCtx, {
  button: document.getElementById('recordBtn'),
  supported: !!BirdNETPlayer.recordingSupported,
  openFile: (file) => loadLocalAudioFile(file),
  showError: (msg, title) => showLoadError(msg, title),
});
fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try { await loadLocalAudioFile(file); } finally { fileInput.value = ''; }
});

/**
 * Load a local audio file (file picker or drag & drop).
 * `extra.filePath` (Lite): absolute path, stored on the recording so it reopens after a restart.
 * `copyIntoProject: false`: leave the file where it is (library recordings: the catalog already
 * knows them; copying would duplicate a whole collection into audio/).
 */
async function loadLocalAudioFile(file, extra = {}, { copyIntoProject = true } = {}) {
  if (extra.filePath) liteRecentAdd({ kind: 'file', path: extra.filePath });
  // Re-picked session-only file from a restored project: reattach audio, keep its labels.
  const _orphan = recordingManager.getAll().find((e) =>
    e.source === 'file' && !e.audioUrl
    && (extra.filePath ? (e.filePath === extra.filePath || (!e.filePath && e.filename === file.name)) : e.filename === file.name));
  if (_orphan) {
    recordingManager.update(_orphan.id, { audioUrl: URL.createObjectURL(file), isBlobUrl: true, ...extra });
    fileInput.value = '';
    await activateRecordingEntry(_orphan);
    if (copyIntoProject) await keepFileInProjectFolder(recordingManager.getById(_orphan.id), file);
    return;
  }
  const _prep = await prepareRecordingLoad();
  if (_prep.cancel) { fileInput.value = ''; return; }
  // Drop uncopied suggestions, save the leaving entry, then detach so syncToPlayer doesn't clobber it
  closeSimilarReview();
  try { groupReview.close(); } catch { /* before the overview exists */ }
  saveCurrentAnnotationsIfNeeded();
  recordingManager.setActive(null);
  state.xcLabelPool = [];
  labelStore.clear();
  state.recordingMeta = null;
  currentXcId = null;
  updateUrlXcId(null);
  syncToPlayer();
  // Set before loading: the 'ready' event reads it for the properties panel.
  fileLabel.textContent = file.name;
  const epoch = ++_activations;
  xcProgressDone();
  try {
    await player.loadFile(file);
  } catch (err) {
    if (epoch !== _activations) return;
    fileInput.value = '';
    selectionMeta.textContent = `Could not load audio: ${err?.message || err}`;
    showLoadError(err?.message || err);
    return;
  }
  if (epoch !== _activations) {
    // Another recording was opened meanwhile: that one stays, the file joins the list
    fileInput.value = '';
    const later = recordingManager.add({ filename: file.name, audioUrl: URL.createObjectURL(file), isBlobUrl: true, ...extra });
    if (copyIntoProject) await keepFileInProjectFolder(later, file);
    return;
  }
  // Clear any saved original when a new file is explicitly loaded by the user
  try { if (player.__originalBlobUrl) { URL.revokeObjectURL(player.__originalBlobUrl); delete player.__originalBlobUrl; } } catch (e) {}
  player.__originalAudioBuffer = null;
  // Create a RecordingEntry for this local file (blob URL for in-session re-activation)
  const _blobUrl = URL.createObjectURL(file);
  const _fileEntry = recordingManager.add({
    filename: file.name,
    audioUrl: _blobUrl,
    isBlobUrl: true,
    ...extra,
    recordingStart: player.recordingStart || null,
  });
  recordingManager.setActive(_fileEntry.id);
  labelStore.claim(_fileEntry.id);  // empty labels now belong to the new entry
  fileInput.value = '';
  finishRecordingLoad(_prep);
  if (copyIntoProject) await keepFileInProjectFolder(_fileEntry, file);
}

// ── Drag & drop of audio files anywhere on the page ──────────────
installFileDrop({
  openFile: (file) => loadLocalAudioFile(file),
  showError: (msg, title) => showLoadError(msg, title),
});

loadSampleBtn.addEventListener('click', () => loadDemoRecording());
/** Load the bundled demo recording (or switch to it if it is in the session already). */
async function loadDemoRecording() {
  // Sample already in the session — just switch to it
  const _sampleExisting = recordingManager.getAll().find((e) => e.audioUrl === './samples/signavis-demo.wav');
  if (_sampleExisting) { await activateRecordingEntry(_sampleExisting); return; }
  const _prep = await prepareRecordingLoad();
  if (_prep.cancel) return;
  // Drop uncopied suggestions, save, then detach so syncToPlayer doesn't clobber the leaving entry
  closeSimilarReview();
  try { groupReview.close(); } catch { /* before the overview exists */ }
  saveCurrentAnnotationsIfNeeded();
  recordingManager.setActive(null);
  state.xcLabelPool = [];
  labelStore.clear();
  state.recordingMeta = null;
  currentXcId = null;
  updateUrlXcId(null);
  syncToPlayer();
  fileLabel.textContent = 'signavis-demo.wav';
  const epoch = ++_activations;
  xcProgressDone();
  await player.loadUrl('./samples/signavis-demo.wav');
  if (epoch !== _activations) return;
  const _sampleEntry = recordingManager.add({
    filename: 'signavis-demo.wav',
    audioUrl: './samples/signavis-demo.wav',
    isBlobUrl: false,
  });
  recordingManager.setActive(_sampleEntry.id);
  labelStore.claim(_sampleEntry.id);  // empty labels now belong to the new entry
  finishRecordingLoad(_prep);
  // Clear any previously saved original when loading the demo sample
  try { if (player.__originalBlobUrl) { URL.revokeObjectURL(player.__originalBlobUrl); delete player.__originalBlobUrl; } } catch (e) {}
  player.__originalAudioBuffer = null;
}

player.on('ready', (e) => {
  setTimeout(() => requestMissingSnr(), 500);
  if (e.detail?.sampleRate) {
    state.sampleRate = e.detail.sampleRate;
    if (recordingManager?.activeId) {
      // Keep a known start when this load could not tell (e.g. metadata stripped).
      const known = recordingManager.getById(recordingManager.activeId)?.recordingStart || null;
      // GUANO too: 'ultrasoundinfo' fires before a newly added file is the active entry.
      const guano = player.ultrasoundInfo?.guano;
      recordingManager.update(recordingManager.activeId, {
        sampleRate: e.detail.sampleRate, recordingStart: player.recordingStart || known, ...(guano ? { guano } : {}),
      });
    }
  }
  propsPanel.setRecordingMeta(state.recordingMeta, {
    sampleRate: state.sampleRate,
    duration: player.duration || 0,
    filename: fileLabel.textContent || '',
    fileMetadata: player.fileMetadata || [],
  });
  try { renderRecordingContext(); } catch { /* not initialized yet */ } // duration now known

  // Show long-recording warning unless it was already shown via the API pre-check.
  // Not needed when the WASM tile pipeline handles the file.
  const duration = player.duration || 0;
  if (duration > MAX_SUPPORTED_DURATION_SEC && !state._longRecordingChecked && !e.detail?.wasmTiles) {
    showLongRecordingWarning(duration);
  }
  state._longRecordingChecked = false; // reset for next load
});

player.on('selection', (e) => {
  const start = Number(e.detail?.start ?? 0);
  const end = Number(e.detail?.end ?? start);
  state.selected = { start, end };
  if (end > start) selectionMeta.textContent = `${fmt(start)} – ${fmt(end)}`;
});


function downloadLabelsJson() {
  const data = JSON.stringify(toLabelExport(), null, 2);
  saveFile(data, 'labels.json', 'application/json')
    .catch((e) => { selectionMeta.textContent = `Export failed: ${e?.message || e}`; });
}

async function copyLabelsJson() {
  const data = JSON.stringify(toLabelExport(), null, 2);
  try {
    await navigator.clipboard.writeText(data);
    selectionMeta.textContent = `Copied ${state.labels.length} labels to the clipboard`;
  } catch {
    selectionMeta.textContent = 'Copy to clipboard failed';
  }
}

// One export menu, each entry named by format and showing its scope
exportMenuBtn.addEventListener('click', () => {
  const r = exportMenuBtn.getBoundingClientRect();
  showExportMenu(r.left, r.bottom + 2);
});
/** Export formats with their scope (Labels tab "Export ▾", Lite Project menu). */
function showExportMenu(x, y) {
  const setLabels = OWN_SOURCE_ID ? collectSetLabels().length : 0;
  const n = state.labels.length;
  showContextMenu({
    x, y,
    items: [
      { label: `Annota-JSON (XC) — upload selection, ${setLabels} labels…`, action: () => sidebar.setActive('upload') },
      { label: `Labels JSON — this recording, ${n} labels`, action: downloadLabelsJson },
      { label: `Raven table — this recording, ${n} labels`, action: ravenExport.download },
      ...(projectKind === 'folder' ? [{
        label: `Raven tables — all recordings → folder “${projectStore.label}”`,
        action: ravenExport.writeToFolder,
      }] : []),
      { label: 'Copy labels JSON to clipboard', action: copyLabelsJson },
    ],
  });
}

// ── Import an Annota-JSON set file (XC "Download set" or own export) ──
installAnnotaImport(appCtx, {
  button: document.getElementById('importSetBtn'),
  input: document.getElementById('importSetInput'),
  promoteXcSets: (labels, nr) => promoteXcAnnotationSets(labels, nr),
  relocalizeLabels: () => relocalizeAllLabels(),
  refreshRecordings: () => recordingExplorer?.render?.(),
});

function upsertLabel(label, views = EDIT_VIEWS) {
  if (!label?.id) return;
  // The player's view flag; the app keeps it in similar.active
  if ('reviewing' in label) { const { reviewing, ...rest } = label; label = rest; }
  const idx = state.labels.findIndex((l) => l.id === label.id);
  if (idx >= 0) {
    const prev = state.labels[idx];
    let merged = { ...prev, ...label, updatedAt: new Date().toISOString() };
    // When a non-manual label is accepted (origin → 'manual'), move it to the active set
    const wasNonManual = prev.origin && prev.origin !== 'manual';
    if (wasNonManual && label.origin === 'manual') {
      merged = asOwnLabel(merged, state.labelSets);
    }
    labelStore.update(prev.id, () => merged, { views });
  } else {
    // Assign the active annotation set to newly created labels
    const setId = label.setId ?? (state.activeSetId || OWN_SOURCE_ID);
    const created = { ...label, origin: label.origin || 'manual', setId };
    if (setId === OWN_SOURCE_ID && !created.layer) created.layer = activeLayerId(state.labelSets);
    labelStore.add(created, { views });
  }
  touchOwnSet(state.labels.find((l) => l.id === label.id)?.setId);
  // Refresh properties panel if this label is displayed (pinned or hovered)
  const displayed = propsPanel.displayedLabel;
  if (displayed?.id === label.id) {
    propsPanel.refreshLabel(state.labels.find((l) => l.id === label.id) || null);
  }
}

// Properties panel → edit a label field inline
propsPanel.onChange = (id, updates) => {
  const idx = state.labels.findIndex((l) => l.id === id);
  if (idx < 0) return;
  const prev = state.labels[idx];
  const nameChanged = updates.label !== undefined || updates.scientificName !== undefined;
  // A name change regroups the list; otherwise only the row's badges change (updateBadges).
  // The properties panel is refreshed below, not by the views.
  labelStore.patch(id, { ...updates, updatedAt: new Date().toISOString() },
    { views: nameChanged ? ['player', 'list', 'badge', 'explore'] : ['player', 'table', 'badge'] });
  touchOwnSet(prev.setId);
  if (!nameChanged) labelList.updateBadges(id, state.labels[idx]);
  // Ensure properties panel UI reflects the latest label object after inline edits.
  // We intentionally refresh here because we temporarily suppressed automatic
  // propsPanel sync while updating the player/list to avoid redundant reflows.
  if (propsPanel.displayedLabel?.id === id) {
    propsPanel.refreshLabel(state.labels[idx]);
  }
  // Re-compute SNR when time or frequency bounds change
  const snrAffected = updates.start !== undefined || updates.end !== undefined ||
    updates.freqMin !== undefined || updates.freqMax !== undefined;
  if (snrAffected) {
    const _ab = player._state?.audioBuffer;
    if (_ab) requestBoxStats(state.labels[idx], _ab);
  }
};

// Shift-drag inside a selected label without frequency bounds: the box becomes its bounds
// (no new label, no species picker). Selection read at the press, before the layer changes it.
let _pressBoundsTarget = null;
// Lite: Ctrl-drag in the spectrogram selects the labels in the box for the label window (M3)
let _pressSelectBox = false;
document.addEventListener('pointerdown', (e) => {
  _pressBoundsTarget = null;
  _pressSelectBox = isLite() && e.button === 0 && (e.ctrlKey || e.metaKey) && !e.shiftKey;
  if (!e.shiftKey || e.button !== 0) return;
  const layer = player.spectrogramLabels;
  if (!layer?.overlay || !layer._getRoot?.()?.contains?.(e.target)) return;
  const sel = state.labels.find((l) => l.id === layer._selectedLabelId);
  if (isFullBandOwn(sel)) _pressBoundsTarget = sel.id;
}, true);

player.on('spectrogramlabeldrawn', (e) => {
  const d = e.detail || {};
  if (_pressSelectBox) {
    _pressSelectBox = false;
    d.handled = true;   // no new label
    const hit = labelsInBox(_visibleLabels(), d.box);
    if (!hit.length) { selectionMeta.textContent = 'No labels in the box'; return; }
    void openLabelModal(hit[0].id, hit.map((l) => l.id));
    return;
  }
  const target = d.shift && _pressBoundsTarget ? state.labels.find((l) => l.id === _pressBoundsTarget) : null;
  _pressBoundsTarget = null;
  if (!target || !boxSetsBoundsOf({ ...target, fullBand: true }, d.box)) return;
  d.handled = true;
  const undo = snapshotLabels();
  const b = d.box;
  labelStore.patch(target.id, { start: b.start, end: b.end, freqMin: b.freqMin, freqMax: b.freqMax, fullBand: false });
  touchOwnSet(OWN_SOURCE_ID);
  selectLabel(target.id, { seekMode: 'none' });
  showUndoToast(`${target.label}: bounds set`, undo);
});

player.on('spectrogramlabelcreate', (e) => { upsertLabel(e.detail?.label); requestMissingSnr(); });
player.on('spectrogramlabelupdate', (e) => {
  upsertLabel(e.detail?.label);
  // Re-compute SNR when a label is resized/moved on the spectrogram
  const lbl = e.detail?.label;
  if (lbl) {
    const _ab = player._state?.audioBuffer;
    if (_ab) requestBoxStats(lbl, _ab);
  }
});
// Waveform track (player.annotations): moving, resizing, renaming and deleting a label there
// must reach state.labels too — otherwise the next sync puts the old label back.
player.on('annotationupdate', (e) => {
  const a = e.detail?.annotation;
  const prev = a?.id ? state.labels.find((l) => l.id === a.id) : null;
  if (!prev) return;
  const changes = { id: a.id, start: a.start, end: a.end };
  if (a.species && a.species !== prev.label) changes.label = a.species;   // the track calls the name "species"
  if (a.color && a.color !== prev.color) changes.color = a.color;
  if (a.scientificName && a.scientificName !== prev.scientificName) changes.scientificName = a.scientificName;
  upsertLabel(changes);
  if (changes.start !== prev.start || changes.end !== prev.end) {
    const _ab = player._state?.audioBuffer;
    const fresh = state.labels.find((l) => l.id === a.id);
    if (_ab && fresh) requestBoxStats(fresh, _ab);
  }
});
player.on('annotationremove', (e) => {
  const id = e.detail?.annotation?.id;
  if (!id || !state.labels.some((l) => l.id === id)) return;
  invalidateBoxStats(id);
  touchOwnSet(state.labels.find((l) => l.id === id)?.setId);
  labelStore.remove(id, { views: EDIT_VIEWS });   // the context-menu path removes it from the track only, not from the spectrogram
});
// A click on another similar-call suggestion while reviewing: review that one now
player.on('labelfocus', (e) => {
  const d = e.detail || {};
  if (d.interaction !== 'click' || !d.id || !similarReview.isOpen) return;
  if (state.labels.find((l) => l.id === d.id)?.origin === SIMILAR_ORIGIN) similarReview.focusId(d.id);
});
// ✓ on a detection (BirdNET / BirdBox, locked set): copy it into "My labels".
player.on('spectrogramlabeladopt', (e) => {
  if (e.detail) e.detail.handled = true;   // the layer falls back to a plain accept without a host
  const id = e.detail?.label?.id;
  if (id) adoptOneLabel(id);
});
player.on('spectrogramlabelremove', (e) => {
  const id = e.detail?.label?.id;
  if (!id) return;
  // ✗ on a similar-call suggestion = reject it (not proposed again)
  if (e.detail?.label?.origin === SIMILAR_ORIGIN) { rejectSimilar([id]); return; }
  invalidateBoxStats(id);
  const removed = state.labels.find((l) => l.id === id);
  touchOwnSet(removed?.setId);
  // the player removed it already; a deleted copy brings its detection back, so redraw the player then
  labelStore.remove(id, { views: removed?.adoptedFrom?.id != null ? ['player', 'list', 'badge', 'suggestions'] : ['list', 'badge'] });
});

// Undo/redo inside the player: mirror the restored state into state.labels
// (diff only — hidden labels are not part of the player's snapshot).
player.on('labelrestore', (e) => {
  const before = e.detail?.before || [];
  const after = e.detail?.after || [];
  // Detections hidden by a conversion are not deleted (annotation-sets.ts applyPlayerRestore)
  const next = applyPlayerRestore(state.labels, before, after, OWN_SOURCE_ID,
    (l) => ({ ...l, origin: l.origin || 'manual', setId: l.setId ?? (state.activeSetId || OWN_SOURCE_ID) }));
  const nextIds = new Set(next.map((l) => l.id));
  for (const l of before) if (!nextIds.has(l.id)) invalidateBoxStats(l.id);
  // One change (one save); the player shows the restored state already
  labelStore.replaceAll(next, { views: ['list', 'badge'] });
});

player.on('spectrogramlabelrefcalls', (e) => {
  const label = e.detail?.label;
  if (label) openRefCalls(label);
});

// ── Context menus on label surfaces ─────────────────────────────────────
const ICON_RENAME = '<svg viewBox="0 0 16 16"><path d="M11.5 2.5l2 2L5 13H3v-2L11.5 2.5z"/></svg>';
const ICON_DELETE = '<svg viewBox="0 0 16 16"><polyline points="3,4 13,4"/><path d="M6,4V2h4v2M5,4v9a1,1,0,0,0,1,1h4a1,1,0,0,0,1-1V4"/></svg>';
const ICON_REFS   = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="6"/><path d="M5.5 8h5M8 5.5v5"/></svg>';

function openRefCalls(label) {
  getRefCallsModal().open(label, _lastAudioUrl);
}
// Docked reference view follows the label selection; only one player plays.
player.on('labelfocus', (e) => {
  const m = _referenceCallsModal;
  if (!m?.isDocked?.() || !m.isOpen?.()) return;
  const interaction = e.detail?.interaction ?? (e.detail?.source === 'list' || e.detail?.source === 'table' ? 'click' : 'hover');
  if (interaction !== 'click' || !e.detail?.id) return;
  const lbl = state.labels.find((l) => l.id === e.detail.id);
  if (lbl) m.follow(lbl, _lastAudioUrl);
});
player.on('play', () => { _referenceCallsModal?.pauseAll?.(); });

/** Show rename/delete context menu for a spectrogram label id. */
const ICON_TEMPLATE = '<svg viewBox="0 0 16 16"><path d="M10.5 2.5l3 3-2 2-3-3 2-2zM7.5 6.5l2 2L5 13H3v-2l4.5-4.5z"/></svg>';

/** Make a label the template: new labels get its species and tags (not XC metadata tags). */
function useLabelAsTemplate(lbl) {
  const name = (lbl.label || '').trim();
  if (!name) return;
  player.setSpeciesBar(name, {
    color: lbl.color || '',
    scientificName: lbl.scientificName || '',
    tags: lbl.origin === 'xeno-canto' ? {} : { ...(lbl.tags || {}) },
  });
  selectionMeta.textContent = `New labels: ${name}`;
}

function showLabelContextMenu(e, id) {
  const lbl = state.labels.find((l) => l.id === id);
  if (!lbl) return;
  e.preventDefault();
  e.stopPropagation();
  showContextMenu({
    x: e.clientX, y: e.clientY,
    items: [
      { label: 'Rename', icon: ICON_RENAME,
        action: () => player.spectrogramLabels?._renameSpectrogramLabelPrompt?.(id) },
      { label: 'Reference Calls', icon: ICON_REFS,
        action: () => openRefCalls(lbl) },
      ...(refPanel && lbl.scientificName ? [{ label: 'Compare with Xeno-canto (R)', icon: ICON_REFS,
        action: () => void revealReference(labelRefTarget(lbl)) }] : []),
      { label: 'Use as template', icon: ICON_TEMPLATE,
        action: () => useLabelAsTemplate(lbl) },
      ...(canFindSimilar(lbl) ? [{ label: 'Find similar calls (F)', icon: ICON_REFS,
        action: () => findSimilarCalls(lbl) }] : []),
      ...(canFindSimilar(lbl) ? [{ label: 'Look for it in other recordings', icon: ICON_REFS,
        action: () => carrySimilarExemplar(lbl) }] : []),
      ...(canFindSimilar(lbl) && similarPanel && recordingManager.getActive()?.path ? [{ label: 'Find similar in project (Perch)', icon: ICON_REFS,
        action: () => carrySimilarExemplar(lbl, { perch: true }) }] : []),
      ...(_carried ? [{ label: `Stop looking for ${_carried.exemplar.label}`, icon: ICON_REFS, action: () => stopCarrying() }] : []),
      ...(isFullBandOwn(lbl) ? [{ label: 'Fit to call', icon: ICON_TEMPLATE, action: () => fitLabelToCall(id) }] : []),
      ...(lbl.setId === OWN_SOURCE_ID && lbl.fullBand === false && lbl.adoptedFrom?.origin === 'BirdNET' && !lbl.adoptedFrom.box ? [{ label: 'Full band again', icon: ICON_TEMPLATE,
        action: () => {
          const undo = snapshotLabels();
          // back to the detection's window (still there, hidden while converted)
          const src = state.labels.find((l) => l.id === lbl.adoptedFrom.id);
          labelStore.patch(id, { fullBand: true, start: src?.start ?? lbl.start, end: src?.end ?? lbl.end });
          touchOwnSet(OWN_SOURCE_ID);
          showUndoToast(`${lbl.label}: full band again`, undo);
        } }] : []),
      { separator: true },
      { label: 'Delete', icon: ICON_DELETE, danger: true,
        action: () => {
          // Dispatch on the layer (as the X key does) so the player drops it from its
          // linked-label state too; a bare player._emit left it there and the next sync revived it.
          player.spectrogramLabels?.remove(id);
          player.spectrogramLabels?.dispatchEvent(new CustomEvent('spectrogramlabelremove', { detail: { label: { ...lbl } } }));
        } },
    ],
  });
}

// Spectrogram view
player.spectrogramLabels?.overlay?.addEventListener('contextmenu', (e) => {
  const region = e.target.closest('.spectrogram-label-region');
  if (region) showLabelContextMenu(e, region.dataset.id);
});

// Amplitude / waveform view — annotations use their own rename/remove API
player.annotations?.overlay?.addEventListener('contextmenu', (e) => {
  const region = e.target.closest('.annotation-region');
  if (!region) return;
  const id = region.dataset.id;
  const ann = player.annotations?.annotations?.find?.((a) => a.id === id);
  if (!ann) return;
  e.preventDefault();
  e.stopPropagation();
  showContextMenu({
    x: e.clientX, y: e.clientY,
    items: [
      { label: 'Rename', icon: ICON_RENAME,
        action: () => player.annotations?._renameRegionPrompt?.(id) },
      { label: 'Reference Calls', icon: ICON_REFS,
        action: () => openRefCalls({ ...ann, scientificName: ann.scientificName || ann.species || '' }) },
      { separator: true },
      { label: 'Delete', icon: ICON_DELETE, danger: true,
        action: () => {
          player.annotations?.remove(id);
          player.annotations?.dispatchEvent(new CustomEvent('annotationremove', { detail: { annotation: { ...ann } } }));
        } },
    ],
  });
});

// Overview label tracks
player._state?.d?.overviewLabelTracks?.addEventListener('contextmenu', (e) => {
  const seg = e.target.closest('.overview-label-segment');
  if (seg) showLabelContextMenu(e, seg.dataset.id);
});

taxonomyLangSelect.addEventListener('change', () => {
  taxonomyLangSelect.blur();  // closes the ⚙ popover on narrow screens
  state.taxonomyLang = taxonomyLangSelect.value || 'en_uk';
  prefs.set(LANG_STORAGE_KEY, state.taxonomyLang);
  if (taxonomy.data) {
    taxonomyMeta.textContent = formatTaxonomyMeta(taxonomy, state.taxonomyLang);
  }
  relocalizeAllLabels();
  // Re-localize the species bar if it has a selection with a known sci name
  const barSel = player.getSpeciesBarSelection?.();
  if (barSel?.scientificName) {
    const localized = localizeSpeciesName(barSel.scientificName, barSel.name || '');
    if (localized && localized !== barSel.name) {
      player.setSpeciesBar(localized, { scientificName: barSel.scientificName });
      topbarWidget?.setValue?.(localized);
    }
  }
  syncToPlayer();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') projectAutosaver?.flush();
});
player.on('ready', () => { persistXcToFolder(recordingManager.getActive()); });
// A label carried from another recording: look for it here (after the view has settled)
player.on('ready', () => {
  const audio = player._state?.audioBuffer, epoch = _activations;
  setTimeout(() => searchCarried(audio, epoch), 300);
});
window.addEventListener('beforeunload', () => {
  saveProjectSnapshotNow();
  projectAutosaver?.flush();
  if (state.activeObjectUrl) {
    try { URL.revokeObjectURL(state.activeObjectUrl); } catch {}
    state.activeObjectUrl = null;
  }
  birdnet.dispose();
});

// ── Suggestion provider ───────────────────────────────────────────
player.setLabelTaxonomy([]);
player.setLabelEditorSuggestionMode('custom-only');
// Lite: a new box gets the quick species pick beside it (mockup M1); web and phone keep the dialog
player.setLabelPickerStyle(isLite() ? 'quick' : 'dialog');
player.getSpeciesListName = () => speciesLists.active?.name || '';

// Listen for custom tag additions from the label editor modal (annotations.js)
player.on('tagcustomadd', (e) => {
  const { key, value } = e.detail || {};
  if (key && value) {
    tagStore.add(key, value);
    syncTagPresets();
  }
});

player.setLabelSuggestionProvider(
  createSuggestionProvider({
    taxonomy,
    getLang:   () => state.taxonomyLang,
    getLabels: () => state.labels,
    // Include both XC label pool and background species so the overlay
    // shows all contextually relevant species as suggestions.
    getPool:   () => [...state.xcLabelPool, ...player.getBackgroundSpecies()],
    getGeoScore: speciesGeoScore,
    isListed: (sci) => !!activeListSet?.has(String(sci).toLowerCase()),
  }),
);

// ── Species search bar (topbar) ───────────────────────────────────
let topbarWidget = null;
{
  // Remember the last explicitly-set foreground species so it stays
  // available as a suggestion even after the user clears the bar.
  let lastForegroundSpecies = null;

  /**
   * Build the merged suggestion list for the topbar search:
   * - foreground species (last set, persists after clear)
   * - existing drawn labels
   * - background species (XC "also" field)
   * - taxonomy results merged in for non-empty queries
   */
  function getTopbarSuggestions(query, limit = 20) {
    // Use a Map keyed by canonical scientific name (when available) or
    // normalised display name so that the same species from different
    // sources (linked label + background) is deduplicated correctly even
    // when first-load labels still carry their scientific name as display.
    const byKey = new Map();
    const lang  = state.taxonomyLang;

    function resolveEntry(rawName, rawSci, color, originDetail, group = 'project') {
      const sci    = rawSci || (taxonomy.data ? taxonomy.resolve(rawName)?.s : '') || '';
      const record = sci ? taxonomy.resolve(sci) : null;
      const name   = record ? (taxonomy.resolveCommonName(record, lang) || record.s) : rawName;
      const finalSci = record?.s || sci;
      const key    = finalSci ? `sci:${finalSci}` : `name:${name.toLowerCase()}`;
      if (byKey.has(key)) return byKey.get(key);         // first source wins for color/detail
      const entry = {
        name,
        scientificName: finalSci,
        color: color || colorForName(name),
        detail: originDetail,
        group,
        count: 0,
      };
      byKey.set(key, entry);
      return entry;
    }

    // Foreground species: persists across clears so the user can re-select it
    if (lastForegroundSpecies?.name) {
      const c = lastForegroundSpecies.color
        ? (getOverlayColorStyle(lastForegroundSpecies.color)?.hex || lastForegroundSpecies.color)
        : colorForName(lastForegroundSpecies.name);
      resolveEntry(lastForegroundSpecies.name, lastForegroundSpecies.scientificName || '', c, 'foreground', 'recent');
    }

    // All current labels (state.labels is the authoritative source in this app)
    for (const lbl of state.labels) {
      const rawName = (lbl.label || lbl.species || '').trim();
      if (!rawName) continue;
      const c = lbl.color ? (getOverlayColorStyle(lbl.color)?.hex || lbl.color) : null;
      const detail = lbl.origin && lbl.origin !== 'manual' ? lbl.origin : '';
      const entry = resolveEntry(rawName, lbl.scientificName || '', c, detail);
      if (entry) entry.count += 1;
    }

    // Background species (XC "also" field) — deduplicated against above via sci key
    for (const bg of player.getBackgroundSpecies()) {
      const rawName = (bg.name || '').trim();
      if (!rawName) continue;
      resolveEntry(rawName, bg.scientificName || '', null, 'background');
    }

    const labelEntries = [...byKey.values()];
    const q = normalizeSearch(query).trim();
    const rankRows = (rows) => rows
      .map((l) => {
        const rec = l.scientificName ? taxonomy.resolve(l.scientificName) : null;
        const tier = matchTier(q, l.name, l.scientificName, rec?.n ? Object.values(rec.n) : []);
        const geo = l.scientificName ? speciesGeoScore(l.scientificName) : null;
        return {
          ...l, tier,
          local: geo != null && geo >= LOCAL_THRESHOLD,
          matchedAlt: tier === MATCH.ALT ? altNameMatch(rec, q, lang) : '',
          code: tier === MATCH.CODE ? q.toUpperCase() : '',
        };
      })
      .filter((l) => l.tier !== MATCH.NONE)
      .sort((a, b) => (q ? a.tier - b.tier : 0) || (b.count || 0) - (a.count || 0) || a.name.localeCompare(b.name))
      .map(({ tier, ...l }) => l);
    const recent = rankRows(labelEntries.filter((l) => l.group === 'recent'));
    const project = rankRows(labelEntries.filter((l) => l.group !== 'recent'));
    if (!q) return [...recent, ...project];

    const seenSci = new Set(labelEntries.map((l) => l.scientificName?.toLowerCase()).filter(Boolean));
    const seenName = new Set(labelEntries.map((l) => l.name.toLowerCase()));
    const taxonomyOnly = player.getLabelEditorSuggestions(query, limit)
      .filter((s) => !seenName.has(s.name.toLowerCase()) && (!s.scientificName || !seenSci.has(s.scientificName.toLowerCase())))
      .map((s) => ({
        ...s,
        color: s.color ? (getOverlayColorStyle(s.color)?.hex || s.color) : colorForName(s.name),
        group: s.group || 'taxonomy',
      }));
    // Provider "project" rows (XC pool etc.) that the topbar doesn't list itself join the project group.
    const extraProject = taxonomyOnly.filter((s) => s.group === 'project');
    const rest = taxonomyOnly.filter((s) => s.group !== 'project');
    return [...recent, ...project, ...extraProject, ...rest];
  }

  topbarWidget = createGeoAwareSpeciesSearch({
    getSuggestions: getTopbarSuggestions,
    onSelect: (item) => {
      lastForegroundSpecies = item;
      player.setSpeciesBar(item.name, { color: item.color || '', scientificName: item.scientificName || '' });
    },
    onClear: () => player.setSpeciesBar(''),
    placeholder: 'Species / Label…',
  });

  // Mount into the placeholder div, applying topbar layout class
  const mount = document.getElementById('speciesSearchMount');
  topbarWidget.el.classList.add('species-search');
  mount.replaceWith(topbarWidget.el);

  // Label template: the species above plus these tags go onto every new label
  const inner = topbarWidget.el.querySelector('.species-search-inner');
  if (inner) { inner.style.width = 'auto'; inner.style.flex = '1 1 0'; inner.style.minWidth = '0'; }
  const templateTags = createTemplateTags({
    getPresets: () => player.getTagPresets?.() || TAG_PRESETS,
    getTags: () => player.getSpeciesBarSelection?.()?.tags || {},
    onChange: (tags) => player.setTemplateTags(tags),
  });
  topbarWidget.el.appendChild(templateTags.el);

  // Sync display value when player updates species bar programmatically (e.g. XC import).
  // Also cache the species so it persists in suggestions after a clear.
  player.on('speciesbarchange', (e) => {
    const sel = e?.detail?.selection;
    if (sel?.name) lastForegroundSpecies = sel;
    const name = sel?.name || '';
    if (topbarWidget.input.value !== name) topbarWidget.setValue(name);
    templateTags.refresh();
  });

  // Refresh open dropdown when labels change (only if already visible).
  // Do NOT dispatch a synthetic 'input' event — that would be mistaken for a
  // real user edit and would clear the confirmed species selection.
  player.on('labelsync', () => topbarWidget.refresh());
}

// ── Lite: "open this" from outside (signavis:// links, Open with, 2nd start) ──
// The shell queues requests (src-tauri-lite/src/launch.rs) and emits 'lite-launch';
// they are pulled here once at start and on every event, one after the other.
let _liteLaunchChain = Promise.resolve();
function applyLiteLanguage(lang) {
  prefs.set(LANG_STORAGE_KEY, lang);
  if (![...taxonomyLangSelect.options].some((o) => o.value === lang)) return;  // taxonomy not loaded yet
  taxonomyLangSelect.value = lang;
  taxonomyLangSelect.dispatchEvent(new Event('change'));
}
async function takeLiteLaunchRequests() {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke('take_launch_requests');
}
async function runLiteLaunchRequests(requests) {
  for (const req of requests) {
    try {
      if (req.kind === 'xc') {
        if (req.lang) applyLiteLanguage(req.lang);
        await autoLoadFromParams(new URLSearchParams({ xc: req.xc }));
      } else if (req.kind === 'file') {
        const file = await readAudioPath(req.path);
        if (file) await loadLocalAudioFile(file, { filePath: req.path });
        else showLoadError(`File not found: ${req.path}`, 'Cannot open');
      }
    } catch (e) {
      console.warn('[lite] launch request failed', req, e);
      showLoadError(e?.message || e, 'Cannot open');
    }
  }
}
// ── Lite: native menu (src-tauri-lite/src/menu.rs) and "Open Recent" ─
const _lsLite = prefsStorage;
function liteRecentSync() {
  if (!isLite()) return;
  import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('set_recent_items', { items: recentMenuItems(loadRecent(_lsLite)) }))
    .catch((e) => console.warn('[lite] recent menu', e));
}
function liteRecentAdd(item) {
  if (!isLite()) return;
  saveRecent(_lsLite, addRecent(loadRecent(_lsLite), item));
  liteRecentSync();
}
/** `which`: an entry, or its place in the list as the menus number it. */
async function openLiteRecent(which) {
  const item = typeof which === 'object' ? which : loadRecent(_lsLite)[which];
  if (!item) return;
  if (item.kind === 'folder') {
    await chooseProjectFolder({ kind: 'native', name: item.name, path: item.path });
    return;
  }
  const file = await readAudioPath(item.path).catch(() => null);
  if (!file) {
    showLoadError(`File not found: ${item.path}`, 'Cannot open');
    saveRecent(_lsLite, loadRecent(_lsLite).filter((i) => i !== item && i.path !== item.path));
    liteRecentSync();
    return;
  }
  await loadLocalAudioFile(file, { filePath: item.path });
}
async function useDefaultProject() {
  await flushPage();
  lsSet(PROJECT_LOCATION_KEY, 'browser');
  window.location.reload();
}
/** File › Download BirdNET Model for Offline Use: fill the shell's data cache (data_cache.rs). */
let _litePrefetching = false;
async function prefetchBirdnetModel() {
  if (_litePrefetching) return;
  _litePrefetching = true;
  const { invoke } = await import('@tauri-apps/api/core');
  const { listen } = await import('@tauri-apps/api/event');
  const mb = (b) => (b / 1e6).toFixed(0);
  const unlisten = await listen('lite-prefetch', ({ payload: p }) => {
    selectionMeta.textContent = `Downloading BirdNET model for offline use… ${p.done}/${p.total} files, ${mb(p.bytes)} MB`;
  });
  try {
    selectionMeta.textContent = 'Downloading BirdNET model for offline use…';
    const r = await invoke('prefetch_model');
    selectionMeta.textContent = `BirdNET model is available offline (${r.total} files, ${mb(r.bytes)} MB)`;
    await appAlert('The BirdNET model is now stored on this computer. BirdNET analysis works without an internet connection.', { title: 'BirdNET available offline' });
  } catch (e) {
    selectionMeta.textContent = '';
    await appAlert(`The BirdNET model could not be downloaded: ${e?.message || e}

Check the internet connection and try again.`, { title: 'Download failed' });
  } finally {
    unlisten();
    _litePrefetching = false;
  }
}
/** Help › Check for Updates… and a quiet daily check at start (updater.rs). */
const LITE_UPDATE_CHECK_KEY = 'signavis-lite-update-checked';
let _liteUpdating = false;
async function checkLiteUpdate({ quiet = false } = {}) {
  if (_liteUpdating) return;
  _liteUpdating = true;
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    let info;
    try {
      info = await invoke('update_check');
      lsSet(LITE_UPDATE_CHECK_KEY, String(Date.now()));
    } catch (e) {
      if (!quiet) await appAlert(`Could not check for updates: ${e?.message || e}`, { title: 'Check for updates' });
      return;
    }
    if (!info) {
      if (!quiet) await appAlert(`SignaVis Lite ${window.__SIGNAVIS_LITE__?.version || ''} is up to date.`, { title: 'Check for updates' });
      return;
    }
    if (quiet) {   // no dialog over the start: a button in the top bar, and the next start looks again
      lsSet(LITE_UPDATE_CHECK_KEY, '0');
      showUpdateChip(info.version);
      return;
    }
    const notes = info.notes ? `\n\n${info.notes.slice(0, 600)}${info.notes.length > 600 ? '…' : ''}` : '';
    if (!await appConfirm(`SignaVis Lite ${info.version} is available (installed: ${info.current}). Install it now? The app saves the project and restarts.${notes}`,
      { title: 'Update available', okLabel: 'Install and restart' })) return;
    await projectAutosaver?.flush({ force: true });
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen('lite-update-progress', ({ payload: p }) => {
      const mb = (p.done / 1e6).toFixed(1);
      selectionMeta.textContent = p.total
        ? `Downloading update… ${Math.round((100 * p.done) / p.total)} % (${mb} MB)`
        : `Downloading update… ${mb} MB`;
    });
    try {
      selectionMeta.textContent = 'Downloading update…';
      await invoke('update_install');
    } catch (e) {
      selectionMeta.textContent = '';
      await appAlert(`The update could not be installed: ${e?.message || e}`, { title: 'Update failed' });
    } finally {
      unlisten();
    }
  } finally {
    _liteUpdating = false;
  }
}
function showUpdateChip(version) {
  let b = document.querySelector('.top-update-btn');
  if (!b) {
    b = document.createElement('button');
    b.type = 'button';
    b.className = 'tb-btn top-update-btn';
    b.addEventListener('click', () => void checkLiteUpdate());
    (document.querySelector('.top-settings-btn') || document.getElementById('helpMenuBtn'))?.before(b);
  }
  b.textContent = `Update ${version}`;
  b.title = 'A new version is available: see what changed and install it';
}
function maybeCheckLiteUpdate() {
  if (window.__SIGNAVIS_LITE__?.store) return; // the Microsoft Store updates the app
  const last = Number(lsGet(LITE_UPDATE_CHECK_KEY) || 0);
  if (Date.now() - last < 24 * 3600 * 1000) return;
  setTimeout(() => checkLiteUpdate({ quiet: true }).catch(() => {}), 5000);
}
/** What only the shell can do (src-tauri-lite/src/menu.rs): quit, fullscreen, docs, web-app. */
async function liteMenuAction(id) {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('menu_action', { id }).catch((e) => console.warn('[lite] menu action', id, e));
}
async function installLiteMenu() {
  const { listen } = await import('@tauri-apps/api/event');
  const run = async (id) => {
    try {
      if (id === 'open-file') await openFile();
      else if (id === 'open-folder') await chooseProjectFolder();
      else if (id === 'default-project') await useDefaultProject();
      else if (id === 'export-labels') downloadLabelsJson();
      else if (id === 'prefetch-model') await prefetchBirdnetModel();
      else if (id === 'check-updates') await checkLiteUpdate();
      else if (id === 'recent-clear') { saveRecent(_lsLite, []); liteRecentSync(); }
      else if (typeof id === 'string' && id.startsWith('recent:')) await openLiteRecent(Number(id.slice(7)));
      else if (id === 'about') {
        await appAlert(`SignaVis Lite ${window.__SIGNAVIS_LITE__?.version || ''}

The SignaVis labeling app as a desktop program.
AGPL-3.0 · github.com/LimitlessGreen/SignaVis`, { title: 'About SignaVis Lite' });
      }
    } catch (e) {
      console.warn('[lite] menu action failed', id, e);
    }
  };
  await listen('lite-menu', ({ payload }) => run(payload));
  // Linux and Windows have no menu bar (lib.rs): its keys are handled here, in every space.
  if (!/Mac/.test(navigator.platform)) {
    document.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if (e.altKey || e.metaKey) return;
      const id = k === 'f11' && !e.ctrlKey ? 'fullscreen'
        : !e.ctrlKey ? null
        : k === 'o' ? (e.shiftKey ? 'open-folder' : 'open-file')
        : k === 'e' && e.shiftKey ? 'export-labels'
        : k === 'q' && !e.shiftKey ? 'quit' : null;
      if (!id) return;
      e.preventDefault();
      if (document.querySelector('.app-modal-backdrop:not([hidden])') && id !== 'quit' && id !== 'fullscreen') return;
      if (id === 'quit' || id === 'fullscreen') void liteMenuAction(id); else void run(id);
    });
  }
  if (projectKind === 'folder' && projectStore?.rootPath) {
    liteRecentAdd({ kind: 'folder', path: projectStore.rootPath, name: projectStore.label });
  } else {
    liteRecentSync();
  }
}

// ── Lite: start screen (nothing open yet, or Project ▾ › Start screen) ──
async function openHome({ closable = false } = {}) {
  if (!spaces) return;
  if (!_home) {
    const { HomeScreen } = await import('../lite/home.ts');
    const act = {
      'open-folder': () => void chooseProjectFolder(),
      'add-file': () => void openFile(),
      'add-xc': () => { closeHome(); void spaces.reveal('files').then(() => document.getElementById('xcIdInput')?.focus()); },
      setup: () => void runOnboarding(),
      tips: () => showDailyTips(),
      report: () => window.open(ISSUES_URL, '_blank', 'noopener'),
      community: () => window.open(COMMUNITY_URL, '_blank', 'noopener'),
    };
    _home = new HomeScreen({
      version: window.__SIGNAVIS_LITE__?.version || SIGNAVIS_VERSION,
      recent: () => loadRecent(_lsLite),
      openRecent: (item) => void openLiteRecent(item),
      act: (id) => act[id]?.(),
      onClose: closeHome,
    });
    spaces.el.appendChild(_home.el);
  }
  document.body.classList.add('lite-home');
  setKeyTarget(() => {});
  _home.show({ closable });
}
/** A recording is open now: from the start screen to it. */
function leaveHome() {
  if (!_home?.isOpen) return;
  closeHome();
  void spaces?.show('annotate');
}
function closeHome() {
  if (!_home?.isOpen) return;
  _home.hide();
  document.body.classList.remove('lite-home');
  void spaces?.show(spaces.active);   // keys and size of the space below
}

// ── Lite: spaces (Browse | Annotate | Embeddings) ───────────────────
const SPACES_PREF = 'signavis.lite.spaces';
async function installLiteSpaces() {
  const { SpacesShell } = await import('../lite/spaces.ts');
  const { SPACES_FILE } = await import('../lite/spaces-state.ts');
  const workspace = document.getElementById('workspace');
  const folder = projectKind === 'folder' && projectStore?.readText ? projectStore : null;
  // The current view above all spaces, once the project has a catalog (asking does not create one).
  let bar = null;
  const root = projectKind === 'folder' ? projectStore?.rootPath : null;
  if (root && await catalogApi.exists(root).catch(() => false)) {
    const { CatalogView } = await import('../../domain/catalog/catalog-view.ts');
    catalogView = new CatalogView(root, catalogApi);
    bar = await makeViewBar(catalogView);
    void catalogView.reload();
  }
  await installEditorChrome();
  await installSuggestions();
  await installReference();
  // The sidebar tabs become panels of Annotate (mockup Annotate v2, B6); the sidebars themselves go.
  const sidePanels = [...sidebar.dock(dockHost()), ...rightBar.dock(dockHost())]
    .filter((p) => p.id !== 'library')   // the library is the Browse space
    .sort((a, b) => dockRank(a.id) - dockRank(b.id));
  const sideIds = sidePanels.map((p) => DOCK_ID[p.id] || p.id);
  const { Workbench } = await import('../lite/workbench.ts');
  const { invoke } = await import('@tauri-apps/api/core');
  workbench = new Workbench({
    view: () => catalogView, invoke, prefs, name: (cls) => localizeSpeciesName(cls, cls) || detectionClassName(cls) || cls, clips: clipPlayer,
    open: (recordingId, t0, t1) => void openFromReview({ recordingId, t0, t1 }), save: (name, text, mime) => saveFile(text, name, mime),
    flush: async () => { if (!await saveEdits()) throw new Error(UNSAVED); }, reveal: (id) => void spaces?.reveal(id), status: (t) => { selectionMeta.textContent = t; }, player, addLabels: addFoundLabels,
    openRow: () => { const id = openCatalogRowId(); return id == null ? null : { id, name: (recordingManager.getActive()?.path || fileLabel.textContent || '').split('/').pop().trim() }; },
    selectedLabel: () => state.labels.find((l) => l.id === player._activeLabelId) || null,
    openName: () => (recordingManager.activeId ? recordingManager.getActive()?.filename || 'recording' : null),
    resolve: (name) => {
      const rec = taxonomy.data && (taxonomy.resolve(name) || taxonomy.byCommonName(name));
      return rec?.s ? { scientific: rec.s, label: localizeSpeciesName(rec.s, rec.s) } : null;
    },
    layer: () => activeLayerId(state.labelSets), writeLabels: writeCatalogLabels, runsChanged: runsChangedInCatalog, alert: (t, title) => appAlert(t, { title }), confirm: (t, title, okLabel) => appConfirm(t, { title, okLabel, danger: true }),
  });
  const pageBar = document.createElement('div');   // the pages, in the middle of the status bar
  pageBar.className = 'page-bar';
  document.getElementById('appFooter').appendChild(pageBar);
  let shell;
  try {
    shell = await SpacesShell.create({
      bar,
      tabsHost: pageBar,
      replace: workspace,
      defaultActive: 'annotate',
      eager: ['annotate'],
      spaces: [
        { id: 'browse', title: 'Browse', icon: LayoutGrid,
          // As in the mockup: fields left, recordings in the middle, map | statistics | selection right, calendar below them.
          panels: ['lib-recordings', 'lib-fields', 'lib-map', 'lib-stats', 'lib-selection', 'lib-calendar'],
          arrange: {
            'lib-fields': { ref: 'lib-recordings', dir: 'left', size: 250 },
            'lib-map': { ref: 'lib-recordings', dir: 'right', size: 520 },
            'lib-stats': { ref: 'lib-map', dir: 'within' },
            'lib-selection': { ref: 'lib-map', dir: 'within' },
            'lib-calendar': { ref: 'lib-map', dir: 'below', size: 330 },
          },
          front: ['lib-map'] },
        { id: 'annotate', title: 'Annotate', icon: PenLine, panels: ['editor', 'view-list', 'suggestions', ...withReference(sideIds).flatMap((id) => (id === 'analyse' ? [id, 'detector'] : [id]))],
          // Left: View | Files; right what belongs to the calls (Suggestions | Labels | Reference | Properties),
          // folded below them tools and settings (Analyse | Similar | Species | Display | Audio | Upload).
          arrange: {
            'view-list': { ref: 'editor', dir: 'left', size: 260 },
            files: { ref: 'view-list', dir: 'within' },
            suggestions: { ref: 'editor', dir: 'right', size: 360 },
            labels: { ref: 'suggestions', dir: 'within' },
            reference: { ref: 'labels', dir: 'within' },
            properties: { ref: 'labels', dir: 'within' },
            analyse: { ref: 'labels', dir: 'below', size: 300 },
            detector: { ref: 'analyse', dir: 'within' },
            similar: { ref: 'analyse', dir: 'within' },
            species: { ref: 'analyse', dir: 'within' },
            display: { ref: 'analyse', dir: 'within' },
            audio: { ref: 'analyse', dir: 'within' },
            upload: { ref: 'analyse', dir: 'within' },
          },
          // A catalog project lists its recordings in View; Upload (Xeno-canto) only when asked for.
          front: [root ? 'view-list' : 'files', 'suggestions', 'analyse'],
          onDemand: root ? ['upload'] : [],
        // The lower right group folds to its tabs (B6); a click on a tab opens it.
        collapsible: ['analyse'], startCollapsed: ['analyse'] },
        { id: 'embeddings', title: 'Embeddings', icon: ChartScatter, panels: ['embeddings'], optional: true },
        // B5: a run's detections over the whole view, species by species (appears once a run covers the view)
        { id: 'review', title: 'Review', icon: ListChecks, panels: ['review-grid', 'review-species', 'review-check'], optional: true,
          arrange: {
            'review-species': { ref: 'review-grid', dir: 'left', size: 280 },
            'review-check': { ref: 'review-grid', dir: 'right', size: 320 },
          } },
        ...workbench.spaces(),
      ],
      panels: [
        { id: 'editor', title: 'Editor', mount: (host) => { host.appendChild(workspace); } },
        { id: 'suggestions', title: 'Suggestions', mount: (host) => { host.appendChild(suggPanel.el); labelViews.invalidate('suggestions'); } },
        { id: 'reference', title: 'Reference', mount: (host) => { host.appendChild(refPanel.el); }, onShow: () => refPanel.onShow() },
        { id: 'view-list', title: 'Recordings', mount: (host) => { host.appendChild(viewListHost); void mountViewList(); } },
        ...sidePanels.map((p) => ({
          id: DOCK_ID[p.id] || p.id, title: DOCK_TITLE[p.id] || p.label,
          // Inside .sidebar-body: the panels keep their sidebar look (sizes, controls).
          mount: (host) => {
            const body = document.createElement('div');
            body.className = 'sidebar-body space-side';
            if (p.hint) body.title = p.hint;
            body.appendChild(p.element);
            host.appendChild(body);
          },
          onShow: () => { try { p.onActivate?.(); } catch (e) { console.warn('[spaces] panel', p.id, e); } },
        })),
        ...[['recordings', 'Recordings'], ['fields', 'Fields'], ['map', 'Map'], ['stats', 'Statistics'], ['selection', 'Selection'], ['calendar', 'Calendar']].map(([k, title]) => ({
          id: `lib-${k}`, title,
          // Any part builds the library (all parts at once); the others are then only placed.
          mount: (host) => { host.appendChild(libraryHosts[k]); mountLibraryPanel(); },
          ...(k === 'recordings' ? { onShow: () => focusLibrarySoon() }
            : k === 'map' || k === 'stats' ? { onShow: () => libraryPartShown(k) } : {}),
        })),
        ...[['review-grid', 'Suggestions', 'gridEl'], ['review-species', 'Species', 'speciesEl'], ['review-check', 'Check & accept', 'checkEl']].map(([id, title, part]) => ({
          id, title,
          mount: (host) => { void reviewSpace().then((rv) => rv && host.appendChild(rv[part])); },
          ...(id === 'review-grid' ? { onShow: () => { void reviewSpace().then((rv) => rv?.shown()); } } : {}),
        })),
        ...workbench.panels(),
        { id: 'embeddings', title: 'Embedding map', mount: (host) => { host.appendChild(embedMapHost); },
          onShow: () => {
            if (_embedMapOpened) return;
            _embedMapOpened = true;
            if (similarPanel?.openMap) similarPanel.openMap();
          } },
      ],
      storage: folder
        ? { load: () => folder.readText(SPACES_FILE), save: (text) => folder.writeText(SPACES_FILE, text) }
        : { load: async () => prefs.get(SPACES_PREF), save: async (text) => { prefs.set(SPACES_PREF, text); } },
      onSpaceShown: (id) => {
        if (_spaceShown === 'annotate' && id !== 'annotate') _rowWhenLeft = currentRowId();
        _spaceShown = id;
        void _clips?.then((c) => c.stop());
        if (id !== 'browse') libraryQuiet();
        // the hidden editor must not play, label or change recordings: the shown space has the keys
        setKeyTarget(id === 'annotate' ? null : id === 'review' ? (e) => _reviewView?.onKey(e)
          : id === 'browse' ? (e) => { if (e.target === document.body) browseKey(e); } : (e) => workbench.onKey(id, e));
        workbench.shown(id);
        if (id === 'annotate') requestAnimationFrame(() => player?.resize?.());
        else if (player?.isPlaying) player.pause();
        syncSideButtons();
      },
      onTab: (id) => { if (id === 'annotate') void openSelectedRow(); },
      onSidesChanged: () => syncSideButtons(),
    });
  } catch (e) {
    // The page is as before (SpacesShell.create undoes itself); the sidebars come back too.
    sidebar.undock();
    rightBar.undock();
    pendingBadges.clear();
    pageBar.remove();
    throw e;
  }
  for (const [id, text] of pendingBadges) shell.setBadge(id, text);
  pendingBadges.clear();
  installTopMenus(shell).catch((e) => console.warn('[spaces] top-bar menus', e));
  return shell;
}

// ── Lite: listening to catalog recordings outside the editor (Review tiles, large library view) ──
let _clips = null;
function clipPlayer() {
  return (_clips ??= (async () => {
    const [{ ClipPlayer }, { catalogApi }] = await Promise.all([
      import('../clip-player.ts'), import('../../infrastructure/tauri/catalogApi.ts'),
    ]);
    const clips = new ClipPlayer({
      load: (c) => catalogApi.clip(c.root, c.recordingId, c.t0, c.t1),
      volume: () => (player._state?.muted ? 0 : player._state?.volume ?? 1),
      onStart: () => { if (player.isPlaying) player.pause(); },
    });
    player.on('transportstatechange', (e) => { if (String(e.detail?.state).startsWith('playing')) clips.stop(); });
    return clips;
  })());
}

// ── Lite: space "Review" (Annotate v2 mockup B5) ──
let _reviewView = null;
let _reviewViewP = null;
const REVIEW_AUTOPLAY_KEY = 'signavis.labeling.review-autoplay.v1';
function reviewSpace() {
  if (_reviewView) return Promise.resolve(_reviewView);
  if (!catalogView) return Promise.resolve(null);
  _reviewViewP ??= (async () => {
    const [{ ReviewView }, logic, { invoke }, clips] = await Promise.all([
      import('../../ui/panels/review/review-view.ts'), import('../review-logic.ts'), import('@tauri-apps/api/core'), clipPlayer(),
    ]);
    const root = () => catalogView.projectRoot;
    const f = () => catalogView.filter || {};
    const name = (cls) => localizeSpeciesName(cls, cls) || cls;
    const queries = (root, filter) => ({
      tiles: (runId, cls, band, offset, limit) => invoke('review_tiles', { projectRoot: root(), filter: filter(), runId, class: cls, band, offset, limit }),
      openIds: (runId, cls, band) => invoke('review_open_ids', { projectRoot: root(), filter: filter(), runId, class: cls, band }),
    });
    _reviewView = new ReviewView({
      root,
      runs: () => invoke('review_runs', { projectRoot: root(), filter: f() }),
      run: () => void runBirdnetOnView?.(),
      deleteRun: (id, label) => void workbench?.deleteRun(id, label),
      running: () => _birdnetProgress,
      species: (runId, minScore) => invoke('review_species', { projectRoot: root(), filter: f(), runId, minScore }),
      ...queries(root, f),
      frozen: () => { const [r, filter] = [root(), structuredClone(f())]; return queries(() => r, () => filter); },
      histogram: (runId, cls, bins) => invoke('review_histogram', { projectRoot: root(), filter: f(), runId, class: cls, bins }),
      sample: (runId, cls, band, n, seed) => invoke('review_sample', { projectRoot: root(), filter: f(), runId, class: cls, band, n, seed }),
      images: (ids, pads, maxHz) => invoke('review_tile_images', { projectRoot: root(), ids, pads, spec: { w: 240, h: 80, maxHz } }),
      decide: (dets, d, note) => decideInReview(logic, invoke, dets, d, note),
      undo: () => reviewUndo.undo(),
      askName: async (o) => (await import('../../ui/panels/looks-dialogs.ts')).openNameAsk({ ...o, display: name, search: (w) => createGeoAwareSpeciesSearch({ getSuggestions, ...w }) }),
      move: moveInReview,
      together: togetherInReview,
      name,
      open: (t) => { clips.stop(); void openFromReview(t); },
      clips,
      autoplay: { get: () => prefs.get(REVIEW_AUTOPLAY_KEY) !== '0', set: (on) => { prefs.set(REVIEW_AUTOPLAY_KEY, on ? '1' : '0'); } },
      viewKey: () => JSON.stringify(f()),
      badge: reviewBadge,
    });
    return _reviewView;
  })();
  return _reviewViewP;
}

function reviewBadge(open) {
  spaces?.setSpaceBadge?.('review', open ? (open > 999 ? `${Math.round(open / 1000)} k` : String(open)) : '');
}

/** The Review tab shows once the project has recordings (badge: open ones of the newest run in the view). */
async function checkReviewAvailable() {
  if (!catalogView || !spaces) return;
  if (catalogView.allTotal > 0) for (const id of WORKBENCH_SPACES) spaces.setAvailable(id);
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const runs = await invoke('review_runs', { projectRoot: catalogView.projectRoot, filter: catalogView.filter || {} });
    if (runs.length || catalogView.allTotal > 0) spaces.setAvailable('review');
    reviewBadge(runs[0]?.open ?? 0);
  } catch (e) { console.warn('[review] runs', e); }
}

const UNSAVED = 'Changes in the editor could not be saved. Solve that first, then try again.';
/** Save the edits of the editor; false when that fails (an edit made meanwhile is saved too). */
async function saveEdits() {
  for (let i = 0; i < 3; i++) {
    await projectAutosaver?.flush();
    if (!projectAutosaver?.hasUnsavedChanges) return true;
  }
  return false;
}

/** Edits in the editor are stored first: reading the catalog again would put its older labels over them. */
async function editorStored(otherwise) {
  if (await saveEdits()) return true;
  await appAlert(`Changes in the editor could not be saved, so ${otherwise}. Solve that first, then try again.`, { title: 'Review' });
  return false;
}

/** Review decisions of this session: Ctrl+Z in Review takes them back one by one. */
const reviewUndo = new ReviewUndo({
  ready: () => editorStored('nothing was undone'),
  refresh: async () => { await reloadProjectRecordings(); await _reviewView?.reload(); },
});

/** Undo from a toast: in line with the decisions still being stored. */
function undoFromToast(step) {
  const run = () => step.run();
  void (_reviewView ? _reviewView.serial(run) : run())
    .catch((e) => appAlert(`Could not undo: ${e?.message || e}`, { title: 'Review' }));
}

/** Changes made by `change` as one step: Ctrl+Z and the toast take them all back, last first. */
const togetherInReview = (change, what) => reviewUndo.together(change, (step) => showUndoToast(what, () => undoFromToast(step)));

/** Name a group of a run or move detections to another one, labels made from them with it; with undo. null = refused. */
async function moveInReview(runId, which, to) {
  const { catalogApi } = await import('../../infrastructure/tauri/catalogApi.ts');
  const root = catalogView?.projectRoot;
  if (!root || !await editorStored('nothing was renamed')) return null;
  const [{ invoke }, { planRename }] = await Promise.all([import('@tauri-apps/api/core'), import('../review-logic.ts')]);
  const before = await catalogApi.moveClass(root, runId, which, to);
  if (!before.length) return 0;
  const back = async () => {
    const by = new Map();
    for (const [id, cls] of before) { if (!by.has(cls)) by.set(cls, []); by.get(cls).push(id); }
    for (const [cls, ids] of by) await catalogApi.moveClass(root, runId, { ids }, cls);
  };
  const apply = (p) => (p.add.length ? invoke('catalog_review_apply', { projectRoot: root, setUid: 'own', setName: 'Mine', remove: p.remove, add: p.add, reviews: [] }) : null);
  let plan;
  try {
    plan = planRename(before, await invoke('catalog_labels_for_detections', { projectRoot: root, ids: before.map(([id]) => id) }), to, localizeSpeciesName(to, to) || to);
    await apply(plan);
  } catch (e) { await back(); throw e; }   // never the find alone
  const step = reviewUndo.add(before.map(([id]) => id), async () => { await apply(plan.undo); await back(); }, runId);
  showUndoToast(`${before.length} call${before.length === 1 ? '' : 's'} → ${localizeSpeciesName(to, to) || to}`, () => undoFromToast(step));
  await reloadProjectRecordings();   // suggestions in the editor carry the name too
  catalogView?.catalogChanged?.();
  return before.length;
}

/** Write a Review decision to the catalog, offer Undo, bring open project recordings up to date. */
async function decideInReview(logic, invoke, dets, d, note) {
  const root = catalogView?.projectRoot;
  if (!root || !dets.length) return 0;
  if (!await editorStored('nothing was decided')) return 0;
  const info = await invoke('review_detections', { projectRoot: root, ids: dets.map((x) => x.id) });
  const recOf = new Map(info.map((x) => [x.tile.id, x.tile.recordingId]));
  const reviewOf = new Map(info.map((x) => [x.tile.id, x.review ?? null]));
  const existing = await invoke('catalog_labels_for_detections', { projectRoot: root, ids: dets.map((x) => x.id) });
  const full = dets.map((x) => ({ ...x, recordingId: recOf.get(x.id), review: reviewOf.get(x.id) ?? null }))
    .filter((x) => x.recordingId != null);
  const plan = logic.planDecision(full, d, existing, {
    name: localizeSpeciesName(dets[0].cls, dets[0].cls) || dets[0].cls,
    layer: activeLayerId(state.labelSets), author: annotatorProfile.name || '', note,
  });
  const apply = (p) => invoke('catalog_review_apply', { projectRoot: root, setUid: 'own', setName: 'Mine',
    remove: p.remove, add: p.add, reviews: p.reviews });
  await apply(plan);
  const touched = [...new Set(full.map((x) => x.recordingId))];
  await reloadProjectRecordings();
  const n = full.length;
  const what = { accepted: 'Accepted', rejected: 'Rejected', unsure: 'Marked unsure', open: 'Reopened' }[d];
  const step = reviewUndo.add(full.map((x) => x.id), () => apply(plan.undo), info[0]?.runId ?? null);
  showUndoToast(`${what} ${n} suggestion${n === 1 ? '' : 's'}`, () => undoFromToast(step));
  catalogView?.catalogChanged?.();
  return touched.length;
}

/** File dialog of the page; several files. */
function pickFiles(accept, then) {
  const input = document.createElement('input');
  input.type = 'file'; input.multiple = true; input.accept = accept;
  input.onchange = () => void then([...input.files]);
  input.click();
}

/** Own labels written straight to the catalog (imported tables), with undo. */
async function writeCatalogLabels(add, what) {
  const { invoke } = await import('@tauri-apps/api/core');
  const root = catalogView?.projectRoot;
  if (!root) return;
  if (!await saveEdits()) throw new Error(UNSAVED);
  const change = async (rows, remove) => {
    await invoke('catalog_review_apply', { projectRoot: root, setUid: 'own', setName: 'Mine', remove, add: rows, reviews: [] });
    await reloadProjectRecordings();
    catalogView?.catalogChanged();
    void catalogView?.reload();
    workbench?.refresh();
  };
  await change(add, []);
  selectionMeta.textContent = what;
  showUndoToast(what, () => void (async () => {
    if (await editorStored('nothing was undone')) await change([], add.map(([, r]) => r.uid));
  })().catch((e) => appAlert(`Could not undo: ${e?.message || e}`, { title: 'Import' })));
}

/** A run came or went: facets, suggestions in the editor, Review and the pages that offer runs. `replaced`: recordings whose files have other content now. */
function runsChangedInCatalog(deleted = null, replaced = []) {
  if (replaced.length) { fileReplacements.note(); libraryForgetPictures?.(replaced.map((r) => r.id)); }
  catalogView?.catalogChanged();
  void catalogView?.reload();
  if (deleted != null) reviewUndo.forgetRun(deleted);
  void dropReplacedAudio(replaced).then(async (open) => { await reloadProjectRecordings(); await open?.(); });   // also own labels: those made from a deleted run no longer name its finds
  void checkReviewAvailable().then(() => _reviewView?.refresh());
}

/** Project recordings whose labels may have changed in the catalog: take its state into the editor. */
let _reloadLater = null;
async function reloadProjectRecordings() {
  if (!projectStore?.reloadFromCatalog) return;
  clearTimeout(_reloadLater);
  const store = projectStore;
  let entries;
  // What is edited while the catalog answers must not be lost: it is saved, and the catalog asked again.
  const fresh = await readBetweenEdits(projectAutosaver, saveCurrentAnnotationsIfNeeded, (ready) => {
    entries = recordingManager.getAll();
    return store.reloadFromCatalog(entries.map(toProjectRecording), ready).catch(() => []);
  });
  if (!fresh) {
    // edited all the time: once there is a pause
    const later = () => { _reloadLater = setTimeout(() => {
      if (projectStore !== store) return;
      if (projectAutosaver?.hasUnsavedChanges) later(); else void reloadProjectRecordings();
    }, 2000); };
    clearTimeout(_reloadLater);
    later();
    return;
  }
  if (!fresh.some((got) => got && !got.same)) return;
  const isRun = (l) => String(l?.setId || '').startsWith('run:');
  entries.forEach((entry, i) => {
    const got = fresh[i];
    if (!got || got.same) return;
    if (got.run && !state.labelSets.has(got.run.set.id)) state.labelSets.set(got.run.set.id, got.run.set);
    const list = labelsOf(entry);
    const others = list.filter((l) => !isOwnLabel(l) && !isRun(l));
    // own labels the catalog does not hold (file not known to it) stay as they are
    setLabelsOf(entry, [...others, ...(got.own ?? list.filter(isOwnLabel)), ...(got.run?.labels ?? [])]);
  });
  syncToPlayer();
  relocalizeAllLabels();
}

/**
 * The old audio of these recordings is not used any more, before their new labels come: nothing may be measured on it.
 * If one of them is on screen, gives what opens it anew.
 */
async function dropReplacedAudio(replaced) {
  if (!replaced.length) return null;
  const { outdatedAudio } = await import('../lite/server-link.ts');
  const root = projectStore?.rootPath;
  let open = null;
  for (const { entry, id } of outdatedAudio(recordingManager.getAll(), replaced, (path) => (root ? projectRelativePath(root, path) : null))) {
    const old = entry.audioUrl;
    const shown = () => recordingManager.activeId === entry.id;
    recordingManager.update(entry.id, { audioUrl: null, isBlobUrl: false });
    if (shown()) {
      player.unload();
      for (const l of state.labels) invalidateBoxStats(l.id);
      open = async () => {
        if (!shown()) return;
        // not there (server away): its labels stay, without audio, and the reason is shown
        if (await openCatalogRecordingById?.(id)) selectionMeta.textContent = `${entry.filename}: the file was replaced on the server`;
      };
    }
    URL.revokeObjectURL(old);
  }
  return open;
}

/** Double-click on a Review tile: the recording in Annotate, at the detection. */
async function openFromReview(t) {
  const root = catalogView?.projectRoot;
  if (!root) return;
  await spaces?.reveal?.('editor');
  const entry = await openCatalogRecordingById?.(t.recordingId);
  if (!entry) return;
  try { player.zoomToTimeRange?.(Math.max(0, t.t0 - 1), t.t1 + 1); player.seekTo?.(t.t0); } catch { /* keep the view */ }
}

// ── Lite: "Project ▾" and "⚙" in the top bar (Annotate v2, mockup B3) ──
/**
 * Top bar pill while Lite receives phone uploads ("Receiving · 2 phones"); app-wide, so it shows
 * even when the receiver runs for other projects. Click opens "Phones" in the library.
 */
function installReceiverPill(before) {
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'lib-recv-pill';
  pill.hidden = true;
  pill.title = 'Lite receives BirdNET Live uploads from phones in this network. Click: phones and invites.';
  before.before(pill);
  pill.addEventListener('click', () => document.dispatchEvent(new CustomEvent('signavis:show-phones')));
  const update = async () => {
    const root = projectKind === 'folder' ? projectStore?.rootPath : null;
    if (!root) { pill.hidden = true; return; }
    try {
      const s = await catalogApi.dropStatus(root);
      const phones = s.invites.filter((i) => !i.revoked).length;
      const on = s.projects > 0;
      pill.hidden = !on;
      if (on) pill.innerHTML = `<span class="lib-dot is-on"></span> Receiving${s.running ? ` · ${phones} ${phones === 1 ? 'phone' : 'phones'}` : ` · ${s.projects} other ${s.projects === 1 ? 'project' : 'projects'}`}`;
    } catch { pill.hidden = true; }
  };
  void update();
  setInterval(() => void update(), 10000);
  document.addEventListener('signavis:receiver-changed', () => void update());
}

/** Top bar: hide / show the columns beside the main panel of the space. */
const sideButtons = {};
function syncSideButtons(shell = spaces) {
  if (!shell) return;
  const st = shell.sides();
  for (const [side, b] of Object.entries(sideButtons)) {
    b.hidden = !st[side].any;
    b.setAttribute('aria-pressed', String(st[side].shown));
    b.title = `${st[side].shown ? 'Hide' : 'Show'} the ${side} panels (Ctrl ${side === 'left' ? 'B' : 'Alt B'})`;
    b.setAttribute('aria-label', b.title);
  }
}
async function installTopMenus(shell) {
  const { projectMenu, settingsMenu } = await import('../lite/top-menus.ts');
  const projectBtn = document.createElement('button');
  projectBtn.type = 'button';
  projectBtn.className = 'tb-btn top-project-btn';
  projectBtn.setAttribute('aria-haspopup', 'menu');
  projectBtn.title = 'Project: switch, add recordings, labels';
  projectBtn.innerHTML = '<strong></strong><span aria-hidden="true">▾</span>';
  projectBtn.querySelector('strong').textContent = projectKind === 'folder' ? (projectStore?.label || 'Folder') : 'Default project';
  document.querySelector('.topbar-right').before(projectBtn);   // centre of the top bar
  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'tb-btn top-settings-btn';
  settingsBtn.setAttribute('aria-haspopup', 'menu');
  settingsBtn.title = 'Settings';
  settingsBtn.setAttribute('aria-label', 'Settings');
  settingsBtn.innerHTML = document.querySelector('.topbar-settings-btn svg')?.outerHTML || '⚙';
  document.getElementById('helpMenuBtn')?.before(settingsBtn);
  installReceiverPill(settingsBtn);
  for (const side of ['left', 'right']) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tb-btn top-side-btn';
    b.dataset.side = side;
    b.innerHTML = side === 'left' ? PanelLeft : PanelRight;
    b.addEventListener('click', () => shell.toggleSide(side));
    settingsBtn.before(b);
    sideButtons[side] = b;
  }
  syncSideButtons(shell);
  document.addEventListener('keydown', (e) => {   // in every space, also while a field has the focus
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'b' || _home?.isOpen) return;
    e.preventDefault();
    shell.toggleSide(e.altKey ? 'right' : 'left');
  });
  document.body.classList.add('lite-top-menus');   // hides language, key and theme inline in the top bar

  const below = (btn) => { const r = btn.getBoundingClientRect(); return { x: r.left, y: r.bottom + 2 }; };
  // A further menu ("Open recent ▸", "Export labels ▸") opens where its row was clicked.
  let lastPointer = null;
  document.addEventListener('pointerdown', (e) => { lastPointer = { x: e.clientX + 12, y: e.clientY - 8 }; }, true);
  const show = (at, entries, act) => {
    lastPointer = null;
    showContextMenu({ ...at,
      items: entries.map((e) => (e.id ? { ...e, action: () => act(e.id, e.more && lastPointer ? lastPointer : at) } : e)) });
  };
  /** Click a panel's button that lives in a library panel (built when the panel is first shown). */
  // The panel may be built on first reveal: wait up to ~1 s for the button.
  const libraryAction = (act) => void shell.reveal('lib-recordings').then(() => {
    let tries = 60;
    const tick = () => {
      const b = libraryHosts.recordings.querySelector(`[data-act="${act}"]`);
      if (b && b.isConnected && b.offsetParent) b.click();
      else if (--tries > 0) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  openSitesEditor = () => libraryAction('open-entities');

  const projectActions = {
    'add-file': () => openFile(),
    record: () => document.getElementById('recordBtn')?.click(),
    'add-xc': () => void shell.reveal('files').then(() => document.getElementById('xcIdInput')?.focus()),
    'catalog-import': () => libraryAction('open-import'),
    'open-folder': () => chooseProjectFolder(),
    'open-recent': (at) => show(at, loadRecent(_lsLite).map((it, i) => ({ id: String(i), label: it.name || it.path || 'Recording', hint: it.kind })),
      (i) => void openLiteRecent(Number(i))),
    sites: () => libraryAction('open-entities'),
    'xc-to-folder': () => setXcToFolder(!xcToFolder()),
    rescan: () => scanProjectFolder(),
    'import-labels': () => document.getElementById('importSetBtn')?.click(),
    'export-labels': (at) => showExportMenu(at.x, at.y),
    upload: () => void openUpload(),
    home: () => void openHome({ closable: true }),
    'close-project': () => void useDefaultProject(),
    'new-session': () => document.getElementById('newSessionBtn')?.click(),
    'migrate-birdnet': () => void migrateBirdnetSets(),
  };
  projectBtn.addEventListener('click', () => {
    show(below(projectBtn), projectMenu(projectContext()), (id, at) => projectActions[id]?.(at));
  });

  const settingsActions = {
    language: (at) => show(at, [...taxonomyLangSelect.options].map((o) => ({ id: o.value, label: o.textContent || o.value, hint: o.value === taxonomyLangSelect.value ? '✓' : '' })),
      (lang) => { taxonomyLangSelect.value = lang; taxonomyLangSelect.dispatchEvent(new Event('change')); }),
    'xc-key': () => xcKeyIndicator.click(),
    theme: () => themeToggleBtn.click(),
    fullscreen: () => void liteMenuAction('fullscreen'),
    'prefetch-model': () => void prefetchBirdnetModel(),
    'check-updates': () => void checkLiteUpdate(),
    'ai-assistants': () => void toggleAssistants(),
    'ai-no-ask': () => setAssistantsNoAsk(!assistantsNoAsk),
    'reset-layout': async () => {
      if (!await appConfirm('Put every panel of this project back where it started? Labels and saved datasets stay; a filter that is not saved as a dataset is cleared.',
        { title: 'Reset panel layout', okLabel: 'Reset layout' })) return;
      await _reviewView?.drain();
      await shell.resetLayouts();
      window.location.reload();
    },
  };
  const settingsContext = () => ({
    language: taxonomyLangSelect.value || state.taxonomyLang || '',
    hasXcKey: xcKeyIndicator.classList.contains('has-key'),
    dark: (document.documentElement.getAttribute('data-theme') || 'dark') === 'dark',
    ai: assistantBridge ? assistantBridge.enabled : undefined,
    aiNoAsk: assistantsNoAsk,
    updates: !window.__SIGNAVIS_LITE__?.store,
  });
  const projectContext = () => {
    const recordBtn = document.getElementById('recordBtn');
    return { kind: projectKind, hasCatalog: !!catalogView, canRecord: !!recordBtn && !recordBtn.hidden,
      xcToFolder: xcToFolder(), recentCount: loadRecent(_lsLite).length, legacyBirdnet: _legacyBirdnet };
  };
  settingsBtn.addEventListener('click', () => {
    show(below(settingsBtn), settingsMenu(settingsContext()), (id, at) => settingsActions[id]?.(at));
  });
  jobsAnchor = settingsBtn;
  ensureJobs();
  const { AppMenu } = await import('../lite/app-menu.ts');
  const runMenu = {
    'open-file': () => openFile(), quit: () => void liteMenuAction('quit'),
    recent: (i) => void openLiteRecent(Number(i)),
    'recent-clear': () => { saveRecent(_lsLite, []); liteRecentSync(); },
    'import-tables': () => pickFiles('.txt,.csv,.tsv', (files) => workbench?.importTables(files)),
    'export:raven': () => ravenExport.download(), 'export:raven-all': () => void ravenExport.writeToFolder(),
    'export:json': () => downloadLabelsJson(), 'export:copy-json': () => void copyLabelsJson(),
    search: () => document.querySelector('.top-search-btn')?.click(),
    'label:time-only': () => editorLabelBar.el.querySelector(`.elb-seg[data-mode="${player.getDrawTimeOnly() ? 'box' : 'time'}"]`)?.click(),
    'mark-done': () => void viewList?.toggleDone(),
    'next-recording': () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true })),
    'prev-recording': () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true })),
    'run-birdnet': () => void shell.reveal('analyse').then(() => birdnetPanel.analyze()),
    'birdnet-view': () => void runBirdnetOnView?.(),
    'group-calls': () => void workbench?.sortCalls('group'),
    'name-calls': () => void workbench?.sortCalls('name'),
    'find-like': () => void shell.reveal('detector').then(() => workbench.detector()).then((d) => d.fromSelected()),
    'help:shortcuts': showShortcuts, 'help:docs': () => void liteMenuAction('docs'), 'help:tips': () => showDailyTips(),
    'help:demo': () => void shell.reveal('editor').then(() => loadDemoRecording()), 'help:setup': () => void runOnboarding(),
    'help:web': () => void liteMenuAction('web-app'),
    'help:community': () => window.open(COMMUNITY_URL, '_blank', 'noopener'),
    'help:report': () => window.open(ISSUES_URL, '_blank', 'noopener'),
    'help:privacy': () => openInfoDialog(privacyPanelEl, 'Privacy policy'),
    'help:about': () => openInfoDialog(aboutPanelEl, 'About'),
    'help:sponsor': () => { sponsorCard?.startSponsor(); window.open(SPONSOR_URL, '_blank', 'noopener'); },
  };
  const appMenu = new AppMenu({
    shell, player, prefs, mac: /Mac/.test(navigator.platform),
    project: projectContext, settings: settingsContext, projectActions, settingsActions,
    recents: () => loadRecent(_lsLite).map((it) => ({ name: it.name || it.path || 'Recording', kind: it.kind })),
    languages: () => [...taxonomyLangSelect.options].map((o) => ({ id: o.value, label: o.textContent || o.value, on: o.value === taxonomyLangSelect.value })),
    setLanguage: (lang) => { taxonomyLangSelect.value = lang; taxonomyLangSelect.dispatchEvent(new Event('change')); },
    state: () => ({
      hasRecording: !!recordingManager.getActive(), inView: !!viewList?.active, canAnalyze: !!birdnetPanel?.canAnalyze,
      viewCount: catalogView?.total ?? 0, timeOnly: player.getDrawTimeOnly(), reviewReady: shell.contents().spaces.some((s) => s.id === 'review'),
    }),
    actions: runMenu, menuAt: () => below(projectBtn), status: (t) => { selectionMeta.textContent = t; },
  });
  document.querySelector('.topbar-left .brand').after(appMenu.bar.el);
  void installCommandPalette(shell, settingsBtn, { appMenu, projectMenu: () => projectMenu(projectContext()), settingsMenu: () => settingsMenu(settingsContext()),
    projectActions, settingsActions, menuAt: () => below(settingsBtn) })
    .then((palette) => installAssistantTools(shell, palette))
    .catch((e) => console.warn('[assistant] not available:', e));
}

// ── Lite: task queue ("Run BirdNET on view", phase 4) ──
let runBirdnetOnView = null;
const WORKBENCH_SPACES = ['analyse', 'soundscape', 'deliver'];
let _birdnetProgress = null;   // "BirdNET 34 / 160" while a run goes on
let jobsAnchor = null;       // top-bar button the Tasks chip goes before
let jobsInstalled = false;
/** Install the task queue once there is a catalog: at start, or after the first import. */
function ensureJobs() {
  if (jobsInstalled || !jobsAnchor || !catalogView) return;
  jobsInstalled = true;
  void installJobs(jobsAnchor).catch((e) => { jobsInstalled = false; console.warn('[jobs] not available:', e); });
}
async function installJobs(beforeEl) {
  const [{ JobsChip, openRunDialog }, { chipText, endText, makesDetections }, { invoke }, { listen }, { serverApi }, { changedCatalog, outdatedAudio, reportText, ServerJobs, worthSaying }] = await Promise.all([
    import('../../ui/components/jobs/jobs-chip.ts'), import('../lite/jobs.ts'),
    import('@tauri-apps/api/core'), import('@tauri-apps/api/event'),
    import('../../infrastructure/tauri/serverApi.ts'), import('../lite/server-link.ts'),
  ]);
  const root = () => catalogView?.projectRoot;
  const serverJobs = new ServerJobs((r) => serverApi.jobs(r), () => chip.refresh());
  const chip = new JobsChip({
    list: async () => [...await invoke('jobs_list', { projectRoot: root() }), ...serverJobs.get(root())].sort((a, b) => b.createdAt - a.createdAt),
    cancel: (j) => j.server ? serverApi.cancelJob(root(), j.server.link, j.id).then(() => serverJobs.refresh(root())) : invoke('jobs_cancel', { projectRoot: root(), id: j.id }),
    errors: (j) => j.server ? serverApi.jobErrors(root(), j.server.link, j.id) : invoke('jobs_errors', { projectRoot: root(), id: j.id }),
  });
  beforeEl.parentElement?.insertBefore(chip.el, beforeEl);
  await listen('lite-jobs', ({ payload }) => {
    if (payload.projectRoot !== root()) return;
    chip.update(payload);
    workbench?.jobChanged(payload);
    if (!payload.kind || payload.kind === 'birdnet') _birdnetProgress = payload.status === 'queued' ? 'BirdNET is waiting to start' : chipText(payload);
    _reviewView?.jobChanged();
    const msg = endText(payload);
    if (msg) {
      selectionMeta.textContent = msg;
      if (!makesDetections(payload.kind)) return;
      runsChangedInCatalog();
    }
  });
  // Copies of server projects: made in the background, or from the "SignaVis server" form.
  const serverTrouble = new Map(), serverSaid = new Map();   // said once, not every few minutes
  await serverApi.onSync((e) => {
    if (e.projectRoot !== root() || !e.finished) return;
    const key = `${e.projectRoot}\n${e.link}`;
    if (e.error && serverTrouble.get(key) !== e.error) selectionMeta.textContent = `${e.name}: ${e.error}`;
    serverTrouble.set(key, e.error);
    if (e.report && !e.error) {   // after an error, what came before it still changed the catalog
      const text = worthSaying(e.report) ? `${e.name}: ${reportText(e.report)}` : '';
      if (text && (serverSaid.get(key) !== text || changedCatalog(e.report))) selectionMeta.textContent = text;
      serverSaid.set(key, text);
    }
    if (changedCatalog(e.report)) runsChangedInCatalog(null, e.report.replaced);
    void serverJobs.refresh(root());
  });
  await serverApi.onFile((e) => {
    selectionMeta.textContent = e.finished ? (e.bytes ? `${e.name} is here` : `${e.name} could not be fetched`)
      : `Fetching ${e.name} from the server · ${Math.round((e.bytes / Math.max(1, e.size)) * 100)} %`;
  });
  runBirdnetOnView = async () => {
    const r = root();
    if (!r || !catalogView) return;
    const [status, there] = await Promise.all([invoke('birdnet_model_status'), serverApi.count(r, catalogView.filter).catch(() => [])]);
    const label = catalogView.active?.name || (Object.keys(catalogView.filter || {}).length ? 'filtered view' : 'all recordings');
    const choice = await openRunDialog({
      count: catalogView.total, label, modelPresent: status.present,
      onServer: there.length ? { count: there.reduce((n, s) => n + s.count, 0), name: there.map((s) => s.name).join(', ') } : null,
      download: async (progress) => {
        const un = await listen('lite-birdnet-model', ({ payload }) => progress(payload.file, payload.total ? payload.bytes / payload.total : null));
        try { await invoke('birdnet_model_download'); } finally { un(); }
      },
    });
    if (!choice) return;
    const { params } = choice;
    try {
      if (choice.where === 'server') {
        const n = await serverApi.runBirdnet(r, catalogView.filter, label, params);
        selectionMeta.textContent = `BirdNET queued on the server for ${n} recordings; results appear here as they are ready`;
        void serverJobs.refresh(r);
        return;
      }
      await invoke('jobs_birdnet_start', { projectRoot: r, filter: catalogView.filter, label, params });
      selectionMeta.textContent = `BirdNET queued for ${catalogView.total} recordings`;
    } catch (e) { selectionMeta.textContent = `BirdNET: ${e?.message || e}`; }
  };
  // jobs a quit interrupted continue
  invoke('jobs_resume', { projectRoot: root() }).catch(() => {});
  void checkReviewAvailable();
  catalogView?.subscribe((c) => {
    if (c !== 'ready') return;
    if (catalogView.allTotal > 0) for (const id of ['review', ...WORKBENCH_SPACES]) spaces?.setAvailable(id);
    workbench?.viewChanged();
  });
}

// ── Lite: Ctrl K search for species, recordings, actions and panels (Annotate v2, mockup B3) ──
async function installCommandPalette(shell, beforeEl, menus) {
  const [{ CommandPalette }, cs] = await Promise.all([
    import('../../ui/components/command-palette/command-palette.ts'),
    import('../lite/command-search.ts'),
  ]);
  const { Search } = await import('lucide-static');
  // Detection classes of the catalog (for "Filter view: detected …"), read once per palette opening.
  let classes = [];
  const loadClasses = () => {
    const root = catalogView?.projectRoot;
    if (!root) { classes = []; return; }
    catalogApi.stats(root, {})
      .then((st) => { classes = [...new Set(st.runs.flatMap((r) => r.classes.map((c) => c.class)))]; })
      .catch(() => { classes = []; });
  };
  const ebirdCode = (sci) => (sci && taxonomy.data ? taxonomy.resolve(sci)?.ebird : '') || '';
  const classOf = (sci, name) => cs.detectionClassFor(classes, sci, name, ebirdCode(sci));
  const speciesFound = (q) => {
    // "xc waldkauz": Xeno-canto references first
    const xcq = /^xc\s+/i.test(q);
    const term = xcq ? q.replace(/^xc\s+/i, '') : q;
    return cs.speciesItems((player.getLabelEditorSuggestions?.(term, 8) || []).map((sp) => ({ ...sp, color: sp.color || colorForName(sp.name) })),
      (sci, name) => !!catalogView && !!classOf(sci, name), { xc: !!refPanel, xcFirst: xcq });
  };
  const recordingsFound = async (q) => {
    const own = recordingManager.getAll()
      .map((r) => ({ r, s: cs.matchScore(q, r.filename || '') }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 4)
      .map(({ r }) => ({ id: `rec:${r.id}`, group: 'recordings', label: r.filename || 'Recording',
        sub: r.id === recordingManager.getActive()?.id ? 'open now' : (r.xcId || 'in project'), icon: 'wave' }));
    const root = catalogView?.projectRoot;
    // The catalog wants every word somewhere in the path; ranked here by where they match the name.
    if (!root || q.trim().length < 2) return own;
    const page = await catalogApi.list(root, { pathContains: q.trim() }, 'path', null, 40).catch(() => null);
    const list = (page?.rows || [])
      .map((row) => ({ row, s: cs.matchScore(q, String(row.path || '')) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 5)
      .map((x) => x.row);
    for (const row of list) {
      catalogRows.set(row.id, row);
      own.push({ id: `cat:${row.id}`, group: 'recordings', label: String(row.path || '').split(/[\\/]/).pop() || `#${row.id}`,
        sub: [row.site, row.device].filter(Boolean).join(' · ') || 'catalog', icon: 'wave' });
    }
    return own;
  };
  const catalogRows = new Map();
  const runs = {
    'run-birdnet': () => { void shell.reveal('analyse').then(() => birdnetPanel.analyze()); },
    'mark-done': () => void viewList?.toggleDone(),
    'next-recording': () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true })),
    'prev-recording': () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true })),
    shortcuts: () => showShortcuts(),
  };
  const paletteOpts = {
    species: speciesFound,
    recordings: recordingsFound,
    actions: () => {
      const { spaces: sp, panels } = shell.contents();
      return cs.paletteActions({
        spaces: sp, activeSpace: shell.active,
        // Panels of the shown space first.
        panels: panels.filter((p) => p.id !== 'editor')
          .sort((a, b) => Number(b.space === sp.find((x) => x.id === shell.active)?.title) - Number(a.space === sp.find((x) => x.id === shell.active)?.title)),
        inView: !!viewList?.active, hasRecording: !!recordingManager.getActive(), canAnalyze: !!birdnetPanel?.canAnalyze,
        projectMenu: menus.projectMenu(), settingsMenu: menus.settingsMenu(), menuBar: menus.appMenu.searchEntries(),
      });
    },
    run: (id, item) => {
      const [kind, ...rest] = id.split(':');
      const arg = rest.join(':');
      if (kind === 'species') {
        const found = (player.getLabelEditorSuggestions?.(item.label, 8) || []).find((s) => (s.scientificName || s.name) === arg);
        player.setSpeciesBar(item.label, { color: item.color || found?.color, scientificName: found?.scientificName || (arg !== item.label ? arg : '') });
        selectionMeta.textContent = `Label template: ${item.label}`;
        return;
      }
      if (kind === 'xc-species') {
        const found = (player.getLabelEditorSuggestions?.(arg, 8) || []).find((s) => (s.scientificName || s.name) === arg);
        const name = item.label.replace(/^Xeno-canto: /, '');
        void revealReference({ sci: found?.scientificName || arg, name, color: item.color || found?.color });
        return;
      }
      if (kind === 'filter-species') {
        const found = (player.getLabelEditorSuggestions?.(arg, 8) || []).find((s) => (s.scientificName || s.name) === arg);
        const cls = classOf(found?.scientificName || arg, found?.name || item.label.replace(/^Filter view: detected /, ''));
        if (cls && catalogView) void catalogView.updateFilter((f) => { f.detection = { class: cls, minScore: 0, runId: null }; });
        return;
      }
      if (kind === 'rec') {
        const entry = recordingManager.getAll().find((r) => String(r.id) === arg);
        if (entry) void shell.reveal('editor').then(() => activateRecordingEntry(entry));
        return;
      }
      if (kind === 'cat') { void libraryOpenRow(catalogRows.get(Number(arg))); return; }
      if (kind === 'space') { void shell.go(arg); return; }
      if (kind === 'panel') { void shell.reveal(arg); return; }
      if (kind === 'project') { menus.projectActions[arg]?.(menus.menuAt()); return; }
      if (kind === 'settings') { menus.settingsActions[arg]?.(menus.menuAt()); return; }
      if (kind === 'menu') { menus.appMenu.run(arg); return; }
      runs[id]?.();
    },
  };
  const palette = new CommandPalette(paletteOpts);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'top-search-btn';
  btn.title = 'Search species, recordings and actions (Ctrl K)';
  btn.innerHTML = `${Search}<span>Search</span><span class="cp-key">Ctrl K</span>`;
  beforeEl.before(btn);
  const openPalette = () => { if (!palette.isOpen) loadClasses(); palette.toggle(); };
  btn.addEventListener('click', openPalette);
  // Ctrl K everywhere, also while typing in a field (capture: before the field and the shortcuts).
  document.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== 'k' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    openPalette();
  }, true);
  // The AI assistant tools reach the same actions (list_actions / run_action).
  return { actions: paletteOpts.actions, run: paletteOpts.run };
}
// ── Lite: tools for AI assistants (MCP server in src-tauri-lite/src/mcp.rs; plan in SignaVis-lab) ──
let assistantBridge = null;
async function installAssistantTools(shell, palette) {
  if (!('__TAURI_INTERNALS__' in window)) return;
  const [{ buildAppTools }, { AssistantBridge }, { newLabelId }, { AssistantUndoChain }] = await Promise.all([
    import('../lite/assistant-app-tools.ts'), import('../lite/assistant-bridge.ts'), import('../../app/annotation-sets.ts'),
    import('../lite/assistant-undo.ts'),
  ]);
  // Quick AI changes in a row share one Undo (only one undo toast shows at a time).
  const aiUndo = new AssistantUndoChain();
  // Any input of the person ends the chain (listener registered early, see _aiUndoReset).
  _aiUndoReset = () => aiUndo.reset();
  const aiToast = (summary, undo, opts) => {
    const step = aiUndo.add(summary, undo, opts);
    selectionMeta.textContent = step.summary;
    showUndoToast(step.summary, step.undo);
  };
  const view = () => {
    if (!recordingManager.getActive() || !(player.duration > 0)) return null;
    const r = player.getVisibleTimeRange?.() || { start: 0, end: player.duration };
    // Frequency zoom, else the display's full range (max frequency setting).
    const fz = player._state?._freqZoom;
    const fullMax = parseFloat(player._state?.d?.maxFreqSelect?.value || '');
    const freq = fz?.max != null && fz.max > (fz.min ?? 0) ? { freqMin: fz.min ?? 0, freqMax: fz.max }
      : fullMax > 0 ? { freqMin: 0, freqMax: fullMax } : {};
    return { duration: player.duration, time: Number(player.currentTime) || 0, start: r.start, end: r.end, ...freq };
  };
  const catalogRows = new Map();
  const undoStep = (summary, change) => {
    const undo = snapshotLabels();
    const out = change();
    syncToPlayer();
    aiToast(summary, undo, { full: true });
    return out;
  };
  const app = {
    state: () => {
      const rec = recordingManager.getActive();
      const v = view();
      const own = state.labels.filter((l) => !l.origin || l.origin === 'manual').length;
      const tpl = player.getSpeciesBarSelection?.();
      return {
        project: { kind: projectKind, catalog: catalogView?.projectRoot || null, recordings: recordingManager.getAll().length },
        space: shell.active,
        recording: rec ? { id: String(rec.id), name: rec.filename || rec.xcId || 'Recording', ...(v ? { duration: +v.duration.toFixed(3), playhead: +v.time.toFixed(3), visible: [+v.start.toFixed(3), +v.end.toFixed(3)] } : {}) } : null,
        labels: rec ? { own, suggestions: state.labels.length - own } : null,
        labelTemplate: tpl?.name || tpl?.label || null,
        language: taxonomyLangSelect.value || state.taxonomyLang || '',
      };
    },
    recordings: async (q, limit) => {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const active = recordingManager.getActive()?.id;
      const out = recordingManager.getAll()
        .filter((r) => words.every((w) => `${r.filename || ''} ${r.path || ''} ${r.xcId || ''}`.toLowerCase().includes(w)))
        .slice(0, limit)
        .map((r) => ({ id: `rec:${r.id}`, name: r.filename || r.xcId || 'Recording', where: 'project', ...(r.id === active ? { open: true } : {}) }));
      const root = catalogView?.projectRoot;
      if (root && out.length < limit) {
        const page = await catalogApi.list(root, { pathContains: q.trim() }, 'path', null, limit - out.length).catch(() => null);
        for (const row of page?.rows || []) {
          catalogRows.set(row.id, row);
          out.push({ id: `cat:${row.id}`, name: String(row.path || '').split(/[\\/]/).pop() || `#${row.id}`,
            where: ['catalog', row.site, row.device].filter(Boolean).join(' · ') });
        }
      }
      return out;
    },
    openRecording: async (id) => {
      const [kind, rest] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
      if (kind === 'rec') {
        const entry = recordingManager.getAll().find((r) => String(r.id) === rest);
        if (!entry) throw new Error(`No recording ${id} in the project.`);
        await shell.reveal('editor');
        if (!await activateRecordingEntry(entry)) throw new Error(`Could not load the audio of ${id} (see the app).`);
      } else if (kind === 'cat') {
        const row = catalogRows.get(Number(rest));
        if (!row) throw new Error(`Unknown catalog id ${id}; search again.`);
        if (!await libraryOpenRow(row)) throw new Error(`Could not open ${id}: the file is missing or not readable (see the app).`);
      } else throw new Error(`Unknown recording id ${id}.`);
      await player.ready;
    },
    labels: () => state.labels,
    // The live labels belong to the open recording only after its saved ones are loaded.
    labelsReady: () => {
      const active = recordingManager.getActive()?.id;
      return active != null && labelStore.entryId != null && String(labelStore.entryId) === String(active);
    },
    addLabels: (list, summary) => undoStep(summary, () => {
      const made = list.map((l) => {
        const color = colorForName(l.species);
        return { id: newLabelId(), start: l.start, end: l.end, label: l.species, ...(l.scientificName ? { scientificName: l.scientificName } : {}),
          color, origin: 'manual', author: 'AI assistant', ...(l.tags ? { tags: l.tags } : {}),
          ...(l.freqMin != null ? { freqMin: l.freqMin, freqMax: l.freqMax } : { fullBand: true }) };
      });
      for (const m of made) upsertLabel(m);
      return made.map((m) => m.id);
    }),
    updateLabels: (changes, summary) => undoStep(summary, () => {
      for (const { id, patch } of changes) {
        const prev = state.labels.find((l) => l.id === id);
        const next = { ...patch, id };
        if (patch.label && !patch.color) next.color = colorForName(patch.label);
        // A new species: the old localized name must not come back (relocalizeAllLabels, exports).
        if ('label' in patch) next.commonName = undefined;
        if (patch.freqMin != null || patch.freqMax != null) next.fullBand = false;
        if (!prev) continue;
        upsertLabel(next);
        // Same as the properties panel: new bounds, new SNR.
        if (['start', 'end', 'freqMin', 'freqMax'].some((k) => k in patch)) {
          const ab = player._state?.audioBuffer;
          const now = state.labels.find((l) => l.id === id);
          if (ab && now) snrComputer.request(now, ab, ab.sampleRate);
        }
      }
      return changes.length;
    }),
    deleteLabels: (ids, summary) => undoStep(summary, () => {
      for (const id of ids) { snrComputer.invalidate(id); touchOwnSet(state.labels.find((l) => l.id === id)?.setId); }
      labelStore.remove(new Set(ids));
      return ids.length;
    }),
    view,
    seek: (t) => player.seekTo?.(t),
    zoom: (a, b) => player.zoomToTimeRange?.(a, b),
    species: (q, n) => (player.getLabelEditorSuggestions?.(q, n) || []).map((sp) => ({ name: sp.name, ...(sp.scientificName ? { scientificName: sp.scientificName } : {}) })),
    actions: () => palette.actions(),
    runAction: (id) => palette.run(id, palette.actions().find((it) => it.id === id)),
    canBirdnet: () => !!birdnetPanel?.canAnalyze,
    // Undo removes only what the run added: edits the person makes while it runs are kept.
    runBirdnet: async () => {
      const recId = recordingManager.activeId;
      const before = new Set(state.labels.map((l) => l.id));
      await shell.reveal('analyse');
      const ok = !!await birdnetPanel.analyze();
      if (!ok || recordingManager.activeId !== recId) return { ok, added: 0 };
      const added = state.labels.filter((l) => !before.has(l.id)).map((l) => l.id);
      if (added.length) {
        const summary = `AI: BirdNET added ${added.length} detection${added.length === 1 ? '' : 's'}`;
        aiToast(summary, () => {
          const ids = new Set(added);
          if (recordingManager.activeId === recId) {
            for (const id of ids) snrComputer.invalidate(id);
            labelStore.remove(ids);
            syncToPlayer();
          } else {
            const entry = recordingManager.getById(recId);
            if (entry) recordingManager.update(recId, { annotations: (entry.annotations || []).filter((a) => !ids.has(a.id)) });
          }
        });
      }
      return { ok, added: added.length };
    },
    spectrogramPng: async (maxWidth, withLabels) => {
      const src = player.root?.querySelector('canvas[data-aw="spectrogramCanvas"]');
      if (!src || !src.width) return null;
      const scale = Math.min(1, maxWidth / src.width);
      const c = document.createElement('canvas');
      c.width = Math.round(src.width * scale);
      c.height = Math.round(src.height * scale);
      const g = c.getContext('2d');
      g.drawImage(src, 0, 0, c.width, c.height);
      if (withLabels) {
        // The label boxes as the app shows them (their DOM regions over the canvas), so any
        // frequency scale and zoom match what the person sees.
        labelViews.flush();
        const box = src.getBoundingClientRect();
        const k = box.width ? c.width / box.width : 1;
        const byId = new Map(state.labels.map((l) => [l.id, l]));
        g.font = `${Math.max(11, Math.round(12 * k))}px sans-serif`;
        g.lineWidth = Math.max(1.5, 2 * k);
        for (const el of player.root.querySelectorAll('.spectrogram-label-region')) {
          const lbl = byId.get(el.dataset.id);
          const r = el.getBoundingClientRect();
          if (!lbl || r.right < box.left || r.left > box.right || !r.width) continue;
          const x = (r.left - box.left) * k, y = (r.top - box.top) * k, w = r.width * k, h = r.height * k;
          const color = lbl.color || colorForName(lbl.label || '');
          g.strokeStyle = color;
          g.strokeRect(x, y, w, h);
          const text = lbl.label || '?';
          const tw = g.measureText(text).width + 6;
          const ty = Math.max(0, y - 16 * k);
          g.fillStyle = 'rgba(0,0,0,0.7)';
          g.fillRect(x, ty, tw, 16 * k);
          g.fillStyle = color;
          g.fillText(text, x + 3, ty + 12 * k);
        }
      }
      return c.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
    },
  };
  const reg = buildAppTools(app, {
    confirm: (msg, title) => appConfirm(msg, { title, okLabel: 'Allow', danger: true }),
    askFirst: () => !assistantsNoAsk,
  });
  reg.onCall = (e) => console.info(`[assistant] ${e.name} ${e.ok ? 'ok' : 'failed'}: ${e.summary}`);
  assistantBridge = new AssistantBridge(reg, prefsStorage);
  await assistantBridge.start();
}

// "Don't ask" mode for destructive AI actions: only for this run of the app (never saved), off again
// with the assistants; the ⚙ button shows a warning dot while it is on. Undo and the "AI: …" toast stay.
let assistantsNoAsk = false;
async function setAssistantsNoAsk(on) {
  if (on && !await appConfirm('AI assistants may then delete labels without asking you first. Undo in the notice after a change reverts it '
    + '(quick changes in a row share one Undo), '
    + 'and actions that reset the session stay blocked. This lasts until SignaVis restarts.',
  { title: 'Don\'t ask before AI deletes', okLabel: 'Don\'t ask', danger: true })) return;
  assistantsNoAsk = on;
  const btn = document.querySelector('.top-settings-btn');
  btn?.classList.toggle('ai-no-ask', on);
  if (btn) btn.title = on ? 'Settings – AI assistants may delete without asking' : 'Settings';
  selectionMeta.textContent = on ? 'AI assistants: no questions before deleting (until restart)' : 'AI assistants ask again before deleting';
}
async function toggleAssistants() {
  if (!assistantBridge) return;
  const on = !assistantBridge.enabled;
  try {
    const st = await assistantBridge.setEnabled(on);
    if (!on) { if (assistantsNoAsk) void setAssistantsNoAsk(false); selectionMeta.textContent = 'AI assistants switched off'; return; }
    const cfg = JSON.stringify(st.clientConfig, null, 2);
    const exe = st.clientConfig?.mcpServers?.signavis?.command || 'signavis-lite';
    const copy = await appConfirm('AI assistants (Claude, Cursor, …) can now use SignaVis Lite while it is open.\n\n'
      + 'Copy the client config and paste it into your MCP client (e.g. claude_desktop_config.json, under "mcpServers").',
    { title: 'AI assistants (MCP)', okLabel: 'Copy client config', cancelLabel: 'Close',
      hint: `Claude Code: claude mcp add signavis -- "${exe}" --mcp  ·  HTTP: ${st.url} (token in ${st.configPath})` });
    if (copy) {
      await navigator.clipboard.writeText(cfg);
      selectionMeta.textContent = 'MCP client config copied';
    }
  } catch (e) {
    await appAlert(`Could not switch AI assistants ${on ? 'on' : 'off'}: ${e?.message || e}`, { title: 'AI assistants (MCP)' });
  }
}
// ── Lite: editor head (recording, state, place in the view) and label bar (template, tools, Mark done) ──
let editorHead = null;
let editorLabelBar = null;
let _editorViewUnsub = null;
async function installEditorChrome() {
  const { EditorHead, EditorLabelBar, DisplayPresetButton } = await import('../../ui/panels/editor-chrome.ts');
  const main = document.querySelector('#workspace > .main-area');
  if (!main) return;
  editorHead = new EditorHead({ prev: () => void viewList?.prev(), next: () => void viewList?.next() });
  player.setDrawTimeOnly(prefs.flag('aw.draw.timeOnly', false));
  editorLabelBar = new EditorLabelBar({
    toggleDone: () => void viewList?.toggleDone(),
    timeOnly: { get: () => player.getDrawTimeOnly(), set: (on) => { player.setDrawTimeOnly(on); prefs.setFlag('aw.draw.timeOnly', on); } },
  });
  // "Display: <preset> ▾" in the editor head (mockup B1, legend 7; the player toolbar has no room)
  const presetSel = () => player._state?.d?.presetSelect ?? null;
  const presetBtn = new DisplayPresetButton(presetSel, (at, items) => showContextMenu({ ...at, items }));
  editorHead.el.querySelector('.eh-spacer')?.after(presetBtn.el);
  // Any change in the Display panel can turn the preset into "Custom"
  for (const ev of ['change', 'input']) document.addEventListener(ev, () => presetBtn.refresh(), true);
  setTimeout(() => presetBtn.refresh(), 0);
  main.prepend(editorHead.el);
  main.append(editorLabelBar.el);
  // The label template moves out of the top bar (placeholder, or the widget once the taxonomy built it).
  const template = document.querySelector('#speciesSearchMount, .topbar .species-search');
  if (template) editorLabelBar.templateSlot.appendChild(template);
  for (const b of player.labelToolButtons()) editorLabelBar.toolsSlot.appendChild(b);
  document.body.classList.add('lite-editor-chrome');   // hides the file name in the top bar (now in the head)
  new MutationObserver(refreshEditorPlace).observe(fileLabel, { childList: true, characterData: true, subtree: true });
  watchEditorView(catalogView);
}
/** Follow the shared view (set at start, or by the first import into a new catalog). */
function watchEditorView(view) {
  _editorViewUnsub?.();
  _editorViewUnsub = view ? view.subscribe(() => refreshEditorPlace()) : null;
  refreshEditorPlace();
}
/** A recording opened otherwise (reopened at start, Files): find its catalog row, so head and list know its place. */
let _rowLookup = null;
async function lookUpOpenRow() {
  const entry = recordingManager.getActive();
  const root = catalogView && projectKind === 'folder' ? projectStore?.rootPath : null;
  if (!root || !entry?.path || openCatalogRowId() != null || _rowLookup === entry.id) return;
  _rowLookup = entry.id;
  const [id] = await catalogApi.idsForPaths(root, [`${root.replace(/[\\/]+$/, '')}/${entry.path}`]).catch(() => []);
  if (id == null || recordingManager.getActive()?.id !== entry.id || openCatalogRowId() != null) return;
  catalogOpen = { entryId: entry.id, rowId: id };
  catalogView.setCurrentId(id);
  void refreshEditorPlace();
}
async function refreshEditorPlace() {
  if (!editorHead) return;
  void lookUpOpenRow();
  const { rowOfOpen } = await import('../../ui/panels/editor-chrome.ts');
  const text = fileLabel.textContent?.trim() || '';
  const name = text === 'No file loaded' ? '' : text;
  const v = catalogView;
  // By identity: two files with the same name in different folders are different recordings.
  const { row, index } = v ? rowOfOpen(v.rows, openCatalogRowId()) : { row: null, index: -1 };
  const place = { row, index, total: v?.total ?? 0 };
  workbench?.recordingChanged();
  viewList?.render();   // Mark done follows the recording in the editor
  editorHead.setName(name);
  editorHead.setPlace(place, !!v);
  editorLabelBar.setPlace(place);
  propsPanel.setCatalogRow(row, () => openSitesEditor?.());
  _refRow = row;
  void refreshEditorSun();
}
/** Sun chip in the editor head: start of the view row at the recording's position (follows location edits). */
async function refreshEditorSun() {
  const { sunHint } = await import('../../ui/panels/editor-chrome.ts');
  try {
    if (!editorHead) return;
    const c = refCoords();
    editorHead.setSun(sunHint(_refRow?.startMs, c?.lat, c?.lon));
  } catch { /* during startup, before the editor chrome exists */ }
}
// ── Lite: BirdNET suggestions to review (Annotate v2, mockup B4/B6) ──
let suggPanel = null, reviewStrip = null, _suggCurrent = null, _suggGroups = [], _suggEntry = null;
const SUGG_ORIGIN = 'BirdNET';
async function installSuggestions() {
  const { SuggestionsPanel, ReviewStrip } = await import('../../ui/panels/suggestions-panel.ts');
  suggPanel = new SuggestionsPanel({
    pick: (s) => showSuggestion(s, { play: false }),
    decide: (list, d) => decideSuggestions(list, d),
    changed: () => labelViews.invalidate('suggestions'),
    reference: isLite() ? (g) => {
      const s = g.suggestions.find((x) => x.state === 'open') || g.suggestions[0];
      if (s) showSuggestion(s);
      void revealReference(s ? suggTarget(s) : { sci: g.scientificName || g.species, name: g.species });
    } : undefined,
    analyze: () => { void spaces?.reveal('analyse').then(() => birdnetPanel.analyze()); },
    patch: (s) => {
      const half = Math.min(6, (s.end - s.start) / 2);
      try { return player.computeSnapPatch?.((s.start + s.end) / 2, half) ?? null; } catch { return null; }
    },
  });
  reviewStrip = new ReviewStrip({
    decide: (d) => { if (_suggCurrent) decideSuggestions([_suggCurrent], d, { advance: true }); },
    step: (dir) => stepSuggestion(dir),
    play: () => { if (_suggCurrent) player.playSegment(_suggCurrent.start, _suggCurrent.end); },
    reference: () => revealReference(),
  });
  editorHead?.el.after(reviewStrip.el);
  // A / X / U while a suggestion is under review (before the player's X = delete and the app's U = upload)
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !_suggCurrent || reviewStrip.el.hidden || refCompare?.isOpen) return;
    if (spaces && spaces.active !== 'annotate') return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const d = { a: 'accepted', x: 'rejected', u: 'unsure' }[e.key.toLowerCase()];
    if (!d) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    decideSuggestions([_suggCurrent], d, { advance: true });
  }, true);
  labelViews.invalidate('suggestions');
}

// ── Reference panel: Xeno-canto recordings of the species under review (Lite, mockup R1) ──
let refPanel = null, _refAudio = null, _refRow = null;
/** Each reference play request; a stop or a newer request makes an older one (still downloading) void. */
let _refPlayReq = 0;
const XC_SEARCH_API = 'https://xeno-canto.org/api/3/recordings';
function refCoords() {
  const c = birdnetPanel?.getCoords?.();
  return c && Number.isFinite(c.lat) && Number.isFinite(c.lon) ? c : null;
}
/** Month of the open recording (catalog start), for "same season". */
function refMonth() {
  const ms = _refRow?.startMs;
  return ms != null ? new Date(ms + (_refRow.localOffsetMin ?? 0) * 60_000).getUTCMonth() + 1 : null;
}
function stopRefAudio() {
  _refPlayReq++;
  if (!_refAudio) return;
  _refAudio.pause();
  URL.revokeObjectURL(_refAudio.src);
  _refAudio = null;
}
/** A selected label with a species (not the BirdNET window of the suggestion shown) becomes the reference target. */
function labelRefTarget(lbl) {
  return { id: lbl.id, sci: lbl.scientificName, name: lbl.label || lbl.scientificName, color: lbl.color,
    start: Number(lbl.start), end: Number(lbl.end), source: 'label' };
}
function refTargetFromLabel(lbl) {
  if (!refPanel || !lbl?.scientificName || lbl.origin === SUGG_ORIGIN) return;
  refPanel.setTarget(labelRefTarget(lbl));
}
/** The suggestion under review as a reference target. */
function suggTarget(s) {
  if (!s) return null;
  const best = [...s.windows].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  const live = best ? state.labels.find((l) => l.id === best.id) : null;
  return { id: s.key, sci: s.scientificName || s.species, name: s.species, color: live?.color,
    start: s.start, end: s.end, source: `suggestion ${s.confidence.toFixed(2)}` };
}
let refCompare = null, _refDecodeCtx = null;
/** Compare window (mockup R2): own clip above, the Xeno-canto recording below. */
async function openRefCompare(t, ref, list) {
  if (!refCompare) {
    const [{ ReferenceCompare }, { computeSnapPatch }, { loadWasmMain }, { invoke }, { heatLut, thumbPixels }] = await Promise.all([
      import('../../ui/components/reference-compare/reference-compare.ts'), import('../../app/snapPatch.ts'),
      import('../../infrastructure/wasm-dsp/WasmSpectrogramService.ts'), import('@tauri-apps/api/core'),
      import('../../domain/catalog/thumb-grid.ts')]);
    const xcBuffers = new Map();
    refCompare = new ReferenceCompare({
      ownPatch: async (from, to) => {
        await loadWasmMain().catch(() => {});
        const p = player.computeSnapPatch?.((from + to) / 2, (to - from) / 2);
        if (p) return p;
        const root = (projectKind === 'folder' && projectStore?.rootPath) || null;
        const path = recordingManager.getActive()?.path;
        if (!root || !path) return null;
        const [tile] = await invoke('similar_tiles', { root, windows: [{ path, start: from, end: to }], spec: { w: 900, h: 260, maxHz: 12_000 } });
        return tile && !tile.error && tile.w ? new ImageData(thumbPixels(tile, heatLut()), tile.w, tile.h) : null;
      },
      playOwn: (from, to) => { stopRefAudio(); refPanel?.stopped(); player.playSegment(from, to); },
      stopOwn: () => { if (player.isPlaying) player.pause(); },
      ownTime: () => (player.isPlaying ? player.currentTime ?? null : null),
      ownDuration: () => player.duration || player._state?.audioBuffer?.duration || 0,
      xcAudio: async (r) => {
        if (xcBuffers.has(r.id)) return xcBuffers.get(r.id);
        const audio = await xcPanel.fetchAudio(r.id);
        _refDecodeCtx ??= new AudioContext();
        const buf = await _refDecodeCtx.decodeAudioData(audio.buffer.slice(0));
        xcBuffers.set(r.id, buf);
        while (xcBuffers.size > 12) xcBuffers.delete(xcBuffers.keys().next().value);
        return buf;
      },
      patchOf: async (buf) => {
        await loadWasmMain();
        const dur = Math.min(buf.duration, 90);
        return computeSnapPatch(buf, dur / 2, dur / 2);
      },
      search: (sci) => refPanel.searchFor(sci),
      decide: async (target, d) => {
        if (d === 'verified') {
          const l = state.labels.find((x) => x.id === target.id);
          if (l && !_computeLockedIds().includes(l.id)) upsertLabel({ ...l, tags: { ...(l.tags || {}), verified: 'yes' } }, ALL_LABEL_VIEWS);
          return null;
        }
        const cur = _suggGroups.flatMap((g) => g.suggestions).find((s) => s.key === target.id);
        if (!cur) return null;
        await decideSuggestions([cur], d);
        const { nextOpen } = await import('../../app/suggestions.ts');
        const next = nextOpen(_suggGroups, cur.key);
        if (!next) return null;
        showSuggestion(next);
        return suggTarget(next);
      },
      step: (target, dir) => {
        if (!target.source?.startsWith('suggestion')) return null;
        stepSuggestion(dir);
        return suggTarget(_suggCurrent);
      },
      addToProject: (r) => { refCompare.close(); void loadXenoCanto(String(r.id)); },
      openExternal: (r) => window.open(`https://xeno-canto.org/${encodeURIComponent(r.id)}`, '_blank', 'noopener'),
      // other species BirdNET heard in the same span: the usual mix-ups
      others: (target) => {
        const seen = new Map();
        for (const l of state.labels) {
          if (l.origin !== SUGG_ORIGIN || !l.scientificName || l.scientificName === target.sci) continue;
          if (target.start == null || l.end <= target.start || l.start >= target.end) continue;
          const c = l.confidence ?? 0;
          if (!seen.has(l.scientificName) || seen.get(l.scientificName).c < c) seen.set(l.scientificName, { sci: l.scientificName, name: l.label || l.scientificName, c });
        }
        return [...seen.values()].sort((a, b) => b.c - a.c).slice(0, 4);
      },
    });
  }
  stopRefAudio();
  refPanel?.stopped();
  if (player.isPlaying) player.pause();
  refCompare.open(t, ref, list);
}
/** Show the Reference panel: for `target`, else the suggestion under review (else what it shows already). */
async function revealReference(target = null) {
  if (!refPanel || !spaces) return;
  if (target) refPanel.setTarget(target, { force: true });
  else if (_suggCurrent) refPanel.setTarget(suggTarget(_suggCurrent), { force: true });
  await spaces.reveal('reference');
  refPanel.el.focus();
}
async function installReference() {
  if (!isLite()) return;
  const { ReferencePanel } = await import('../../ui/panels/reference-panel.ts');
  const { searchXcRefs, refineRefs } = await import('../../app/xc-reference.ts');
  const { xcSearchNames } = await import('../../domain/speciesLinks.ts');
  const pages = new Map();
  const fetchPage = async (q, page) => {
    const key = xcPanel.apiKey;
    if (!key) throw new Error('Xeno-canto API key needed – add it under ⚙ › Xeno-canto API key.');
    const k = `${q}&page=${page}`;
    if (!pages.has(k)) {
      const res = await fetch(`${XC_SEARCH_API}?query=${q}&page=${page}&key=${encodeURIComponent(key)}`);
      if (!res.ok) throw new Error(`Xeno-canto: HTTP ${res.status}`);
      const d = await res.json();
      pages.set(k, { recordings: Array.isArray(d.recordings) ? d.recordings : [],
        numRecordings: parseInt(d.numRecordings || '0', 10) || 0, numPages: parseInt(d.numPages || '0', 10) || 0 });
      while (pages.size > 60) pages.delete(pages.keys().next().value);
    }
    return pages.get(k);
  };
  refPanel = new ReferencePanel({
    hasLocation: () => !!refCoords(),
    duration: () => player.duration || 0,
    search: async (sci, f, sort, page) => {
      const names = xcSearchNames(taxonomy.data ? taxonomy.resolve(sci) : null, sci);
      const res = await searchXcRefs(names, f, refCoords(), fetchPage, page);
      return { total: res.total, pages: res.pages, refs: refineRefs(res.refs, f, { month: refMonth(), sort }) };
    },
    play: async (ref) => {
      stopRefAudio();
      const req = _refPlayReq;
      if (player.isPlaying) player.pause();
      try {
        const audio = await xcPanel.fetchAudio(ref.id);
        if (req !== _refPlayReq) return;   // stopped, another reference, or the editor played meanwhile
        const a = new Audio(URL.createObjectURL(new Blob([audio.buffer], { type: 'audio/mpeg' })));
        _refAudio = a;
        a.onended = () => { if (_refAudio === a) { stopRefAudio(); refPanel.stopped(); } };
        await a.play();
      } catch (err) {
        if (req !== _refPlayReq) return;   // a failure of an old request must not stop a newer one
        stopRefAudio();
        refPanel.stopped();
        selectionMeta.textContent = `Xeno-canto: ${err?.message || err}`;
      }
    },
    stop: () => stopRefAudio(),
    playClip: (t) => { stopRefAudio(); refPanel.stopped(); player.playSegment(t.start, t.end); },
    patch: (t) => {
      const half = Math.min(6, (t.end - t.start) / 2);
      try { return player.computeSnapPatch?.((t.start + t.end) / 2, half) ?? null; } catch { return null; }
    },
    // "similar to clip": embed the first candidates with Perch (cached in the project), rank against the clip
    rank: async (t, refs, progress, isCurrent) => {
      const root = (projectKind === 'folder' && projectStore?.rootPath) || null;
      const path = recordingManager.getActive()?.path;
      if (!root || !path) throw new Error('Similarity needs a project folder with this recording in it.');
      const { invoke } = await import('@tauri-apps/api/core');
      const model = await invoke('embed_model_status');
      if (!model?.present) throw new Error('Similarity needs the Perch model – download it in the Embeddings space first.');
      const ids = refs.map((r) => String(r.id));
      const cached = new Set(await invoke('xc_cached', { root, ids }));
      let done = 0;
      for (const id of ids) {
        if (!isCurrent()) return new Map();
        if (!cached.has(id)) {
          try {
            const audio = await xcPanel.fetchAudio(id);
            await invoke('xc_embed', new Uint8Array(audio.buffer), { headers: { 'x-root': encodeURIComponent(root), 'x-id': id, 'x-ext': 'mp3' } });
          } catch (err) { console.warn('[reference] XC', id, 'not embedded:', err); }
        }
        progress(++done, ids.length);
      }
      const hits = await invoke('xc_rank', { root, path, start: t.start, end: t.end, ids });
      return new Map(hits.map((h) => [h.id, { score: h.score, start: h.start }]));
    },
    tile: async (t) => {
      const root = (projectKind === 'folder' && projectStore?.rootPath) || null;
      const path = recordingManager.getActive()?.path;
      if (!root || !path) return null;
      const [{ invoke }, { heatLut, thumbPixels }] = await Promise.all([import('@tauri-apps/api/core'), import('../../domain/catalog/thumb-grid.ts')]);
      const [tile] = await invoke('similar_tiles', { root, windows: [{ path, start: t.start, end: t.end }], spec: { w: 240, h: 64, maxHz: 12_000 } });
      return tile && !tile.error && tile.w ? new ImageData(thumbPixels(tile, heatLut()), tile.w, tile.h) : null;
    },
    addToProject: (ref) => { stopRefAudio(); refPanel.stopped(); void loadXenoCanto(String(ref.id)); },
    openExternal: (ref) => window.open(`https://xeno-canto.org/${encodeURIComponent(ref.id)}`, '_blank', 'noopener'),
    compare: (t, ref, list) => void openRefCompare(t, ref, list),
  });
  // R: Xeno-canto references for the suggestion / label under review
  window.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== 'r' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!spaces || spaces.active !== 'annotate') return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (!_suggCurrent && !refPanel.species) return;
    e.preventDefault();
    void revealReference();
  });
  // the editor plays: XC audio stops
  player.on?.('play', () => { stopRefAudio(); if (refPanel.busy) refPanel.stopped(); });   // also a reference still downloading
}

async function refreshSuggestions() {
  if (!suggPanel) return;
  const { buildSuggestions, reviewProgress } = await import('../../app/suggestions.ts');
  const dets = state.labels.filter((l) => l.origin === SUGG_ORIGIN);
  // another recording: drop its tiles and the suggestion under review
  if (_suggEntry !== state._labelsEntryId) { _suggEntry = state._labelsEntryId; _suggCurrent = null; suggPanel.clearThumbs(); refPanel?.clearClip(); }
  // adopted detections stay in state.labels (only hidden in the views); their copies name them
  const adopted = OWN_SOURCE_ID ? adoptedSourceIds(state.labels, OWN_SOURCE_ID) : new Set();
  // geo scores are keyed by the exact scientific name; the groups use it in lower case
  const sciByKey = new Map(dets.filter((l) => l.scientificName).map((l) => [String(l.scientificName).toLowerCase(), l.scientificName]));
  if (sciByKey.size) refreshSpeciesGeoScores();
  _suggGroups = buildSuggestions(dets, {
    join: suggPanel.join, minConfidence: suggPanel.minConfidence, adoptedIds: adopted,
    geoScore: (k) => (sciByKey.has(k) ? speciesGeoScore(sciByKey.get(k)) : null),
  });
  const order = _suggGroups.flatMap((g) => g.suggestions);
  // keep the current one across rebuilds (same key), else drop it
  _suggCurrent = _suggCurrent ? order.find((s) => s.key === _suggCurrent.key) || null : null;
  const progress = reviewProgress(_suggGroups);
  suggPanel.render(state._labelsEntryId || dets.length ? { groups: _suggGroups, progress, current: _suggCurrent?.key ?? null } : null);
  const open = progress.total - progress.reviewed;
  spaces?.setBadge?.('suggestions', open ? String(open) : '');
  updateReviewStrip(order);
}

function updateReviewStrip(order = _suggGroups.flatMap((g) => g.suggestions)) {
  if (!reviewStrip) return;
  const s = _suggCurrent;
  if (!s) { reviewStrip.show(null, 0, 0); return; }
  const others = state.labels
    .filter((l) => l.origin === SUGG_ORIGIN && l.start < s.end && l.end > s.start
      && String(l.scientificName || l.label) !== String(s.scientificName || s.species))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))
    .map((l) => ({ species: l.label, confidence: l.confidence ?? 0 }));
  const seen = new Set();
  reviewStrip.show(s, order.findIndex((x) => x.key === s.key), order.length,
    others.filter((o) => (seen.has(o.species) ? false : seen.add(o.species))));
}

function showSuggestion(s, { play = false } = {}) {
  _suggCurrent = s;
  if (!s) { labelViews.invalidate('suggestions'); return; }
  const best = [...s.windows].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  if (best && state.labels.some((l) => l.id === best.id)) selectLabel(best.id);
  refPanel?.setTarget(suggTarget(s));
  // zoom to the suggestion with some context on both sides (option in the panel's ⋯)
  if (suggPanel?.fit) {
    const pad = Math.max(1, (s.end - s.start) * 0.5);
    player.zoomToTimeRange?.(Math.max(0, s.start - pad), s.end + pad);
  }
  if (play) player.playSegment(s.start, s.end);
  labelViews.invalidate('suggestions');
}

function stepSuggestion(dir) {
  const order = _suggGroups.flatMap((g) => g.suggestions);
  if (!order.length) return;
  const i = _suggCurrent ? order.findIndex((s) => s.key === _suggCurrent.key) : -1;
  showSuggestion(order[(i + dir + order.length) % order.length]);
}

/**
 * Accept: copy into my labels (adoptSources: call box from BirdBox when there is one).
 * Reject / unsure / open: `review` on the detections. One undo step for the whole decision.
 */
async function decideSuggestions(list, d, { advance = false } = {}) {
  if (!list?.length) return;
  const { setReview, nextOpen } = await import('../../app/suggestions.ts');
  const undo = snapshotLabels();
  let n = 0;
  if (d === 'accepted') {
    if (!OWN_SOURCE_ID) { selectionMeta.textContent = 'No own label set to copy into'; return; }
    // the most confident window of each suggestion stands for it (a run is one call series)
    const picks = list.map((s) => [...s.windows].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0]);
    const live = picks.map((w) => state.labels.find((l) => l.id === w.id)).filter(Boolean);
    // accepting after a rejection replaces its absent label
    const winIds = new Set(list.flatMap((s) => s.windows.map((w) => String(w.id))));
    for (const c of state.labels.filter((l) => l.setId === OWN_SOURCE_ID && l.polarity === 'absent' && winIds.has(String(l.adoptedFrom?.id)))) labelStore.remove(c.id);
    // … and the marks on its windows, else the rest of the run would still say "rejected"
    for (const s of list) for (const w of s.windows) if (w.review) labelStore.patch(w.id, { review: undefined });
    const src = adoptSources(live.map(({ review, ...l }) => l), state.labels, 'best');
    if (src.length) {
      labelStore.add(adoptLabels(src, OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets)));
      touchOwnSet(OWN_SOURCE_ID);
    }
    n = src.length;
  } else {
    // a decision other than accept also takes back an earlier copy of these windows
    const ids = new Set(list.flatMap((s) => s.windows.map((w) => String(w.id))));
    const copies = state.labels.filter((l) => l.setId === OWN_SOURCE_ID && ids.has(String(l.adoptedFrom?.id)));
    for (const c of copies) labelStore.remove(c.id);
    for (const s of list) for (const w of setReview(s, d)) { labelStore.patch(w.id, { review: w.review }); n += 1; }
    // rejected: an absent label in my labels says "checked, not there" (exports; hidden in the views)
    if (d === 'rejected' && OWN_SOURCE_ID) {
      const picks = list.map((s) => [...s.windows].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0]);
      const live = picks.map((w) => state.labels.find((l) => l.id === w.id)).filter(Boolean).map(({ review, ...l }) => l);
      if (live.length) {
        labelStore.add(adoptLabels(live, OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets)).map((c) => ({ ...c, polarity: 'absent' })));
        touchOwnSet(OWN_SOURCE_ID);
      }
    }
  }
  const verb = { accepted: 'Accepted', rejected: 'Rejected', unsure: 'Marked unsure', open: 'Reopened' }[d];
  showUndoToast(`${verb} ${list.length === 1 ? list[0].species : `${list.length} suggestions`}`, undo);
  await refreshSuggestions();
  if (advance) {
    const next = nextOpen(_suggGroups, list[list.length - 1].key);
    if (next) showSuggestion(next, { play: suggPanel?.autoPlay !== false });
    else { _suggCurrent = null; updateReviewStrip(); selectionMeta.textContent = 'All suggestions reviewed – Mark done (D)'; }
  }
  return n;
}

/** Options of the label field list (label window M2 and Properties panel in Lite); getters stay live. */
function labelFieldsOptions() {
  return {
    get speciesSearch() { return _modalSearchFactory ? (onSelect) => _modalSearchFactory(null, onSelect) : null; },
    get tagPresets() { return player.getTagPresets?.() || []; },
    get channels() { return player._state?.audioBuffer?.numberOfChannels || 1; },
    get clock() {
      const start = player.recordingStart;
      return start && ravenClockFn ? (sec) => ravenClockFn?.(start, sec, sec)[1].slice(0, 11) : null;
    },
    source: (l) => {
      const set = l.setId && l.setId !== OWN_SOURCE_ID ? state.labelSets?.get(l.setId) : null;
      const from = l.adoptedFrom
        ? `${l.adoptedFrom.origin || 'detection'}${l.confidence != null ? ` · ${Number(l.confidence).toFixed(2)}` : ''} · accepted ${l.createdAt ? new Date(l.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}`
        : set ? `${set.name || l.origin}${l.confidence != null ? ` · ${Number(l.confidence).toFixed(2)}` : ''}`
        : l.origin && l.origin !== 'manual' ? `${l.origin}${l.confidence != null ? ` · ${Number(l.confidence).toFixed(2)}` : ''}` : 'drawn by hand';
      const edited = l.updatedAt ? ` · edited ${new Date(l.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
      return { from, author: `${l.author || 'you'}${edited}` };
    },
  };
}
let ravenClockFn = null;
if (isLite()) {
  void import('../../domain/recordingTime.ts').then((m) => { ravenClockFn = m.ravenClock; });
  propsPanel.useFieldsForm(labelFieldsOptions());
}

// ── Lite: label window (Annotate v2 mockup M2) ──
let labelModal = null;
let _modalSearchFactory = null;
async function openLabelModal(id, selection = []) {
  if (!state.labels.some((l) => l.id === id)) return false;
  const { LabelModal } = await import('../../ui/components/label-modal/label-modal.ts');
  const { selectedSamples } = await import('../../shared/channels.ts');
  const { ravenClock } = await import('../../domain/recordingTime.ts');
  // the window's spectrograms are dB patches from aw-dsp (otherwise only loaded by Snap / Compare)
  const { loadWasmMain } = await import('../../infrastructure/wasm-dsp/WasmSpectrogramService.ts');
  await loadWasmMain().catch(() => {});
  labelModal?.close();
  const start = player.recordingStart;
  const ab = () => player._state?.audioBuffer;
  let mono = null;
  const entry = recordingManager.getActive?.();
  labelModal = new LabelModal({
    labels: () => _visibleLabels().filter((l) => l.end > l.start).sort((a, b) => a.start - b.start || a.end - b.end),
    change: (lid, updates) => propsPanel.onChange(lid, updates),
    snapshot: () => snapshotLabels(),
    commitVisit: (l, restore) => showUndoToast(`Edited ${l.label || 'label'}`, restore),
    remove: (lid) => {
      const l = state.labels.find((x) => x.id === lid);
      if (!l) return;
      const undo = snapshotLabels();
      touchOwnSet(l.setId);
      labelStore.remove(lid);
      showUndoToast(`Deleted ${l.label || 'label'}`, undo);
    },
    removeMany: (ids) => {
      const set = new Set(ids);
      const ls = state.labels.filter((x) => set.has(x.id) && !x.readonly);
      if (!ls.length) return;
      const undo = snapshotLabels();
      for (const l of ls) { touchOwnSet(l.setId); labelStore.remove(l.id); }
      showUndoToast(`Deleted ${ls.length} labels`, undo);
    },
    sourceSummary: (ls) => {
      const by = new Map();
      for (const l of ls) {
        const set = l.setId && l.setId !== OWN_SOURCE_ID ? state.labelSets?.get(l.setId) : null;
        const k = l.adoptedFrom ? `accepted from ${l.adoptedFrom.origin || 'detection'}` : set ? `from ${set.name || l.origin}` : l.origin && l.origin !== 'manual' ? `from ${l.origin}` : 'drawn';
        by.set(k, (by.get(k) || 0) + 1);
      }
      return [...by].map(([k, n]) => `${n} ${k}`).join(', ');
    },
    duplicate: (lid) => {
      const l = state.labels.find((x) => x.id === lid);
      if (!l || !OWN_SOURCE_ID) return null;
      const undo = snapshotLabels();
      const [copy] = adoptLabels([{ ...l, readonly: false }], OWN_SOURCE_ID, new Date(), activeLayerId(state.labelSets));
      delete copy.adoptedFrom;
      labelStore.add([copy]);
      touchOwnSet(OWN_SOURCE_ID);
      showUndoToast(`Duplicated ${l.label || 'label'}`, undo);
      return copy.id;
    },
    canFit: (l) => isFullBandOwn(l),
    fitToCall: (lid) => { fitLabelToCall(lid, { undo: () => {}, toast: false }); },
    similar: (lid) => { const l = state.labels.find((x) => x.id === lid); if (l && canFindSimilar(l)) findSimilarCalls(l); },
    similarMany: isLite() ? (ids) => void similarToThese(ids) : undefined,
    openInEditor: (lid) => {
      const l = state.labels.find((x) => x.id === lid);
      if (!l) return;
      const pad = Math.max(1, (l.end - l.start) * 0.5);
      player.zoomToTimeRange?.(Math.max(0, l.start - pad), l.end + pad);
      selectLabel(lid);
    },
    keepAsTemplate: (l) => { if (l) useLabelAsTemplate(l); },
    patch: (a, b) => { try { return player.computeSnapPatch?.((a + b) / 2, (b - a) / 2) ?? null; } catch { return null; } },
    samples: () => {
      const buf = ab();
      if (!buf) return null;
      mono ??= selectedSamples(buf);
      return { data: mono, rate: buf.sampleRate };
    },
    play: (a, b, { loop, slow }) => {
      const sel = player._state?.d?.slowdownSelect;
      if (sel) { const want = slow ? '0.5' : '1'; if (sel.value !== want && [...sel.options].some((o) => o.value === want)) { sel.value = want; sel.dispatchEvent(new Event('change', { bubbles: true })); } }
      player.playSegment(a, b, { loop });
    },
    stop: () => player.pause(),
    currentTime: () => player.currentTime,
    isPlaying: () => player.isPlaying,
    colorScheme: () => player._state?.d?.colorSchemeSelect?.value || 'inferno',
    maxFreq: () => (ab()?.sampleRate || 48000) / 2,
    duration: () => player.duration || ab()?.duration || 0,
    fileName: () => entry?.filename || entry?.name || '',
    clock: start ? (sec) => ravenClock(start, sec, sec)[1].slice(0, 11) : null,
    fields: labelFieldsOptions(),
  }, id, selection);
  labelModal.open();
  labelModal.el.addEventListener('remove', () => {}, { once: true });
  return true;
}
// label changes from elsewhere (undo, other panels) redraw an open label window
labelStore.subscribe?.(() => { if (labelModal?.el.isConnected) labelModal.refresh(); });
if (isLite()) player.onLabelOpen = (id) => { void openLabelModal(id); return true; };

/** Sidebar id → dock panel id / title, where they differ. */
const DOCK_ID = { project: 'files', spectrogram: 'display' };
const DOCK_TITLE = { project: 'Files', analyse: 'BirdNET' };
/** Tab order in Annotate (mockup B6); unknown panels last. */
const DOCK_ORDER = ['project', 'labels', 'properties', 'spectrogram', 'audio', 'analyse', 'similar', 'species', 'upload'];
const dockRank = (id) => { const i = DOCK_ORDER.indexOf(id); return i < 0 ? DOCK_ORDER.length : i; };
/** The Reference panel comes right after Labels (mockup R1); placed by its arrange entry once Labels is. */
const withReference = (ids) => {
  const i = ids.indexOf('labels');
  const all = i < 0 ? [...ids, 'reference'] : [...ids.slice(0, i + 1), 'reference', ...ids.slice(i + 1)];
  // settings after the tools they share a group with (placed in this order)
  return [...all.filter((id) => id !== 'display' && id !== 'audio'), ...all.filter((id) => id === 'display' || id === 'audio')];
};
/** Badges set while the spaces are being built (spaces not assigned yet). */
const pendingBadges = new Map();
/** What a docked sidebar forwards to: its tabs are panels of the spaces now. */
function dockHost() {
  const panelId = (id) => (id === 'library' ? 'lib-recordings' : DOCK_ID[id] || id);
  return {
    reveal: (id) => void spaces?.reveal(panelId(id)),
    setBadge: (id, text) => { if (spaces) spaces.setBadge(panelId(id), text); else pendingBadges.set(panelId(id), text); },
  };
}
/** Detection classes may be eBird codes or "Scientific_Common": the label-language name ('' if unknown). */
function detectionClassName(cls) {
  if (!taxonomy.data) return '';
  const rec = taxonomy.byEbird(cls) || taxonomy.resolve(String(cls).split('_')[0]);
  return rec ? taxonomy.resolveCommonName(rec, taxonomyLangSafe()) : '';
}
/** The bar showing the current view above the spaces. */
async function makeViewBar(view) {
  const { ViewBar } = await import('../../ui/panels/library/view-bar.ts');
  return new ViewBar(view, {
    onAddFilter: () => void spaces?.reveal('lib-fields'),
    onSaveDataset: () => void spaces?.reveal('lib-recordings').then(() => librarySaveAsDataset()),
    onRun: () => void runBirdnetOnView?.(),
    className: detectionClassName,
  }).el;
}
/** Keys (arrows, Enter) go to the library once Browse is shown. */
function focusLibrarySoon() {
  requestAnimationFrame(() => libraryHosts.recordings.querySelector('.lib-overlay')?.focus());
}

// ── Lite: window title and close guard ──────────────────────────────
async function installLiteWindow() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const win = getCurrentWindow();
  // Title: "<recording> — <project> — SignaVis Lite"
  const updateTitle = () => {
    const rec = fileLabel.textContent?.trim();
    const parts = [rec && rec !== 'No file loaded' ? rec : '', projectStore?.label || '', 'SignaVis Lite'];
    win.setTitle(parts.filter(Boolean).join(' — ')).catch(() => {});
  };
  new MutationObserver(updateTitle).observe(fileLabel, { childList: true, characterData: true, subtree: true });
  updateTitle();
  // Closing: save what is pending first; if that fails, ask before losing it.
  await win.onCloseRequested(async (event) => {
    await _reviewView?.drain();
    await spaces?.flush();
    if (!projectAutosaver || projectAutosaver.readOnly) return;
    await projectAutosaver.flush({ force: true });
    if (!projectAutosaver.hasUnsavedChanges) return;
    const close = await appConfirm(
      `The latest changes could not be saved to “${projectStore?.label || 'the project'}”.

Close anyway and lose them?`,
      { title: 'Unsaved changes', okLabel: 'Close without saving', cancelLabel: 'Keep open' });
    if (close) return;
    event.preventDefault();
    // It may have been Quit: closing the window later is not.
    void import('@tauri-apps/api/core').then(({ invoke }) => invoke('quit_cancelled')).catch(() => {});
  });
}

/** `initial`: requests of this start, taken before the last recording would be restored. */
async function startLiteLaunchHandling(initial) {
  const run = (requests) => { _liteLaunchChain = _liteLaunchChain.then(() => runLiteLaunchRequests(requests)); };
  const pull = () => { _liteLaunchChain = _liteLaunchChain.then(async () => runLiteLaunchRequests(await takeLiteLaunchRequests())); };
  const { listen } = await import('@tauri-apps/api/event');
  await listen('lite-launch', pull);
  run(initial);
  pull();   // anything queued between taking `initial` and listening
}

// ── Startup ───────────────────────────────────────────────────────
const _startParams = new URLSearchParams(window.location.search);
const _hasXcParam = ['xc', 'XC', 'xcid', 'XCID'].some((k) => _startParams.has(k));
// Lite: a link / file that started the app opens instead of the last recording (like ?xc= above).
const _liteInitialLaunch = isLite() ? await takeLiteLaunchRequests().catch(() => []) : [];
const _restoredFromProject = await openProject();
if (isLite() && !mobileApp.isActive) {
  try { spaces = await installLiteSpaces(); }
  catch (e) { console.warn('[spaces] setup failed, keeping the plain layout', e); }
  // Reads the embedding store: offers the Embeddings space when there are windows.
  if (spaces && projectKind === 'folder') void similarPanel?.refresh();
}
if (!_restoredFromProject) {
  await restoreProjectSnapshotIfPossible();
  // Restore sets from last session (only if no URL params will load a recording)
  if (!_startParams.has('xc') && !_startParams.has('XC')) {
    // Pass `state` so the module can restore into the current runtime state
    // and allow a UI rebuild callback to re-render set sections.
    restoreSessionSets(state, { rebuild: () => xcPanel._rebuildSetSection?.() });
    ensureOwnSource();   // older sessions: own set → own source, also in the recordings' labels
  }
}
xcPanel._rebuildSetSection?.();  // the own set was created silently before the panel existed
labelViews.invalidate('list');
// Reopen the last recording of the browser project (XC audio comes from the cache).
// Session-only local files have no audio after a restart — they stay listed until re-picked.
if (_restoredFromProject && !_hasXcParam && !_liteInitialLaunch.length) {
  const _last = recordingManager.getActive();
  if (_last && (_last.xcId || _last.audioUrl || _last.path || _last.filePath)) activateRecordingEntry(_last);
  else recordingManager.setActive(null);
}
// Lite: nothing to come back to → start screen instead of an empty editor.
if (spaces && projectKind === 'folder') {
  let fresh = null;
  try { fresh = sessionStorage.getItem(NEW_FOLDER_KEY); sessionStorage.removeItem(NEW_FOLDER_KEY); } catch { /* ignore */ }
  if (fresh && fresh === projectStore?.rootPath) void spaces.show('browse').then(() => importProjectFolder());
}
if (spaces && projectKind !== 'folder' && !recordingManager.getActive() && !recordingManager.getAll().length && !_hasXcParam && !_liteInitialLaunch.length) void openHome();
// Lite asks for the author details when they are first needed (upload). The phone UI is a viewer: no labeling setup wizard or project-folder prompt there.
setTimeout(() => { if (mobileApp.isActive || isLite()) return; if (_onboardingAtStart) runOnboarding(); else maybeShowProjectFolderModal(); }, 400);
// Start the XC download right away — the 7 MB taxonomy loads in parallel and
// re-localizes any labels imported before it finished.
autoLoadFromParams();
if (isLite()) {
  startLiteLaunchHandling(_liteInitialLaunch);
  installLiteWindow().catch((e) => console.warn('[lite] window setup failed', e));
  installLiteMenu().catch((e) => console.warn('[lite] menu setup failed', e));
  maybeCheckLiteUpdate();
}
// Dev server only (stripped from builds): handles for scripts in tools/perf/.
if (import.meta.env.DEV) {
  window.__signavis = { state, labelStore, ravenExport, xcUpload, mobileApp, birdboxPanel, birdnetPanel, xcPanel, loadXenoCanto, runBirdnetOnFolder,
    recordings: () => recordingManager?.getAll() || [], player, labelList, labelTable, propsPanel, syncToPlayer: () => syncToPlayer(), findSimilarCalls, canFindSimilar, carrySimilarExemplar,
    activeRecordingId: () => recordingManager?.activeId || null,
    recordingCount: () => recordingManager?.getAll().length ?? 0,
    groupedCalls: () => _groups?.boxes.length ?? null };
}
await loadBirdnetTaxonomy();
