//! The course of a call: where its loudest frequency begins, ends, turns and rests. Same definitions
//! as `src/domain/callContour.ts` (described there); the parity test of `measure` holds both together.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Contour {
    pub start_freq: f64, pub end_freq: f64,
    /// Lowest and highest frequency of the course.
    pub min_freq: f64, pub max_freq: f64,
    /// Mean frequency and slope (Hz/s) of the flattest fifth.
    pub char_freq: f64, pub char_slope: f64,
    /// How often it turns from rising to falling or back, by more than two bins.
    pub turns: f64,
}

/// Samples between two frames: about 40 frames per call.
pub fn hop(samples: usize, fft: usize) -> usize { (samples.saturating_sub(fft) / 40).clamp(16, 256) }

/// Top of the parabola through three powers (dB), in bins from the middle one.
pub fn parabola(l: f64, c: f64, r: f64) -> f64 {
    if !(l > 0.0 && c > 0.0 && r > 0.0) { return 0.0; }
    let (a, b, d) = (l.ln(), c.ln(), r.ln());
    let den = a - 2.0 * b + d;
    if den < 0.0 { (0.5 * (a - d) / den).clamp(-0.5, 0.5) } else { 0.0 }
}

/// Course from the frames of a call: energy in the band and frequency of each, `dt` seconds apart.
/// None with fewer than three loud frames.
pub fn contour(energy: &[f64], freq: &[f64], dt: f64, hz_per_bin: f64) -> Option<Contour> {
    let max = energy.iter().cloned().fold(0.0, f64::max);
    let at: Vec<usize> = (0..energy.len()).filter(|&i| max > 0.0 && energy[i] >= max * 0.01).collect();
    if at.len() < 3 { return None; }
    // the median of three neighbours drops single jumps to a harmonic or to noise
    let f: Vec<f64> = (0..at.len()).map(|i| {
        let b = freq[at[i]];
        if i == 0 || i == at.len() - 1 { return b; }
        let (a, c) = (freq[at[i - 1]], freq[at[i + 1]]);
        a.min(b).max(a.max(b).min(c))
    }).collect();
    let min_freq = f.iter().cloned().fold(f64::INFINITY, f64::min);
    let max_freq = f.iter().cloned().fold(0.0, f64::max);

    let (mut turns, mut dir, mut low, mut high) = (0, 0i8, f[0], f[0]);
    for &v in &f {
        low = low.min(v);
        high = high.max(v);
        if dir >= 0 && high - v > 2.0 * hz_per_bin {
            if dir > 0 { turns += 1; }
            (dir, low, high) = (-1, v, v);
        } else if dir <= 0 && v - low > 2.0 * hz_per_bin {
            if dir < 0 { turns += 1; }
            (dir, low, high) = (1, v, v);
        }
    }

    // flattest stretch of a fifth of the loud frames, without a gap in it when there is one
    let n = ((at.len() as f64 / 5.0 + 0.5).floor() as usize).max(3);
    let (mut char_freq, mut char_slope, mut best) = (0.0, 0.0, f64::INFINITY);
    for gaps in [false, true] {
        for i in 0..=at.len() - n {
            if !gaps && at[i + n - 1] - at[i] != n - 1 { continue; }
            let (mut sx, mut sy, mut sxx, mut sxy) = (0.0, 0.0, 0.0, 0.0);
            for k in i..i + n {
                let x = (at[k] - at[i]) as f64 * dt;
                sx += x; sy += f[k]; sxx += x * x; sxy += x * f[k];
            }
            let m = n as f64;
            let slope = (m * sxy - sx * sy) / (m * sxx - sx * sx);
            if slope.abs() < best { best = slope.abs(); char_slope = slope; char_freq = sy / m; }
        }
        if best.is_finite() { break; }
    }
    Some(Contour { start_freq: f[0], end_freq: f[f.len() - 1], min_freq, max_freq, char_freq, char_slope, turns: turns as f64 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_that_rises_rests_and_falls() {
        // 10 frames up from 2 to 4 kHz, 10 at 4 kHz, 10 down to 3 kHz; quiet frames around, one jump
        let mut f: Vec<f64> = (0..10).map(|i| 2000.0 + 200.0 * i as f64).chain([4000.0; 10]).chain((0..10).map(|i| 4000.0 - 100.0 * (i + 1) as f64)).collect();
        f[14] = 9000.0;
        let mut e = vec![1.0; 30];
        e[29] = 0.001;
        let c = contour(&e, &f, 0.01, 50.0).unwrap();
        assert_eq!((c.start_freq, c.end_freq, c.min_freq, c.max_freq), (2000.0, 3100.0, 2000.0, 4000.0));
        assert!((c.char_freq - 4000.0).abs() < 1e-6 && c.char_slope.abs() < 1e-6 && c.turns == 1.0, "{c:?}");
        assert!(contour(&[1.0, 1.0], &[1.0, 1.0], 0.1, 50.0).is_none());
        assert_eq!(contour(&[1.0, 0.0, 1.0, 0.0, 1.0], &[5.0; 5], 0.1, 50.0).unwrap().char_freq, 5.0, "gaps everywhere");
    }

    #[test]
    fn the_parabola_finds_the_top_between_two_bins() {
        assert_eq!(parabola(1.0, 2.0, 1.0), 0.0);
        assert!((parabola(1.0, 2.0, 2.0) - 0.5).abs() < 1e-9);
        assert_eq!(parabola(0.0, 2.0, 1.0), 0.0);
    }
}
