//! BirdNET+ V3.0 (ONNX, BirdNET Live layout) native.
//!
//! Mirrors the web worker in `src/infrastructure/birdnetInference.ts` so a run in the
//! task queue gives the same detections as a run in the editor:
//! - `model_config.json` names the files; labels CSV (idx;birdnet_id;sci;common;class)
//! - optional score blacklist: score × multiplier per common name
//! - 3 s windows at 32 kHz, step = 3 s − overlap, last window zero-padded
//! - geo model: (lat, lon, week 1–48) → probability; no date = max over all weeks;
//!   classes without a geo output (non-animal sounds) get 1
//! - a prediction counts above 0.01, then `min_confidence` and `geo_threshold`.
//! Resampling: polyphase (aw-embed) instead of the browser's OfflineAudioContext. On the same
//! PCM both give the same scores; on 48 kHz files the polyphase scores stay within 0.015 of a
//! soxr-VHQ reference, the browser's within 0.23 (lab: plans/phase4-runs-review-plan.md, 27.11.).

pub mod stream;

use serde::Deserialize;
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub use aw_embed::{read_wav_mono, resample_poly};

pub type Error = Box<dyn std::error::Error + Send + Sync>;

pub const SAMPLE_RATE: u32 = 32_000;
pub const WINDOW_S: f64 = 3.0;
pub const WINDOW: usize = 96_000;
/// The worker drops scores at or below this before any threshold.
pub const FLOOR: f32 = 0.01;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config { audio_model: AudioModel, geo_model: Option<GeoModel> }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AudioModel {
    name: String, version: String,
    audio: AudioSpec, onnx: OnnxSpec, labels: LabelsSpec,
    score_blacklist_file: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AudioSpec { sample_rate: u32 }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OnnxSpec { model_file: String, input_name: String, output_names: OutputNames }
#[derive(Deserialize)]
struct OutputNames { predictions: String }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LabelsSpec { file: String, delimiter: Option<String>, has_header: Option<bool>, columns: Columns }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Columns { index: String, birdnet_id: String, scientific_name: String, common_name: String }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeoModel { version: String, model_file: String, labels_file: String, input_name: String, output_name: String }

#[derive(Clone, Debug, PartialEq)]
pub struct Label { pub scientific: String, pub common: String, pub birdnet_id: String, geo_ix: Option<usize> }

#[derive(Clone, Debug)]
pub struct Detection {
    pub start: f64, pub end: f64,
    /// Class index into `labels()`.
    pub class: usize,
    pub confidence: f32,
    pub geoscore: f32,
}

#[derive(Clone, Debug)]
pub struct Options {
    /// Seconds (0 … 2.5).
    pub overlap: f64,
    pub min_confidence: f32,
    /// 0 = off.
    pub geo_threshold: f32,
    /// Windows per ONNX call.
    pub batch: usize,
}
impl Default for Options {
    fn default() -> Self { Self { overlap: 0.0, min_confidence: 0.25, geo_threshold: 0.0, batch: 8 } }
}

pub struct BirdNet {
    audio: ort::session::Session,
    geo: Option<ort::session::Session>,
    input: String, output: String,
    geo_io: Option<(String, String)>,
    labels: Vec<Label>,
    multipliers: Option<Vec<f32>>,
    /// Model identity for runs: "<name> <version>[ + geo <version>]".
    pub model_id: String,
}

fn parse_rows(text: &str, delim: char) -> Vec<Vec<String>> {
    text.replace('\r', "").split('\n').filter(|l| !l.is_empty())
        .map(|l| l.split(delim).map(str::to_string).collect()).collect()
}

/// BirdNET+ geo week: 4 per month, 1–48 (`month` 1–12, `day` 1–31).
pub fn geo_week(month: u32, day: u32) -> u32 {
    (month - 1) * 4 + ((day.saturating_sub(1)) / 7).min(3) + 1
}

/// Geo week of a recording: its local calendar day (`offset_min` = local clock − UTC).
pub fn geo_week_at(start_ms: i64, offset_min: i64) -> u32 {
    let days = (start_ms + offset_min * 60_000).div_euclid(86_400_000);
    // civil from days (H. Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    geo_week(m, d)
}

/// Window starts (samples) for `len` samples, as the worker's `analyze`.
pub fn window_starts(len: usize, overlap_s: f64) -> Vec<usize> {
    let step = WINDOW - (overlap_s * SAMPLE_RATE as f64).round() as usize;
    let n = if len <= WINDOW { 1 } else { (len - WINDOW).div_ceil(step) + 1 };
    (0..n).map(|i| i * step).collect()
}

impl BirdNet {
    /// `dir` holds `model_config.json` and the files it names.
    pub fn load(dir: impl AsRef<Path>, threads: usize) -> Result<Self, Error> {
        let dir: PathBuf = dir.as_ref().into();
        let cfg: Config = serde_json::from_slice(&std::fs::read(dir.join("model_config.json"))?)?;
        let am = &cfg.audio_model;
        if am.audio.sample_rate != SAMPLE_RATE {
            return Err(format!("unsupported sample rate {}", am.audio.sample_rate).into());
        }
        // labels
        let lc = &am.labels;
        let delim = lc.delimiter.as_deref().and_then(|d| d.chars().next()).unwrap_or(';');
        let mut rows = parse_rows(&std::fs::read_to_string(dir.join(&lc.file))?, delim);
        let header = if lc.has_header != Some(false) && !rows.is_empty() { Some(rows.remove(0)) } else { None };
        let col = |name: &str, fb: usize| header.as_ref().and_then(|h| h.iter().position(|c| c == name)).unwrap_or(fb);
        let (ii, iid, isci, icom) = (col(&lc.columns.index, 0), col(&lc.columns.birdnet_id, 1),
            col(&lc.columns.scientific_name, 2), col(&lc.columns.common_name, 3));
        let mut labels: Vec<Option<Label>> = Vec::new();
        for r in &rows {
            let i: usize = r.get(ii).ok_or("label row")?.parse()?;
            if labels.len() <= i { labels.resize(i + 1, None); }
            labels[i] = Some(Label {
                scientific: r.get(isci).cloned().unwrap_or_default(), common: r.get(icom).cloned().unwrap_or_default(),
                birdnet_id: r.get(iid).cloned().unwrap_or_default(), geo_ix: None,
            });
        }
        let mut labels: Vec<Label> = labels.into_iter().map(|l| l.unwrap_or(Label {
            scientific: String::new(), common: String::new(), birdnet_id: String::new(), geo_ix: None })).collect();
        // score blacklist (optional, as in the worker)
        let multipliers = am.score_blacklist_file.as_ref()
            .and_then(|f| std::fs::read(dir.join(f)).ok())
            .and_then(|b| serde_json::from_slice::<HashMap<String, f32>>(&b).ok())
            .filter(|m| !m.is_empty())
            .map(|m| labels.iter().map(|l| *m.get(&l.common).unwrap_or(&1.0)).collect());
        let session = |f: &Path| -> Result<ort::session::Session, Error> {
            Ok(ort::session::Session::builder()?.with_intra_threads(threads)?.commit_from_file(f)?)
        };
        let audio = session(&dir.join(&am.onnx.model_file))?;
        // geo model: ids first (BirdNET ids), then scientific names
        let mut geo = None;
        let mut geo_io = None;
        let mut model_id = format!("{} {}", am.name, am.version);
        if let Some(g) = &cfg.geo_model {
            if let Ok(text) = std::fs::read_to_string(dir.join(&g.labels_file)) {
                let mut by_id = HashMap::new();
                let mut by_sci = HashMap::new();
                for (i, r) in parse_rows(&text, '\t').iter().enumerate() {
                    by_id.insert(r[0].clone(), i);
                    if let Some(s) = r.get(1).filter(|s| !s.is_empty()) { by_sci.insert(s.clone(), i); }
                }
                for l in &mut labels {
                    l.geo_ix = by_id.get(&l.birdnet_id).or_else(|| by_sci.get(&l.scientific)).copied();
                }
                // an unreadable geo model is an error: without it the location filter would silently do nothing
                geo = Some(session(&dir.join(&g.model_file)).map_err(|e| format!("geo model {}: {e}", g.model_file))?);
                geo_io = Some((g.input_name.clone(), g.output_name.clone()));
                model_id.push_str(&format!(" + geo {}", g.version));
            }
        }
        Ok(Self { audio, geo, input: am.onnx.input_name.clone(), output: am.onnx.output_names.predictions.clone(),
            geo_io, labels, multipliers, model_id })
    }

    pub fn labels(&self) -> &[Label] { &self.labels }
    pub fn has_geo(&self) -> bool { self.geo.is_some() }

    /// Geo score per class at (lat, lon); `week` 1–48, None = max over the year.
    pub fn geo_scores(&mut self, lat: f32, lon: f32, week: Option<u32>) -> Result<Vec<f32>, Error> {
        let (Some(geo), Some((inp, out))) = (self.geo.as_mut(), self.geo_io.as_ref()) else {
            return Err("no geo model".into());
        };
        let weeks: Vec<u32> = match week { Some(w) => vec![w], None => (1..=48).collect() };
        let x: Vec<f32> = weeks.iter().flat_map(|&w| [lat, lon, w as f32]).collect();
        let t = ort::value::Tensor::from_array(([weeks.len(), 3], x.into_boxed_slice()))?;
        let res = geo.run(ort::inputs![inp.as_str() => t])?;
        let (_, all) = res[out.as_str()].try_extract_tensor::<f32>()?;
        let n = all.len() / weeks.len();
        let mut probs = vec![0f32; n];
        for r in 0..weeks.len() { for q in 0..n { probs[q] = probs[q].max(all[r * n + q]); } }
        Ok(self.labels.iter().map(|l| l.geo_ix.map_or(1.0, |g| probs.get(g).copied().unwrap_or(0.0))).collect())
    }

    /// Scores (after the blacklist) for windows of exactly `WINDOW` samples each.
    pub fn predict(&mut self, windows: &[f32], batch: usize) -> Result<Vec<Vec<f32>>, Error> {
        let n = windows.len() / WINDOW;
        let nc = self.labels.len();
        let mut out = Vec::with_capacity(n);
        for b in windows.chunks(batch.max(1) * WINDOW) {
            let bn = b.len() / WINDOW;
            let t = ort::value::Tensor::from_array(([bn, WINDOW], b.to_vec().into_boxed_slice()))?;
            let res = self.audio.run(ort::inputs![self.input.as_str() => t])?;
            let (_, p) = res[self.output.as_str()].try_extract_tensor::<f32>()?;
            let per = p.len() / bn;
            for r in 0..bn {
                let row = &p[r * per..r * per + per.min(nc)];
                out.push(match &self.multipliers {
                    Some(m) => row.iter().zip(m).map(|(s, k)| s * k).collect(),
                    None => row.to_vec(),
                });
            }
        }
        Ok(out)
    }

    /// Detections for mono PCM at `sr` (any rate; resampled to 32 kHz). `geo`: from `geo_scores`.
    pub fn analyze(&mut self, pcm: &[f32], sr: u32, geo: Option<&[f32]>, o: &Options) -> Result<Vec<Detection>, Error> {
        let x: Cow<[f32]> = if sr == SAMPLE_RATE { pcm.into() } else { resample_poly(pcm, SAMPLE_RATE, sr).into() };
        let dur = x.len() as f64 / SAMPLE_RATE as f64;
        let mut det = Vec::new();
        // one batch at a time: all windows of a long recording at once would take gigabytes
        let batch = o.batch.max(1);
        for starts in window_starts(x.len(), o.overlap).chunks(batch) {
            let mut buf = vec![0f32; starts.len() * WINDOW];
            for (i, &s) in starts.iter().enumerate() {
                let end = (s + WINDOW).min(x.len());
                if s < end { buf[i * WINDOW..i * WINDOW + (end - s)].copy_from_slice(&x[s..end]); }
            }
            self.collect(starts, &buf, dur, geo, o, &mut det)?;
        }
        Ok(det)
    }

    /// Like `analyze` for a recording decoded piece by piece (mono chunks at `sr`), whatever its length.
    /// `go_on` is asked before every batch; None when it said no.
    pub fn analyze_stream<E: Into<Error>>(&mut self, chunks: impl Iterator<Item = Result<Vec<f32>, E>>, sr: u32, geo: Option<&[f32]>,
        o: &Options, mut go_on: impl FnMut() -> bool) -> Result<Option<Vec<Detection>>, Error> {
        let mut windows = stream::Windows::new(chunks, sr, o.overlap, o.batch);
        let mut det = Vec::new();
        while let Some(b) = windows.next_batch().map_err(Into::into)? {
            if !go_on() { return Ok(None); }
            let dur = b.total.map_or(f64::INFINITY, |n| n as f64 / SAMPLE_RATE as f64);
            self.collect(&b.starts, &b.samples, dur, geo, o, &mut det)?;
        }
        Ok(Some(det))
    }

    /// Predictions that count, for windows starting at `starts` of a recording of `dur` seconds.
    fn collect(&mut self, starts: &[usize], samples: &[f32], dur: f64, geo: Option<&[f32]>, o: &Options, det: &mut Vec<Detection>) -> Result<(), Error> {
        for (&s, row) in starts.iter().zip(self.predict(samples, o.batch)?) {
            let start = s as f64 / SAMPLE_RATE as f64;
            for (k, &c) in row.iter().enumerate() {
                if c <= FLOOR { continue; }
                let g = geo.map_or(1.0, |g| g[k]);
                if c >= o.min_confidence && g >= o.geo_threshold {
                    det.push(Detection { start, end: (start + WINDOW_S).min(dur), class: k, confidence: c, geoscore: g });
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_like_the_worker() {
        // shorter than a window: one padded window
        assert_eq!(window_starts(1000, 0.0), vec![0]);
        assert_eq!(window_starts(WINDOW, 0.0), vec![0]);
        // 7 s: 0, 3, 6 (last padded)
        assert_eq!(window_starts(7 * 32_000, 0.0), vec![0, 96_000, 192_000]);
        // overlap 1 s: step 2 s; 7 s → 0,2,4,6? ceil((224000-96000)/64000)+1 = 3
        assert_eq!(window_starts(7 * 32_000, 1.0), vec![0, 64_000, 128_000]);
    }

    #[test]
    fn geo_week_four_per_month() {
        assert_eq!(geo_week(1, 1), 1);
        assert_eq!(geo_week(1, 31), 4);
        assert_eq!(geo_week(3, 15), 11);
        assert_eq!(geo_week(12, 31), 48);
    }

    #[test]
    fn geo_week_uses_the_local_day() {
        assert_eq!(geo_week_at(1_678_923_000_000, 0), 11);   // 2023-03-15T23:30:00Z
        // 2023-01-31 23:30 UTC, +60 min → 1 Feb → week 5
        assert_eq!((geo_week_at(1_675_207_800_000, 0), geo_week_at(1_675_207_800_000, 60)), (4, 5));
        assert_eq!(geo_week_at(1_704_067_199_000, 0), 48);   // 2023-12-31T23:59:59Z
    }
}
