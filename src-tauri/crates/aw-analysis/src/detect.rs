//! Signal detectors without a model.
//!
//! * Energy: band-limited energy above the background of the same band, as Raven's Band Limited
//!   Energy Detector. The background is a percentile of the band energy in a sliding block, so slow
//!   changes (wind, rain, traffic) move it along.
//! * Amplitude: the band's level above a fixed threshold (dB re full-scale sine).
//!
//! Both join parts closer than the minimum gap, keep what fits the length limits and is filled enough,
//! and tell how far each signal stands above the background.

use crate::{Spectra, db, hann};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Params {
    /// Band (Hz); `freq_max` 0 = Nyquist.
    pub freq_min: f64, pub freq_max: f64,
    /// Length limits (s).
    pub min_duration: f64, pub max_duration: f64,
    /// Parts closer than this belong to one signal (s).
    pub min_gap: f64,
    /// Share of the frames inside a signal that must be above the threshold (0–1).
    pub min_occupancy: f64,
    /// Energy detector: dB above the background.
    pub snr_db: f64,
    /// Sliding block for the background (s) and its percentile (0–1).
    pub noise_block: f64, pub noise_percentile: f64,
    /// Amplitude detector: fixed threshold in dB re full-scale sine instead of the background.
    pub level_db: Option<f64>,
    /// Shrink each box to the frequencies that hold 90 % of its energy.
    pub tighten: bool,
}

impl Default for Params {
    fn default() -> Self {
        Self { freq_min: 1000.0, freq_max: 10_000.0, min_duration: 0.05, max_duration: 5.0, min_gap: 0.1, min_occupancy: 0.5,
            snr_db: 10.0, noise_block: 10.0, noise_percentile: 0.2, level_db: None, tighten: true }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Signal {
    pub t0: f64, pub t1: f64, pub f0: f64, pub f1: f64,
    /// Loudest frame above the background (or above the fixed threshold), dB.
    pub snr_db: f64,
    /// 0–1 for lists and sliders: 3 dB → 0.5, 10 dB → 0.9, 20 dB → 0.99.
    pub score: f64,
}

pub fn score(snr_db: f64) -> f64 { 1.0 - 10f64.powf(-snr_db.max(0.0) / 10.0) }

/// FFT size with frames of about 10 ms: 256 at 22 kHz, 512 at 48 kHz, 2048 at 192 kHz.
fn fft_size(rate: u32) -> usize { ((rate as f64 * 0.0107) as usize).next_power_of_two().max(64) }

pub fn detect(x: &[f32], rate: u32, p: &Params) -> Vec<Signal> {
    let n = fft_size(rate);
    let hop = n / 2;
    if x.len() < n { return vec![]; }
    let hz = rate as f64 / n as f64;
    let nyquist = rate as f64 / 2.0;
    let hi = if p.freq_max > 0.0 { p.freq_max.min(nyquist) } else { nyquist };
    let k0 = ((p.freq_min.max(0.0) / hz).ceil() as usize).max(1);
    let k1 = ((hi / hz).floor() as usize).min(n / 2);
    if k1 < k0 { return vec![]; }
    let w = hann(n);
    let s: f64 = w.iter().map(|&v| v as f64).sum();
    let s2: f64 = w.iter().map(|&v| (v as f64).powi(2)).sum();
    // band power such that a full-scale sine is 1 (see measure.rs)
    let norm = (2.0 / s).powi(2) / (n as f64 * s2 / (s * s));
    let mut sp = Spectra::new(w);
    let frames = (x.len() - n) / hop + 1;
    let mut energy = Vec::with_capacity(frames);
    for i in 0..frames {
        energy.push(sp.frame(x, (i * hop) as i64)[k0..=k1].iter().map(|c| c.norm_sqr() as f64).sum::<f64>() * norm);
    }
    let per_s = rate as f64 / hop as f64;
    let floor = match p.level_db {
        Some(l) => vec![10f64.powf(l / 10.0); frames],
        None => background(&energy, ((p.noise_block.max(0.5) * per_s) as usize).max(4), p.noise_percentile),
    };
    let factor = if p.level_db.is_some() { 1.0 } else { 10f64.powf(p.snr_db / 10.0) };
    let on: Vec<bool> = energy.iter().zip(&floor).map(|(e, f)| *e > f * factor && *e > 1e-14).collect();

    // runs of loud frames, joined over short gaps
    let gap = (p.min_gap * per_s).round() as usize;
    let mut runs: Vec<(usize, usize)> = Vec::new();   // [a, b)
    let mut i = 0;
    while i < frames {
        if !on[i] { i += 1; continue; }
        let a = i;
        while i < frames && on[i] { i += 1; }
        match runs.last_mut() {
            Some(last) if a - last.1 <= gap => last.1 = i,
            _ => runs.push((a, i)),
        }
    }
    runs.into_iter().filter_map(|(a, b)| {
        // a frame stands for its middle hop: the window reaches a quarter further on both sides
        let t0 = (a * hop + hop / 2) as f64 / rate as f64;
        let t1 = ((b - 1) * hop + hop / 2 + hop) as f64 / rate as f64;
        let len = t1 - t0;
        if len < p.min_duration || len > p.max_duration { return None; }
        let filled = on[a..b].iter().filter(|v| **v).count() as f64 / (b - a) as f64;
        if filled < p.min_occupancy { return None; }
        let snr = (a..b).map(|j| db(energy[j]) - db(floor[j])).fold(f64::NEG_INFINITY, f64::max);
        let (mut f0, mut f1) = (k0 as f64 * hz, k1 as f64 * hz);
        if p.tighten {
            let mut spec = vec![0.0f64; k1 - k0 + 1];
            for j in (a..b).filter(|&j| on[j]) {
                for (s, c) in spec.iter_mut().zip(&sp.frame(x, (j * hop) as i64)[k0..=k1]) { *s += c.norm_sqr() as f64; }
            }
            let total: f64 = spec.iter().sum();
            let at = |q: f64| { let mut c = 0.0; spec.iter().position(|v| { c += v; c >= q * total }).unwrap_or(0) };
            // one bin of room on both sides, inside the band
            f0 = ((k0 + at(0.05)) as f64 - 1.0).max(k0 as f64) * hz;
            f1 = ((k0 + at(0.95)) as f64 + 1.0).min(k1 as f64) * hz;
        }
        // a band of one bin reaches half a bin to both sides
        if f1 <= f0 { (f0, f1) = ((f0 - hz / 2.0).max(0.0), (f0 + hz / 2.0).min(nyquist)); }
        Some(Signal { t0, t1, f0, f1, snr_db: snr, score: score(snr) })
    }).collect()
}

/// Percentile of the energy in blocks of `block` frames (a new one every half block), interpolated between them.
fn background(e: &[f64], block: usize, q: f64) -> Vec<f64> {
    let n = e.len();
    let step = (block / 2).max(1);
    let mut centres = Vec::new();
    let mut a = 0;
    loop {
        // blocks at the ends keep their full length
        let from = a.min(n.saturating_sub(block));
        let to = (from + block).min(n);
        let mut v = e[from..to].to_vec();
        centres.push(((from + to) as f64 / 2.0, crate::percentile(&mut v, q)));
        if to >= n { break; }
        a += step;
    }
    let mut k = 0;
    (0..n).map(|i| {
        let t = i as f64;
        while k + 1 < centres.len() && centres[k + 1].0 < t { k += 1; }
        let (t0, v0) = centres[k];
        match centres.get(k + 1) {
            Some(&(t1, v1)) if t > t0 && t1 > t0 => v0 + (v1 - v0) * (t - t0) / (t1 - t0),
            _ => v0,
        }
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: u32 = 32_000;
    /// Noise that gets louder over time, with tones of (start, end, Hz, amplitude).
    fn scene(seconds: usize, noise: impl Fn(f64) -> f64, tones: &[(f64, f64, f64, f64)]) -> Vec<f32> {
        let mut seed = 7u32;
        (0..SR as usize * seconds).map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let t = i as f64 / SR as f64;
            let mut v = noise(t) * (seed as f64 / 4_294_967_296.0 - 0.5);
            for &(a, b, f, g) in tones { if t >= a && t < b { v += g * (2.0 * std::f64::consts::PI * f * t).sin(); } }
            v as f32
        }).collect()
    }

    #[test]
    fn finds_calls_in_the_band_and_only_there() {
        let x = scene(20, |_| 0.02, &[(3.0, 3.5, 4000.0, 0.05), (8.0, 8.3, 9000.0, 0.2), (12.0, 12.2, 4500.0, 0.05), (12.25, 12.5, 4500.0, 0.05)]);
        let p = Params { freq_min: 3000.0, freq_max: 6000.0, ..Default::default() };
        let d = detect(&x, SR, &p);
        assert_eq!(d.len(), 2, "{d:?}");
        assert!((d[0].t0 - 3.0).abs() < 0.02 && (d[0].t1 - 3.5).abs() < 0.02, "{d:?}");
        assert!((d[1].t0 - 12.0).abs() < 0.02 && (d[1].t1 - 12.5).abs() < 0.02, "gap of 50 ms joined: {d:?}");
        assert!(d[0].f0 > 3700.0 && d[0].f1 < 4300.0, "box fits the call: {d:?}");
        let wide = detect(&x, SR, &Params { tighten: false, ..p.clone() });
        assert!((wide[0].f0 - 3000.0).abs() < 70.0 && (wide[0].f1 - 6000.0).abs() < 70.0);
        assert_eq!(detect(&x, SR, &Params { min_gap: 0.01, ..p.clone() }).len(), 3);
        assert_eq!(detect(&x, SR, &Params { max_duration: 0.4, ..p }).len(), 0);
    }

    #[test]
    fn background_follows_rising_noise_and_a_fixed_level_does_not() {
        let x = scene(60, |t| 0.002 * (1.0 + t), &[(5.0, 5.4, 5000.0, 0.02), (50.0, 50.4, 5000.0, 0.2)]);
        let p = Params { freq_min: 3000.0, freq_max: 8000.0, ..Default::default() };
        let d = detect(&x, SR, &p);
        assert_eq!(d.iter().map(|s| s.t0.round()).collect::<Vec<_>>(), [5.0, 50.0], "{d:?}");
        let level = detect(&x, SR, &Params { level_db: Some(-20.0), ..p });
        assert_eq!(level.iter().map(|s| s.t0.round()).collect::<Vec<_>>(), [50.0], "{level:?}");
    }

    /// Half a second at 192 kHz has bins of 93.75 Hz: a narrow band is a single one.
    #[test]
    fn a_band_of_one_bin_still_has_a_width() {
        let x = scene(5, |_| 0.02, &[(2.0, 2.5, 4000.0, 0.2)]);
        for tighten in [true, false] {
            let d = detect(&x, SR, &Params { freq_min: 3980.0, freq_max: 4020.0, tighten, ..Default::default() });
            assert!(d.iter().any(|s| s.t0 < 2.5 && s.t1 > 2.0), "{d:?}");
            assert!(d.iter().all(|s| s.f0 < 4000.0 && s.f1 > 4000.0), "{d:?}");   // noise in one bin may be found too
        }
    }

    #[test]
    fn scores_and_edge_cases() {
        assert!((score(10.0) - 0.9).abs() < 1e-9 && score(-3.0) == 0.0);
        assert!(detect(&[], SR, &Params::default()).is_empty());
        assert!(detect(&vec![0.0; 64_000], SR, &Params::default()).is_empty(), "silence");
        assert!(detect(&vec![0.1; 64_000], SR, &Params { freq_min: 20_000.0, freq_max: 30_000.0, ..Default::default() }).is_empty(), "band above Nyquist");
    }
}
