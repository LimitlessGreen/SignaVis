//! Analysis functions of SignaVis Lite over whole projects: what Raven and Kaleidoscope compute per
//! selection or per file. Pure functions on mono samples; reading files, the catalog and the task
//! queue are the callers' business (src-tauri-lite).

pub mod contour;
pub mod detect;
pub mod filter;
pub mod indices;
pub mod looks;
pub mod measure;
pub mod template;

use realfft::{RealFftPlanner, RealToComplex, num_complex::Complex32};
use std::sync::Arc;

/// Power spectra of windowed frames; one plan and its buffers, reused frame by frame.
pub struct Spectra {
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
    buf: Vec<f32>,
    out: Vec<Complex32>,
    scratch: Vec<Complex32>,
}

impl Spectra {
    pub fn new(window: Vec<f32>) -> Self {
        let n = window.len();
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(n);
        let (out, scratch) = (fft.make_output_vec(), fft.make_scratch_vec());
        Self { fft, window, buf: vec![0.0; n], out, scratch }
    }

    pub fn len(&self) -> usize { self.window.len() }
    pub fn is_empty(&self) -> bool { self.window.is_empty() }

    /// Spectrum of the frame starting at `at` (may lie partly outside: zeros there).
    pub fn frame(&mut self, x: &[f32], at: i64) -> &[Complex32] {
        for (i, b) in self.buf.iter_mut().enumerate() {
            let j = at + i as i64;
            *b = if j >= 0 && (j as usize) < x.len() { x[j as usize] * self.window[i] } else { 0.0 };
        }
        // lengths come from the plan itself, so this cannot fail
        let _ = self.fft.process_with_scratch(&mut self.buf, &mut self.out, &mut self.scratch);
        &self.out
    }
}

/// Symmetric Hann window (first and last value 0), as in the app and in seewave.
pub fn hann(n: usize) -> Vec<f32> {
    if n < 2 { return vec![1.0; n]; }
    (0..n).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / (n - 1) as f64).cos()) as f32).collect()
}

/// Power as dB; silence is a floor instead of −∞ (JSON has no infinity).
pub fn db(p: f64) -> f64 { if p > 1e-20 { 10.0 * p.log10() } else { -200.0 } }

/// Value below which the share `q` of the values lies (nearest rank); sorts in place.
pub fn percentile(v: &mut [f64], q: f64) -> f64 {
    if v.is_empty() { return f64::NAN; }
    v.sort_by(|a, b| a.total_cmp(b));
    v[((v.len() as f64 * q).ceil() as usize).clamp(1, v.len()) - 1]
}
