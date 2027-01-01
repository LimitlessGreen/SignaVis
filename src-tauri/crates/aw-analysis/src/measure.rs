//! Raven-style measurements of a selection: the same definitions as `src/domain/callMeasurements.ts`
//! (which measures single labels in the editor), here for all calls of a view. A parity test holds
//! both together (tests/fixtures/measure-parity.json).

use crate::contour::{self, Contour};
use crate::{Spectra, db, hann};
use serde::{Deserialize, Serialize};

pub const FFT: usize = 512;
pub const HOP: usize = 256;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection { pub start: f64, pub end: f64, pub freq_min: Option<f64>, pub freq_max: Option<f64> }

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Measures {
    pub peak_freq: f64, pub peak_time: f64, pub peak_power_db: f64, pub avg_power_db: f64,
    pub center_freq: f64, pub freq5: f64, pub freq25: f64, pub freq75: f64, pub freq95: f64,
    pub bw90: f64, pub iqr_bw: f64,
    pub center_time: f64, pub time5: f64, pub time95: f64, pub dur90: f64,
    pub agg_entropy: f64, pub avg_entropy: f64, pub slope: f64,
    /// Peak power above the quiet part of the recording around the call in the same band (dB).
    pub snr_db: f64,
    /// Course of the loudest frequency; none for calls no longer than one frame.
    #[serde(flatten)]
    pub contour: Option<Contour>,
}

fn quantile(cum: &[f64], total: f64, q: f64) -> usize {
    cum.iter().position(|&c| c >= q * total).unwrap_or(cum.len() - 1)
}

fn entropy(p: &[f64]) -> f64 {
    let sum: f64 = p.iter().sum();
    if sum <= 0.0 { return 0.0; }
    -p.iter().filter(|x| **x > 0.0).map(|x| { let y = x / sum; y * y.log2() }).sum::<f64>()
}

/// Measures calls of one recording; keeps the FFT plan between them.
pub struct Measurer { spectra: Spectra, norm: f64, enbw: f64 }

impl Default for Measurer {
    fn default() -> Self {
        let w = hann(FFT);
        let s: f64 = w.iter().map(|&x| x as f64).sum();
        let s2: f64 = w.iter().map(|&x| (x as f64) * (x as f64)).sum();
        Self { spectra: Spectra::new(w), norm: (2.0 / s).powi(2), enbw: FFT as f64 * s2 / (s * s) }
    }
}

impl Measurer {
    /// None when the selection is empty, outside the file or silent. Times are file times.
    pub fn measure(&mut self, x: &[f32], rate: u32, sel: &Selection) -> Option<Measures> {
        let sr = rate as f64;
        let s0 = (sel.start.min(sel.end) * sr).floor().max(0.0) as usize;
        let s1 = ((sel.start.max(sel.end) * sr).ceil().max(0.0) as usize).min(x.len());
        if s1 < s0 + 2 { return None; }
        let nyquist = sr / 2.0;
        let hz = sr / FFT as f64;
        let lo = sel.freq_min.filter(|f| *f > 0.0).unwrap_or(0.0);
        let hi = sel.freq_max.filter(|f| *f > lo).map_or(nyquist, |f| f.min(nyquist));
        let k0 = ((lo / hz).ceil() as usize).max(1);
        let k1 = ((hi / hz).floor() as usize).min(FFT / 2);
        if k1 < k0 { return None; }
        let bins = k1 - k0 + 1;
        let starts: Vec<i64> = if s1 - s0 <= FFT {
            vec![((s0 + s1) as f64 / 2.0 - FFT as f64 / 2.0 + 0.5).floor() as i64]   // like Math.round
        } else { (s0..=s1 - FFT).step_by(HOP).map(|a| a as i64).collect() };
        let frames = starts.len();

        let mut spectrum = vec![0.0; bins];
        let mut envelope = vec![0.0; frames];
        let mut best = vec![0usize; frames];
        let mut row = vec![0.0; bins];
        let (mut peak, mut peak_at, mut avg_entropy) = (-1.0f64, (0, 0), 0.0);
        for (t, &a) in starts.iter().enumerate() {
            let c = self.spectra.frame(x, a);
            for b in 0..bins {
                let p = c[k0 + b].norm_sqr() as f64 * self.norm;
                row[b] = p;
                spectrum[b] += p;
                envelope[t] += p;
                if p > row[best[t]] { best[t] = b; }
                if p > peak { peak = p; peak_at = (t, b); }
            }
            avg_entropy += entropy(&row);
        }
        let total: f64 = envelope.iter().sum();
        if total <= 1e-20 { return None; }
        avg_entropy /= frames as f64;

        let freq = |b: usize| (k0 + b) as f64 * hz;
        let time = |t: usize| (starts[t] as f64 + FFT as f64 / 2.0) / sr;
        let cum = |v: &[f64]| v.iter().scan(0.0, |c, x| { *c += x; Some(*c) }).collect::<Vec<f64>>();
        let (cs, ce) = (cum(&spectrum), cum(&envelope));
        let fq = |q| freq(quantile(&cs, total, q));
        let tq = |q| time(quantile(&ce, total, q));

        // Slope of the peak-frequency contour over frames within 20 dB of the loudest.
        let max_e = envelope.iter().cloned().fold(0.0, f64::max);
        let (mut n, mut sx, mut sy, mut sxx, mut sxy) = (0.0, 0.0, 0.0, 0.0, 0.0);
        for t in (0..frames).filter(|&t| envelope[t] >= max_e * 0.01) {
            let (tx, fy) = (time(t), freq(best[t]));
            n += 1.0; sx += tx; sy += fy; sxx += tx * tx; sxy += tx * fy;
        }
        let den = n * sxx - sx * sx;
        let (freq5, freq25, freq75, freq95) = (fq(0.05), fq(0.25), fq(0.75), fq(0.95));
        let (time5, time95) = (tq(0.05), tq(0.95));
        let noise = self.noise(x, s0, s1, sr, k0, k1);
        let contour = self.contour(x, s0, s1, sr, k0, k1);
        Some(Measures {
            peak_freq: freq(peak_at.1), peak_time: time(peak_at.0), peak_power_db: db(peak), avg_power_db: db(total / frames as f64 / self.enbw),
            center_freq: fq(0.5), freq5, freq25, freq75, freq95, bw90: freq95 - freq5, iqr_bw: freq75 - freq25,
            center_time: tq(0.5), time5, time95, dur90: time95 - time5,
            agg_entropy: entropy(&spectrum), avg_entropy, slope: if n >= 2.0 && den > 0.0 { (n * sxy - sx * sy) / den } else { 0.0 },
            snr_db: db(max_e) - db(noise), contour,
        })
    }

    fn contour(&mut self, x: &[f32], s0: usize, s1: usize, sr: f64, k0: usize, k1: usize) -> Option<Contour> {
        if s1 - s0 <= FFT { return None; }
        let hop = contour::hop(s1 - s0, FFT);
        let (mut energy, mut freq) = (Vec::new(), Vec::new());
        for a in (s0..=s1 - FFT).step_by(hop) {
            let c = self.spectra.frame(x, a as i64);
            let p = |k: usize| c[k].norm_sqr() as f64;
            let (mut e, mut best) = (0.0, k0);
            for k in k0..=k1 {
                e += p(k);
                if p(k) > p(best) { best = k; }
            }
            let off = if best < FFT / 2 { contour::parabola(p(best - 1), p(best), p(best + 1)) } else { 0.0 };
            energy.push(e);
            freq.push((best as f64 + off) * sr / FFT as f64);
        }
        contour::contour(&energy, &freq, hop as f64 / sr, sr / FFT as f64)
    }

    /// Band power of the quiet frames (20th percentile) from 5 s before to 5 s after the call, the call left out.
    /// The whole call counts when it fills the file.
    fn noise(&mut self, x: &[f32], s0: usize, s1: usize, sr: f64, k0: usize, k1: usize) -> f64 {
        let margin = (5.0 * sr) as usize;
        let (a, b) = (s0.saturating_sub(margin), (s1 + margin).min(x.len()));
        let mut v = Vec::new();
        let mut at = a;
        while at + FFT <= b {
            if at + FFT <= s0 || at >= s1 {
                v.push(self.spectra.frame(x, at as i64)[k0..=k1].iter().map(|c| c.norm_sqr() as f64).sum::<f64>() * self.norm);
            }
            at += FFT;
        }
        if v.is_empty() {
            at = s0;
            while at + FFT <= s1 { v.push(self.spectra.frame(x, at as i64)[k0..=k1].iter().map(|c| c.norm_sqr() as f64).sum::<f64>() * self.norm); at += FFT; }
        }
        if v.is_empty() {
            // less than a frame on either side and in the call: the frame around the call, as it is measured itself
            let at = ((s0 + s1) as f64 / 2.0 - FFT as f64 / 2.0 + 0.5).floor() as i64;
            return self.spectra.frame(x, at)[k0..=k1].iter().map(|c| c.norm_sqr() as f64).sum::<f64>() * self.norm;
        }
        crate::percentile(&mut v, 0.2)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(sr: u32, s: f64, f: impl Fn(f64) -> Option<(f64, f64)>) -> Vec<f32> {
        (0..(s * sr as f64) as usize).map(|i| {
            let t = i as f64 / sr as f64;
            f(t).map_or(0.0, |(hz, a)| (a * (2.0 * std::f64::consts::PI * hz * t).sin()) as f32)
        }).collect()
    }

    #[test]
    fn full_scale_sine_reads_zero_db_at_its_frequency() {
        let x = tone(48_000, 2.0, |t| (0.5..1.5).contains(&t).then_some((3000.0, 1.0)));
        let m = Measurer::default().measure(&x, 48_000, &Selection { start: 0.5, end: 1.5, freq_min: Some(1000.0), freq_max: Some(6000.0) }).unwrap();
        assert!((m.peak_freq - 3000.0).abs() <= 93.75, "{m:?}");
        assert!(m.peak_power_db.abs() < 0.05 && m.avg_power_db.abs() < 0.1, "{m:?}");
        assert!((m.dur90 - 0.9).abs() < 0.02 && (m.center_time - 1.0).abs() < 0.02);
        assert!(m.snr_db > 100.0);
    }

    /// Bats at 384 kHz: a file or a call can be shorter than one frame. Nothing to compare with is not silence.
    #[test]
    fn a_file_without_room_for_background_has_no_invented_distance() {
        let x = tone(48_000, 0.01, |_| Some((5000.0, 0.5)));
        for (start, end) in [(0.0, 0.01), (0.004, 0.006)] {
            let m = Measurer::default().measure(&x, 48_000, &Selection { start, end, freq_min: None, freq_max: None }).unwrap();
            assert!(m.snr_db.abs() < 0.01, "{m:?}");
        }
    }

    #[test]
    fn nothing_to_measure() {
        let x = vec![0.0f32; 48_000];
        let mut m = Measurer::default();
        let sel = |a, b| Selection { start: a, end: b, freq_min: None, freq_max: None };
        assert!(m.measure(&x, 48_000, &sel(0.1, 0.5)).is_none(), "silent");
        assert!(m.measure(&x, 48_000, &sel(3.0, 4.0)).is_none(), "after the end");
        assert!(m.measure(&x, 48_000, &sel(0.5, 0.5)).is_none(), "empty");
    }

    /// Values computed by the app's own code (scripts in tests/lite-measure-parity.test.mjs write the file).
    #[test]
    fn same_values_as_the_editor() {
        let text = include_str!("../tests/measure-parity.json");
        let v: serde_json::Value = serde_json::from_str(text).unwrap();
        let sr = v["sampleRate"].as_u64().unwrap() as u32;
        // the same signal: sweep + tone + deterministic noise
        let mut seed = 1u32;
        let x: Vec<f32> = (0..sr as usize * 2).map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = (seed as f64 / 4_294_967_296.0 - 0.5) * 0.02;
            let t = i as f64 / sr as f64;
            let two_pi = 2.0 * std::f64::consts::PI;
            let sweep = if (0.3..0.8).contains(&t) { 0.4 * (two_pi * (2000.0 * (t - 0.3) + 3000.0 * (t - 0.3) * (t - 0.3))).sin() } else { 0.0 };
            let tone = if (1.1..1.4).contains(&t) { 0.1 * (two_pi * 6500.0 * t).sin() } else { 0.0 };
            (noise + sweep + tone) as f32
        }).collect();
        let mut m = Measurer::default();
        for case in v["cases"].as_array().unwrap() {
            let sel: Selection = serde_json::from_value(case["sel"].clone()).unwrap();
            let got = serde_json::to_value(m.measure(&x, sr, &sel).unwrap()).unwrap();
            for (k, want) in case["m"].as_object().unwrap() {
                let (Some(a), Some(b)) = (got[k].as_f64(), want.as_f64()) else { assert_eq!(got.get(k).cloned().unwrap_or_default(), *want, "{k}"); continue };
                // the flattest stretch of a steady tone is a matter of the last digits: its frequency is not
                let tol = match k.as_str() { "slope" => 1.0, "charSlope" => 50.0, "charFreq" | "startFreq" | "endFreq" | "minFreq" | "maxFreq" => 2.0, _ => 1e-3 };
                assert!((a - b).abs() <= tol, "{k} of {:?}: {a} vs {b}", case["sel"]);
            }
        }
    }
}
