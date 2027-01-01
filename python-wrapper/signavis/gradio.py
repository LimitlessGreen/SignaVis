"""Gradio integration: the SignaVis player as a native ``gr.HTML`` component.

Unlike :func:`signavis.render_daw_player`, nothing is inlined: the player
bundle, its stylesheet and WaveSurfer are served from this package, and the
audio is streamed from its path on disk. That keeps the page small for long
recordings and works offline (e.g. in a pywebview desktop app).

>>> import gradio as gr
>>> from signavis.gradio import SignaVisPlayer, player_value
>>> with gr.Blocks() as demo:
...     player = SignaVisPlayer()
...     btn = gr.Button("Load")
...     btn.click(lambda: player_value("bird.wav", detections=[
...         {"start": 3.0, "end": 6.0, "label": "Turdus merula", "confidence": 0.91},
...     ]), outputs=player)

The component's value is a plain dict (see :func:`player_value`):

``src``          path or URL of the audio file
``detections``   list of ``{start, end, label, confidence?, freqMin?, freqMax?,
                 scientificName?, commonName?, color?, id?}``
``showConfidence`` show the confidence next to the detection names
``spectrogram``  spectrogram settings the app fixes (see :func:`player_value`)
``select``       ``{start, end, play, id?}`` — selects the detection ``id`` and
                 scrolls it into view, and with ``play`` plays the span;
                 a new dict each time re-triggers it
"""

from __future__ import annotations

import itertools
import json
import os
from importlib.resources import files
from typing import Any, Iterable, Mapping, Optional
from urllib.parse import quote

import gradio as gr
from . import __version__

__all__ = ["SignaVisPlayer", "player_value", "file_url", "ASSETS_DIR", "GRADIO_THEME_CSS", "VIEWER_TOOLBAR", "DETECTION_COLUMNS"]

ASSETS_DIR = str(files("signavis.assets"))

_select_counter = itertools.count(1)

DEFAULT_OPTIONS: dict = {
    "viewMode": "spectrogram",
    "showFileOpen": False,
}

#: Toolbar of a player that shows detections: listen and navigate, nothing else.
VIEWER_TOOLBAR = ["play", "time", "volume", "zoom"]

#: Table columns for detector output: what was found, when, how sure.
DETECTION_COLUMNS = ["species", "start", "end", "conf"]


def file_url(path: str) -> str:
    """URL under which Gradio serves ``path``; registers it as a static path."""
    if path.startswith(("http://", "https://", "data:", "blob:", "/gradio_api/")):
        return path
    path = os.path.abspath(path)
    gr.set_static_paths([path])
    return "/gradio_api/file=" + quote(path.replace("\\", "/"), safe="/:")


def player_value(
    src: Optional[str],
    *,
    detections: Optional[Iterable[Mapping[str, Any]]] = None,
    select: Optional[tuple] = None,
    play: bool = True,
    select_id: Optional[str] = None,
    show_confidence: Optional[bool] = None,
    view_mode: Optional[str] = None,
    spectrogram: Optional[Mapping[str, Any]] = None,
    auto_freq_view: Optional[bool] = None,
) -> dict:
    """Build a value for :class:`SignaVisPlayer`.

    ``select`` is ``(start_s, end_s)``; the detection ``select_id`` is selected
    and scrolled into view, and with ``play`` the span is played as well.
    Without ``detections`` the player keeps the labels it shows, so a value
    that only selects a detection need not resend all of them.
    ``show_confidence`` switches the confidence next to the detection names on
    or off; ``None`` keeps the player's setting.
    ``view_mode`` shows ``"both"`` analysis views, or only the ``"waveform"``
    or the ``"spectrogram"``; a hidden spectrogram is not computed, which
    saves time and memory for long recordings. ``None`` keeps the current view.
    ``spectrogram`` sets the spectrogram settings the app fixes, e.g. from its
    own settings page: ``colorScheme`` (``'viridis'``, ``'magma'``, ``'plasma'``,
    ``'inferno'``, ``'jet'``, ``'grayscale'``, …), ``windowSize`` (256 … 8192),
    ``overlapLevel`` (0 none, 1 25 %, 2 50 %, 3 75 %, 4 87.5 %, 5 93.75 %),
    ``oversamplingLevel`` (0 … 3), ``scale`` (``'linear'``, ``'mel'``,
    ``'cqt'`` = logarithmic) and ``contrastRangeDb`` (dynamic range down from
    the loudest level, 20 … 120). They replace the previous ones and apply
    before the file loads; ``None`` keeps them.
    ``auto_freq_view`` zooms the frequency view to where the recording has
    content (the default) or, with ``False``, shows the full range; ``None``
    keeps the player's setting.
    """
    if view_mode not in (None, "both", "waveform", "spectrogram"):
        raise ValueError(f"view_mode must be 'both', 'waveform' or 'spectrogram', not {view_mode!r}")
    value: dict = {"src": src}
    if view_mode is not None:
        value["viewMode"] = view_mode
    if spectrogram is not None:
        value["spectrogram"] = dict(spectrogram)
    if auto_freq_view is not None:
        value["autoFreqView"] = bool(auto_freq_view)
    if show_confidence is not None:
        value["showConfidence"] = bool(show_confidence)
    if detections is not None:
        value["detections"] = [dict(d) for d in detections]
    if select is not None:
        value["select"] = {
            "start": float(select[0]),
            "end": float(select[1]),
            "play": bool(play),
            "n": next(_select_counter),
        }
        if select_id is not None:
            value["select"]["id"] = str(select_id)
    return value


_JS_ON_LOAD = r"""
const host = element.querySelector('.signavis-host');

// Menus and popovers the player appends to <body> take the embed styles via this class.
if (!window.__signavisPortals) {
  window.__signavisPortals = true;
  const mark = (n) => {
    if (n.nodeType === 1 && !/^(GRADIO-APP|SCRIPT|STYLE|LINK)$/.test(n.tagName)) n.classList.add('signavis-portal');
  };
  for (const n of document.body.children) mark(n);
  new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) mark(n);
  }).observe(document.body, { childList: true });
}
// Gradio marks its dark theme with a "dark" class; the player reads html[data-theme].
if (!window.__signavisTheme) {
  window.__signavisTheme = true;
  const apply = () => {
    const dark = document.body.classList.contains('dark') || document.documentElement.classList.contains('dark');
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  };
  apply();
  const observer = new MutationObserver(apply);
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
}
const state = { player: null, src: null, labels: null, select: null, spectrogram: null, chain: Promise.resolve() };

async function ensurePlayer() {
  if (state.player) return state.player;
  const mod = window.BirdNETPlayerModule;
  if (!mod?.BirdNETPlayer) {
    host.textContent = 'SignaVis failed to load';
    throw new Error('BirdNETPlayerModule missing');
  }
  const opts = Object.assign({ WaveSurfer: window.WaveSurfer }, __OPTIONS__);
  state.player = new mod.BirdNETPlayer(host, opts);
  await state.player.ready;
  releaseOnRemoval();
  state.player.on('ready', () => trigger('load'));
  // The page can follow the playhead (e.g. mark the table rows it is in).
  state.player.on('timeupdate', (e) => element.dispatchEvent(new CustomEvent('signavis-timeupdate', {
    bubbles: true, detail: { currentTime: Number(e.detail?.currentTime ?? state.player.currentTime) || 0 },
  })));
  return state.player;
}

// Gradio takes an invisible component out of the page and later starts this script anew:
// the player left behind would keep its audio and spectrogram in memory.
function releaseOnRemoval() {
  if (typeof MutationObserver === 'undefined') return;
  let timer = 0;
  const check = () => {
    if (element.isConnected) { clearTimeout(timer); timer = 0; return; }
    timer ||= setTimeout(() => {
      timer = 0;
      if (element.isConnected) return;
      observer.disconnect();
      const player = state.player;
      Object.assign(state, { player: null, src: null, labels: null, select: null, spectrogram: null });
      player?.destroy();
    }, 1000);
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, { childList: true, subtree: true });
  check();
}

function toLabels(detections) {
  return (detections || []).map((d, i) => ({
    id: d.id ?? `det-${i}`,
    start: +d.start,
    end: +d.end,
    label: d.label ?? d.commonName ?? d.scientificName ?? '',
    species: d.label ?? d.scientificName,
    scientificName: d.scientificName,
    commonName: d.commonName,
    confidence: d.confidence,
    freqMin: d.freqMin,
    freqMax: d.freqMax,
    color: d.color,
    origin: d.origin ?? 'detector',
    readonly: true,
  }));
}

async function sync() {
  const v = props.value || {};
  element.querySelector('.signavis-root').style.display = v.src ? '' : 'none';
  // Without audio the component keeps some height, so Gradio's progress shows on it.
  element.style.minHeight = v.src ? '' : '120px';
  if (!v.src || element.isConnected === false) return;
  const player = await ensurePlayer();
  // Before loading, so a hidden spectrogram is never computed.
  if (v.viewMode && v.viewMode !== player.viewMode) player.setViewMode(v.viewMode);
  // Before loading too, so the file is computed once, with these settings.
  if (v.spectrogram) {
    const key = JSON.stringify(v.spectrogram);
    if (key !== state.spectrogram) {
      state.spectrogram = key;
      // A new file computes with them anyway; the old one must not start a run.
      player.setSpectrogramSettings(v.spectrogram, { redraw: v.src === state.src });
    }
  }
  // Before loading, so the new spectrogram is framed as asked.
  if (v.autoFreqView != null && v.autoFreqView !== (player.autoFreqView ?? player.options.autoFreqView !== false)) {
    player.setAutoFreqView(v.autoFreqView);
  }
  if (v.src !== state.src) {
    state.src = v.src;
    state.labels = null;
    state.select = null;
    await player.loadUrl(v.src);
    if (state.player !== player) return;   // removed from the page meanwhile
  }
  if (v.showConfidence != null && !!v.showConfidence !== !!player.options.labelConfidence) {
    player.options.labelConfidence = !!v.showConfidence;
    player.spectrogramLabels?.render();
  }
  // Without detections the player keeps the labels it has, once a file has some.
  const labelsKey = v.detections === undefined && state.labels !== null
    ? state.labels
    : JSON.stringify(v.detections || []);
  if (labelsKey !== state.labels) {
    state.labels = labelsKey;
    player.setSpectrogramLabels(toLabels(v.detections));
  }
  const sel = v.select;
  if (sel && sel.n !== state.select) {
    state.select = sel.n;
    // Select first: selecting seeks, which would stop a segment already playing.
    if (sel.id != null) player.selectLabel(sel.id);
    if (sel.play) player.playSegment(sel.start, sel.end);
  }
}

const schedule = () => { state.chain = state.chain.then(sync).catch((e) => console.error('SignaVis:', e)); };
watch('value', schedule);
schedule();
"""

#: Maps the player's colour tokens to the Gradio theme, so the player follows the
#: app's theme (light and dark, custom ``gr.themes``). ``:root:root`` outranks the
#: player's own ``html[data-theme] .signavis-embed`` rules. Gradio defines its own
#: ``--color-accent``, hence the primary palette for the accent.
GRADIO_THEME_CSS = """
:root:root :is(.signavis-embed, .signavis-portal) {
  --color-bg-primary: var(--block-background-fill);
  --color-bg-secondary: var(--background-fill-secondary);
  --color-bg-surface: var(--block-background-fill);
  --color-bg-tertiary: var(--button-secondary-background-fill-hover, var(--background-fill-secondary));
  --color-card: var(--background-fill-secondary);
  --color-toolbar: var(--block-background-fill);
  --color-statusbar: var(--background-fill-secondary);
  --color-text-primary: var(--body-text-color);
  --color-text-secondary: var(--body-text-color-subdued);
  --color-accent: var(--primary-500);
  --color-accent-hover: var(--primary-600);
  --color-accent-faint: color-mix(in srgb, var(--primary-500) 10%, transparent);
  --color-on-accent: var(--button-primary-text-color);
  --color-border: var(--border-color-primary);
  --color-border-strong: var(--border-color-accent, var(--border-color-primary));
  --input-bg: var(--input-background-fill);
  --input-bg-weak: var(--input-background-fill-hover, var(--input-background-fill));
  font-family: var(--font);
}
"""

_CSS = """
.signavis-root {
  position: relative; width: 100%; overflow: hidden;
  border-radius: var(--block-radius, 0);
}
.signavis-host { width: 100%; }
"""


class SignaVisPlayer(gr.HTML):
    """SignaVis spectrogram player for Gradio Blocks.

    Parameters
    ----------
    value
        Initial value, usually built with :func:`player_value`.
    spectrogram_height
        Initial height of the spectrogram in pixels.
    read_only
        View and listen only: no drawing or editing of labels.
    toolbar
        Toolbar controls to keep (see the player's ``toolbar`` option);
        ``'ultrasound'`` adds listening controls for ultrasonic recordings;
        ``None`` keeps all of them. Defaults to :data:`VIEWER_TOOLBAR`.
    label_table
        Show the detections in a sortable table below the player.
    label_table_columns
        Columns the table starts with; the user can change them in its column
        menu. Defaults to :data:`DETECTION_COLUMNS`.
    label_display
        ``'focus'`` draws only the hovered or selected detection on the
        spectrogram (the label tracks show all of them); ``'boxes'`` draws all;
        ``'lanes'`` draws detections without a frequency range (``freqMin`` /
        ``freqMax``) as stacked strips along the top edge, and shades the time
        span of the hovered or selected one.
    show_confidence
        Show each detection's confidence next to its name.
    gradio_theme
        Take the colours from the Gradio theme instead of the player's own.
    options
        Player constructor options (``viewMode``, ``showOverview``, …), merged
        over :data:`DEFAULT_OPTIONS`.
    """

    EVENTS = ["load"]

    def __init__(
        self,
        value: Optional[dict] = None,
        *,
        spectrogram_height: int = 260,
        read_only: bool = True,
        toolbar: Optional[Iterable[str]] = tuple(VIEWER_TOOLBAR),
        label_table: bool = True,
        label_table_columns: Optional[Iterable[str]] = tuple(DETECTION_COLUMNS),
        label_display: str = "focus",
        show_confidence: bool = False,
        gradio_theme: bool = True,
        options: Optional[Mapping[str, Any]] = None,
        **kwargs,
    ):
        player_options = {
            **DEFAULT_OPTIONS,
            "spectrogramHeight": int(spectrogram_height),
            "readOnly": bool(read_only),
            "labelTable": bool(label_table),
            **(
                {"labelTableColumns": list(label_table_columns)}
                if label_table_columns is not None
                else {}
            ),
            "labelDisplay": label_display,
            "labelConfidence": bool(show_confidence),
            **({"toolbar": list(toolbar)} if toolbar is not None else {}),
            **(options or {}),
        }
        gr.set_static_paths([ASSETS_DIR])
        assets = file_url(ASSETS_DIR).rstrip("/")
        # Every version is served from the same path: the version in the URL makes a
        # webview with a persistent cache (an app window) load the new files after an update.
        v = f"?v={quote(__version__)}"
        head = (
            f'<link rel="stylesheet" href="{assets}/birdnet-player.embed.css{v}">'
            f'<script src="{assets}/wavesurfer.min.js{v}"></script>'
            f'<script src="{assets}/birdnet-player.iife.js{v}"></script>'
            # Gradio pads the container of a gr.HTML; the player spans the full width
            # like the other components.
            "<style>.html-container:has(.signavis-root) { padding: 0; }</style>"
        )
        if gradio_theme:
            head += f"<style>{GRADIO_THEME_CSS}</style>"
        super().__init__(
            value=value,
            html_template=(
                '<div class="signavis-root signavis-embed">'
                '<div class="signavis-host"></div></div>'
            ),
            css_template=_CSS,
            # Baked into the script: a gr.update() of the component replaces its
            # custom props, so options passed as a prop would not survive one.
            js_on_load=_JS_ON_LOAD.replace("__OPTIONS__", json.dumps(player_options)),
            head=head,
            apply_default_css=False,
            **kwargs,
        )

    def postprocess(self, value):
        if isinstance(value, dict) and value.get("src"):
            value = {**value, "src": file_url(str(value["src"]))}
        return super().postprocess(value)

    def api_info(self) -> dict:
        return {"type": "object"}

