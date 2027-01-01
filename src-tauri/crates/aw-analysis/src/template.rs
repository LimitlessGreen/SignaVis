//! Template matching: where in a recording does something look like this call?
//!
//! Normalised cross-correlation of spectrograms (dB, background removed per frequency), as Raven's
//! correlator and monitoR do it: 1 = same shape; loudness does not matter. Recordings with another
//! sample rate are compared on the template's own time and frequency grid.

use crate::{Spectra, db, hann};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    /// Band of the call (Hz) and its length (s).
    pub f0: f64, pub f1: f64, pub seconds: f64,
    /// Grid: frame step (s), frequency bands.
    pub step: f64, pub bands: usize,
    /// frames × bands, zero mean and unit length.
    pub data: Vec<f32>,
}

impl Template {
    /// Could `make` have made this? A damaged one may ask for a grid that fits into no memory.
    pub fn is_sound(&self) -> bool {
        (0.001..=0.1).contains(&self.step) && (1..=256).contains(&self.bands)
            && self.f0 >= 0.0 && self.f1 > self.f0 && self.f1.is_finite()
            && !self.data.is_empty() && self.data.len() % self.bands == 0 && self.data.iter().all(|v| v.is_finite())
            // the length is that of the grid: passages overlap by it
            && (self.seconds - (self.data.len() / self.bands) as f64 * self.step).abs() <= self.step
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Match { pub t0: f64, pub t1: f64, pub score: f64 }

/// Spectrogram of the band on a grid of `step` seconds × `bands` bands, in dB, at least `floor` dB under the loudest cell.
fn grid(x: &[f32], rate: u32, f0: f64, f1: f64, step: f64, bands: usize) -> Vec<Vec<f32>> {
    // window about 3 steps long: frames overlap, short clicks keep their shape
    let n = ((step * 3.0 * rate as f64) as usize).next_power_of_two().clamp(64, 8192);
    let hz = rate as f64 / n as f64;
    let mut sp = Spectra::new(hann(n));
    let count = (x.len() as f64 / rate as f64 / step).floor() as usize;
    let width = (f1 - f0) / bands as f64;
    (0..count).map(|i| {
        let centre = (i as f64 + 0.5) * step * rate as f64;
        let c = sp.frame(x, centre as i64 - n as i64 / 2);
        (0..bands).map(|b| {
            let lo = f0 + b as f64 * width;
            let a = (((lo / hz).round() as usize).max(1)).min(c.len() - 1);
            let z = ((((lo + width) / hz).round() as usize).max(a + 1)).min(c.len());
            db(c[a..z.max(a + 1)].iter().map(|v| v.norm_sqr() as f64).sum::<f64>() / (z.max(a + 1) - a) as f64) as f32
        }).collect()
    }).collect()
}

/// Remove each band's background (median) and what lies below it: the shape of the calls remains.
fn flatten(g: &mut [Vec<f32>], medians: &[f32]) {
    for row in g.iter_mut() { for (v, m) in row.iter_mut().zip(medians) { *v = (*v - m).clamp(0.0, 40.0); } }
}

fn medians(g: &[Vec<f32>]) -> Vec<f32> {
    let bands = g.first().map_or(0, |r| r.len());
    (0..bands).map(|b| {
        let mut v: Vec<f32> = g.iter().map(|r| r[b]).collect();
        let mid = v.len() / 2;
        *v.select_nth_unstable_by(mid, |a, b| a.total_cmp(b)).1
    }).collect()
}

/// Template from a selection of a recording (`x` = the recording or a passage around the call, times
/// within `x`); None when the box is too small or holds nothing above its surroundings.
pub fn make(x: &[f32], rate: u32, t0: f64, t1: f64, f0: f64, f1: f64) -> Option<Template> {
    let nyquist = rate as f64 / 2.0;
    let (f0, f1) = (f0.max(0.0), if f1 > 0.0 { f1.min(nyquist) } else { nyquist });
    let seconds = t1 - t0;
    if seconds < 0.02 || f1 - f0 < 100.0 { return None; }
    // 5 … 20 ms steps so that a call has at most ~200 frames; bands of ~100 Hz, 8 … 64
    let step = (seconds / 200.0).clamp(0.005, 0.02);
    let bands = (((f1 - f0) / 100.0) as usize).clamp(8, 64);
    let mut g = grid(x, rate, f0, f1, step, bands);
    if g.is_empty() { return None; }
    let m = medians(&g);
    flatten(&mut g, &m);
    let a = (t0 / step).round() as usize;
    let frames = ((seconds / step).round() as usize).max(3);
    let cut = g.get(a..(a + frames).min(g.len()))?;
    if cut.len() < 3 { return None; }
    let mut data: Vec<f32> = cut.iter().flatten().copied().collect();
    let mean = data.iter().sum::<f32>() / data.len() as f32;
    for v in data.iter_mut() { *v -= mean; }
    let len = data.iter().map(|v| (*v as f64).powi(2)).sum::<f64>().sqrt();
    if len < 1e-3 { return None; }
    for v in data.iter_mut() { *v = (*v as f64 / len) as f32; }
    Some(Template { f0, f1, seconds: cut.len() as f64 * step, step, bands, data })
}

/// Places where the correlation has a peak of at least `min_score`; peaks closer than half a template to a better one are dropped.
pub fn find(x: &[f32], rate: u32, t: &Template, min_score: f64) -> Vec<Match> {
    if !t.is_sound() { return vec![]; }
    let n = t.data.len();
    let frames = n / t.bands;
    if (rate as f64) / 2.0 < t.f0 + (t.f1 - t.f0) * 0.5 { return vec![]; }   // most of the band is missing
    let mut g = grid(x, rate, t.f0, t.f1, t.step, t.bands);
    if g.len() < frames { return vec![]; }
    let m = medians(&g);
    flatten(&mut g, &m);
    // running sums for mean and energy of the window under the template
    let sums: Vec<(f64, f64)> = g.iter().map(|r| (r.iter().map(|v| *v as f64).sum(), r.iter().map(|v| (*v as f64).powi(2)).sum())).collect();
    let (mut s, mut s2) = sums[..frames].iter().fold((0.0, 0.0), |a, b| (a.0 + b.0, a.1 + b.1));
    let flat: Vec<f32> = g.into_iter().flatten().collect();
    let count = flat.len() / t.bands - frames + 1;
    let scores: Vec<f64> = (0..count).map(|i| {
        if i > 0 { s += sums[i + frames - 1].0 - sums[i - 1].0; s2 += sums[i + frames - 1].1 - sums[i - 1].1; }
        let var = s2 - s * s / n as f64;   // the template has mean 0: the window's mean drops out of the product
        if var < 1.0 { return 0.0; }
        let dot: f32 = flat[i * t.bands..i * t.bands + n].iter().zip(&t.data).map(|(a, b)| a * b).sum();
        dot as f64 / var.sqrt()
    }).collect();
    let mut peaks: Vec<usize> = (0..count).filter(|&i| scores[i] >= min_score
        && (i == 0 || scores[i] >= scores[i - 1]) && (i + 1 == count || scores[i] > scores[i + 1])).collect();
    peaks.sort_by(|a, b| scores[*b].total_cmp(&scores[*a]));
    let mut kept: Vec<usize> = Vec::new();
    for p in peaks { if kept.iter().all(|k| k.abs_diff(p) * 2 >= frames) { kept.push(p); } }
    kept.sort_unstable();
    kept.into_iter().map(|i| Match { t0: i as f64 * t.step, t1: i as f64 * t.step + t.seconds, score: scores[i].min(1.0) }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Rising call of 0.3 s at each start with an amplitude, falling calls as distractors.
    fn scene(rate: u32, seconds: usize, up: &[(f64, f64)], down: &[f64]) -> Vec<f32> {
        let mut seed = 3u32;
        (0..rate as usize * seconds).map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let t = i as f64 / rate as f64;
            let mut v = 0.01 * (seed as f64 / 4_294_967_296.0 - 0.5);
            let two_pi = 2.0 * std::f64::consts::PI;
            for &(a, g) in up { let u = t - a; if (0.0..0.3).contains(&u) { v += g * (two_pi * (2500.0 * u + 5000.0 * u * u)).sin(); } }
            for &a in down { let u = t - a; if (0.0..0.3).contains(&u) { v += 0.2 * (two_pi * (5500.0 * u - 5000.0 * u * u)).sin(); } }
            v as f32
        }).collect()
    }

    #[test]
    fn finds_the_same_call_loud_or_quiet_and_not_its_mirror() {
        let x = scene(32_000, 12, &[(2.0, 0.3), (6.0, 0.03)], &[4.0, 9.0]);
        let t = make(&x, 32_000, 1.95, 2.35, 2000.0, 6000.0).unwrap();
        let m = find(&x, 32_000, &t, 0.6);
        assert_eq!(m.len(), 2, "{m:?}");
        assert!((m[0].t0 - 1.95).abs() < 0.02 && m[0].score > 0.98, "{m:?}");
        assert!((m[1].t0 - 5.95).abs() < 0.03, "{m:?}");
        // another recording at another sample rate
        let y = scene(48_000, 5, &[(1.0, 0.1)], &[3.0]);
        let m = find(&y, 48_000, &t, 0.6);
        assert_eq!(m.len(), 1, "{m:?}");
        assert!((m[0].t0 - 0.95).abs() < 0.03 && m[0].score > 0.8, "{m:?}");
    }

    #[test]
    fn damaged_templates_are_refused() {
        let x = scene(32_000, 3, &[(1.0, 0.3)], &[]);
        for (t0, t1, f0, f1) in [(0.95, 1.35, 2000.0, 6000.0), (1.0, 1.02, 3000.0, 3100.0), (0.0, 3.0, 0.0, 0.0)] {
            assert!(make(&x, 32_000, t0, t1, f0, f1).is_some_and(|t| t.is_sound()), "{t0}–{t1} s");
        }
        let t = make(&x, 32_000, 0.95, 1.35, 2000.0, 6000.0).unwrap();
        for bad in [Template { step: 1e-12, ..t.clone() }, Template { step: f64::NAN, ..t.clone() }, Template { bands: 0, ..t.clone() }, Template { bands: 7, ..t.clone() },
            Template { f1: 0.0, ..t.clone() }, Template { seconds: 7200.0, ..t.clone() }, Template { seconds: f64::NAN, ..t.clone() }, Template { data: vec![], ..t.clone() }, Template { data: vec![f32::NAN; t.data.len()], ..t.clone() }] {
            assert!(!bad.is_sound() && find(&x, 32_000, &bad, 0.5).is_empty(), "{} {} {}", bad.step, bad.bands, bad.data.len());
        }
    }

    #[test]
    fn nothing_to_match() {
        let x = scene(32_000, 3, &[(1.0, 0.3)], &[]);
        assert!(make(&x, 32_000, 1.0, 1.01, 2000.0, 6000.0).is_none(), "too short");
        assert!(make(&vec![0.0; 96_000], 32_000, 1.0, 1.4, 2000.0, 6000.0).is_none(), "silence");
        let t = make(&x, 32_000, 0.95, 1.35, 2000.0, 6000.0).unwrap();
        assert!(find(&x[..3200], 32_000, &t, 0.5).is_empty(), "shorter than the template");
        assert!(find(&vec![0.0; 32_000], 8000, &t, 0.1).is_empty(), "band above Nyquist, silence");
    }
}
