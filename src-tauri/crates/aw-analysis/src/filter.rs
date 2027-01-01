//! Filters, gain and sample-rate change for exported audio.

use std::f64::consts::PI;

/// Second-order section (transposed direct form II).
#[derive(Clone, Copy, Debug)]
struct Biquad { b: [f64; 3], a: [f64; 2] }

impl Biquad {
    fn design(high: bool, freq: f64, rate: f64, q: f64) -> Self {
        let w = 2.0 * PI * freq / rate;
        let (sin, cos) = w.sin_cos();
        let alpha = sin / (2.0 * q);
        let a0 = 1.0 + alpha;
        let k = if high { (1.0 + cos) / 2.0 } else { (1.0 - cos) / 2.0 };
        let b1 = if high { -2.0 * k } else { 2.0 * k };
        Self { b: [k / a0, b1 / a0, k / a0], a: [-2.0 * cos / a0, (1.0 - alpha) / a0] }
    }
    fn run<'a>(&self, x: impl Iterator<Item = &'a mut f64>) {
        let (mut z1, mut z2) = (0.0, 0.0);
        for v in x {
            let y = self.b[0] * *v + z1;
            z1 = self.b[1] * *v - self.a[0] * y + z2;
            z2 = self.b[2] * *v - self.a[1] * y;
            *v = y;
        }
    }
}

/// Butterworth of 4th order run forwards and backwards (48 dB per octave, no delay): high-pass at
/// `low`, low-pass at `high`; None or outside 0 … Nyquist leaves that side open.
pub fn band_pass(x: &mut [f32], rate: u32, low: Option<f64>, high: Option<f64>) {
    let sr = rate as f64;
    let inside = |f: &f64| *f > 0.0 && *f < sr / 2.0 * 0.999;
    let mut v: Vec<f64> = x.iter().map(|s| *s as f64).collect();
    let mut any = false;
    for (is_high, f) in [(true, low.filter(inside)), (false, high.filter(inside))] {
        let Some(f) = f else { continue };
        any = true;
        for q in [0.541_196_1, 1.306_563] {
            let s = Biquad::design(is_high, f, sr, q);
            s.run(v.iter_mut());
            s.run(v.iter_mut().rev());
        }
    }
    if any { for (o, s) in x.iter_mut().zip(&v) { *o = *s as f32; } }
}

/// Gain that brings the loudest sample of all channels to `peak_db` dBFS (1 for silence).
pub fn peak_gain(channels: &[Vec<f32>], peak_db: f64) -> f32 {
    let m = channels.iter().flatten().fold(0.0f32, |m, v| m.max(v.abs()));
    if m > 0.0 { (10f64.powf(peak_db / 20.0) / m as f64) as f32 } else { 1.0 }
}

/// Short raised-cosine fade at both ends (s): no clicks where a clip cuts into sound.
pub fn fade(x: &mut [f32], rate: u32, seconds: f64) {
    let n = ((seconds * rate as f64) as usize).min(x.len() / 2);
    for i in 0..n {
        let g = (0.5 - 0.5 * (PI * (i as f64 + 0.5) / n as f64).cos()) as f32;
        x[i] *= g;
        let j = x.len() - 1 - i;
        x[j] *= g;
    }
}

/// Windowed-sinc sample-rate conversion with a low-pass at the lower of both Nyquist frequencies.
pub fn resample(x: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || x.is_empty() { return x.to_vec(); }
    let ratio = to as f64 / from as f64;
    let cutoff = ratio.min(1.0) * 0.96;
    let half = (32.0 / cutoff).ceil() as i64;   // zero crossings on each side
    // kernel table: 512 positions between two input samples would be exact enough, linear between them
    const STEPS: usize = 512;
    let table: Vec<f64> = (0..=(half as usize + 1) * STEPS).map(|i| {
        let t = i as f64 / STEPS as f64;
        let w = if t < half as f64 { 0.42 + 0.5 * (PI * t / half as f64).cos() + 0.08 * (2.0 * PI * t / half as f64).cos() } else { 0.0 };
        let s = if t == 0.0 { 1.0 } else { (PI * t * cutoff).sin() / (PI * t * cutoff) };
        s * w * cutoff
    }).collect();
    let k = |t: f64| { let p = t.abs() * STEPS as f64; let i = p as usize; let f = p - i as f64; if i + 1 < table.len() { table[i] * (1.0 - f) + table[i + 1] * f } else { 0.0 } };
    (0..((x.len() as f64 * ratio).round() as usize)).map(|i| {
        let at = i as f64 / ratio;
        let c = at.floor() as i64;
        ((c - half).max(0)..=(c + half).min(x.len() as i64 - 1)).map(|j| x[j as usize] as f64 * k(at - j as f64)).sum::<f64>() as f32
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: u32, f: f64) -> Vec<f32> { (0..rate).map(|i| (2.0 * PI * f * i as f64 / rate as f64).sin() as f32).collect() }
    fn level(x: &[f32]) -> f64 { let m = &x[x.len() / 4..x.len() * 3 / 4]; 10.0 * (2.0 * m.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / m.len() as f64).log10() }

    #[test]
    fn band_pass_keeps_the_band_and_removes_the_rest() {
        let run = |f: f64| { let mut x = sine(48_000, f); band_pass(&mut x, 48_000, Some(1000.0), Some(8000.0)); level(&x) };
        assert!(run(3000.0).abs() < 0.1, "{}", run(3000.0));
        assert!((run(1000.0) + 6.0).abs() < 0.3, "corner −6 dB (two passes): {}", run(1000.0));
        assert!(run(500.0) < -45.0 && run(16_000.0) < -45.0);
        let mut x = sine(48_000, 100.0);
        let before = x.clone();
        band_pass(&mut x, 48_000, None, Some(30_000.0));
        assert_eq!(x, before, "nothing to do");
        let mut x = sine(48_000, 3000.0);
        band_pass(&mut x, 48_000, Some(1000.0), None);
        assert!((x[24_004] - sine(48_000, 3000.0)[24_004]).abs() < 0.01, "no delay");
    }

    #[test]
    fn resampling_keeps_tones_and_stops_what_would_alias() {
        for (from, to) in [(48_000, 32_000), (44_100, 48_000), (192_000, 48_000)] {
            let y = resample(&sine(from, 5000.0), from, to);
            assert_eq!(y.len(), to as usize);
            assert!(level(&y).abs() < 0.05, "{from} → {to}: {}", level(&y));
            let want = sine(to, 5000.0);
            let err = y[1000..to as usize - 1000].iter().zip(&want[1000..]).map(|(a, b)| (a - b).abs()).fold(0.0, f32::max);
            assert!(err < 0.01, "{from} → {to}: {err}");
        }
        assert!(level(&resample(&sine(48_000, 20_000.0), 48_000, 32_000)) < -60.0);
    }

    #[test]
    fn gain_and_fades() {
        assert!((peak_gain(&[vec![0.0, 0.25], vec![-0.5]], -6.0206) - 1.0).abs() < 1e-4);
        assert_eq!(peak_gain(&[vec![0.0]], -1.0), 1.0);
        let mut x = vec![1.0; 1000];
        fade(&mut x, 1000, 0.01);
        assert!(x[0] < 0.01 && x[999] < 0.01 && x[5] < 1.0 && x[20] == 1.0);
        fade(&mut [], 1000, 0.01);
    }
}
