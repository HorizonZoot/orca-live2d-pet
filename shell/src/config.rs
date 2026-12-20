use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::Win32::Foundation::RECT;

pub const BASE_WIDTH: f64 = 340.0;
pub const BASE_HEIGHT: f64 = 440.0;
pub const MIN_ZOOM: f64 = 0.45;
pub const MAX_ZOOM: f64 = 2.20;
pub const ZOOM_STEP: f64 = 0.08;
pub const SHELL_WINDOW_TITLE: &str = "Orca Live2D Pet";

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClickMode {
    Smart,
    Always,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HorizontalAnchor {
    Left,
    Right,
}

impl Default for HorizontalAnchor {
    fn default() -> Self {
        Self::Right
    }
}

/// Persisted UI geometry preferences with adaptive left/right edge anchoring.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UiPrefs {
    pub zoom: f64,
    #[serde(default)]
    pub h_anchor: Option<HorizontalAnchor>,
    #[serde(default)]
    pub offset_x: Option<i32>,
    #[serde(default)]
    pub offset_y: Option<i32>,
}

impl Default for UiPrefs {
    fn default() -> Self {
        Self {
            zoom: 1.0,
            h_anchor: Some(HorizontalAnchor::Right),
            offset_x: None,
            offset_y: None,
        }
    }
}

impl UiPrefs {
    pub fn load(path: Option<&Path>) -> Self {
        let Some(p) = path else {
            return Self::default();
        };
        let Ok(raw) = fs::read_to_string(p) else {
            return Self::default();
        };
        let mut prefs = serde_json::from_str::<Self>(&raw).unwrap_or_default();
        if !prefs.zoom.is_finite() {
            prefs.zoom = 1.0;
        }
        prefs.zoom = prefs.zoom.clamp(MIN_ZOOM, MAX_ZOOM);
        prefs
    }

    pub fn save(&self, path: Option<&Path>) {
        let Some(p) = path else {
            return;
        };
        if let Some(parent) = p.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(self) {
            let tmp = p.with_extension("json.tmp");
            if fs::write(&tmp, &json).is_ok() {
                if fs::rename(&tmp, p).is_err() {
                    let _ = fs::write(p, &json);
                }
            } else {
                let _ = fs::write(p, &json);
            }
        }
    }

    pub fn anchor(&self) -> HorizontalAnchor {
        self.h_anchor.unwrap_or(HorizontalAnchor::Right)
    }

    /// Updates saved anchor relative to whichever horizontal half of `orca_rect`
    /// the pet window center sits in, preventing edge drift on Orca resize.
    pub fn record_from_rects(&mut self, self_rect: RECT, orca_rect: RECT) {
        let self_cx = (self_rect.left + self_rect.right) / 2;
        let orca_cx = (orca_rect.left + orca_rect.right) / 2;
        if self_cx < orca_cx {
            self.h_anchor = Some(HorizontalAnchor::Left);
            self.offset_x = Some(self_rect.left - orca_rect.left);
        } else {
            self.h_anchor = Some(HorizontalAnchor::Right);
            self.offset_x = Some(self_rect.left - orca_rect.right);
        }
        self.offset_y = Some(self_rect.top - orca_rect.bottom);
    }

    /// Upgrades legacy `pet-ui.json` files lacking `h_anchor` on initial bind.
    pub fn migrate_legacy_if_needed(&mut self, clamped_x: i32, clamped_y: i32, self_w: i32, orca_rect: RECT) {
        if self.h_anchor.is_none() {
            let fake_sr = RECT {
                left: clamped_x,
                top: clamped_y,
                right: clamped_x + self_w,
                bottom: clamped_y + 1,
            };
            self.record_from_rects(fake_sr, orca_rect);
        }
    }

    /// Computes display coordinates clamped inside `orca_rect` without mutating saved offsets.
    pub fn compute_clamped_position(
        &self,
        self_w: i32,
        self_h: i32,
        orca_rect: RECT,
        dpi: u32,
    ) -> (i32, i32) {
        let scale = dpi.max(96) as f64 / 96.0;
        let pad_r = (16.0 * scale).round() as i32;
        let pad_b = (34.0 * scale).round() as i32;
        let anchor = self.anchor();
        let raw_x = match (anchor, self.offset_x) {
            (HorizontalAnchor::Left, Some(ox)) => orca_rect.left + ox,
            (HorizontalAnchor::Right, Some(ox)) => orca_rect.right + ox,
            (HorizontalAnchor::Left, None) => orca_rect.left + pad_r,
            (HorizontalAnchor::Right, None) => orca_rect.right - self_w - pad_r,
        };
        let raw_y = match self.offset_y {
            Some(oy) => orca_rect.bottom + oy,
            None => orca_rect.bottom - self_h - pad_b,
        };
        let nx = raw_x.clamp(orca_rect.left, (orca_rect.right - self_w).max(orca_rect.left));
        let ny = raw_y.clamp(orca_rect.top, (orca_rect.bottom - self_h).max(orca_rect.top));
        (nx, ny)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PinPrefs {
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub refresh_nonce: u64,
}

impl PinPrefs {
    pub fn load(path: Option<&Path>) -> Self {
        let Some(p) = path else {
            return Self {
                mode: "workspace".into(),
                ..Default::default()
            };
        };
        let Ok(raw) = fs::read_to_string(p) else {
            return Self {
                mode: "workspace".into(),
                ..Default::default()
            };
        };
        let mut pin = serde_json::from_str::<Self>(&raw).unwrap_or_default();
        if pin.mode.is_empty() {
            pin.mode = "workspace".into();
        }
        pin
    }

    pub fn save(&self, path: Option<&Path>) {
        let Some(p) = path else {
            return;
        };
        if let Some(parent) = p.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string(self) {
            let tmp = p.with_extension("json.tmp");
            if fs::write(&tmp, &json).is_ok() {
                if fs::rename(&tmp, p).is_err() {
                    let _ = fs::write(p, &json);
                }
            } else {
                let _ = fs::write(p, &json);
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct CliConfig {
    pub web_dir: PathBuf,
    pub models_dir: Option<PathBuf>,
    pub custom_model_dir: Option<PathBuf>,
    pub state_file: Option<PathBuf>,
    pub prefs_file: Option<PathBuf>,
    pub pin_file: Option<PathBuf>,
    pub orca_data_dir: Option<PathBuf>,
    pub parent_pid: Option<u32>,
    pub smoke_test: bool,
    pub width: f64,
    pub height: f64,
    pub click_mode: ClickMode,
}

impl CliConfig {
    pub fn from_env() -> Self {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."));
        let default_orca_dir = std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("orca"));
        let mut cfg = Self {
            web_dir: exe_dir.join("web"),
            models_dir: None,
            custom_model_dir: None,
            state_file: None,
            prefs_file: None,
            pin_file: None,
            orca_data_dir: default_orca_dir,
            parent_pid: None,
            smoke_test: false,
            width: BASE_WIDTH,
            height: BASE_HEIGHT,
            click_mode: ClickMode::Smart,
        };
        let args: Vec<String> = std::env::args().skip(1).collect();
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--web-dir" if i + 1 < args.len() => {
                    cfg.web_dir = PathBuf::from(&args[i + 1]);
                    i += 2;
                }
                "--models-dir" if i + 1 < args.len() => {
                    cfg.models_dir = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--custom-model-dir" if i + 1 < args.len() => {
                    cfg.custom_model_dir = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--state-file" if i + 1 < args.len() => {
                    let p = PathBuf::from(&args[i + 1]);
                    cfg.prefs_file = p.parent().map(|d| d.join("pet-ui.json"));
                    cfg.pin_file = p.parent().map(|d| d.join("pet-pin.json"));
                    cfg.state_file = Some(p);
                    i += 2;
                }
                "--orca-data-dir" if i + 1 < args.len() => {
                    cfg.orca_data_dir = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--parent-pid" if i + 1 < args.len() => {
                    cfg.parent_pid = args[i + 1].parse().ok();
                    i += 2;
                }
                "--smoke-test" => {
                    cfg.smoke_test = true;
                    i += 1;
                }
                "--interactive" => {
                    cfg.click_mode = ClickMode::Never;
                    i += 1;
                }
                "--always-pass" => {
                    cfg.click_mode = ClickMode::Always;
                    i += 1;
                }
                "--width" if i + 1 < args.len() => {
                    if let Ok(w) = args[i + 1].parse::<f64>() {
                        cfg.width = w.clamp(120.0, 1200.0);
                    }
                    i += 2;
                }
                "--height" if i + 1 < args.len() => {
                    if let Ok(h) = args[i + 1].parse::<f64>() {
                        cfg.height = h.clamp(120.0, 1200.0);
                    }
                    i += 2;
                }
                _ => {
                    i += 1;
                }
            }
        }
        cfg
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct ControlState {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub custom_model_dir: Option<String>,
    #[serde(default)]
    pub click_mode: Option<ClickMode>,
    #[serde(default)]
    pub click_through: Option<bool>,
    #[serde(default = "default_true")]
    pub orca_only: bool,
    #[serde(default)]
    pub visible: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "kebab-case")]
pub enum IpcCommand {
    StartDrag,
    HitState { hit: bool },
    MenuState { open: bool },
    WheelZoom { delta: f64 },
    ResetZoom,
    SelectTarget {
        mode: String,
        #[serde(default)]
        session_id: String,
    },
    RefreshSessions,
    Log { level: String, message: String },
    ProbeResult { ok: bool, detail: String },
    Quit,
}

#[derive(Debug)]
pub enum UserEvent {
    Ipc(String),
    WheelZoom { steps: f64 },
    DismissMenu,
}
