use std::borrow::Cow;
use std::fs;
use std::path::{Component, Path, PathBuf};
use wry::http::{Response, StatusCode, header::CONTENT_TYPE};

/// Serves local static assets safely over the custom `live2d://` WebView2 protocol.
pub struct AssetProtocolServer {
    base_dir: PathBuf,
}

impl AssetProtocolServer {
    pub fn new(base_dir: PathBuf) -> Self {
        Self { base_dir }
    }

    fn mime_for(path: &Path) -> &'static str {
        match path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref()
        {
            Some("html") => "text/html; charset=utf-8",
            Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("json") | Some("jsonc") => "application/json; charset=utf-8",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("webp") => "image/webp",
            Some("jpg") | Some("jpeg") => "image/jpeg",
            Some("wasm") => "application/wasm",
            Some("moc3") => "application/octet-stream",
            _ => "application/octet-stream",
        }
    }

    fn resolve_safe_path(&self, uri_path: &str) -> Option<PathBuf> {
        let trimmed = uri_path.trim_start_matches('/');
        let rel = if trimmed.is_empty() {
            "index.html"
        } else {
            trimmed
        };
        let mut candidate = self.base_dir.clone();
        for comp in Path::new(rel).components() {
            match comp {
                Component::Normal(seg) => candidate.push(seg),
                Component::CurDir => {}
                _ => return None,
            }
        }
        if !candidate.is_file() {
            return None;
        }
        Some(candidate)
    }

    pub fn serve(&self, uri_path: &str) -> Response<Cow<'static, [u8]>> {
        match self.resolve_safe_path(uri_path) {
            Some(file_path) => match fs::read(&file_path) {
                Ok(bytes) => Response::builder()
                    .status(StatusCode::OK)
                    .header(CONTENT_TYPE, Self::mime_for(&file_path))
                    .header("Access-Control-Allow-Origin", "*")
                    .body(Cow::Owned(bytes))
                    .unwrap(),
                Err(err) => Response::builder()
                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                    .body(Cow::Owned(err.to_string().into_bytes()))
                    .unwrap(),
            },
            None => Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Cow::Owned(format!("not found: {uri_path}").into_bytes()))
                .unwrap(),
        }
    }
}
