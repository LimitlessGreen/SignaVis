//! Soundscape indices, levels and the long-term spectrum of a piece of recording.
//!
//! The indices follow the reference implementations most papers use, with their default settings, so
//! values can be compared: ACI, ADI, AEI, BI and NDSI as in the R package soundecology 1.3.3, H as in
//! seewave. `tests/indices-reference.json` holds values of both packages for the same signals.
//! Levels are dB re a full-scale sine (like the call measurements); a calibration offset is added
//! where they are shown.

use crate::{Spectra, db, hann, percentile};
use realfft::num_complex::{Complex, Complex32};
use rustfft::FftPlanner;
use serde::{Deserialize, Serialize};

/// Bands of the long-term spectrum, 0 … Nyquist.
pub const LTSA_BANDS: usize = 128;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    /// Start in the file and length (s).
    pub t0: f64, pub seconds: f64,
    pub aci: f64, pub adi: f64, pub aei: f64, pub bi: f64, pub ndsi: f64,
    /// Total entropy and its parts: spectrum (hf) and envelope (ht).
    pub h: f64, pub hf: f64, pub ht: f64,
    /// Energy-equivalent level, levels exceeded 10 / 50 / 90 % of the time (0.1 s frames), peak sample.
    pub leq: f64, pub l10: f64, pub l50: f64, pub l90: f64, pub peak: f64,
    /// Third-octave levels, see `third_octaves`.
    pub thirds: Vec<f32>,
    /// Mean level per band of the long-term spectrum (dB).
    pub ltsa: Vec<f32>,
}

/// Nominal centres (exact base-2) of the third-octave bands from 50 Hz that fit below Nyquist.
pub fn third_octaves(rate: u32) -> Vec<f64> {
    (-13..=30).map(|n| 1000.0 * 2f64.powf(n as f64 / 3.0)).filter(|c| c * 2f64.powf(1.0 / 6.0) <= rate as f64 / 2.0).collect()
}

fn hamming(n: usize) -> Vec<f32> {
    (0..n).map(|i| (0.54 - 0.46 * (2.0 * std::f64::consts::PI * i as f64 / (n - 1) as f64).cos()) as f32).collect()
}

/// Amplitudes of consecutive frames without overlap, one after another (an hour of them would not fit into
/// memory); rows are the bins 1 … n/2 − 1 like seewave::spectro (0-based: row 0 is DC there; see `rows`).
fn each_frame(x: &[f32], window: Vec<f32>, mut f: impl FnMut(usize, &[f32])) {
    let n = window.len();
    let mut sp = Spectra::new(window);
    let mut a = vec![0.0f32; n / 2];
    for i in 0..x.len() / n {
        for (o, c) in a.iter_mut().zip(sp.frame(x, (i * n) as i64)) { *o = c.norm(); }
        f(i, &a);
    }
}

/// Acoustic complexity index: per bin and 5 s, the summed change of amplitude between frames over the
/// summed amplitude; summed over bins and time, per minute of sound.
pub fn aci(x: &[f32], rate: u32) -> f64 {
    const N: usize = 512;
    let count = x.len() / N;
    if count < 2 { return f64::NAN; }
    let duration = x.len() as f64 / rate as f64;
    let step = 5.0f64.min(duration);   // shorter pieces: one step
    let per = ((step / (duration / count as f64)).floor() as usize).max(2);
    let steps = (duration / step).floor() as usize;
    let mut total = 0.0;
    let (mut d, mut s, mut last) = (vec![0.0f64; N / 2], vec![0.0f64; N / 2], vec![0.0f32; N / 2]);
    each_frame(x, hamming(N), |i, f| {
        if i / per >= steps { return; }
        if i % per == 0 { d.fill(0.0); s.fill(0.0); }
        for b in 0..N / 2 {
            s[b] += f[b] as f64;
            if i % per > 0 { d[b] += (f[b] as f64 - last[b] as f64).abs(); }
        }
        last.copy_from_slice(f);
        if i % per == per - 1 { total += (0..N / 2).filter(|&b| s[b] > 0.0).map(|b| d[b] / s[b]).sum::<f64>(); }
    });
    total / duration * 60.0
}

/// 10 Hz bins, 10 frames per second: the grid ADI, AEI, levels and the long-term spectrum come from.
struct Fine { power: Vec<Vec<f32>>, scale: f64 }

fn fine(x: &[f32], rate: u32) -> Fine {
    let mut n = (rate / 10) as usize;
    n += n % 2;
    let w = hann(n);
    let s2: f64 = w.iter().map(|&v| (v as f64).powi(2)).sum();
    let mut sp = Spectra::new(w);
    let count = if x.len() >= n { x.len() / n } else { 1 };
    let power = (0..count).map(|i| sp.frame(x, (i * n) as i64)[..n / 2].iter().map(|c| c.norm_sqr()).collect()).collect();
    // bin power → mean square of the signal, ×2 so that a full-scale sine is 1
    Fine { power, scale: 4.0 / (n as f64 * s2) }
}

/// Share of cells above −50 dB (re the loudest cell) in each 1 kHz band up to 10 kHz (Nyquist if lower).
fn band_shares(f: &Fine, rate: u32) -> Vec<f64> {
    let max = f.power.iter().flatten().cloned().fold(0.0f32, f32::max);
    let limit = max * 1e-5;
    let bands = (10_000.0f64.min(rate as f64 / 2.0) / 1000.0).floor() as usize;
    let bins = f.power[0].len();
    (0..bands).map(|b| {
        // R counts rows from 1: rows round(min / 10) … round(max / 10), both included; row 0 does not exist
        let (a, z) = ((b * 100).max(1) - 1, (((b + 1) * 100).min(bins)).max(1) - 1);
        let above = f.power.iter().map(|row| row[a..=z].iter().filter(|&&p| p > limit).count()).sum::<usize>();
        above as f64 / ((z - a + 1) * f.power.len()) as f64
    }).collect()
}

/// Shannon diversity of the band shares.
fn shannon(p: &[f64]) -> f64 {
    let sum: f64 = p.iter().sum();
    if sum <= 0.0 { return 0.0; }
    -p.iter().filter(|v| **v > 0.0).map(|v| { let q = v / sum; q * q.ln() }).sum::<f64>()
}

/// Gini coefficient of the band shares: 0 = all bands alike, towards 1 = one band holds everything.
fn gini(p: &[f64]) -> f64 {
    let (n, sum) = (p.len() as f64, p.iter().sum::<f64>());
    if sum <= 0.0 || p.is_empty() { return 0.0; }
    let mut v = p.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    v.iter().enumerate().map(|(i, x)| (2.0 * (i as f64 + 1.0) - n - 1.0) * x).sum::<f64>() / (n * sum)
}

/// Bioacoustic index: area of the mean spectrum (dB) above its minimum between 2 and 8 kHz, and the
/// spectral entropy Hf, both from the 512-point spectrum.
fn bi_and_hf(x: &[f32], rate: u32) -> (f64, f64) {
    let (bins, count) = (256, x.len() / 512);
    if count == 0 { return (f64::NAN, f64::NAN); }
    let (mut power, mut amp) = (vec![0.0f64; bins], vec![0.0f64; bins]);
    each_frame(x, hann(512), |_, f| for (b, &v) in f.iter().enumerate() { power[b] += (v as f64) * (v as f64); amp[b] += v as f64; });
    for v in power.iter_mut().chain(amp.iter_mut()) { *v /= count as f64; }
    let nyquist = rate as f64 / 2.0;
    let width = bins as f64 / nyquist;
    let (lo, hi) = ((2000.0 * width) as usize, ((8000.0f64.min(nyquist) * width) as usize).min(bins));
    let bi = if hi > lo && lo > 0 {
        let seg: Vec<f64> = power[lo - 1..hi].iter().map(|&p| db(p)).collect();
        let min = seg.iter().cloned().fold(f64::INFINITY, f64::min);
        seg.iter().map(|v| (v - min) * width).sum()
    } else { f64::NAN };
    (bi, evenness(amp.iter().cloned(), bins))
}

/// Shannon entropy relative to its maximum (ln n), as seewave's sh and th.
fn evenness(v: impl Iterator<Item = f64> + Clone, n: usize) -> f64 {
    let sum: f64 = v.clone().sum();
    if sum <= 0.0 || n < 2 { return 0.0; }
    -v.map(|x| { let p = if x > 0.0 { x / sum } else { 1e-7 }; p * p.ln() }).sum::<f64>() / (n as f64).ln()
}

/// Temporal entropy: evenness of the Hilbert envelope. Pieces of more than 2²² samples (87 s at 48 kHz) are
/// transformed in overlapping blocks: an hour at 192 kHz in one go would need 11 GB. The envelope of a click
/// reaches beyond its block (it falls off with 1 / distance); under the noise of any recording that is nothing,
/// only for single clicks in digital silence the value differs (by up to 0.2) from that in one go.
fn ht(x: &[f32]) -> f64 { ht_in(x, 1 << 22, 1 << 16) }

fn ht_in(x: &[f32], block: usize, margin: usize) -> f64 {
    let n = x.len();
    if n < 2 { return 0.0; }
    let mut p = FftPlanner::<f32>::new();
    if n <= block { return evenness(envelope(x, &mut p).iter().map(|c| c.norm() as f64), n); }
    let (mut sum, mut log, mut silent) = (0.0f64, 0.0f64, 0usize);
    let mut at = 0;   // up to here it is counted
    while at < n {
        let from = at.saturating_sub(margin).min(n - block);
        let to = if from + block == n { n } else { from + block - margin };
        for c in &envelope(&x[from..from + block], &mut p)[at - from..to - from] {
            let v = c.norm() as f64;
            if v > 0.0 { sum += v; log += v * v.ln(); } else { silent += 1; }
        }
        at = to;
    }
    if sum <= 0.0 { return 0.0; }
    // −Σ p ln p with p = v / sum, and 1e-7 for silence as in `evenness`
    (sum.ln() - log / sum - silent as f64 * 1e-7 * 1e-7f64.ln()) / (n as f64).ln()
}

/// Analytic signal; its amount is the envelope.
fn envelope(x: &[f32], p: &mut FftPlanner<f32>) -> Vec<Complex32> {
    let n = x.len();
    let mut z: Vec<Complex32> = x.iter().map(|&v| Complex::new(v, 0.0)).collect();
    p.plan_fft_forward(n).process(&mut z);
    for (k, c) in z.iter_mut().enumerate() {
        if k == 0 || (n % 2 == 0 && k == n / 2) { continue; }
        if k < n.div_ceil(2) { *c *= 2.0; } else { *c = Complex::new(0.0, 0.0); }
    }
    p.plan_fft_inverse(n).process(&mut z);
    z
}

/// Normalized difference soundscape index: biophony (2–11 kHz, in 1 kHz bins) against anthrophony (1–2 kHz).
fn ndsi(x: &[f32], rate: u32) -> f64 {
    const N: usize = 1024;
    let sr = rate as usize;
    let mut sp = Spectra::new(hamming(N));
    let mut psd = vec![0.0f64; N / 2];   // bins 1 … N/2
    let mut seconds = 0;
    for sec in x.chunks_exact(sr) {
        // Welch with half overlap inside each second (oce::pwelch: steps of 513)
        let mut at = 0;
        let mut n = 0.0;
        let mut one = vec![0.0f64; N / 2];
        while at + N <= sec.len() {
            for (o, c) in one.iter_mut().zip(&sp.frame(sec, at as i64)[1..]) { *o += c.norm_sqr() as f64; }
            n += 1.0;
            at += N / 2 + 1;
        }
        if n > 0.0 { for (p, o) in psd.iter_mut().zip(&one) { *p += o / n; } seconds += 1; }
    }
    if seconds == 0 { return f64::NAN; }
    let nyquist = rate as f64 / 2.0;
    let rows = psd.len();
    let per = rows as f64 / nyquist;
    // R indices (from 1, both ends included), trapezoid rule with step 1
    let area = |a: usize, b: usize| (a.max(1)..b.min(rows)).map(|i| (psd[i - 1] + psd[i]) / 2.0).sum::<f64>();
    let anthro = area((1000.0 * per).round() as usize, (2000.0 * per).round() as usize);
    let bio_max = 11_000.0f64.min(nyquist);
    let bins = ((bio_max - 2000.0) / 1000.0).round().max(1.0);
    let step = per * (bio_max - 2000.0) / bins;
    let mut from = (2000.0 * per).round();
    let mut bio = 0.0;
    for _ in 0..bins as usize {
        let to = (from + step).min(rows as f64);
        bio += area(from as usize, from as usize + (to - from).floor() as usize);
        from += step;
    }
    if bio + anthro > 0.0 { (bio - anthro) / (bio + anthro) } else { f64::NAN }
}

/// Everything about one piece of mono sound. None for less than a second or digital silence.
pub fn segment(x: &[f32], rate: u32, t0: f64) -> Option<Segment> {
    if x.len() < rate as usize || x.iter().all(|v| *v == 0.0) { return None; }
    let f = fine(x, rate);
    let shares = band_shares(&f, rate);
    let bins = f.power[0].len();
    let hz = rate as f64 / (2 * bins) as f64;
    let mean: Vec<f64> = (0..bins).map(|b| f.power.iter().map(|r| r[b] as f64).sum::<f64>() / f.power.len() as f64 * f.scale).collect();
    // power between two frequencies, bins cut at the edges
    let between = |lo: f64, hi: f64| (0..bins).map(|b| {
        let (a, z) = ((b as f64 - 0.5) * hz, (b as f64 + 0.5) * hz);
        mean[b] * ((z.min(hi) - a.max(lo)) / hz).clamp(0.0, 1.0)
    }).sum::<f64>();
    let nyquist = rate as f64 / 2.0;
    let mut level: Vec<f64> = f.power.iter().map(|r| r.iter().map(|&p| p as f64).sum::<f64>() * f.scale).collect();
    let (l90, l50, l10) = (percentile(&mut level, 0.1), percentile(&mut level, 0.5), percentile(&mut level, 0.9));
    let edge = 2f64.powf(1.0 / 6.0);
    let (bi, hf) = bi_and_hf(x, rate);
    let ht = ht(x);
    let mean_square = x.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / x.len() as f64;
    Some(Segment {
        t0, seconds: x.len() as f64 / rate as f64,
        aci: aci(x, rate), adi: shannon(&shares), aei: gini(&shares), bi, ndsi: ndsi(x, rate), h: hf * ht, hf, ht,
        leq: db(2.0 * mean_square), l10: db(l10), l50: db(l50), l90: db(l90),
        peak: db((x.iter().fold(0.0f32, |m, v| m.max(v.abs())) as f64).powi(2)),
        thirds: third_octaves(rate).iter().map(|c| db(between(c / edge, c * edge)) as f32).collect(),
        ltsa: (0..LTSA_BANDS).map(|b| db(between(nyquist * b as f64 / LTSA_BANDS as f64, nyquist * (b + 1) as f64 / LTSA_BANDS as f64)) as f32).collect(),
    })
}

/// A recording in pieces of `seconds`; a rest shorter than half a piece is left out (unless it is all there is).
pub fn segments(x: &[f32], rate: u32, seconds: f64) -> Vec<Segment> {
    let n = ((seconds.max(1.0) * rate as f64) as usize).max(1);
    let mut out = Vec::new();
    let mut at = 0;
    while at < x.len() {
        let end = (at + n).min(x.len());
        if end - at < n / 2 && at > 0 { break; }
        out.extend(segment(&x[at..end], rate, at as f64 / rate as f64));
        at += n;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The signals of tests/indices-reference.R: noise, a tone with pauses and a sweep.
    fn signal(rate: u32, seconds: usize, which: &str) -> Vec<f32> {
        let mut seed = 1u32;
        (0..rate as usize * seconds).map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = seed as f64 / 4_294_967_296.0 - 0.5;
            let t = i as f64 / rate as f64;
            let two_pi = 2.0 * std::f64::consts::PI;
            let v = match which {
                "noise" => 0.5 * noise,
                "tone" => 0.01 * noise + if t.fract() < 0.4 { 0.5 * (two_pi * 3000.0 * t).sin() } else { 0.0 },
                _ => { let u = t % 5.0; 0.02 * noise + 0.3 * (two_pi * (500.0 * u + 900.0 * u * u)).sin() + if t % 2.0 < 0.3 { 0.2 * (two_pi * 7000.0 * t).sin() } else { 0.0 } }
            };
            // as written to a 16-bit file
            ((v * 32767.0).round() / 32768.0) as f32
        }).collect()
    }

    #[test]
    fn values_of_soundecology_and_seewave() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/indices-reference.json")).unwrap();
        for case in v.as_array().unwrap() {
            let rate = case["rate"].as_u64().unwrap() as u32;
            let name = case["signal"].as_str().unwrap();
            let got = serde_json::to_value(segment(&signal(rate, 20, name), rate, 0.0).unwrap()).unwrap();
            for (key, tol) in [("aci", 0.002), ("adi", 0.002), ("aei", 0.01), ("bi", 0.002), ("ndsi", 0.01), ("hf", 0.002), ("ht", 0.002)] {
                let (a, b) = (got[key].as_f64().unwrap(), case[key].as_f64().unwrap());
                assert!((a - b).abs() <= tol * b.abs().max(1.0), "{name} at {rate} Hz, {key}: {a} instead of {b}");
            }
        }
    }

    #[test]
    fn levels_are_relative_to_a_full_scale_sine() {
        let rate = 32_000;
        let x: Vec<f32> = (0..rate * 4).map(|i| (0.1 * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / rate as f64).sin()) as f32).collect();
        let s = segment(&x, rate as u32, 0.0).unwrap();
        for v in [s.leq, s.l10, s.l50, s.l90, s.peak] { assert!((v + 20.0).abs() < 0.1, "{s:?}"); }
        let c = third_octaves(rate as u32);
        let k = c.iter().position(|f| (f - 1000.0).abs() < 1.0).unwrap();
        assert!((s.thirds[k] + 20.0).abs() < 0.1, "{:?}", s.thirds);
        assert!(s.thirds.iter().enumerate().all(|(i, v)| i == k || *v < -40.0), "{:?}", s.thirds);
        assert_eq!(s.ltsa.len(), LTSA_BANDS);
        assert!((s.ltsa[8] + 20.0).abs() < 3.1 || (s.ltsa[7] + 20.0).abs() < 3.1, "{:?}", &s.ltsa[5..10]);   // on the border of two bands
    }

    #[test]
    fn pieces_of_a_recording() {
        let x = signal(8000, 25, "noise");
        let s = segments(&x, 8000, 10.0);
        assert_eq!(s.iter().map(|p| (p.t0, p.seconds)).collect::<Vec<_>>(), [(0.0, 10.0), (10.0, 10.0), (20.0, 5.0)]);
        assert_eq!(segments(&x[..8000 * 24], 8000, 10.0).len(), 2, "a rest of 4 s is left out");
        assert_eq!(segments(&x[..8000 * 3], 8000, 10.0).len(), 1, "but not when it is everything");
        assert!(segments(&vec![0.0; 80_000], 8000, 10.0).is_empty(), "digital silence");
    }

    #[test]
    fn the_envelope_in_blocks_says_the_same() {
        for which in ["noise", "tone", "sweep"] {
            let mut x = signal(24_000, 12, which);
            x[100_000..130_000].fill(0.0);
            let (whole, blocks) = (ht_in(&x, usize::MAX, 0), ht_in(&x, 1 << 16, 1 << 13));
            assert!((whole - blocks).abs() < 1e-3, "{which}: {whole} {blocks}");
        }
        // clicks: the same with a floor of noise at −70 dB, another value without any
        let click = |floor: f32, every: usize| {
            let x: Vec<f32> = signal(24_000, 12, "noise").iter().enumerate().map(|(i, v)| v * floor + if i % every == 50_000 { 0.9 } else { 0.0 }).collect();
            (ht_in(&x, usize::MAX, 0), ht_in(&x, 1 << 16, 1 << 13))
        };
        let (whole, blocks) = click(3e-4, 100_000);
        assert!((whole - blocks).abs() < 0.01, "clicks in noise: {whole} {blocks}");
        let (whole, blocks) = click(0.0, usize::MAX);
        assert!((whole - blocks).abs() < 0.2, "one click in silence: {whole} {blocks}");
    }
}
