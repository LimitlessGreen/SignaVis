//! Passages of recordings for analysis and export, and WAV files with metadata (GUANO).

use crate::thumb::Source;
use std::io::{Result, Seek, SeekFrom, Write};
use std::path::Path;

/// Channels of the passage `t0..t1` (s; `t1` infinite = to the end) and the sample rate. Shorter where the file ends.
pub fn read(path: &Path, t0: f64, t1: f64) -> Result<(Vec<Vec<f32>>, u32)> {
    let mut src = Source::open(path)?;
    let sr = src.sample_rate as f64;
    let from = (t0.max(0.0) * sr).round() as u64;
    let want = if t1.is_finite() { ((t1.max(0.0) * sr).round() as u64).saturating_sub(from) as usize } else { usize::MAX };
    let mut at = src.seek_accurate(from)?;
    let mut out: Vec<Vec<f32>> = Vec::new();
    while out.first().map_or(0, |c| c.len()) < want {
        let Some((s, ch)) = src.next_interleaved()? else { break };
        if out.is_empty() { out = vec![Vec::new(); ch]; }
        let frames = s.len() / ch;
        let skip = (from.saturating_sub(at) as usize).min(frames);   // accurate seeks may land a little early
        at += frames as u64;
        for f in s.chunks_exact(ch).skip(skip) { for (c, v) in out.iter_mut().zip(f) { c.push(*v); } }
    }
    for c in out.iter_mut() { c.truncate(want); }
    Ok((out, src.sample_rate))
}

pub fn mono(mut channels: Vec<Vec<f32>>) -> Vec<f32> {
    if channels.len() < 2 { return channels.pop().unwrap_or_default(); }
    let n = channels.len() as f32;
    let len = channels.iter().map(|c| c.len()).min().unwrap_or(0);
    (0..len).map(|i| channels.iter().map(|c| c[i]).sum::<f32>() / n).collect()
}

/// Mono samples of a passage.
pub fn read_mono(path: &Path, t0: f64, t1: f64) -> Result<(Vec<f32>, u32)> {
    let (c, sr) = read(path, t0, t1)?;
    Ok((mono(c), sr))
}

/// Length in seconds as the file says.
pub fn duration(path: &Path) -> Result<Option<f64>> {
    let s = Source::open(path)?;
    Ok(s.frames.map(|f| f as f64 / s.sample_rate as f64))
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SampleFormat { Pcm16, Pcm24, Float32 }

/// Write a WAV file; `guano`: metadata lines ("Key: value"), written as a `guan` chunk after the audio.
/// The file appears under its name only when complete.
pub fn write_wav(path: &Path, channels: &[Vec<f32>], rate: u32, format: SampleFormat, guano: Option<&str>) -> Result<()> {
    let ch = channels.len().max(1);
    let frames = channels.iter().map(|c| c.len()).min().unwrap_or(0);
    let (tag, bytes) = match format { SampleFormat::Pcm16 => (1u16, 2usize), SampleFormat::Pcm24 => (1, 3), SampleFormat::Float32 => (3, 4) };
    let data = (frames * ch * bytes) as u64;
    if data + 100_000 > u32::MAX as u64 { return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "longer than a WAV file can hold (4 GB): split it")); }
    let tmp = path.with_extension("wav.part");
    let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
    let r = (|| -> Result<()> {
        w.write_all(b"RIFF\0\0\0\0WAVEfmt ")?;
        w.write_all(&16u32.to_le_bytes())?;
        w.write_all(&tag.to_le_bytes())?;
        w.write_all(&(ch as u16).to_le_bytes())?;
        w.write_all(&rate.to_le_bytes())?;
        w.write_all(&(rate * (ch * bytes) as u32).to_le_bytes())?;
        w.write_all(&((ch * bytes) as u16).to_le_bytes())?;
        w.write_all(&((bytes * 8) as u16).to_le_bytes())?;
        w.write_all(b"data")?;
        w.write_all(&(data as u32).to_le_bytes())?;
        for i in 0..frames {
            for c in 0..ch {
                let v = channels.get(c).map_or(0.0, |x| x[i]);
                match format {
                    SampleFormat::Pcm16 => w.write_all(&((v.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes())?,
                    SampleFormat::Pcm24 => w.write_all(&((v.clamp(-1.0, 1.0) as f64 * 8_388_607.0).round() as i32).to_le_bytes()[..3])?,
                    SampleFormat::Float32 => w.write_all(&v.to_le_bytes())?,
                }
            }
        }
        if data % 2 == 1 { w.write_all(&[0])?; }
        if let Some(g) = guano {
            let mut b = g.as_bytes().to_vec();
            if b.len() % 2 == 1 { b.push(b'\n'); }
            w.write_all(b"guan")?;
            w.write_all(&(b.len() as u32).to_le_bytes())?;
            w.write_all(&b)?;
        }
        w.flush()?;
        let end = w.get_mut().stream_position()?;
        w.get_mut().seek(SeekFrom::Start(4))?;
        w.get_mut().write_all(&((end - 8) as u32).to_le_bytes())
    })();
    drop(w);
    match r.and_then(|_| std::fs::rename(&tmp, path)) {
        Ok(()) => Ok(()),
        Err(e) => { let _ = std::fs::remove_file(&tmp); Err(e) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thumb::tests::TempDir;

    #[test]
    fn written_files_read_back_in_every_format() {
        let dir = TempDir::new("audio");
        let left: Vec<f32> = (0..24_001).map(|i| (i as f32 * 0.05).sin() * 0.5).collect();
        let right: Vec<f32> = left.iter().map(|v| -v * 0.5).collect();
        for (f, tol) in [(SampleFormat::Pcm16, 1e-4), (SampleFormat::Pcm24, 1e-6), (SampleFormat::Float32, 1e-9)] {
            let p = dir.0.join(format!("{f:?}.wav"));
            write_wav(&p, &[left.clone(), right.clone()], 24_000, f, Some("GUANO|Version: 1.0\nLoc Position: 52.1 8.2")).unwrap();
            let (c, sr) = read(&p, 0.0, f64::INFINITY).unwrap();
            assert_eq!((c.len(), c[0].len(), sr), (2, 24_001, 24_000), "{f:?}");
            assert!(c[1].iter().zip(&right).all(|(a, b)| (a - b).abs() as f64 <= tol), "{f:?}");
            // the passage starts at the right sample
            let (c, _) = read(&p, 0.5, 0.75).unwrap();
            assert_eq!(c[0].len(), 6000);
            assert!((c[0][0] - left[12_000]).abs() < 1e-3);
            assert!((duration(&p).unwrap().unwrap() - 24_001.0 / 24_000.0).abs() < 1e-6);
            let bytes = std::fs::read(&p).unwrap();
            assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize, bytes.len() - 8);
            assert!(bytes.windows(12).any(|w| w == b"Loc Position"));
        }
        assert!(std::fs::read_dir(&dir.0).unwrap().all(|e| !e.unwrap().path().to_string_lossy().ends_with(".part")));
        assert_eq!(mono(vec![vec![1.0, 0.0], vec![0.0, 0.5]]), vec![0.5, 0.25]);
        assert!(read(&dir.0.join("Pcm16.wav"), 5.0, 6.0).map_or(true, |(c, _)| c.iter().all(|c| c.is_empty())), "after the end");
    }
}
