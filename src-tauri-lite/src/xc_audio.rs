// ═══════════════════════════════════════════════════════════════════════
// xc_audio.rs — Xeno-canto recordings, downloaded straight from the server
//
// Xeno-canto sends no CORS headers for downloads, so the webview cannot read
// them. Rust can: Lite needs the proxy (workers/xc-proxy) only as a fallback,
// see _downloadAudio in src/ui/panels/xc-panel.ts.
// ═══════════════════════════════════════════════════════════════════════

use serde::Serialize;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::http::header;
use tauri::ipc::{Channel, Response};

/// Same limits as the web download: time to connect, and time without any data.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const STALL_TIMEOUT: Duration = Duration::from_secs(15);
/// Report progress at most this often (the page repaints no faster either).
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const MAX_ID: u32 = 999_999_999;
/// Error text the frontend turns into "recording not found".
const NOT_FOUND: &str = "not-found";

#[derive(Clone, Serialize)]
pub struct Progress {
    received: u64,
    /// 0 when the server does not say.
    total: u64,
}

fn client(https_only: bool, stall: Duration) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("SignaVis-Lite/", env!("CARGO_PKG_VERSION"), " (+https://github.com/LimitlessGreen/SignaVis)"))
        .https_only(https_only)
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(stall)
        .build()
}

/// reqwest only says "error sending request"; the cause is what helps.
fn describe(e: reqwest::Error) -> String {
    if e.is_timeout() {
        return "no answer in time".into();
    }
    let mut cause: &dyn std::error::Error = &e;
    while let Some(next) = cause.source() {
        cause = next;
    }
    cause.to_string()
}

async fn fetch(client: &reqwest::Client, url: &str, mut progress: impl FnMut(Progress)) -> Result<Vec<u8>, String> {
    let mut res = client.get(url).send().await.map_err(describe)?;
    let status = res.status().as_u16();
    if status == 404 || status == 410 {
        return Err(NOT_FOUND.into());
    }
    if !res.status().is_success() {
        return Err(format!("HTTP {status}"));
    }
    // An HTML page instead of audio: the recording has no download.
    let html = res.headers().get(header::CONTENT_TYPE).is_some_and(|v| v.as_bytes().starts_with(b"text/html"));
    if html {
        return Err(NOT_FOUND.into());
    }
    let total = res.content_length().unwrap_or(0);
    let mut bytes = Vec::new();
    let mut reported: Option<Instant> = None;
    while let Some(chunk) = res.chunk().await.map_err(describe)? {
        bytes.extend_from_slice(&chunk);
        // The first chunk counts at once: the page shows "Connecting…" until then.
        if reported.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL) {
            reported = Some(Instant::now());
            progress(Progress { received: bytes.len() as u64, total });
        }
    }
    progress(Progress { received: bytes.len() as u64, total });
    Ok(bytes)
}

/// Audio file of recording `id`. The address is built here, so the page
/// cannot use this command to read other servers.
#[tauri::command]
pub async fn xc_download(id: u32, on_progress: Channel<Progress>) -> Result<Response, String> {
    if id == 0 || id > MAX_ID {
        return Err(NOT_FOUND.into());
    }
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    let client = match CLIENT.get() {
        Some(c) => c,
        None => {
            let c = client(true, STALL_TIMEOUT).map_err(describe)?;
            CLIENT.get_or_init(|| c)
        }
    };
    let bytes = fetch(client, &format!("https://xeno-canto.org/{id}/download"), |p| {
        let _ = on_progress.send(p);
    })
    .await?;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// Server for one request: sends `answer`, then keeps the connection open for `hold`.
    fn serve(answer: Vec<u8>, hold: Duration) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/1/download", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let _ = s.read(&mut [0; 4096]);
            let _ = s.write_all(&answer);
            std::thread::sleep(hold);
        });
        url
    }

    fn answer(status: &str, mime: &str, length: usize, body: &[u8]) -> Vec<u8> {
        let mut a = format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n").into_bytes();
        a.extend_from_slice(body);
        a
    }

    fn get(url: &str, stall: Duration) -> (Result<Vec<u8>, String>, Vec<(u64, u64)>) {
        let mut seen = Vec::new();
        let c = client(false, stall).unwrap();
        let res = tauri::async_runtime::block_on(fetch(&c, url, |p| seen.push((p.received, p.total))));
        (res, seen)
    }

    #[test]
    fn downloads_the_whole_file_and_reports_progress() {
        let body: Vec<u8> = (0..700_000u32).map(|i| i as u8).collect();
        let (res, seen) = get(&serve(answer("200 OK", "audio/wav", body.len(), &body), Duration::ZERO), STALL_TIMEOUT);
        assert_eq!(res.unwrap(), body);
        assert_eq!(seen.last(), Some(&(700_000, 700_000)));
        assert!(seen.len() < 30, "throttled: {}", seen.len());
    }

    #[test]
    fn slow_small_downloads_show_progress_without_a_known_length() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/1/download", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let _ = s.read(&mut [0; 4096]);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nConnection: close\r\n\r\n");
            for _ in 0..3 {
                let _ = s.write_all(&[1; 100]);
                std::thread::sleep(Duration::from_millis(250));
            }
        });
        let (res, seen) = get(&url, STALL_TIMEOUT);
        assert_eq!(res.unwrap().len(), 300);
        assert_eq!(seen, [(100, 0), (200, 0), (300, 0), (300, 0)]);
    }

    #[test]
    fn missing_recordings_and_error_pages_are_not_found() {
        for a in [answer("404 Not Found", "text/html", 2, b"no"), answer("200 OK", "text/html; charset=UTF-8", 2, b"no")] {
            assert_eq!(get(&serve(a, Duration::ZERO), STALL_TIMEOUT).0.unwrap_err(), NOT_FOUND);
        }
        assert_eq!(get(&serve(answer("503 Busy", "text/plain", 0, b""), Duration::ZERO), STALL_TIMEOUT).0.unwrap_err(), "HTTP 503");
    }

    #[test]
    fn broken_and_stalled_downloads_are_errors() {
        // Connection closed after half of the file: never hand out a truncated recording.
        assert!(get(&serve(answer("200 OK", "audio/wav", 1000, &[1; 500]), Duration::ZERO), STALL_TIMEOUT).0.is_err());
        let stalled = serve(answer("200 OK", "audio/wav", 1000, &[1; 500]), Duration::from_secs(3));
        assert_eq!(get(&stalled, Duration::from_millis(300)).0.unwrap_err(), "no answer in time");
        let silent = serve(Vec::new(), Duration::from_secs(3));
        assert_eq!(get(&silent, Duration::from_millis(300)).0.unwrap_err(), "no answer in time");
    }
}
