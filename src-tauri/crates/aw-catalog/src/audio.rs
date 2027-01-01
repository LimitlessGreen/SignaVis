//! Passages of recordings for analysis and export, and WAV files with metadata (GUANO).

use crate::thumb::Source;
use std::io::{Result, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// A passage of a file, block by block: long recordings need not fit into memory.
pub struct Stream { src: Source, from: u64, at: u64, left: u64, buf: Vec<Vec<f32>> }

impl Stream {
    /// From `t0` to `t1` (s; infinite = to the end).
    pub fn open(path: &Path, t0: f64, t1: f64) -> Result<Self> {
        let mut src = Source::open(path)?;
        let sr = src.sample_rate as f64;
        let from = (t0.max(0.0) * sr).round() as u64;
        let left = if t1.is_finite() { ((t1.max(0.0) * sr).round() as u64).saturating_sub(from) } else { u64::MAX };
        let at = src.seek_accurate(from)?;
        Ok(Self { src, from, at, left, buf: Vec::new() })
    }

    pub fn rate(&self) -> u32 { self.src.sample_rate }

    /// The next `frames` of every channel; fewer (or no channels at all) only at the end.
    pub fn next(&mut self, frames: usize) -> Result<Vec<Vec<f32>>> {
        let want = (frames as u64).min(self.left) as usize;
        while self.buf.first().map_or(0, |c| c.len()) < want {
            let Some((s, ch)) = self.src.next_interleaved()? else { break };
            if self.buf.is_empty() { self.buf = vec![Vec::new(); ch]; }
            let n = s.len() / ch;
            let skip = (self.from.saturating_sub(self.at) as usize).min(n);   // accurate seeks may land a little early
            self.at += n as u64;
            for f in s.chunks_exact(ch).skip(skip) { for (c, v) in self.buf.iter_mut().zip(f) { c.push(*v); } }
        }
        let n = self.buf.first().map_or(0, |c| c.len()).min(want);
        self.left -= n as u64;
        Ok(self.buf.iter_mut().map(|c| { let rest = c.split_off(n); std::mem::replace(c, rest) }).collect())
    }
}

/// Channels of the passage `t0..t1` (s; `t1` infinite = to the end) and the sample rate. Shorter where the file ends.
pub fn read(path: &Path, t0: f64, t1: f64) -> Result<(Vec<Vec<f32>>, u32)> {
    let mut s = Stream::open(path, t0, t1)?;
    Ok((s.next(usize::MAX)?, s.rate()))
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

/// What a file says about its audio.
#[derive(Clone, Copy, Debug)]
pub struct Info { pub seconds: Option<f64>, pub rate: u32, pub channels: Option<usize> }

pub fn info(path: &Path) -> Result<Info> {
    let s = Source::open(path)?;
    Ok(Info { seconds: s.frames.map(|f| f as f64 / s.sample_rate as f64), rate: s.sample_rate, channels: s.channels })
}

/// Length in seconds as the file says.
pub fn duration(path: &Path) -> Result<Option<f64>> { Ok(info(path)?.seconds) }

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SampleFormat { Pcm16, Pcm24, Float32 }

impl SampleFormat {
    pub fn bytes(self) -> usize { match self { SampleFormat::Pcm16 => 2, SampleFormat::Pcm24 => 3, SampleFormat::Float32 => 4 } }
}

/// Most audio a WAV file holds, with room for header and metadata.
pub const MAX_WAV_BYTES: u64 = u32::MAX as u64 - 100_000;

/// A WAV file written block by block under a temporary name; `publish` gives it its own.
/// Dropped before that, nothing remains.
pub struct WavWriter { w: Option<std::io::BufWriter<std::fs::File>>, tmp: PathBuf, channels: usize, rate: u32, format: SampleFormat, frames: u64 }

impl WavWriter {
    pub fn create(tmp: &Path, channels: usize, rate: u32, format: SampleFormat) -> Result<Self> {
        let mut w = std::io::BufWriter::new(std::fs::File::create(tmp)?);
        w.write_all(&[0; 44])?;   // the header is written last, when the length is known
        Ok(Self { w: Some(w), tmp: tmp.to_path_buf(), channels: channels.max(1), rate, format, frames: 0 })
    }

    pub fn rate(&self) -> u32 { self.rate }
    pub fn seconds(&self) -> f64 { self.frames as f64 / self.rate as f64 }
    fn data(&self) -> u64 { self.frames * (self.channels * self.format.bytes()) as u64 }

    pub fn write(&mut self, channels: &[Vec<f32>]) -> Result<()> {
        let frames = channels.iter().map(|c| c.len()).min().unwrap_or(0);
        self.frames += frames as u64;
        if self.data() > MAX_WAV_BYTES { return Err(too_long()); }
        let Some(w) = self.w.as_mut() else { return Ok(()) };
        for i in 0..frames {
            for c in 0..self.channels {
                let v = channels.get(c).map_or(0.0, |x| x[i]);
                match self.format {
                    SampleFormat::Pcm16 => w.write_all(&((v.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes())?,
                    SampleFormat::Pcm24 => w.write_all(&((v.clamp(-1.0, 1.0) as f64 * 8_388_607.0).round() as i32).to_le_bytes()[..3])?,
                    SampleFormat::Float32 => w.write_all(&v.to_le_bytes())?,
                }
            }
        }
        Ok(())
    }

    /// Complete the file; `guano`: metadata lines ("Key: value"), written as a `guan` chunk after the audio.
    pub fn finish(&mut self, guano: Option<&str>) -> Result<()> {
        let (data, block) = (self.data(), self.channels * self.format.bytes());
        let Some(mut w) = self.w.take() else { return Ok(()) };
        if data % 2 == 1 { w.write_all(&[0])?; }
        if let Some(g) = guano {
            let mut b = g.as_bytes().to_vec();
            if b.len() % 2 == 1 { b.push(b'\n'); }
            w.write_all(b"guan")?;
            w.write_all(&(b.len() as u32).to_le_bytes())?;
            w.write_all(&b)?;
        }
        let end = w.stream_position()?;
        w.seek(SeekFrom::Start(0))?;
        w.write_all(b"RIFF")?;
        w.write_all(&((end - 8) as u32).to_le_bytes())?;
        w.write_all(b"WAVEfmt ")?;
        w.write_all(&16u32.to_le_bytes())?;
        w.write_all(&(if self.format == SampleFormat::Float32 { 3u16 } else { 1 }).to_le_bytes())?;
        w.write_all(&(self.channels as u16).to_le_bytes())?;
        w.write_all(&self.rate.to_le_bytes())?;
        w.write_all(&(self.rate * block as u32).to_le_bytes())?;
        w.write_all(&(block as u16).to_le_bytes())?;
        w.write_all(&((self.format.bytes() * 8) as u16).to_le_bytes())?;
        w.write_all(b"data")?;
        w.write_all(&(data as u32).to_le_bytes())?;
        w.flush()
    }

    /// Give the finished file its name. Never replaces a file: `AlreadyExists` then, and another name can be tried.
    pub fn publish(&mut self, path: &Path) -> Result<()> {
        // taking the name is atomic; the empty file is replaced by the finished one right after
        std::fs::File::options().write(true).create_new(true).open(path)?;
        std::fs::rename(&self.tmp, path).inspect_err(|_| { let _ = std::fs::remove_file(path); })
    }
}

impl Drop for WavWriter {
    fn drop(&mut self) {
        self.w = None;
        let _ = std::fs::remove_file(&self.tmp);   // gone already when published
    }
}

pub fn too_long() -> std::io::Error { std::io::Error::new(std::io::ErrorKind::InvalidInput, "longer than a WAV file can hold (4 GB): split it") }

/// Write a new WAV file in one go; an existing one is not replaced (see `WavWriter`).
pub fn write_wav(path: &Path, channels: &[Vec<f32>], rate: u32, format: SampleFormat, guano: Option<&str>) -> Result<()> {
    let mut w = WavWriter::create(&path.with_extension("wav.part"), channels.len(), rate, format)?;
    w.write(channels)?;
    w.finish(guano)?;
    w.publish(path)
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
        // a name that is taken stays what it is
        let p = dir.0.join("Pcm16.wav");
        let before = std::fs::read(&p).unwrap();
        assert_eq!(write_wav(&p, &[vec![0.0; 10]], 8000, SampleFormat::Pcm16, None).unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&p).unwrap(), before);
        // block by block gives the same as in one go
        let mut s = Stream::open(&p, 0.25, 0.8).unwrap();
        let mut blocks: Vec<Vec<f32>> = vec![Vec::new(); 2];
        loop {
            let b = s.next(5000).unwrap();
            if b.iter().all(|c| c.is_empty()) { break; }
            for (o, c) in blocks.iter_mut().zip(&b) { o.extend(c); }
        }
        assert_eq!(blocks, read(&p, 0.25, 0.8).unwrap().0);
        assert!(std::fs::read_dir(&dir.0).unwrap().all(|e| !e.unwrap().path().to_string_lossy().ends_with(".part")));
        assert_eq!(mono(vec![vec![1.0, 0.0], vec![0.0, 0.5]]), vec![0.5, 0.25]);
        assert!(read(&dir.0.join("Pcm16.wav"), 5.0, 6.0).map_or(true, |(c, _)| c.iter().all(|c| c.is_empty())), "after the end");
    }

    /// 3 s of AAC at 16 kHz, silent up to 2 s, then 2 kHz; its container counts 48 000 ticks per second.
    #[test]
    fn containers_with_their_own_clock() {
        let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/timescale.m4a");
        let i = info(&p).unwrap();
        assert_eq!(i.rate, 16_000);
        assert!((i.seconds.unwrap() - 3.0).abs() < 0.2, "{i:?}");
        let loud = |a: f64, b: f64| { let (x, _) = read_mono(&p, a, b).unwrap(); (x.iter().map(|v| v * v).sum::<f32>() / x.len().max(1) as f32).sqrt() };
        assert!(loud(1.0, 1.9) < 0.01 && loud(2.3, 2.6) > 0.05, "{} {}", loud(1.0, 1.9), loud(2.3, 2.6));
        let (whole, _) = read_mono(&p, 0.0, f64::INFINITY).unwrap();
        assert!((whole.len() as f64 / 16_000.0 - i.seconds.unwrap()).abs() < 0.05);
    }
}
