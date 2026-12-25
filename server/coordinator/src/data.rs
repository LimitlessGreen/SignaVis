//! The data folder: recordings stay where they are, the coordinator only reads below this folder.

use crate::error::ApiError;
use std::path::{Component, Path, PathBuf};

/// Join two relative paths as stored in the database (`/` separated; the first may be empty).
pub fn join(a: &str, b: &str) -> String { if a.is_empty() { b.into() } else { format!("{a}/{b}") } }

/// A folder path from a request in its stored form: relative, no `..`, no trailing slash ("" = the data folder itself).
pub fn normalize(path: &str) -> Option<String> {
    let mut out = Vec::new();
    for c in Path::new(path.trim()).components() {
        match c {
            Component::Normal(s) => out.push(s.to_str()?),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out.join("/"))
}

/// Absolute path of a file or folder, which must really lie below the data folder (links are followed).
pub async fn resolve(data_dir: &Path, rel: &str) -> Result<PathBuf, ApiError> {
    let base = tokio::fs::canonicalize(data_dir).await.map_err(|e| ApiError::Unavailable(format!("data folder: {e}")))?;
    let path = tokio::fs::canonicalize(base.join(rel)).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => ApiError::NotFound("file or folder"),
        _ => ApiError::Unavailable(format!("{rel}: {e}")),
    })?;
    if !path.starts_with(&base) { return Err(ApiError::Forbidden("this is outside the data folder")); }
    Ok(path)
}

/// Nothing in this folder, or it cannot be read.
pub async fn is_empty(folder: &Path) -> bool {
    match tokio::fs::read_dir(folder).await { Ok(mut d) => !matches!(d.next_entry().await, Ok(Some(_))), Err(_) => true }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_stay_below_the_data_folder() {
        assert_eq!(normalize("a/./b/").as_deref(), Some("a/b"));
        assert_eq!(normalize(" . ").as_deref(), Some(""));
        for bad in ["/etc", "../x", "a/../../b", "a/.."] { assert_eq!(normalize(bad), None, "{bad}"); }
        assert_eq!((join("", "x.wav"), join("a/b", "x.wav")), ("x.wav".into(), "a/b/x.wav".into()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn links_out_of_the_data_folder_are_refused() {
        let dir = std::env::temp_dir().join(format!("sv-data-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("data/in")).unwrap();
        std::fs::write(dir.join("secret"), b"x").unwrap();
        std::os::unix::fs::symlink(dir.join("secret"), dir.join("data/out")).unwrap();
        let data = dir.join("data");
        assert!(resolve(&data, "in").await.is_ok());
        assert!(matches!(resolve(&data, "out").await, Err(ApiError::Forbidden(_))));
        assert!(matches!(resolve(&data, "gone").await, Err(ApiError::NotFound(_))));
        assert!(matches!(resolve(&dir.join("unmounted"), "in").await, Err(ApiError::Unavailable(_))));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
