//! Audio of any supported format as mono samples, piece by piece.

use std::path::Path;
use symphonia::core::{audio::SampleBuffer, codecs::DecoderOptions, errors::Error, formats::FormatOptions, io::MediaSourceStream,
    meta::MetadataOptions, probe::Hint};

pub struct MonoStream {
    format: Box<dyn symphonia::core::formats::FormatReader>,
    decoder: Box<dyn symphonia::core::codecs::Decoder>,
    track_id: u32,
    pub sample_rate: u32,
    buf: Option<SampleBuffer<f32>>,
}

impl MonoStream {
    pub fn open(path: &Path) -> Result<Self, String> {
        let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
        let mut hint = Hint::new();
        if let Some(ext) = path.extension().and_then(|x| x.to_str()) { hint.with_extension(ext); }
        let format = symphonia::default::get_probe()
            .format(&hint, MediaSourceStream::new(Box::new(file), Default::default()), &FormatOptions::default(), &MetadataOptions::default())
            .map_err(|e| format!("format: {e}"))?.format;
        let track = format.default_track().ok_or("no audio track")?;
        let (track_id, sample_rate) = (track.id, track.codec_params.sample_rate.filter(|&r| r > 0).ok_or("unknown sample rate")?);
        let decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).map_err(|e| format!("codec: {e}"))?;
        Ok(Self { format, decoder, track_id, sample_rate, buf: None })
    }

    fn next_chunk(&mut self) -> Result<Option<Vec<f32>>, String> {
        loop {
            let packet = match self.format.next_packet() {
                Ok(p) => p,
                Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
                Err(Error::ResetRequired) => return Ok(None),
                Err(e) => return Err(e.to_string()),
            };
            if packet.track_id() != self.track_id { continue; }
            let decoded = match self.decoder.decode(&packet) {
                Ok(d) => d,
                // a broken packet becomes silence, so everything after it keeps its time
                Err(Error::DecodeError(_)) => return Ok(Some(vec![0.0; packet.dur() as usize])),
                Err(e) => return Err(e.to_string()),
            };
            let spec = *decoded.spec();
            let ch = spec.channels.count().max(1);
            if self.buf.as_ref().is_none_or(|b| b.capacity() < decoded.capacity() * ch) {
                self.buf = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
            }
            let Some(sb) = self.buf.as_mut() else { continue };
            sb.copy_interleaved_ref(decoded);
            return Ok(Some(sb.samples().chunks_exact(ch).map(|f| f.iter().sum::<f32>() / ch as f32).collect()));
        }
    }
}

impl Iterator for MonoStream {
    type Item = Result<Vec<f32>, String>;
    fn next(&mut self) -> Option<Self::Item> { self.next_chunk().transpose() }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunks_add_up_to_the_recording() {
        // 2 s stereo at 24 kHz: first second left 0.5, right 0.25; then silence
        let mut b = b"RIFF\0\0\0\0WAVEfmt ".to_vec();
        b.extend(16u32.to_le_bytes());
        for v in [1u16, 2] { b.extend(v.to_le_bytes()); }
        for v in [24_000u32, 96_000] { b.extend(v.to_le_bytes()); }
        for v in [4u16, 16] { b.extend(v.to_le_bytes()); }
        b.extend(b"data");
        b.extend(192_000u32.to_le_bytes());
        for i in 0..48_000 { for v in [16384i16, 8192] { b.extend((if i < 24_000 { v } else { 0 }).to_le_bytes()); } }
        let len = (b.len() - 8) as u32;
        b[4..8].copy_from_slice(&len.to_le_bytes());
        let p = std::env::temp_dir().join(format!("aw-decode-{}.wav", std::process::id()));
        std::fs::write(&p, b).unwrap();
        let st = MonoStream::open(&p).unwrap();
        assert_eq!(st.sample_rate, 24_000);
        let x: Vec<f32> = st.collect::<Result<Vec<_>, _>>().unwrap().concat();
        assert_eq!(x.len(), 48_000);
        assert!(x[..24_000].iter().all(|&v| v == 0.375) && x[24_000..].iter().all(|&v| v == 0.0));
        std::fs::write(&p, b"no audio").unwrap();
        assert!(MonoStream::open(&p).is_err());
        std::fs::remove_file(&p).unwrap();
    }
}
