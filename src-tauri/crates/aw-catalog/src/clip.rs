//! Short audio excerpts for listening outside the editor (Review tiles, large view of the library).

use std::path::Path;

/// Longest excerpt per call; longer passages are played as several excerpts.
pub const MAX_S: f64 = 60.0;

/// `start_s..end_s` of a file as 16-bit mono WAV at the file's own sample rate. Shorter (or without
/// samples) where the file ends earlier.
pub fn wav(path: &Path, start_s: f64, end_s: f64) -> std::io::Result<Vec<u8>> {
    if !(start_s.is_finite() && end_s.is_finite()) || end_s <= start_s {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "empty time range"));
    }
    let start = start_s.max(0.0);
    let (samples, rate) = crate::audio::read_mono(path, start, end_s.min(start + MAX_S))?;
    let bytes = samples.len() as u32 * 2;
    let mut b = Vec::with_capacity(44 + bytes as usize);
    b.extend(b"RIFF"); b.extend((36 + bytes).to_le_bytes()); b.extend(b"WAVEfmt ");
    b.extend(16u32.to_le_bytes()); b.extend(1u16.to_le_bytes()); b.extend(1u16.to_le_bytes());
    b.extend(rate.to_le_bytes()); b.extend((rate * 2).to_le_bytes()); b.extend(2u16.to_le_bytes()); b.extend(16u16.to_le_bytes());
    b.extend(b"data"); b.extend(bytes.to_le_bytes());
    for s in samples { b.extend(((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes()); }
    Ok(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thumb::tests::{TempDir, wav as write_wav};

    fn loud(b: &[u8]) -> f64 {
        let v: Vec<f64> = b[44..].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f64).collect();
        (v.iter().map(|x| x * x).sum::<f64>() / v.len().max(1) as f64).sqrt()
    }

    #[test]
    fn excerpt_holds_exactly_its_window() {
        let dir = TempDir::new("clip");
        let p = dir.0.join("c.wav");
        write_wav(&p, 24_000, 10.0, |t| (4.0..5.0).contains(&t).then_some(2000.0));
        let b = wav(&p, 4.0, 5.0).unwrap();
        assert_eq!(b.len(), 44 + 24_000 * 2);
        assert_eq!(u32::from_le_bytes(b[24..28].try_into().unwrap()), 24_000);
        assert!(loud(&b) > 5000.0, "tone in the window");
        assert!(loud(&wav(&p, 2.9, 3.9).unwrap()) < 500.0, "silence before it");
        // the file ends inside the window: what is there
        assert_eq!(wav(&p, 9.5, 12.0).unwrap().len(), 44 + 12_000 * 2);
        assert_eq!(wav(&p, 4.0, 4.01).unwrap().len(), 44 + 240 * 2, "a short call stays short");
        assert!(wav(&p, 5.0, 5.0).is_err());
        assert!(wav(&p, f64::NAN, 5.0).is_err());
    }
}
