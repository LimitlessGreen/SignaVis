//! Requests to the coordinator, and downloads that can be interrupted.

use reqwest::{StatusCode, blocking::{Client, RequestBuilder, Response}, header};
use signavis_protocol::{ClaimRequest, Delivery, Heartbeat, Release, Task};
use std::{io::{Read, Write}, sync::mpsc, time::{Duration, Instant}};
use uuid::Uuid;

pub struct Api { http: Client, base: String }

#[derive(Debug)]
pub enum Failure {
    /// The task is no longer ours.
    Gone,
    /// The coordinator says no, and will say so again.
    Refused(String),
    /// `go_on` said no.
    Stopped,
    /// Network, restart, data folder not mounted: later it may work.
    Later(String),
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self { Self::Gone => f.write_str("the task was given to someone else or cancelled"), Self::Stopped => f.write_str("stopped"), Self::Refused(m) | Self::Later(m) => f.write_str(m) }
    }
}
pub type Result<T> = std::result::Result<T, Failure>;

impl From<reqwest::Error> for Failure {
    fn from(e: reqwest::Error) -> Self {
        let mut s = e.to_string();
        let mut cause = std::error::Error::source(&e);
        while let Some(c) = cause { s = format!("{s}: {c}"); cause = c.source(); }
        Self::Later(s)
    }
}

fn check(r: Response) -> Result<Response> {
    let status = r.status();
    if status.is_success() { return Ok(r); }
    let message = r.json::<serde_json::Value>().ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or_default();
    let text = format!("{status}: {message}");
    Err(match status {
        StatusCode::CONFLICT => Failure::Gone,
        s if s.is_server_error() || s == StatusCode::TOO_MANY_REQUESTS || s == StatusCode::REQUEST_TIMEOUT => Failure::Later(text),
        _ => Failure::Refused(text),
    })
}

/// A download without a sign of life for this long has failed. Before the first byte a disk may have to spin up.
pub const STALLED: Duration = Duration::from_secs(60);

/// Download into `out`; the number of bytes. However long it takes, as long as something arrives; `go_on` is
/// asked all the time, also while nothing does. For that the reading happens in a thread of its own, which is
/// left behind when a transfer hangs.
pub fn download(request: RequestBuilder, out: &mut std::fs::File, stalled: Duration, go_on: impl Fn() -> bool) -> Result<(u64, Option<u64>)> {
    enum Part { Length(Option<u64>), Data(Vec<u8>), End }
    let (tx, rx) = mpsc::sync_channel::<Result<Part>>(4);
    // the timeout applies to each read, not to the whole transfer
    let request = request.timeout(stalled);
    std::thread::spawn(move || {
        let read = || -> Result<()> {
            let mut r = check(request.send()?)?;
            if tx.send(Ok(Part::Length(r.content_length()))).is_err() { return Ok(()); }
            loop {
                let mut b = vec![0; 256 << 10];
                let n = r.read(&mut b).map_err(|e| Failure::Later(e.to_string()))?;
                b.truncate(n);
                // nobody listens any more: stopped
                if tx.send(Ok(if n == 0 { Part::End } else { Part::Data(b) })).is_err() || n == 0 { return Ok(()); }
            }
        };
        if let Err(e) = read() { let _ = tx.send(Err(e)); }
    });
    let (mut n, mut length, mut last) = (0, None, Instant::now());
    loop {
        if !go_on() { return Err(Failure::Stopped); }
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(part) => match part? {
                Part::Length(l) => length = l,
                Part::Data(b) => { out.write_all(&b).map_err(|e| Failure::Later(format!("temporary file: {e}")))?; n += b.len() as u64; }
                Part::End => { out.flush().map_err(|e| Failure::Later(format!("temporary file: {e}")))?; return Ok((n, length)); }
            },
            Err(mpsc::RecvTimeoutError::Timeout) if last.elapsed() < stalled => continue,
            Err(_) => return Err(Failure::Later(format!("the transfer stopped after {n} bytes"))),
        }
        last = Instant::now();
    }
}

impl Api {
    pub fn new(server: &str, token: &str) -> std::result::Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let mut auth = header::HeaderValue::from_str(&format!("Bearer {}", token.trim()))?;
        auth.set_sensitive(true);
        let http = Client::builder().default_headers([(header::AUTHORIZATION, auth)].into_iter().collect())
            .connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(60)).build()?;
        Ok(Self { http, base: format!("{}/api/v1", server.trim_end_matches('/')) })
    }

    fn send(&self, r: RequestBuilder) -> Result<Response> { check(r.send()?) }

    pub fn claim(&self, r: &ClaimRequest) -> Result<Option<Task>> { Ok(self.send(self.http.post(format!("{}/worker/claim", self.base)).json(r))?.json()?) }
    pub fn deliver(&self, task: i64, d: &Delivery) -> Result<()> { self.send(self.http.post(format!("{}/worker/tasks/{task}/deliver", self.base)).json(d)).map(|_| ()) }
    pub fn heartbeat(&self, task: i64, lease: Uuid) -> Result<()> {
        self.send(self.http.post(format!("{}/worker/tasks/{task}/heartbeat", self.base)).json(&Heartbeat { lease })).map(|_| ())
    }
    pub fn release(&self, task: i64, r: &Release) -> Result<()> { self.send(self.http.post(format!("{}/worker/tasks/{task}/release", self.base)).json(r)).map(|_| ()) }

    /// The whole file into `out`.
    pub fn audio(&self, recording: i64, size: i64, out: &mut std::fs::File, go_on: impl Fn() -> bool) -> Result<()> {
        let (n, _) = download(self.http.get(format!("{}/recordings/{recording}/audio", self.base)), out, STALLED, go_on)?;
        if n as i64 != size { return Err(Failure::Refused(format!("{n} bytes instead of {size}: the file changed, scan the folder again"))); }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};

    /// Answers one request with `head` and `body`, then does what `then` says with the connection.
    fn serve(head: &'static str, body: &'static [u8], then: fn(TcpStream)) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", l.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let _ = c.read(&mut [0; 4096]);
            c.write_all(head.as_bytes()).unwrap();
            c.write_all(body).unwrap();
            then(c);
        });
        url
    }
    fn hang(c: TcpStream) { std::thread::sleep(Duration::from_secs(20)); drop(c); }
    type Got = (Result<(u64, Option<u64>)>, Vec<u8>, Duration);
    fn get(url: &str, stalled_ms: u64, go_on: impl Fn() -> bool) -> Got {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        let t = Instant::now();
        let r = download(Client::new().get(url), f.as_file_mut(), Duration::from_millis(stalled_ms), go_on);
        (r, std::fs::read(f.path()).unwrap(), t.elapsed())
    }

    #[test]
    fn a_download_ends_complete_stalled_or_stopped() {
        let ok = serve("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n", b"audio", drop);
        let (r, bytes, _) = get(&ok, 5000, || true);
        assert_eq!((r.unwrap(), &bytes[..]), ((5, Some(5)), &b"audio"[..]));

        let gone = serve("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", b"", drop);
        assert!(matches!(get(&gone, 5000, || true).0, Err(Failure::Refused(_))));

        let half = "HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n";
        assert!(matches!(get(&serve(half, b"audio", drop), 5000, || true).0, Err(Failure::Later(_))), "the connection broke");
        let (r, _, t) = get(&serve(half, b"audio", hang), 700, || true);
        assert!(matches!(r, Err(Failure::Later(_))) && t < Duration::from_secs(5), "nothing more came: {t:?}");

        // asked to stop while the server is silent
        let start = Instant::now();
        let (r, _, t) = get(&serve(half, b"audio", hang), 60_000, || start.elapsed() < Duration::from_millis(500));
        assert!(matches!(r, Err(Failure::Stopped)) && t < Duration::from_secs(3), "{t:?}");
    }
}
