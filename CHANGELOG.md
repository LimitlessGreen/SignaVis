# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- **SignaVis server** (`server/`, first version): a coordinator that indexes
  recordings on a file server and queues BirdNET jobs, and workers on any number
  of machines that compute them with the same code and settings as SignaVis Lite.
- **Lite: manage a SignaVis server** (Browse › Add › From a SignaVis server ›
  Manage server). Administrators create projects, add folders after a look at
  what is read from the file names, give people access and decide which job is
  computed first. Projects have members and managers: everyone only sees the
  projects they belong to. After the update, people who had access are members
  of all projects that exist.
- **Lite: connect to a SignaVis server** (Browse › Add). A project of the server is
  copied into the open one and kept up to date; its audio stays there and is
  fetched piece by piece. Run BirdNET lets you choose the server or this
  computer, and Tasks shows what the server is working on. Coordinates,
  elevation and notes of a site changed in Lite are sent to the server.
  Labels stay in your project unless you choose to share them with the others who
  work on it: then everyone sees what the others accept, reject and draw.
- **Lite: page Analyse.** Measurements of all calls in the view (own labels or the
  suggestions of a run) as a table: peak, centre, 5 and 95 % frequency, duration,
  entropy, signal-to-noise ratio, the course of the call and more. With plots per
  species, and activity by hour, day, month or site, also per recorded hour.
  Tables can be saved as CSV, charts as PNG or SVG.
- **Lite: page Soundscape.** Acoustic indices, sound levels, third octaves and a
  long-term spectrum of whole recordings. Levels are relative to full scale
  unless you enter the calibration of your recorder.
- **Lite: page Deliver.** Writes what is in the view into a folder: clips of calls,
  whole recordings or recordings split into pieces (WAV, with filter, level, sample
  rate, file names from a template and GUANO metadata), or tables for Raven,
  Audacity and spreadsheets. Originals are only read, existing files are never
  overwritten.
- **Lite: detectors** for calls BirdNET does not know: by energy in a band, by
  level, or by one call as a template. Finds show over the spectrogram while you
  set them up; run on the view, they can be decided on in Review.
- **Lite: group similar calls, name calls by your labels** (menu Analyse). Groups
  can be named, joined and moved between in Review.
- **Lite: import tables of calls** from Raven, Kaleidoscope, Audacity, BirdNET and
  other CSV files, as your labels or as suggestions for Review (File › Import).
- **Lite: delete a run** with its suggestions (⋯ in Review or Analyse); labels you
  accepted stay. Browse can filter for recordings a run found something in, or
  searched and found nothing.
- **Label table: own fields** as columns. They are imported and exported, too.
- **Call measurements**: lowest, highest, start, end and characteristic frequency,
  slope and turning points.
- **Lite: menu bar inside the window** on Linux and Windows; panels can be closed,
  maximised and kept as named layouts (menu View). The pages are at the bottom.
- **Lite: hear what you decide.** Selecting a tile in Review plays it, Space plays
  or stops, and A / X / U go straight on to the next open one, which plays too.
  Decisions can be typed faster than they are stored; Ctrl Z takes them back one
  by one. "Play on select" switches the automatic part off.
- **Lite: listen in Browse.** Space opens a recording large and plays it, a click
  on the spectrogram plays from there, a picked range plays on its own.

- **Lite: start screen.** With nothing open, Lite shows the ways to begin and what
  was open last (also under Project ▾ › Start screen, or Close project).
- **Lite: from a folder to its recordings in three clicks.** A new project folder
  opens in Browse with what was recognised in it and one button to import; it
  used to end in an empty editor. An empty Browse shows the ways to add
  recordings, the audio files lying in the project folder first.
- **Lite: Review is there from the start**, says what it is for and starts
  BirdNET; the finds appear when the run is done.
- **Lite: hide the side columns** with the two buttons in the top bar, Ctrl B
  (left) and Ctrl Alt B (right). Columns keep their width, also after a restart.
- **A second model for call boxes** (Analyse → Call boxes → Model): SignaVis' own
  call detector next to BirdBox, which stays the default. It is experimental and
  small (2 MB). Each model keeps its own boxes, label set and slider settings;
  Snap to call, grouping and "copy into my labels" use the model picked.

### Changed
- **Lite: the spectrogram gets the room.** Annotate opens with one column on the
  right; analysis, similar sounds and display settings are folded away below it.
  Saved panel layouts start over once.
- **Lite: Annotate opens what is selected.** Pick a recording in Browse, go to
  Annotate, and it is open; without a selection the first one is.
- **Lite: after an analysis the Suggestions come to the front**, not the label
  list; a recording without suggestions offers to run BirdNET right there.
- **Lite: import form.** Result and Import button first; path patterns, profile and
  folders to skip are folded away and open by themselves when files are not
  recognised. "The folder names are the sites" for folders the pattern
  recognition cannot tell. After the import, the recordings are shown.
- **Lite: Browse starts with the spectrogram tiles**; the table is one click away
  and stays if you chose it.
- **Lite: large view in Browse**: the spectrogram takes the whole width, its
  details stand below it.
- **Lite: one toolbar in Browse** instead of two; sites & recorders and checksums
  are under ⋯.
- **Lite: one menu bar** on Linux and Windows: the window's own replaces the
  system's bright strip, the shortcuts stay the same. A folder project no longer
  offers "New session…", which deleted its labels: use Close project.
- **Lite: map.** Dark in the dark theme; without positions it says so instead of
  showing Central Europe.
- **Lite: a quiet start.** No setup wizard, tip of the day, beta notice or update
  dialog over the window any more: author details are asked for before the first
  upload, an update shows as a button in the top bar, the rest is on the start
  screen. Lite starts in the dark theme unless you chose one.
- **Lite: shortcuts belong to the space shown.** In Browse and Review, Space and
  the other editor keys no longer act on the hidden editor.
- **Lite: files are read without being asked** when an import was interrupted;
  durations appear as soon as they are known.

- **Lite: suggestion tiles** look like those in Browse and Review (steady noise
  removed), so the call stands out.
- **Lite: names.** The filter bar is called Filter, the list in Annotate
  Recordings; the status bar no longer shows version and commit (see ? › About).

### Fixed
- **Labels stay with their recording when you switch quickly.** Opening another
  recording while one was still loading could put the labels of the first one in
  the place of those of the second, which were lost; its audio could also appear
  under the wrong name.
- **Fetching Xeno-canto labels keeps what you drew** in the recording meanwhile;
  they used to replace every label in it.
- **Lite: servers and online folders with a certificate of your own institute**
  work over HTTPS: certificate authorities installed on the computer count.
- **Lite: saving in Annotate writes only the labels that changed.** It used to
  replace all labels of a recording, also ones added elsewhere in the meantime.
- **Lite: BirdNET runs again on recordings that moved.** With the location filter,
  results depend on coordinates and week. After either was corrected, a new run
  skipped these recordings as already analysed. Sites & recorders says how many
  there are.
- **Lite: finds of a new run no longer count as accepted** because of labels that
  came from a deleted run. Projects are converted when they are opened.
- **Lite: the number on Review goes away** when there is nothing left to review.
- **Lite: side columns** lost 2 to 3 px on every start.
- **Lite: dialogs in Browse** are no longer covered by the map.
- **Rejected in Review, accepted in Annotate**: a rejected window next to open
  ones of the same species was joined with them and could be accepted along with
  them. It now stands on its own there.
- **Lite: the Undo notice** no longer covers the buttons for the next decision.
- **Lite: checkboxes in Browse** looked ticked when they were not.
- **Project saved over and over**: with a recording open, every save marked the
  project as changed again, so it was written about once a second and showed
  "Unsaved changes…" all the time.
- **Xeno-canto recordings load again in the browser**: the public CORS proxies
  the app relied on are gone or need an account. Downloads now go through our
  own small proxy (`workers/xc-proxy`), which only passes on Xeno-canto audio.
  If a download still fails, the message links to the file.
- **SignaVis Lite downloads Xeno-canto recordings directly** from Xeno-canto;
  the proxy is only used when that fails.
- **Empty spectrogram after an update**: a tab opened before an update could no
  longer load the spectrogram engine. The labeling app now says that a new
  version is available and saves the project before it reloads.
- **Spectrogram settings saved before 1.0**: a fixed contrast in percent was read
  as dB above the noise floor, which hid quiet calls until the site data was
  deleted. It is now automatic again, and the renamed Ember colours are kept.
  Saved settings and presets carry a version from now on.
- **Cached spectrograms of short recordings** carry the engine's format version,
  so a future change to the calculation never shows old results.
- **Overlapping detection windows of different length**: a short window inside a
  longer one of the same species hid the rest of the longer one. It now has its
  own lane. The name of a window also moves into view when you select it.
- **PCEN with a long time constant and a small hop**: the first seconds of a long
  recording looked slightly different in the finest zoom levels.

## [1.4.12] - 2026-12-19

### Fixed
- **Memory of a hidden player**: a player that is not displayed (e.g. on another
  Gradio tab) no longer draws the spectrogram of the whole recording at full
  width, which took hundreds of MB for long recordings (#241).
- **Memory in private windows**: the spectrogram cache of a long recording is
  about 16 times smaller (an hour at 48 kHz: 0.2 instead of 3.5 GB). In private
  windows it is kept in memory, not on disk. The two finest zoom levels are now
  computed when shown; existing caches are rebuilt once.

## [1.4.11] - 2026-12-10

### Fixed
- **Gradio component after an update**: the player's CSS and scripts are loaded
  with the version in the URL, so an app window with a persistent cache (e.g.
  the BirdNET-Analyzer GUI) no longer keeps the previous version's files.

## [1.4.10] - 2026-12-10

### Fixed
- **Overlapping detection windows** (`labelDisplay: 'lanes'`, e.g. BirdNET with
  segment overlap): each window of a species run gets the strip up to the next
  window's start with its own confidence, the part it shares with the window
  before is hatched, and a selected window shows its whole span. Hovering lists
  all windows of the run. Before, later windows showed dark blocks and only the
  first confidence was readable.
- **Memory after switching recordings**: loading a short recording after a long
  one no longer keeps the long one in memory (the hidden detail strip below the
  overview held it).

## [1.4.9] - 2026-12-10

### Fixed
- **Selected detection strips** (`labelDisplay: 'lanes'`): a selected or focused
  strip keeps its confidence fill instead of turning dark, which looked as if
  another strip covered it.

## [1.4.8] - 2026-12-08

### Changed
- **Playback speed**: the slower speeds in the toolbar read 1/2×, 1/4×, … instead
  of ×2, ×4, …, which looked like faster playback.

## [1.4.7] - 2026-12-08

### Added
- **Group strips for crowded detections**: in a read-only player with
  `labelDisplay: 'lanes'`, detections whose names would not fit share one strip
  that names as many species as there is room for. Hovering it lists all of them
  by confidence; clicking a species plays it.
- **Listening controls for ultrasonic recordings** (toolbar item
  `'ultrasound'`): the listening mode with its tuned frequency or divisor, shown
  only for ultrasonic recordings. With `ultrasoundPrompt: false` no dialog asks
  how to listen.
- **`autoFreqToggle` player option**: the Auto button of the frequency zoom
  becomes a switch, and the choice is remembered.
- **Call measurements**: Raven-style values per label in the table and the
  properties, with a call analysis (spectrum, envelope, spectrum slice).
- **`labelTracksMaxHeight` player option**: above this height (px) the label
  tracks below the overview scroll instead of making the player taller; the
  row of the selected label scrolls into view.

### Fixed
- **Memory of a removed player**: a destroyed player kept its recording in
  memory, and a Gradio player taken out of the page was never destroyed.
- **Label tracks** are readable in the light theme, and overlapping detections
  of one species share a lane in read-only players.
- **Numbers in the spectrogram are readable**: the times stand at the bottom,
  clear of the detection lanes, in white with a dark outline and tick marks on
  every colour scheme; the frequency numbers are larger and in full text contrast.
- **Decoded copy of long FLAC/MP3 recordings** stayed in the browser storage
  for up to a day, outside the 1 GiB cache cap. It is now removed as soon as
  the spectrogram is complete.

## [1.4.6] - 2026-12-02

### Added
- **`showLabelOverview` player option**: `false` hides the label section
  below the overview (label tracks and the built-in table) while the overview
  navigator stays visible. Host apps such as the BirdNET-Analyzer can switch
  the label tracks off in code.

## [1.4.5] - 2026-12-02

### Added
- **Work-in-progress notice in SignaVis Lite**: on start, the desktop app says
  that it is still under development and not production-ready, asks to keep
  backups of labels and links to GitHub issues and the Telegram group.
  Dismissing it hides it until the next update.
- **"Highlight calls" colour scheme**: calls stand out in a chosen colour
  above an adjustable threshold, with a configurable background; also on the
  phone.

## [1.4.4] - 2026-11-28

### Added
- **New brand mark**: app icons, favicons, the topbar logo and the About
  dialog use the new SignaVis mark; the website derives its Material 3
  colours from the brand palette. Optional amber accent theme
  (Display → Accent colour, dark mode).
- **Community on Telegram** (<https://t.me/SignaVis>): linked from the help
  menu, the About dialog, the website and the README. The labeling app shows
  a one-time hint from the second start on; closing it hides it for good.

### Fixed
- **WAV files with a `bext`/`JUNK`/`LIST` chunk before `fmt `** (common on
  field recorders, e.g. Xeno-canto XC1197283) failed to load with
  "The hardware sample rate provided … is outside the range". The sample
  rate is now read from the `fmt ` chunk, and an implausible value falls
  back to the default AudioContext rate instead of aborting the load.

## [1.4.3] - 2026-11-24

### Fixed
- **SignaVis Lite: updating a .deb install** failed with "invalid updater
  binary format" (the updater downloaded the AppImage). The release now
  publishes the .deb signature and lists the .deb for .deb installs.

## [1.4.2] - 2026-11-24

### Added
- **Waveform scale** (Settings → Waveform): linear or dB (a mirrored loudness
  envelope in dBFS with a selectable range), height fitted to the peak or full
  scale (±1 / 0 dBFS, comparable between files); also in the overview strip.
  Player API: `waveformDisplay` option, `setWaveformDisplay()`,
  `waveformDisplay` and the `waveformdisplaychange` event.
- **RMS** body inside the min/max outline of the waveform (can be turned off).
- **Waveform band** (Settings → Waveform → Band → Visible band): the waveform
  and the overview strip are filtered (4th-order Butterworth) to the frequency
  range the spectrogram shows, so calls stand out from wind and traffic
  rumble; zoom the frequency axis to pick the band. Clipping is still judged
  on the unfiltered signal. The filter is loaded only when the band is on.
- **Clipping** marked red in the waveform and the overview strip; a badge
  shows the file's peak in dBFS.
- **Channel selection**: also under Settings → Display. Player API: `channel`
  option, `setChannel()`, `getChannel()` and the `channelselectionchange` event.
- Labels remember the **channel** they were made on (drawn, stamped, pasted,
  BirdNET, BirdBox); labels on the mix or on mono recordings carry none. The
  Raven export writes it to the Channel column (1-based), the JSON exports as
  `channel` (0-based); the label table has an optional "Ch" column.
- Player options for host apps (used by the BirdNET-Analyzer GUI):
  `locale` (German translation, loaded on demand; English otherwise),
  `spectrogramSettings` / `setSpectrogramSettings()` (colour map, FFT size,
  overlap, oversampling, scale and contrast range set by the host; colour
  changes only recolour), `autoFreqView` / `setAutoFreqView()` and
  `playOnLabelClick`. New colour map **jet**.
- Read-only lanes: hovering the spectrogram below a strip highlights its
  label, a click plays it.
- Gradio wrapper: `player_value(spectrogram=…, auto_freq_view=…)`; the player
  sends `signavis-timeupdate` so the host can mark the table row being played.

### Changed
- **Lanes** are calm again: framed strips in the species colour with a
  confidence fill; no dashes, dot or bar meter. Label colours come from a
  palette with clearly distinct neighbours. Tooltip says `[read-only]`.

### Fixed
- Playback starts without the output start-up delay and resumes where it was
  paused (Chromium jumped ~0.3 s ahead); smoother playhead without run-up,
  stop and leap.
- Gradio wrapper: ▶ in the table selects the detection and plays it.
- Log frequency scale: no empty strip below 32.7 Hz.
- The spectrogram no longer grows for one frame and shrinks after loading.
- Amplitude axis: round values at their true positions, as many as fit; the
  old labels were rounded differently (0.01 at the top over 0.006 at half).
  Positive samples are drawn upwards (they were drawn downwards).

## [1.4.1] - 2026-11-23

### Changed
- **Labels** look the same in spectrogram, waveform and phone viewer: frame
  only, no fill; name, buttons and dimensions outside the box. Colour shows
  the species or set, the stroke shows the origin (own, detector, similar
  call, imported), the weight shows the state (hover, playing, selected).
- **Frequency axis**: Audacity-style ruler with as many labels as the axis
  height allows, round values on mel/log axes, minor ticks, `kHz` once at
  the top; finer steps when zoomed into a frequency range.
- **Adopting a detection** (✓) converts it into a label instead of copying
  it, so an adopted call no longer shows twice; deleting the label or undo
  brings the detection back. Labels without frequency bounds (BirdNET
  windows) can be fitted to the call.

### Fixed
- Accept/reject buttons are back on lane strips and stay in view on strips
  that run past the right edge.
- The on-disk spectrogram cache of long recordings (OPFS, about 60 MB per
  minute of audio) no longer grows without bound: whenever a recording is
  opened, the least recently used stores are removed until all together fit
  1 GiB. The open recording's store stays even if it alone is larger, and
  stores still open in another page are skipped. New player option
  `spectrogramCacheMaxBytes` (`0` = no disk cache).

## [1.4.0] - 2026-11-22

### Added
- **Channel selection** for multichannel recordings: a picker in the status
  bar (Mix / L / R / Ch n), shown only for multichannel files. Spectrogram,
  waveform and the analyses (BirdNET, BirdBox, SNR, snap, similar calls) use
  the selected channel or the mix; playback keeps all channels. Default: mix,
  remembered between sessions.
- Properties: **Light** section for recordings with location and date — sun
  altitude over the day with twilight phases and day length over the year,
  as charts or as dials.
- Phone UI: **Details** screen with the recording's properties; BirdNET model
  and BirdBox settings in Analyse; Xeno-canto API key in Settings.
- Player: `defaultPreset` option and a *Classic small* preset; the view mode
  can be switched at runtime (a hidden spectrogram is not computed).

### Changed
- **Long recordings (1–3 h)**: audio is decoded in slices, spectrogram and
  waveform peaks are computed in blocks and off the main thread. 180 min
  recordings: peak memory about 7 GB → 2.7 GB, longest main-thread task up
  to 7.8 s → about 0.3 s; 120 and 180 min recordings now load at all.
- Many labels: only labels near the view are drawn (3000 labels: 99k → 9k
  DOM nodes); faster drag preview and label list.
- Keyboard: player shortcuts also work while a dropdown, button or slider has
  focus; all shortcuts go through one dispatcher (review, label, player, app).
- The playhead wins over the label tools (wider grab area); the player and the
  label layers run one interaction at a time.

### Fixed
- `npm i signavis` failed: the package ran a postinstall script it does not
  ship.
- Times just below a full minute showed as `00:60.0`.
- Bandpass and detector playback did not move the label highlight and table.
- 180 min MP3/FLAC files failed to load in incognito windows (no storage
  quota); whole-file spectrograms over 1 GiB are now skipped with a note.
- The labeling app no longer flashes unstyled markup while it starts.
- Analyzer embedding: labels are kept when a value carries no detections; the
  loading overlay ends when the spectrogram is hidden.

## [1.3.2] - 2026-11-19

### Fixed
- SignaVis Lite AppImage: Xeno-canto recordings (and other compressed audio)
  no longer hang at "Decoding". The AppImage now ships its own GStreamer
  plugins instead of relying on the host's, which may not match.

## [1.3.1] - 2026-11-19

Same features as 1.3.0, which was tagged but not published on GitHub because
the Windows SignaVis Lite build failed.

### Fixed
- Windows SignaVis Lite installers build again and ship `DirectML.dll`.

## [1.3.0] - 2026-11-18

### Added
- Labeling app: **BirdBox call boxes** (Analyse → Call boxes) draw a
  time/frequency box around every bird call; detection streams while it runs.
- **Similar calls**: after one label, SignaVis suggests the repeats of that
  call (also in other recordings) for a quick accept/reject review; the search
  runs off the main thread. In SignaVis Lite, Perch 2 embeddings pick them.
- **Label template**: species + tags for new labels; accepting a detection
  takes over its BirdBox box; Snap uses BirdBox only around the click.
- **Species lists** (new Species tab): own lists that limit BirdNET analysis,
  like BirdNET-Analyzer's `--slist`.
- **AnuraPAM** model preset (BirdNET V2.4 + 14 European anurans).
- Phone UI (≤ 600 px or touch landscape) with Recordings · Review · Live ·
  Species, review queue and live detection.
- Onboarding wizard on first run; help popover with search; rewarding sponsor
  card.

### Changed
- Species taxonomy follows **BirdNET+ V3.0** (about 1,900 more classes: frogs,
  insects, mammals …), is built from the BirdNET species API, and species
  images come from that API.
- Species search shows grouped results (recent, this project, taxonomy) with
  ranking by location and short codes.
- Overview strip: clearer visible-range window and a detail strip for long
  recordings.
- Redesigned Analyse, Upload, Project and Audio tabs; modern app dialogs with
  a filled primary button; selects drawn by the app (readable with any GTK
  theme in SignaVis Lite on Linux).
- SignaVis Lite: no browser wording for the default project.
- Faster label rendering (keyed updates) and a restructured labeling app
  (label store, commands, feature modules).
- `onnxruntime-web` 1.31.1.

### Fixed
- Taxonomy 404 on GitHub Pages; two wrong Xeno-canto names in the taxonomy.
- Full-band labels are no longer band-filtered on playback.
- Waveform-track edits and Escape in the label editor.
- The BirdNET model picker no longer overlaps long model names.

## [1.2.0] - 2026-11-16

### Added
- `overviewMode: 'spectrogram'` (and `player.setOverviewMode()`): the overview
  strip shows the whole recording as a spectrogram, max-pooled so short calls
  stay visible; the waveform stands in while the spectrogram is computed.
  The labeling app offers the choice under Display → Overview.
- Recording start time from AudioMoth, GUANO, BWF `bext` and WAV INFO metadata
  or a date and time in the file name (adapted from the BirdNET website demo,
  MIT): shown in the status bar, `player.recordingStart`,
  `player.clockTimeAt(seconds)`, and Raven selection tables get
  Begin Date / Begin Clock Time / End Clock Time.
- Microphone recording: `player.startRecording()` / `stopRecording()` show a
  live spectrogram that flies in from the right while recording, then load
  the recording (a WAV with its start time in the INFO chunk). Events
  `recordingstart`, `recordingcomplete`, `recordingstop`. The labeling app
  adds "Record from microphone" under Add recordings.

### Changed
- npm package: much smaller. The library build is minified, the aw-dsp WASM
  ships once as `dist/aw_dsp_wasm_bg.wasm` (loaded on demand, next to the
  bundle; override with `globalThis.SIGNAVIS_WASM_URL`) instead of being
  inlined three times, and the BirdNET models are no longer part of the
  package.

### Removed
- The `signavis/models/birdnet-v2.4` export. Pass `BIRDNET_V24_MODEL_URL`
  (now exported, GitHub Pages) or a URL you host the model at to
  `BirdNETInference.load({ modelUrl })` instead.

## [1.1.3] - 2026-11-14

### Added
- Label confidence as a meter: lane strips fill their bottom edge, boxes get
  a mini bar next to the number, tinted from red (low) to green (high).
- Labeling app: BirdNET detections are drawn as lanes; a new
  "Automatic behaviour" settings section switches auto contrast, the
  frequency zoom fit, normalized playback, the ultrasound prompt, opening the
  label list after a BirdNET run and the confidence display.
- Desktop app: sound events without frequency range are shown as lanes with
  their confidence.

### Fixed
- Reading a label's name back (loupe window) no longer includes its confidence.

## [1.1.2] - 2026-11-14

### Added
- Label display `'lanes'`: labels without frequency bounds as stacked strips
  along the top of the spectrogram; the selected one shades its time span.
- `labelConfidence` option shows the confidence next to label names
  (`player_value(show_confidence=...)` in `signavis.gradio`).
- Toolbar items `'contrast'` (floor/range sliders and Auto Contrast),
  `'play'` and `'seek'` (split from `'transport'`).
- Download and decode progress while loading audio from a URL.
- `signavis.gradio`: `GRADIO_THEME_CSS` makes the player follow the Gradio
  theme; `player_value(select=..., play=False, select_id=...)` selects a
  detection without playing it.

### Fixed
- Gradio: the player follows Gradio's dark mode and spans the full width.
- A spectrogram resized taller fills its pane when the host sets no height.

## [1.1.1] - 2026-11-14

### Fixed
- Linux desktop bundles (SignaVis Lite AppImage/deb and the full desktop
  AppImage) are built on Ubuntu 22.04 again. The 1.1.0 bundles were built on
  Ubuntu 26 and failed to start on older systems (`GLIBC_2.43 not found`).
- `scripts/check-version-sync.sh` uses `python3` when `python` is missing.

## [1.1.0] - 2026-11-14

### Added
- **SignaVis Lite**: the labeling app as a lightweight desktop app for
  Windows, macOS and Linux (`src-tauri-lite/`). Native project folders and a
  default project on disk, local audio opened by path (reopens after a
  restart), exports through a save dialog, species images and the BirdNET
  model loaded on demand (optional offline download), native menu with
  Open Recent, remembered window state, close guard.
- `signavis://open?xc=…&lang=…` deep links, single instance and
  "Open with" for audio files.
- Web app: "Open in app" hands the current recording over to SignaVis Lite,
  with an opt-in to always open links in the app.
- Self-update for SignaVis Lite over GitHub Releases; Lite installers and
  `latest.json` are attached to releases (installers are unsigned, see
  `docs/signavis-lite.md`).
- Microsoft Store (MSIX) package, privacy policy and Store screenshots.

### Fixed
- Xeno-canto recording search uses API v3 (v2 was retired and returned 404).

## [1.0.5] - 2026-11-05

### Fixed
- Show the visible spectrogram sooner for long recordings while building the full pyramid in the background.
- Reduce peak memory used by spectrogram workers and cache maintenance.
- Cap preview tile requests when zoomed out.
- Sample preview contrast statistics across the whole recording.

### Changed
- `scripts/release.sh` also refuses to release when `main` is behind `origin/main`.

## [1.0.4] - 2026-11-05

### Added
- `signavis.gradio.SignaVisPlayer`: the player as a native Gradio 6
  component (`gr.HTML` subclass). Assets, including WaveSurfer, are served
  from the Python package, so it works offline; audio is streamed by URL
  instead of being base64-inlined. Detections are drawn as read-only labels
  and a `select` value scrolls to and plays a span. Built for the
  BirdNET-Analyzer GUI.
- Player options `toolbar` (keep only the listed controls), `labelDisplay: 'focus'`
  (draw only the hovered/selected label on the spectrogram) and `labelTable` /
  `labelTableColumns` (built-in sortable label table). `SignaVisPlayer` uses
  them by default for a compact detection viewer.
- Embedded players (Gradio) load a stylesheet scoped to the player root, so
  host page styles and the player no longer affect each other.
- XC sets record the exact build in `annotation_software_name_and_version`
  (`SignaVis 1.0.4`, or `SignaVis 1.0.4+<commit>` for unreleased builds).

### Changed
- Release tooling: `scripts/release.sh` refuses to tag off `main`, with a dirty
  tree or without a CHANGELOG section, and runs typecheck and tests first.
- The Python package is now dual-licensed: MIT or AGPL-3.0, at your choice.

## [1.0.3] - 2026-11-04

### Changed
- Slimmed down README.md: moved the Player Options table and framework
  integration examples to the docs site (docs/usage/), consolidated the
  release workflow into DEVELOPER.md, and added a dedicated
  CONTRIBUTING.md.

### Added
- CITATION.cff so GitHub shows a "Cite this repository" button; added a
  Citation section with a Zenodo DOI badge to README.md.
- Citation info (CITATION.cff link, DOI badge, BibTeX) in the labeling
  app's "?" help menu (About panel).

## [1.0.2] - 2026-11-02


### Added
- Open Graph / Twitter preview image (1200x630) for shared links to the
  labeling app and the GitHub Pages start page.

## [1.0.1] - 2026-11-02

### Added
- Privacy policy in the "?" help menu of the labeling app (hosting, local
  processing, analytics, third-party services, GDPR rights).
- Cookieless, self-hosted Umami analytics for the web version (respects
  "Do Not Track"; not loaded in the desktop app).
- SEO: page description, canonical URL, Open Graph / Twitter tags and
  schema.org metadata; improved GitHub Pages start page, sitemap.xml,
  robots.txt and Google Search Console verification.

## [1.0.0] - 2026-11-02

First stable release. The static labeling app (GitHub Pages) and the `signavis`
npm / PyPI packages are considered production-ready; the Tauri desktop app is
still a preview.

### Highlights
- **New spectrogram engine** — all spectrograms are computed in Rust (`aw_dsp`,
  WebAssembly in the browser) and rendered on the GPU straight from dB data,
  including PCEN, magnitude and phase. Tiled pyramid for long recordings; the
  old JS DSP engine and the v1 engine are gone.
- **Labeling workflow for Xeno-canto** — labels are uploaded as Annota-JSON
  sets: upload assistant with a live checklist, label metadata from the XC
  value lists, recording context and map, selectable live / test server,
  import of XC "Download set" files, uploads kept as snapshots.
- **Project folders** — projects live in the browser (OPFS) or in a local
  folder via the File System Access API (`signavis-project/1` format), with a
  persistent XC audio cache and Raven export.
- **Unified explorer** — local files and Xeno-canto recordings in one folder
  tree; own labels in layers, imported sets shown as read-only layers that can
  be copied to your own labels.
- **Label table** — below the overview a "Tracks | Table" tab strip switches
  to a Raven-like table of all labels (own, BirdNET, XC): source filters,
  text filter, "In view", follow playhead, sortable and resizable columns,
  spreadsheet-style inline editing (multi-row edits, live box updates) and
  export of the shown rows as CSV, Raven, Audacity, Sonic Visualiser or JSON.
- **Full Annota field support** — remarks, animal seen, playback used, overlap,
  collection date / specimen and temperature are editable per label (table,
  properties panel), imported from XC and uploaded; yes/no fields are
  checkboxes with a reset to "not specified"; the computed SNR of each box is stored
  and uploaded as `signal_noise_ratio`.
- **Snap to call** — box a call from a single click.
- **Zoom box and edit loupe** — drag a field to zoom time and frequency onto
  it; a magnified view (with its own fine STFT) follows the cursor while moving
  or resizing labels; Shift for fine 1/4-speed dragging.
- **Reference calls** — dockable side-by-side comparison with XC references on
  the same time scale, filter chips, pinned references, GBIF species info.
- **Bat recordings** — time expansion, heterodyne (carrier tunable on the
  spectrogram), frequency division and real-time pitch shift; bat recordings
  are detected on load and a popup offers the modes with a preview.
- **Labels tab** — source → species → label tree with playback per segment.

### Added
- Spectrogram presets with *Classic* as default plus a spectrolipi preset;
  colour schemes W/B (inverse) and SpectroFlare; auto contrast from the visible
  spectrogram; auto vertical zoom to the active frequency band on load.
- Zoom widget with separate time / frequency halves, visible span and an Auto
  button; maximum zoom raised from 450 to 2000 px/s.
- Expert mode in the display panel hides advanced spectrogram settings.
- Smooth playhead follow with look-ahead; de-jittered playback position.
- Long MP3 recordings load via chunked decoding.
- Recording quality shown as an A–E traffic light; mini map in Properties.
- Time axis shows m:ss / h:mm:ss from one minute on.
- In-app dialogs replace browser `alert` / `confirm` / `prompt`.
- `tools/demo-gifs/` — scripted Playwright recordings of the demo GIFs.

### Changed
- Left sidebar reorganised into Project · Labels · Analysis · Upload; neutral
  surfaces, button tiers and clearer section headers throughout.
- Xeno-canto ids are always stored with prefix (`XC123`).
- BirdNET detections can no longer be uploaded to Xeno-canto, only own labels.
- Licence is sent with version (CC-BY-NC-SA-4.0).
- npm package no longer ships `docs/img/`; demo GIFs are attached to the
  GitHub release instead. `@tauri-apps/plugin-dialog` is now a dev dependency.
- Release notes are taken from this changelog.

### Fixed
- Scrolling, zooming and overview dragging stay at frame rate (channel-data
  cache, no per-frame `getChannelData`).
- Time-expanded segment playback no longer ends early.
- Stale view and overview window after container resize.
- Spectrogram coordinate mapping offset by the scrollbar height.
- Waveform label dragging no longer stops when the cursor leaves the area.
- Desktop: local recordings load through the asset protocol.

## [0.7.6] - 2026-05-11

### Added
- SNR computation in the Properties panel.
- Tauri 2 desktop app with installers (AppImage, MSI, DMG) built in CI;
  optional local gRPC analysis backend with HTTP passthrough (preview).
- Multi-user platform scaffold (auth/RBAC, jobs API, worker queue) for
  testing (preview).

### Changed
- Rebranded from Audio-Workbench to **SignaVis**.
- Demo libraries migrated from `demo/lib/*.js` to TypeScript in `src/`;
  PlayerState split into dedicated controllers.

### Fixed
- Release and version-sync scripts cover the Tauri files.

## [0.6.0] - 2026-04-27

### Added
- Reference view and initial tiling support.
- MkDocs documentation site.

### Changed
- Types are generated from TypeScript; tests run with Node's strip-types.

### Fixed
- Bulk rename applies tags to all selected labels; properties panel refreshes
  after inline edits.

## [0.5.0] - 2026-04-20

### Added
- IndexedDB-backed spectrogram cache.
- Read-only / AI annotations, annotator profile, recording manager and explorer.
- Geo map modal; BirdNET area-model infobox; context menu.
- Demo footer with deployed version.

### Fixed
- Duplicate XC annotations on save and export.
- Session set id restored on reload.

## [0.4.0] - 2026-04-17

### Added
- Multi-select bulk actions for labels with spectrogram selection sync.
- ModalManager and daily tips.
- Accordion label list.

### Changed
- AudioEngine introduced; PlayerState migrated to it.
- npm publishing via OIDC trusted publishing.

## [0.3.0] - 2026-04-09

### Added
- **Vertical frequency zoom** — Shift+Wheel on spectrogram, dedicated V-slider,
  draggable frequency scrollbar, left-drag on freq axis for panning.
- **Suggestion labels** — BirdNET detections rendered with diagonal-stripe
  "construction fence" border; accept (✓) promotes to manual, discard (✕) removes.
- **Xeno-canto loading UX** — no-key modal with inline key input, topbar API key
  indicator, auto re-import on key change, URL sync.
- **Right sidebar** — collapsible spectrogram settings panel and properties panel
  (pin or hover for label detail inspection with inline editing).
- **Overview label tracks** — grouped by origin with color-coded bars.
- **Label sidebar** — hierarchical grouping by origin → species with sticky headers,
  inline editing, tag badges, confidence scores.
- **Annotation action toolbar** — draw-mode toggle, copy/paste, undo/redo buttons.
- **Language selector** moved to top bar for quick taxonomy language switching.
- **Toolbar wrapping** — toolbar now wraps to two rows instead of hiding controls
  behind a "More" button.

### Fixed
- **Label positions on window resize / monitor change** — spectrogram now redraws
  in the resize handler, keeping CoordinateSystem and annotation overlay in sync.
- **Label horizontal jitter on zoom slider** — `zoomchange` event deferred until
  canvas dimensions and coords are actually updated.
- **Middle-mouse vertical drag inversion** — corrected sign in `_updateViewportPan()`.
- **Freq axis left-drag** — new vertical panning when already vertically zoomed.

### Changed
- Time axis zoom capped at 450 px/s (was 600) for better performance.
- Preset manager redesigned from modal to inline panel.
- Generic tags system for label metadata.
- Lucide icons throughout the UI.

## [0.2.0] - 2026-03-25

### Added
- **CoordinateSystem** — single source of truth for all time↔pixel, frequency↔pixel,
  frequency↔bin, frame and client→canvas coordinate mappings (`src/coordinateSystem.js`).
- **Crosshair overlay** with toggleable time/frequency/amplitude readout on the spectrogram.
- **Non-blocking recomputing overlay** shown during spectrogram recalculation.
- **`computeTime` event** emitted after the DSP pipeline completes, reporting duration.
- **Event filter panel** in Storybook event monitor (toggleable per event type).
- **Subtle pause icon on hover** in compact/hero transport overlay while playing.
- **Extensibility API** — window functions, DSP profiles, overlap zones, toolbar groups.
- **Slide-out settings panel** replacing the old toolbar settings groups.
- **Presets + direct DSP parameters** replacing the former Mode dropdown; PCEN is now
  independently toggleable.
- **Label drag uses pixel-space deltas** for perceptually linear feel on mel scale.
- **InteractionState FSM** (`src/interactionState.js`) replacing scattered interaction flags.
- **TypeScript `checkJs`** — zero errors across all source files.
- **Dependabot** for automated dependency updates.
- **GitHub Pages CI** for demo deployment.
- **110 tests** (up from 25) — coordinate-system (44), spectrogram pipeline (20),
  transport/player state, DSP, and more.

### Fixed
- **Playhead position in waveform-only hero mode** — `_updatePlayhead()` used
  `spectrogramCanvas.width` (default 300 px) instead of `coords.timeToScrollX()`.
- **Stale CoordinateSystem after zoom** — `_updateCoords()` now called when
  `pixelsPerSecond` changes.
- **All scroll↔time math** routed through `CoordinateSystem` (5 inline calculations removed).
- **Click-to-seek in hero/transport-overlay** now uses `scrollWidth` and auto-fit-view.
- **Auto-fit-on-ready removed** in transport-overlay — restores scrolling in compact views.
- **Mel filterbank power-normalisation** (rows sum to 1) and PCEN epsilon set to 1 × 10⁻¹⁰.
- **`detectMaxFrequency`** uses 95th-percentile energy; dynamic worker timeout.
- **Spectrogram shadow artifacts** in `buildSpectrogramGrayscale` eliminated.
- **Mel-aware frequency↔pixel mapping** for frequency labels, annotation boxes and axis.
- **Crosshair coordinate mapping** corrected for overlay, readout and mel bins.
- **Three spectrogram math bugs** fixed; PCEN constant hoisted.
- **Native sample rate preserved** with dynamic max-frequency options.

### Changed
- `_clientXToTime()` delegates to `coords.scrollXToTime()` — DOM-independent and testable.
- `spectrogramMode` removed — Perch / Classic are pure presets only.
- Deprecated `ui.js` and legacy `buildSpectrogramBaseImage` wrapper removed.
- README rewritten in English, converted to AsciiDoc with TOC and feature list.
- Storybook redesigned with global file loading.
- Vite updated from 7.3.1 to 8.0.2; `actions/checkout` 4→6, `actions/setup-node` 4→6,
  `actions/setup-python` 5→6.
- Build artifacts removed from version control.

## [0.1.0] - 2026-02-19

### Added
- **External spectrogram injection API** — two new modes:
  - `setSpectrogramData(data, nFrames, nMels, opts)` — inject raw Float32 spectrogram
    data (or base64-encoded). The player applies its own colorization pipeline.
  - `setSpectrogramImage(image, opts)` — inject a pre-rendered spectrogram image
    (data-URL, URL, HTMLImageElement, or HTMLCanvasElement). Bypasses all DSP.
  - `clearExternalSpectrogram()` — re-enables auto-compute from audio.
- **Python wrapper: `spectrogram_data` / `spectrogram_image` params** on
  `render_daw_player()` — pass pre-computed spectrograms from Python directly.
- **Python `_coerce_image_to_png_bytes()`** — accepts `matplotlib.figure.Figure`,
  `PIL.Image.Image`, `numpy.ndarray` (uint8), `io.BytesIO`, and raw `bytes`.
  Drop-in replacement for BirdNET-Analyzer's matplotlib spectrogram displays.
- **Python wrapper unit tests** (`python-wrapper/tests/test_renderer.py`).

### Fixed
- `detectMaxFrequency()` now correctly uses linear bin→Hz mapping in Classic
  mode (was using Mel mapping, yielding wrong frequencies).
- Mel filterbank now receives power spectrum (mag²) instead of magnitude,
  matching PCEN's expectation.
- FFT twiddle factors (cos/sin) are precomputed and cached per FFT size,
  reducing repeated trigonometric calls.
- Progressive PCEN smooth-state accumulator is now carried across chunk
  boundaries, eliminating discontinuity artifacts.

## [0.0.9] - 2026-02-19

### Added
- **Classic spectrogram mode** (XC-style): Linear frequency axis, power→dB scaling,
  Xeno-Canto warm-body color palette. Selectable via Mode dropdown.
- **Vite build system**: Library mode producing ESM + IIFE + CSS with sourcemaps.
  IIFE build has Web Worker inlined; ESM references separate worker file.
- **`src/dsp.js`**: Single source of truth for all DSP functions (FFT, Mel scale,
  filterbank, `computeSpectrogram`). Replaces 3× duplicated code.
- **`src/spectrogram.worker.js`**: Proper module worker importing from `dsp.js`.
- **24 new tests** (25 total): DSP functions, spectrogram utilities, transport state.
- **Vite dev mode**: `npm run dev` with HMR, root `index.html` for ESM development.
- **`REFACTORING.md`**: Architecture documentation and future decomposition plan.

### Changed
- CSS scoped to `.daw-shell *` — no more global `*{}` or `body{}` resets that
  break host pages.
- All template `id="..."` replaced with `data-aw="..."` data attributes —
  multiple player instances on the same page no longer conflict.
- CSS `#id` selectors replaced with `[data-aw]` attribute selectors.
- `spectrogram.js` reduced from 1177 to ~760 lines (DSP code + cache removed).
- `_generateSpectrogram()` always computes fresh — no stale cached data.
- Bundle size reduced: ESM 200 KB, IIFE 216 KB (down from 223 KB).

### Removed
- **IndexedDB spectrogram cache**: Removed all cache logic (`openSpectrogramCacheDb`,
  `getSpectrogramCacheEntry`, `putSpectrogramCacheEntry`, `buildSpectrogramCacheKey`,
  `sha256ArrayBuffer`). Was causing stale/incorrect spectrograms.

## [0.0.1] - 2026-02-18
- Initial standalone packaging of SignaVis Player library.
- Added npm package metadata and exports for ESM, IIFE, and CSS.
- Added TypeScript definitions in `types/index.d.ts`.
- Added interactive demo in `demo/index.html`.
- Added Python wrapper skeleton for Streamlit/HTML embedding.
- Added CI workflow and publish helper scripts.
