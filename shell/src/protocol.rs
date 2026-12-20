use std::borrow::Cow;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::RwLock;
use wry::http::{Response, StatusCode, header::CONTENT_TYPE};

/// Serves local static assets safely over the custom `live2d://` WebView2 protocol,
/// keeping plugin web source (`web/`) cleanly separated from external binary model directories.
pub struct AssetProtocolServer {
    web_dir: PathBuf,
    models_dir: Option<PathBuf>,
    custom_model_dir: RwLock<Option<PathBuf>>,
}

impl AssetProtocolServer {
    pub fn new(
        web_dir: PathBuf,
        models_dir: Option<PathBuf>,
        custom_model_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            web_dir,
            models_dir,
            custom_model_dir: RwLock::new(custom_model_dir),
        }
    }

    pub fn set_custom_model_dir(&self, dir: Option<PathBuf>) {
        if let Ok(mut guard) = self.custom_model_dir.write() {
            *guard = dir;
        }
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
            Some("moc3") | Some("moc") => "application/octet-stream",
            _ => "application/octet-stream",
        }
    }

    fn percent_decode(raw: &str) -> String {
        let bytes = raw.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    fn join_safe(root: &Path, rel: &str) -> Option<PathBuf> {
        let mut candidate = root.to_path_buf();
        for comp in Path::new(rel).components() {
            match comp {
                Component::Normal(seg) => candidate.push(seg),
                Component::CurDir => {}
                _ => return None,
            }
        }
        if candidate.is_file() {
            Some(candidate)
        } else {
            None
        }
    }

    fn resolve_safe_path(&self, uri_path: &str) -> Option<PathBuf> {
        let decoded = Self::percent_decode(uri_path);
        let trimmed = decoded.trim_start_matches('/');
        let rel = if trimmed.is_empty() {
            "index.html"
        } else {
            trimmed
        };

        if let Some(custom_rel) = rel.strip_prefix("custom-model/") {
            if let Ok(guard) = self.custom_model_dir.read() {
                if let Some(ref custom_root) = *guard {
                    return Self::join_safe(custom_root, custom_rel);
                }
            }
            return None;
        }

        if let Some(models_rel) = rel.strip_prefix("models/") {
            if let Some(ref external_models) = self.models_dir {
                if let Some(found) = Self::join_safe(external_models, models_rel) {
                    return Some(found);
                }
            }
        }

        Self::join_safe(&self.web_dir, rel)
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
