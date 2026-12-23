//! Windows of a recording that is decoded piece by piece: a day-long file needs as much memory as
//! a short one. Every window has exactly the samples it gets when the whole file is resampled at once.

use crate::{SAMPLE_RATE, WINDOW, resample_poly};

fn gcd(a: usize, b: usize) -> usize { if b == 0 { a } else { gcd(b, a % b) } }

/// Consecutive windows: `samples` holds `starts.len()` × `WINDOW` samples at 32 kHz.
pub struct Batch {
    /// First sample of each window (32 kHz, from the start of the recording).
    pub starts: Vec<usize>,
    pub samples: Vec<f32>,
    /// Length of the recording at 32 kHz, once its end has been read.
    pub total: Option<usize>,
}

/// Turns mono chunks at any rate into batches of windows (as `window_starts`: the last one zero-padded).
pub struct Windows<I> {
    chunks: I,
    up: usize, down: usize,
    /// Source samples around a piece that the resampling filter needs; a multiple of `down`.
    pad: usize,
    step: usize, batch: usize,
    /// Source samples from `base` on; `base` is a multiple of `down`.
    buf: Vec<f32>, base: usize,
    ended: bool,
    /// Next window.
    next: usize,
}

impl<I, E> Windows<I> where I: Iterator<Item = Result<Vec<f32>, E>> {
    pub fn new(chunks: I, sr: u32, overlap_s: f64, batch: usize) -> Self {
        let g = gcd(SAMPLE_RATE as usize, sr as usize);
        let (up, down) = (SAMPLE_RATE as usize / g, sr as usize / g);
        // resample_poly: 10 × max(up, down) taps to each side, at `up` times the source rate
        let pad = (10 * up.max(down)).div_ceil(up) + 1;
        let step = WINDOW - (overlap_s * SAMPLE_RATE as f64).round() as usize;
        Self { chunks, up, down, pad: pad.next_multiple_of(down), step, batch: batch.max(1), buf: Vec::new(), base: 0, ended: false, next: 0 }
    }

    /// The next batch; None after the last window.
    pub fn next_batch(&mut self) -> Result<Option<Batch>, E> {
        let (o0, o1) = (self.next * self.step, (self.next + self.batch - 1) * self.step + WINDOW);
        let from = (o0 * self.down / self.up).saturating_sub(self.pad) / self.down * self.down;
        let until = (o1 * self.down).div_ceil(self.up) + self.pad;
        while !self.ended && self.base + self.buf.len() < until {
            match self.chunks.next() {
                Some(c) => self.buf.extend(c?),
                None => self.ended = true,
            }
            self.drop_before(from);
        }
        self.drop_before(from);
        let total = self.ended.then(|| ((self.base + self.buf.len()) * self.up).div_ceil(self.down));
        let n = match total {
            // window k > 0 exists when the one before it did not reach the end
            Some(len) => (self.next..self.next + self.batch).take_while(|&k| k == 0 || (k - 1) * self.step + WINDOW < len).count(),
            None => self.batch,
        };
        if n == 0 { return Ok(None); }
        let piece = &self.buf[..self.buf.len().min(until - self.base)];
        let x = resample_poly(piece, SAMPLE_RATE, (self.down * SAMPLE_RATE as usize / self.up) as u32);
        let x0 = self.base / self.down * self.up;
        let starts: Vec<usize> = (self.next..self.next + n).map(|k| k * self.step).collect();
        let mut samples = vec![0f32; n * WINDOW];
        for (w, &s) in samples.chunks_exact_mut(WINDOW).zip(&starts) {
            let a = (s - x0).min(x.len());
            let b = (s - x0 + WINDOW).min(x.len());
            w[..b - a].copy_from_slice(&x[a..b]);
        }
        self.next += n;
        Ok(Some(Batch { starts, samples, total }))
    }

    fn drop_before(&mut self, from: usize) {
        let n = from.saturating_sub(self.base).min(self.buf.len()) / self.down * self.down;
        self.buf.drain(..n);
        self.base += n;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::window_starts;

    fn noise(n: usize) -> Vec<f32> {
        let mut s = 1u32;
        (0..n).map(|_| { s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223); s as f32 / u32::MAX as f32 - 0.5 }).collect()
    }

    /// Same windows, sample for sample, as from the whole recording.
    fn same_as_whole(sr: u32, n: usize, overlap: f64, batch: usize, chunk: usize) {
        let x = noise(n);
        let whole = resample_poly(&x, SAMPLE_RATE, sr);
        let mut st = Windows::new(x.chunks(chunk).map(|c| Ok::<_, ()>(c.to_vec())), sr, overlap, batch);
        let mut starts = Vec::new();
        while let Some(b) = st.next_batch().unwrap() {
            for (&s, w) in b.starts.iter().zip(b.samples.chunks_exact(WINDOW)) {
                let mut want = whole[s.min(whole.len())..(s + WINDOW).min(whole.len())].to_vec();
                want.resize(WINDOW, 0.0);
                assert!(w == want, "sr {sr}, n {n}, window at {s}");
            }
            if let Some(t) = b.total { assert_eq!(t, whole.len()); }
            starts.extend(b.starts);
        }
        assert_eq!(starts, window_starts(whole.len(), overlap), "sr {sr}, n {n}, overlap {overlap}");
    }

    #[test]
    fn pieces_give_the_same_windows_as_the_whole_file() {
        for n in [0, 1000, 96_000, 96_001] { same_as_whole(32_000, n, 0.0, 2, 1152); }
        for sr in [48_000, 44_100, 16_000] {
            let s = sr as usize;
            for n in [3 * s, 3 * s + 1] { same_as_whole(sr, n, 0.0, 2, 1152); }
            same_as_whole(sr, 10 * s + 77, 1.0, 2, 40_000);
        }
        same_as_whole(96_000, 96_000 * 7, 2.5, 4, 1_000_000);
    }

    #[test]
    fn long_recordings_keep_little_in_memory() {
        let mut st = Windows::new((0..300).map(|_| Ok::<_, ()>(vec![0.0; 48_000])), 48_000, 0.0, 8);
        let mut n = 0;
        while let Some(b) = st.next_batch().unwrap() { n += b.starts.len(); assert!(st.buf.len() < 48_000 * 30); }
        assert_eq!(n, 100);
    }
}
