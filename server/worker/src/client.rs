//! Requests to the coordinator.

use reqwest::{StatusCode, blocking::{Client, RequestBuilder, Response}, header};
use signavis_protocol::{ClaimRequest, Delivery, Heartbeat, Release, Task};
use std::{io::Write, time::Duration};
use uuid::Uuid;

pub struct Api { http: Client, base: String }

#[derive(Debug)]
pub enum Failure {
    /// The task is no longer ours.
    Gone,
    /// The coordinator says no, and will say so again.
    Refused(String),
    /// Network, restart, data folder not mounted: later it may work.
    Later(String),
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self { Self::Gone => f.write_str("the task was given to someone else or cancelled"), Self::Refused(m) | Self::Later(m) => f.write_str(m) }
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
    pub fn audio(&self, recording: i64, size: i64, out: &mut std::fs::File) -> Result<()> {
        // No limit on the whole transfer, a day of audio takes its time.
        let mut r = self.send(self.http.get(format!("{}/recordings/{recording}/audio", self.base)).timeout(Duration::from_secs(24 * 3600)))?;
        let n = r.copy_to(out)?;
        out.flush().map_err(|e| Failure::Later(e.to_string()))?;
        if n as i64 != size { return Err(Failure::Refused(format!("{n} bytes instead of {size}: the file changed, scan the folder again"))); }
        Ok(())
    }
}
