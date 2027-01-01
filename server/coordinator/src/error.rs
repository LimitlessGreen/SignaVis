use axum::{Json, http::StatusCode, response::{IntoResponse, Response}};

/// What a request can end in. `Internal` is logged; the caller only learns that it happened.
#[derive(Debug)]
pub enum ApiError {
    BadRequest(String),
    Unauthorized,
    Forbidden,
    NotFound(&'static str),
    Conflict(String),
    /// Trouble that passes by itself or after someone fixes it (data folder not mounted).
    Unavailable(String),
    /// The file is there, but this part of it cannot be decoded.
    Unreadable(String),
    Internal(crate::Error),
}

impl<E: Into<crate::Error>> From<E> for ApiError {
    fn from(e: E) -> Self { Self::Internal(e.into()) }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::BadRequest(m) => (StatusCode::BAD_REQUEST, m),
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "missing or unknown token".into()),
            Self::Forbidden => (StatusCode::FORBIDDEN, "this token does not allow that".into()),
            Self::NotFound(what) => (StatusCode::NOT_FOUND, format!("{what} not found")),
            Self::Conflict(m) => (StatusCode::CONFLICT, m),
            Self::Unavailable(m) => (StatusCode::SERVICE_UNAVAILABLE, m),
            Self::Unreadable(m) => (StatusCode::UNPROCESSABLE_ENTITY, m),
            Self::Internal(e) => {
                tracing::error!("{}", full(&*e));
                (StatusCode::INTERNAL_SERVER_ERROR, "internal error, see the coordinator's log".into())
            }
        };
        (status, Json(serde_json::json!({ "error": message }))).into_response()
    }
}

/// A unique constraint said no: tell the caller instead of logging an internal error.
pub fn unique(e: tokio_postgres::Error, message: &str) -> ApiError {
    if e.code() == Some(&tokio_postgres::error::SqlState::UNIQUE_VIOLATION) { ApiError::Conflict(message.into()) } else { e.into() }
}

/// An error with its causes: a database error alone only says “db error”.
pub fn full(e: &(dyn std::error::Error + 'static)) -> String {
    let mut s = e.to_string();
    let mut cause = e.source();
    while let Some(c) = cause { s = format!("{s}: {c}"); cause = c.source(); }
    s
}
